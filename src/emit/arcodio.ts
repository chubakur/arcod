// arcodio for Go services (B107.5): the generated facade over the resources a
// .arc service declares. The first slice carries the kv store — get/set/del/has
// over RESP — because kv is the one store the kit can serve without a dialect
// layer. Everything unsupported stays a build error, never a silent stub.
import type { ServiceNode } from '../ast.ts';

export function goModulePath(svc: ServiceNode): string {
  return 'arcod/' + svc.name.replace(/[^A-Za-z0-9]+/g, '').toLowerCase();
}

// The one-step read of B116: GET, DEL and the gone marker share one EVAL, so
// two concurrent reads of one record cannot both see the value. The script is
// the Go twin of LUA_READ in the Node runtime, exported so the live test's
// fake store can answer EVAL with the same semantics instead of guessing.
export const GO_LUA_READ = [
  "local v = redis.call('GET', KEYS[1])",
  'if v then',
  "  redis.call('DEL', KEYS[1])",
  "  if ARGV[1] == '0' then",
  "    redis.call('SET', KEYS[2], '1')",
  '  else',
  "    redis.call('SET', KEYS[2], '1', 'PX', ARGV[1])",
  '  end',
  "  return {'ok', v}",
  'end',
  "if redis.call('EXISTS', KEYS[2]) == 1 then return {'gone'} end",
  "return {'missing'}",
].join('\n');

// Each Go literal keeps its line and adds the newline back: concatenating
// the lines without "\n" would hand redis one long line of Lua.
const GO_LUA_READ_CONST = GO_LUA_READ.split('\n')
  .map((line, index, all) => (index === all.length - 1 ? JSON.stringify(line) : JSON.stringify(line) + ' + "\\n"'))
  .join(' +\n\t');

// The facade is emitted for every Go service: the operation signature names
// *arcodio.IO even when the service declares no store, so a body keeps one
// shape and a later store declaration does not rewrite every signature.
export function arcodioSource(): string {
  return `// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// Package arcodio is the facade an operation body receives. It carries the
// kv store: Get/Set/Del/Has over RESP, one connection per service guarded by a
// mutex. A service without a bound store gets IO{} and a method call says so
// instead of panicking on a nil receiver.
package arcodio

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// IO is what a handler passes to an operation body.
type IO struct {
	KV *KV
	// Routes is the external-service table (B227): key "Service.op", value
	// the method, the path and the environment variable that holds the base
	// URL. Connect takes it from the generated main.go; a service that calls
	// nobody leaves it nil and Call says so.
	Routes map[string]RemoteRoute
	// message is the id of the message the job body is handling (B298), the
	// string Node's io.messageId carries. It is unexported because only the
	// generated consumer sets it, through WithMessageID, and only the body
	// reads it.
	message string
	// tx is the pinned postgres transaction of a transactional op (B392);
	// nil outside one. Any keeps arcodio.go independent of pg.go, which is
	// emitted only for a sql-bound service.
	tx any
	// request is the HTTP request an operation body serves (B392), the twin
	// of request() in Node; nil in a job or an internal call.
	request *RequestInfo
}

// RequestInfo is the HTTP request an operation body serves (B392): method,
// path, the wildcard suffix, query and headers. Query keeps one value per key
// (last wins) and header names are lowercase, as Node's request() carries
// them. Suffix is the part a wildcard route left for the body ("/" for the
// prefix itself) and is empty on an exact route. A job has no request, so
// Request returns nil.
type RequestInfo struct {
	Method  string
	Path    string
	Suffix  string
	Query   map[string]string
	Headers map[string]string
}

// Request returns the HTTP request being served, or nil outside one.
func (io *IO) Request() *RequestInfo {
	if io == nil {
		return nil
	}
	return io.request
}

// WithRequest returns a copy of the facade that reports info as Request;
// the handler builds one per request so concurrent calls stay independent.
func (io *IO) WithRequest(info *RequestInfo) *IO {
	copied := IO{}
	if io != nil {
		copied = *io
	}
	copied.request = info
	return &copied
}

// MessageID is the id the publisher stamped on the message being handled, the
// same string Node's io.messageId carries (B298): a Go consumer can record it,
// deduplicate on it, or cancel the job by it. Outside a job the facade has no
// message and the answer is the empty string, as an operation sees a null id in
// Node.
func (io *IO) MessageID() string {
	if io == nil {
		return ""
	}
	return io.message
}

// WithMessageID returns a copy of the facade that reports id as MessageID. The
// consumer builds one per message instead of setting a field on the shared
// facade: the http handlers keep the same IO, and an operation must not see a
// job's id (B298). The copy shares KV and Routes, which are the wiring.
func (io *IO) WithMessageID(id string) *IO {
	copied := IO{}
	if io != nil {
		copied = *io
	}
	copied.message = id
	return &copied
}

// Actor is the identity an operation body sees (B305): the verified claims of
// the bearer token, in the same shape Node's io.actor carries. A public
// operation — and every operation until the Go kit verifies a token itself —
// gets nil, so a body tests actor != nil or asks HasRole instead of
// inventing a user.
type Actor struct {
	ID    string
	Name  string
	Email string
	Admin bool
	Roles []string
}

// HasRole reports whether the verified token carried role. A nil actor holds
// none, so a guarded body can ask without a nil check of its own.
func (a *Actor) HasRole(role string) bool {
	if a == nil {
		return false
	}
	for _, held := range a.Roles {
		if held == role {
			return true
		}
	}
	return false
}

// ErrNoStore is returned by a store method on a service that declares no
// store; it is a wiring mistake, not a client error.
var ErrNoStore = errors.New("arcodio: no kv store is bound to this service")

// Connect builds the facade from the environment the deployment provides:
// KV_DRIVER=memory keeps the store in this process (the driver arcod test
// sets for every service it starts, and the one Node and Python already read);
// otherwise KV_HOST/KV_PORT (compose writes both) or REDIS_URL point at redis.
// The connection opens on the first command, so a service boots even while the
// store is starting. The optional routes are the external-service table a
// generated main.go passes (B227).
func Connect(routes ...map[string]RemoteRoute) *IO {
	facade := &IO{}
	if len(routes) > 0 {
		facade.Routes = routes[0]
	}
	if os.Getenv("KV_DRIVER") == "memory" {
		facade.KV = NewMemoryKV()
		return facade
	}
	if address := os.Getenv("KV_URL"); address != "" {
		facade.KV = NewKVURL(address)
		return facade
	}
	host, port := os.Getenv("KV_HOST"), os.Getenv("KV_PORT")
	if host != "" && port != "" {
		facade.KV = NewKV(host + ":" + port)
		return facade
	}
	if url := os.Getenv("REDIS_URL"); url != "" {
		facade.KV = NewKVURL(url)
		return facade
	}
	return facade
}

// KV is the kv store of the service.
type KV struct {
	mu       sync.Mutex
	addr     string
	user     string
	password string
	db       int
	conn     net.Conn
	r        *bufio.Reader
	w        *bufio.Writer
	mem      *memStore
}

// NewKV points a client at "host:port"; the socket opens lazily.
func NewKV(addr string) *KV { return &KV{addr: addr} }

// NewKVURL builds a client from a redis:// URL that may carry credentials
// (redis://:secret@host or redis://user:secret@host, percent-encoded). The
// userinfo is not part of the host, and AUTH rides on every fresh socket:
// dial is the one place a connection is made, so a reconnect re-authenticates.
func NewKVURL(raw string) *KV {
	rest := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(raw), "redis://"), "tcp://")
	user, password := "", ""
	db := 0
	if at := strings.LastIndex(rest, "@"); at >= 0 {
		cred := rest[:at]
		rest = rest[at+1:]
		if colon := strings.Index(cred, ":"); colon >= 0 {
			user, password = cred[:colon], cred[colon+1:]
		} else {
			password = cred
		}
		if decoded, err := url.PathUnescape(user); err == nil {
			user = decoded
		}
		if decoded, err := url.PathUnescape(password); err == nil {
			password = decoded
		}
	}
	if slash := strings.Index(rest, "/"); slash >= 0 {
		// A URL path names the database (redis://host/2); absent or not a
		// number it stays the server default, as the Node and Python kits do.
		path := rest[slash+1:]
		if cut := strings.IndexAny(path, "?#"); cut >= 0 {
			path = path[:cut]
		}
		if n, err := strconv.Atoi(path); err == nil && n > 0 {
			db = n
		}
		rest = rest[:slash]
	}
	if rest != "" && !strings.Contains(rest, ":") {
		rest += ":6379"
	}
	return &KV{addr: rest, user: user, password: password, db: db}
}

func (kv *KV) dial() error {
	if kv.conn != nil {
		return nil
	}
	conn, err := net.DialTimeout("tcp", kv.addr, 5*time.Second)
	if err != nil {
		return err
	}
	kv.conn = conn
	kv.r = bufio.NewReader(conn)
	kv.w = bufio.NewWriter(conn)
	if kv.password != "" {
		if err := kv.writeAUTH(); err != nil {
			kv.reset()
			return err
		}
	}
	if kv.db > 0 {
		if err := kv.writeSELECT(); err != nil {
			kv.reset()
			return err
		}
	}
	return nil
}

// writeSELECT picks the database the URL path named (redis://host/2) on the
// fresh socket, after AUTH, so the first command lands in that db.
func (kv *KV) writeSELECT() error {
	args := []string{"SELECT", strconv.Itoa(kv.db)}
	if _, err := kv.w.WriteString("*" + strconv.Itoa(len(args)) + "\\r\\n"); err != nil {
		return err
	}
	for _, arg := range args {
		if _, err := kv.w.WriteString("$" + strconv.Itoa(len(arg)) + "\\r\\n" + arg + "\\r\\n"); err != nil {
			return err
		}
	}
	if err := kv.w.Flush(); err != nil {
		return err
	}
	_, err := readReply(kv.r)
	return err
}

// writeAUTH sends AUTH on the freshly opened socket and reads its reply.
func (kv *KV) writeAUTH() error {
	args := []string{"AUTH", kv.password}
	if kv.user != "" {
		args = []string{"AUTH", kv.user, kv.password}
	}
	if _, err := kv.w.WriteString("*" + strconv.Itoa(len(args)) + "\\r\\n"); err != nil {
		return err
	}
	for _, arg := range args {
		if _, err := kv.w.WriteString("$" + strconv.Itoa(len(arg)) + "\\r\\n" + arg + "\\r\\n"); err != nil {
			return err
		}
	}
	if err := kv.w.Flush(); err != nil {
		return err
	}
	if _, err := readReply(kv.r); err != nil {
		return err
	}
	return nil
}

// call writes one command and reads one reply. A transport error drops the
// socket so the next call reconnects instead of reading a stale stream.
func (kv *KV) call(args ...string) (any, error) {
	if kv == nil {
		return nil, ErrNoStore
	}
	if kv.mem != nil {
		return kv.mem.call(args...)
	}
	kv.mu.Lock()
	defer kv.mu.Unlock()
	if err := kv.dial(); err != nil {
		return nil, err
	}
	_ = kv.conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := kv.w.WriteString("*" + strconv.Itoa(len(args)) + "\\r\\n"); err != nil {
		kv.reset()
		return nil, err
	}
	for _, arg := range args {
		if _, err := kv.w.WriteString("$" + strconv.Itoa(len(arg)) + "\\r\\n" + arg + "\\r\\n"); err != nil {
			kv.reset()
			return nil, err
		}
	}
	if err := kv.w.Flush(); err != nil {
		kv.reset()
		return nil, err
	}
	reply, err := readReply(kv.r)
	if err != nil {
		var netErr *net.OpError
		if errors.As(err, &netErr) {
			kv.reset()
		}
		return nil, err
	}
	return reply, nil
}

func (kv *KV) reset() {
	if kv.conn != nil {
		_ = kv.conn.Close()
	}
	kv.conn, kv.r, kv.w = nil, nil, nil
}

// Close drops the connection; a service usually lives until it is killed.
func (kv *KV) Close() error {
	if kv == nil {
		return nil
	}
	kv.mu.Lock()
	defer kv.mu.Unlock()
	kv.reset()
	return nil
}

// The memory driver (KV_DRIVER=memory) keeps the store in this process, which
// is what arcod test needs: it starts every service with a memory store and
// no redis beside it. The driver answers the six commands the RESP client
// sends — GET, SET with PX, DEL, EXISTS, INCRBY and the one-step read EVAL — so
// the facade above keeps one code path and the two drivers cannot disagree on
// what Get, Incr or Take means.
type memEntry struct {
	value   string
	expires time.Time
}

type memStore struct {
	mu    sync.Mutex
	data  map[string]memEntry
	lists map[string][]string
	zsets map[string]map[string]float64
}

// NewMemoryKV returns a store that lives as long as the process.
func NewMemoryKV() *KV {
	return &KV{mem: &memStore{
		data:  map[string]memEntry{},
		lists: map[string][]string{},
		zsets: map[string]map[string]float64{},
	}}
}

// read hands back the value of a live key; an expired entry is dropped, as
// redis would have dropped it.
func (m *memStore) read(key string) (string, bool) {
	entry, ok := m.data[key]
	if !ok {
		return "", false
	}
	if !entry.expires.IsZero() && time.Now().After(entry.expires) {
		delete(m.data, key)
		return "", false
	}
	return entry.value, true
}

func (m *memStore) write(key, value string, ttl time.Duration) {
	entry := memEntry{value: value}
	if ttl > 0 {
		entry.expires = time.Now().Add(ttl)
	}
	m.data[key] = entry
}

// call answers one command under the store lock, which is what makes INCRBY
// and the one-step read atomic here as they are on redis.
func (m *memStore) call(args ...string) (any, error) {
	if len(args) == 0 {
		return nil, errors.New("arcodio: empty command")
	}
	if len(args) < 2 {
		return nil, errors.New("arcodio: " + args[0] + " without a key")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	switch strings.ToUpper(args[0]) {
	case "GET":
		value, ok := m.read(args[1])
		if !ok {
			return nil, nil
		}
		return value, nil
	case "SET":
		if len(args) < 3 {
			return nil, errors.New("arcodio: SET without a value")
		}
		ttl := time.Duration(0)
		nx := false
		for at := 3; at < len(args); at += 1 {
			switch strings.ToUpper(args[at]) {
			case "NX":
				nx = true
			case "PX":
				if at+1 < len(args) {
					millis, err := strconv.ParseInt(args[at+1], 10, 64)
					if err != nil {
						return nil, err
					}
					ttl = time.Duration(millis) * time.Millisecond
					at += 1
				}
			}
		}
		// B221: SET NX is the claim. A live key answers nil (no write), as
		// redis does, so Claim's reply != nil says who won.
		if nx {
			if _, ok := m.read(args[1]); ok {
				return nil, nil
			}
		}
		m.write(args[1], args[2], ttl)
		return "OK", nil
	case "DEL":
		removed := false
		if _, ok := m.read(args[1]); ok {
			delete(m.data, args[1])
			removed = true
		}
		if _, ok := m.lists[args[1]]; ok {
			delete(m.lists, args[1])
			removed = true
		}
		if _, ok := m.zsets[args[1]]; ok {
			delete(m.zsets, args[1])
			removed = true
		}
		if removed {
			return int64(1), nil
		}
		return int64(0), nil
	case "EXISTS":
		if _, ok := m.read(args[1]); ok {
			return int64(1), nil
		}
		return int64(0), nil
	case "INCRBY":
		if len(args) < 3 {
			return nil, errors.New("arcodio: INCRBY without a step")
		}
		by, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil {
			return nil, errors.New("arcodio: INCRBY expects an integer")
		}
		current, expires := int64(0), time.Time{}
		if text, ok := m.read(args[1]); ok {
			parsed, err := strconv.ParseInt(text, 10, 64)
			if err != nil {
				return nil, errors.New("arcodio: INCRBY on a key that is not a counter")
			}
			current, expires = parsed, m.data[args[1]].expires
		}
		next := current + by
		// INCRBY keeps the ttl of an existing key, as redis does.
		m.data[args[1]] = memEntry{value: strconv.FormatInt(next, 10), expires: expires}
		return next, nil
	case "PEXPIRE":
		// B270: the ttl half of a counter with a deadline. A missing key
		// answers 0 and is not created, as on redis.
		if len(args) < 3 {
			return nil, errors.New("arcodio: PEXPIRE without a ttl")
		}
		value, ok := m.read(args[1])
		if !ok {
			return int64(0), nil
		}
		millis, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil || millis <= 0 {
			return nil, errors.New("arcodio: PEXPIRE expects a positive ttl")
		}
		m.data[args[1]] = memEntry{value: value, expires: time.Now().Add(time.Duration(millis) * time.Millisecond)}
		return int64(1), nil
	case "RPUSH":
		if len(args) < 3 {
			return nil, errors.New("arcodio: RPUSH without a value")
		}
		m.lists[args[1]] = append(m.lists[args[1]], args[2:]...)
		return int64(len(m.lists[args[1]])), nil
	case "LPUSH":
		if len(args) < 3 {
			return nil, errors.New("arcodio: LPUSH without a value")
		}
		for _, item := range args[2:] {
			m.lists[args[1]] = append([]string{item}, m.lists[args[1]]...)
		}
		return int64(len(m.lists[args[1]])), nil
	case "LPOP":
		list := m.lists[args[1]]
		if len(list) == 0 {
			return nil, nil
		}
		value := list[0]
		if len(list) == 1 {
			delete(m.lists, args[1])
		} else {
			m.lists[args[1]] = list[1:]
		}
		return value, nil
	case "LLEN":
		return int64(len(m.lists[args[1]])), nil
	case "LRANGE":
		if len(args) < 4 {
			return nil, errors.New("arcodio: LRANGE needs start and stop")
		}
		start, err := strconv.Atoi(args[2])
		if err != nil {
			return nil, errors.New("arcodio: LRANGE expects integer bounds")
		}
		stop, err := strconv.Atoi(args[3])
		if err != nil {
			return nil, errors.New("arcodio: LRANGE expects integer bounds")
		}
		list := m.lists[args[1]]
		if start < 0 {
			start = len(list) + start
			if start < 0 {
				start = 0
			}
		}
		if stop < 0 {
			stop = len(list) + stop
		}
		if start > stop || start >= len(list) {
			return []any{}, nil
		}
		if stop >= len(list) {
			stop = len(list) - 1
		}
		out := make([]any, 0, stop-start+1)
		for _, item := range list[start : stop+1] {
			out = append(out, item)
		}
		return out, nil
	case "LREM":
		if len(args) < 4 {
			return nil, errors.New("arcodio: LREM needs count and value")
		}
		count, err := strconv.Atoi(args[2])
		if err != nil {
			return nil, errors.New("arcodio: LREM expects an integer count")
		}
		list := m.lists[args[1]]
		removed := 0
		kept := make([]string, 0, len(list))
		if count >= 0 {
			limit := count
			if count == 0 {
				limit = len(list)
			}
			for _, item := range list {
				if item == args[3] && removed < limit {
					removed++
					continue
				}
				kept = append(kept, item)
			}
		} else {
			limit := -count
			for i := len(list) - 1; i >= 0; i-- {
				if list[i] == args[3] && removed < limit {
					removed++
					continue
				}
				kept = append(kept, list[i])
			}
			for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
				kept[i], kept[j] = kept[j], kept[i]
			}
		}
		if len(kept) == 0 {
			delete(m.lists, args[1])
		} else {
			m.lists[args[1]] = kept
		}
		return int64(removed), nil
	case "ZADD":
		if len(args) < 4 {
			return nil, errors.New("arcodio: ZADD needs score and member")
		}
		zset := m.zsets[args[1]]
		if zset == nil {
			zset = map[string]float64{}
			m.zsets[args[1]] = zset
		}
		added := int64(0)
		for at := 2; at+1 < len(args); at += 2 {
			score, err := strconv.ParseFloat(args[at], 64)
			if err != nil {
				return nil, errors.New("arcodio: ZADD expects a numeric score")
			}
			if _, ok := zset[args[at+1]]; !ok {
				added++
			}
			zset[args[at+1]] = score
		}
		return added, nil
	case "ZREM":
		zset := m.zsets[args[1]]
		removed := int64(0)
		for _, member := range args[2:] {
			if _, ok := zset[member]; ok {
				delete(zset, member)
				removed++
			}
		}
		if len(zset) == 0 {
			delete(m.zsets, args[1])
		}
		return removed, nil
	case "ZRANGEBYSCORE":
		if len(args) < 4 {
			return nil, errors.New("arcodio: ZRANGEBYSCORE needs min and max")
		}
		bound := func(text string) (float64, bool) {
			exclusive := strings.HasPrefix(text, "(")
			if exclusive {
				text = text[1:]
			}
			switch text {
			case "-inf":
				return math.Inf(-1), exclusive
			case "+inf", "inf":
				return math.Inf(1), exclusive
			}
			value, err := strconv.ParseFloat(text, 64)
			if err != nil {
				return 0, exclusive
			}
			return value, exclusive
		}
		low, lowExclusive := bound(args[2])
		high, highExclusive := bound(args[3])
		type scored struct {
			member string
			score  float64
		}
		items := make([]scored, 0, len(m.zsets[args[1]]))
		for member, score := range m.zsets[args[1]] {
			if lowExclusive && score <= low {
				continue
			}
			if !lowExclusive && score < low {
				continue
			}
			if highExclusive && score >= high {
				continue
			}
			if !highExclusive && score > high {
				continue
			}
			items = append(items, scored{member: member, score: score})
		}
		sort.Slice(items, func(i, j int) bool {
			if items[i].score != items[j].score {
				return items[i].score < items[j].score
			}
			return items[i].member < items[j].member
		})
		picked := make([]any, 0, len(items))
		for _, item := range items {
			picked = append(picked, item.member)
		}
		if len(args) > 4 && strings.ToUpper(args[4]) == "LIMIT" {
			offset, count := 0, len(picked)
			if len(args) > 5 {
				if parsed, err := strconv.Atoi(args[5]); err == nil {
					offset = parsed
				}
			}
			if len(args) > 6 {
				if parsed, err := strconv.Atoi(args[6]); err == nil {
					count = parsed
				}
			}
			if offset > len(picked) {
				offset = len(picked)
			}
			if count < 0 || offset+count > len(picked) {
				count = len(picked) - offset
			}
			picked = picked[offset : offset+count]
		}
		return picked, nil
	case "EVAL":
		if len(args) < 6 || args[1] != luaRead {
			return nil, errors.New("arcodio: the memory driver carries only the one-step read script")
		}
		value, ok := m.read(args[3])
		if !ok {
			if _, gone := m.read(args[4]); gone {
				return []any{"gone"}, nil
			}
			return []any{"missing"}, nil
		}
		delete(m.data, args[3])
		ttl := time.Duration(0)
		if millis, err := strconv.ParseInt(args[5], 10, 64); err == nil && millis > 0 {
			ttl = time.Duration(millis) * time.Millisecond
		}
		m.write(args[4], "1", ttl)
		return []any{"ok", value}, nil
	}
	return nil, errors.New("arcodio: " + args[0] + " is not carried by the memory driver")
}

func readReply(r *bufio.Reader) (any, error) {
	line, err := r.ReadString('\\n')
	if err != nil {
		return nil, err
	}
	if line == "" {
		return nil, errors.New("arcodio: empty reply")
	}
	switch line[0] {
	case '+':
		return strings.TrimRight(line[1:], "\\r\\n"), nil
	case '-':
		return nil, errors.New(strings.TrimRight(line[1:], "\\r\\n"))
	case ':':
		value, err := strconv.ParseInt(strings.TrimRight(line[1:], "\\r\\n"), 10, 64)
		if err != nil {
			return nil, err
		}
		return value, nil
	case '$':
		size, err := strconv.Atoi(strings.TrimRight(line[1:], "\\r\\n"))
		if err != nil {
			return nil, err
		}
		if size < 0 {
			return nil, nil
		}
		buf := make([]byte, size+2)
		if _, err := io.ReadFull(r, buf); err != nil {
			return nil, err
		}
		return string(buf[:size]), nil
	case '*':
		size, err := strconv.Atoi(strings.TrimRight(line[1:], "\\r\\n"))
		if err != nil {
			return nil, err
		}
		if size < 0 {
			return nil, nil
		}
		items := make([]any, size)
		for index := range items {
			item, err := readReply(r)
			if err != nil {
				return nil, err
			}
			items[index] = item
		}
		return items, nil
	}
	return nil, errors.New("arcodio: unsupported reply")
}

// The record namespace is the one the Node and Python runtimes write (B91):
// a body on any language addresses the same id, and the envelope { b, h }
// stays inside the kit (B174). A counter is the exception — it is one integer
// at the raw key, see Incr.
const (
	recordPrefix = "msg:"
	gonePrefix   = "gone:"
)

// record is the stored shape: b is the value a body reads, h the hash|null
// the low-level load/save pair carries. h is decoded but not exposed by Get,
// because a Go body gets the value, not the envelope.
type record struct {
	B any     \`json:"b"\`
	H *string \`json:"h"\`
}

// decodeRecord unwraps one stored record. The bool is false for a value that
// is not an envelope (an older plain string), so Get hands back what is there
// instead of losing it — the same fallback io.get makes in Node (B91).
func decodeRecord(text string) (any, bool) {
	var rec struct {
		B json.RawMessage \`json:"b"\`
	}
	if err := json.Unmarshal([]byte(text), &rec); err != nil {
		return nil, false
	}
	if rec.B == nil {
		return nil, false
	}
	var value any
	if err := json.Unmarshal(rec.B, &value); err != nil {
		return nil, false
	}
	return value, true
}

// recordText renders a value the way a Go string body sees it: a string as
// itself, anything else as JSON, so a number written by Node reads as "5" and
// the body does not have to unmarshal a scalar.
func recordText(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	text, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(text)
}

// Get reads a record from the shared 'msg:' namespace and returns its value;
// the bool says whether it existed. A non-string value comes back as JSON.
func (kv *KV) Get(key string) (string, bool, error) {
	value, ok, err := kv.GetValue(key)
	if err != nil || !ok {
		return "", ok, err
	}
	return recordText(value), true, nil
}

// GetValue is Get without the string narrowing: the value keeps its JSON type,
// so a Go body and a Node body read the same number, object or bool.
func (kv *KV) GetValue(key string) (any, bool, error) {
	reply, err := kv.call("GET", recordPrefix+key)
	if err != nil {
		return nil, false, err
	}
	text, ok := reply.(string)
	if !ok {
		return nil, false, nil
	}
	value, envelope := decodeRecord(text)
	if !envelope {
		return text, true, nil
	}
	return value, true, nil
}

// Set writes a record, with a TTL when ttl > 0. The envelope is the Node one
// ({ b, h }), so a Node or Python body reads back what a Go body wrote.
func (kv *KV) Set(key, value string, ttl time.Duration) error {
	return kv.SetValue(key, value, ttl)
}

// SetValue writes any JSON value under the shared 'msg:' namespace.
func (kv *KV) SetValue(key string, value any, ttl time.Duration) error {
	text, err := json.Marshal(record{B: value, H: nil})
	if err != nil {
		return err
	}
	args := []string{"SET", recordPrefix + key, string(text)}
	if ttl > 0 {
		args = append(args, "PX", strconv.FormatInt(ttl.Milliseconds(), 10))
	}
	_, err = kv.call(args...)
	return err
}

// Del removes a key; the bool says whether it was there.
func (kv *KV) Del(key string) (bool, error) {
	reply, err := kv.call("DEL", recordPrefix+key)
	if err != nil {
		return false, err
	}
	removed, ok := reply.(int64)
	return ok && removed > 0, nil
}

// Has answers whether the key exists.
func (kv *KV) Has(key string) (bool, error) {
	reply, err := kv.call("EXISTS", recordPrefix+key)
	if err != nil {
		return false, err
	}
	count, ok := reply.(int64)
	return ok && count > 0, nil
}

// Incr adds by to the counter stored at the raw key in one step (INCRBY), so
// two racing writers never lose a step. A counter is not a record: it is the
// key's whole value, at the raw key with no prefix — the namespace io.counter
// uses in Node and Python (B174). A missing key starts at zero, as on redis,
// and the ttl of an existing key is left alone (INCRBY keeps it).
func (kv *KV) Incr(key string, by int64) (int64, error) {
	reply, err := kv.call("INCRBY", key, strconv.FormatInt(by, 10))
	if err != nil {
		return 0, err
	}
	number, ok := reply.(int64)
	if !ok {
		return 0, errors.New("arcodio: INCRBY answered a non-integer")
	}
	return number, nil
}

// IncrTTL adds by and sets the counter's deadline in one pass (B270): the
// step is INCRBY, the refresh is PEXPIRE at the same raw key, so a dedup
// marker written here ages out the way io.counter(key, by, ttl) does in Node
// and Python. A zero ttl is a plain Incr, and a repeat moves the deadline.
func (kv *KV) IncrTTL(key string, by int64, ttl time.Duration) (int64, error) {
	number, err := kv.Incr(key, by)
	if err != nil {
		return 0, err
	}
	if ttl > 0 {
		if _, err := kv.call("PEXPIRE", key, strconv.FormatInt(ttl.Milliseconds(), 10)); err != nil {
			return 0, err
		}
	}
	return number, nil
}

// Claim takes a raw key for ttl when it is free, in one SET NX (B221): two
// replicas asking for the same key get exactly one true. A zero ttl keeps the
// claim forever, and the key is raw like Incr/GetRaw (B174/B199), so a Go body
// and a Node or Python body guard one name.
func (kv *KV) Claim(key string, ttl time.Duration) (bool, error) {
	args := []string{"SET", key, "1", "NX"}
	if ttl > 0 {
		args = append(args, "PX", strconv.FormatInt(ttl.Milliseconds(), 10))
	}
	reply, err := kv.call(args...)
	if err != nil {
		return false, err
	}
	return reply != nil, nil
}

// Release frees the raw key Claim wrote and says whether it was held (B285).
// Del stays on the record space (recordPrefix+key), so a refused body can free
// its own station instead of waiting out the ttl.
func (kv *KV) Release(key string) (bool, error) {
	reply, err := kv.call("DEL", key)
	if err != nil {
		return false, err
	}
	removed, ok := reply.(int64)
	return ok && removed > 0, nil
}

// GetRaw reads a key exactly as written, without the record prefix (B199):
// the raw GET that io.counter/io.incr use in Node and Python (B174). A missing
// key answers found false and nothing is created.
func (kv *KV) GetRaw(key string) (string, bool, error) {
	reply, err := kv.call("GET", key)
	if err != nil {
		return "", false, err
	}
	if reply == nil {
		return "", false, nil
	}
	value, ok := reply.(string)
	if !ok {
		return "", false, errors.New("arcodio: GET answered a non-string")
	}
	return value, true, nil
}

// Counter reads a counter that Incr wrote: the number at the raw key, with
// found false when the key is not there. It never writes the zero that the
// Incr(key, 0) workaround left behind.
func (kv *KV) Counter(key string) (int64, bool, error) {
	text, found, err := kv.GetRaw(key)
	if err != nil || !found {
		return 0, found, err
	}
	number, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return 0, true, errors.New("arcodio: the key is not a counter")
	}
	return number, true, nil
}

// luaRead is the one-step read (B116), the Go twin of the Node runtime's
// LUA_READ: GET, DEL and the gone marker share one EVAL, so two concurrent
// reads cannot both see the value.
const luaRead = ${GO_LUA_READ_CONST}

// Take reads and removes a key in one atomic step (B116). The value is
// returned only to the caller that won; a later caller sees "gone" while the
// marker lives and "missing" once it expired. Without Take an author body
// does Get then Del, two round trips, and a slow store lets two readers win.
func (kv *KV) Take(id string, ttl time.Duration) (string, string, error) {
	ttlMs := "0"
	if ttl > 0 {
		ttlMs = strconv.FormatInt(ttl.Milliseconds(), 10)
	}
	reply, err := kv.call("EVAL", luaRead, "2", recordPrefix+id, gonePrefix+id, ttlMs)
	if err != nil {
		return "", "", err
	}
	parts, ok := reply.([]any)
	if !ok || len(parts) == 0 {
		return "", "", errors.New("arcodio: malformed EVAL reply")
	}
	state, _ := parts[0].(string)
	if state != "ok" {
		return "", state, nil
	}
	value, _ := parts[1].(string)
	if decoded, envelope := decodeRecord(value); envelope {
		value = recordText(decoded)
	}
	return value, state, nil
}

// Digest is the deterministic content hash B204 adds: the same text and
// algorithm give the same lowercase hex on every call and in every kit, unlike
// a salted password record.
func (io *IO) Digest(algo, text string) (string, error) {
	switch strings.ToLower(algo) {
	case "sha256":
		sum := sha256.Sum256([]byte(text))
		return hex.EncodeToString(sum[:]), nil
	case "sha512":
		sum := sha512.Sum512([]byte(text))
		return hex.EncodeToString(sum[:]), nil
	}
	return "", errors.New("arcodio: Digest: unknown algorithm " + algo + "; use sha256 or sha512")
}

// Hmac is the keyed twin of Digest.
func (io *IO) Hmac(algo, key, text string) (string, error) {
	var mac hash.Hash
	switch strings.ToLower(algo) {
	case "sha256":
		mac = hmac.New(sha256.New, []byte(key))
	case "sha512":
		mac = hmac.New(sha512.New, []byte(key))
	default:
		return "", errors.New("arcodio: Hmac: unknown algorithm " + algo + "; use sha256 or sha512")
	}
	mac.Write([]byte(text))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

// RemoteRoute is one operation of a service that is not ours (B227): the
// contract gives the method and the path, endpointEnv gives the variable that
// holds the base URL. The generated main.go builds the table from the .arc
// model, so a body never spells a host name.
type RemoteRoute struct {
	Method string
	Path   string
	Env    string
}

// RemoteAnswer is what a call to another service returns: the status and the
// decoded body, even when the status is a refusal that carries a JSON body
// (B173), so the body maps the far side's answer itself.
type RemoteAnswer struct {
	Status int
	Body   any
}

// remoteTimeout is the caller's ceiling: the Node runtime's default and
// Python's REMOTE_TIMEOUT_S are five seconds, and a third kit must not wait
// longer on a service that stopped answering.
const remoteTimeout = 5 * time.Second

// Call reaches another service through the route table: path captures are
// filled from input, GET/DELETE/HEAD travel as a query and the rest as a JSON
// body. A 2xx answer and a JSON refusal are answers; only an unreadable
// refusal, an unbound service and an unknown operation are errors.
func (facade *IO) Call(service, op string, input map[string]any) (RemoteAnswer, error) {
	route, ok := facade.Routes[service+"."+op]
	if !ok {
		return RemoteAnswer{}, errors.New("arcodio: remote: unknown operation " + service + "." + op)
	}
	base := strings.TrimRight(os.Getenv(route.Env), "/")
	if base == "" {
		return RemoteAnswer{}, errors.New("arcodio: remote: " + service + " is not bound (" + route.Env + " is empty)")
	}
	values := input
	if values == nil {
		values = map[string]any{}
	}
	path := route.Path
	query := url.Values{}
	body := map[string]any{}
	for key, value := range values {
		if replaced, captured := replaceCapture(path, key, stringValue(value)); captured {
			path = replaced
			continue
		}
		if route.Method == "GET" || route.Method == "DELETE" || route.Method == "HEAD" {
			query.Set(key, stringValue(value))
			continue
		}
		body[key] = value
	}
	target := base + path
	if encoded := query.Encode(); encoded != "" {
		target += "?" + encoded
	}
	var payload io.Reader
	if route.Method != "GET" && route.Method != "DELETE" && route.Method != "HEAD" {
		encoded, err := json.Marshal(body)
		if err != nil {
			return RemoteAnswer{}, err
		}
		payload = bytes.NewReader(encoded)
	}
	request, err := http.NewRequest(route.Method, target, payload)
	if err != nil {
		return RemoteAnswer{}, err
	}
	if payload != nil {
		request.Header.Set("content-type", "application/json")
	}
	client := &http.Client{Timeout: remoteTimeout}
	response, err := client.Do(request)
	if err != nil {
		return RemoteAnswer{}, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		return RemoteAnswer{}, err
	}
	var parsed any
	if trimmed := bytes.TrimSpace(raw); len(trimmed) > 0 {
		if err := json.Unmarshal(trimmed, &parsed); err != nil {
			parsed = string(raw)
		}
	}
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return RemoteAnswer{Status: response.StatusCode, Body: parsed}, nil
	}
	switch parsed.(type) {
	case map[string]any, []any:
		return RemoteAnswer{Status: response.StatusCode, Body: parsed}, nil
	}
	text := string(raw)
	if len(text) > 200 {
		text = text[:200]
	}
	return RemoteAnswer{}, fmt.Errorf("arcodio: remote: %s.%s failed: %d %s", service, op, response.StatusCode, text)
}

// replaceCapture fills one ':name' capture of a path and stops at a name
// boundary, so ':id' does not rewrite the ':idSuffix' of another capture.
func replaceCapture(path, key, value string) (string, bool) {
	needle := ":" + key
	if !strings.Contains(path, needle) {
		return path, false
	}
	escaped := url.PathEscape(value)
	var out strings.Builder
	rest := path
	found := false
	for {
		at := strings.Index(rest, needle)
		if at < 0 {
			out.WriteString(rest)
			break
		}
		end := at + len(needle)
		if end < len(rest) && isNameChar(rest[end]) {
			out.WriteString(rest[:end])
			rest = rest[end:]
			continue
		}
		out.WriteString(rest[:at])
		out.WriteString(escaped)
		rest = rest[end:]
		found = true
	}
	if !found {
		return path, false
	}
	return out.String(), true
}

func isNameChar(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// stringValue is how a query parameter is spelled: the same words the other
// kits write for a boolean or a missing value, and a number without a trailing
// zero.
func stringValue(value any) string {
	switch typed := value.(type) {
	case nil:
		return "null"
	case string:
		return typed
	case bool:
		if typed {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	default:
		return fmt.Sprint(value)
	}
}
`;
}

// The queue (B107.5b, consumer half B111.2), generated as its own file in the
// arcodio package: a service that binds no queue carries no queue code, and
// the kv facade stays byte for byte as it was. The wire is the Node runtime's
// — RPUSH on 'arcod:q:<topic>' with the envelope {"payload":…,"attempts":0},
// LPOP to receive, and '<topic>:dead' for messages out of retries — so a Go
// publisher feeds a Node consumer and a Go consumer drains a Node publisher.
export function arcodioQueueSource(outbox = false): string {
  const lines: string[] = [
    '// Code generated from the .arc model by arcod. DO NOT EDIT.',
    '//',
    '// The queue: a body calls io.QueuePublish(topic, message) and the message',
    '// lands where the Node runtime consumer already listens. A job operation',
    '// is run by the consumer loop in main.go, which uses QueueReceive,',
    '// QueueRequeue and QueueDead below — the same three calls the Node',
    '// runtime makes, in the same order.',
    'package arcodio',
    '',
    'import (',
    '\t"crypto/rand"',
    '\t"encoding/json"',
    '\t"errors"',
    '\t"fmt"',
    '\t"os"',
    '\t"strconv"',
    '\t"strings"',
    '\t"sync"',
    '\t"sync/atomic"',
    '\t"time"',
    ')',
    '',
    '// queuePrefix is the namespace the Node queue runtime writes under.',
    'const queuePrefix = "arcod:q:"',
    '',
    '// ErrNoQueue says the service bound no queue: a wiring mistake, not a',
    '// client error.',
    'var ErrNoQueue = errors.New("arcodio: no queue is bound to this service")',
    '',
    'var (',
    '\tqueueOnce   sync.Once',
    '\tqueueClient *KV',
    ')',
    '',
    '// queueBroker builds the broker client. compose writes QUEUE_REDIS_URL for',
    '// a redis bound as queue; the kv address is the fallback, because one',
    '// redis may carry both stores. All three carry URL credentials through',
    '// NewKVURL, so a protected broker gets AUTH on each fresh socket.',
    'func queueBroker() *KV {',
    '\tif url := os.Getenv("QUEUE_REDIS_URL"); url != "" {',
    '\t\treturn NewKVURL(url)',
    '\t}',
    '\t// KV_DRIVER=memory: the queue falls back to the in-process store, as',
    '\t// the Python memory store does under arcod test.',
    '\tif os.Getenv("KV_DRIVER") == "memory" {',
    '\t\treturn NewMemoryKV()',
    '\t}',
    '\tif address := os.Getenv("KV_URL"); address != "" {',
    '\t\treturn NewKVURL(address)',
    '\t}',
    '\thost, port := os.Getenv("KV_HOST"), os.Getenv("KV_PORT")',
    '\tif host != "" && port != "" {',
    '\t\treturn NewKV(host + ":" + port)',
    '\t}',
    '\tif url := os.Getenv("REDIS_URL"); url != "" {',
    '\t\treturn NewKVURL(url)',
    '\t}',
    '\treturn nil',
    '}',
    '',
    '// queueConnection opens the broker on first use, so a service boots even',
    '// while the store is starting.',
    'func queueConnection() *KV {',
    '\tqueueOnce.Do(func() {',
    '\t\tqueueClient = queueBroker()',
    '\t})',
    '\treturn queueClient',
    '}',
    '',
    '// queueMessageID stamps a fresh v4 uuid on the envelope, the same string',
    '// Node randomUUID() writes: a Go or Python job sees it as io.MessageID(),',
    '// and cancelJob can find the message regardless of the publisher kit.',
    'func queueMessageID() string {',
    '\tvar b [16]byte',
    '\tif _, err := rand.Read(b[:]); err != nil {',
    '\t\treturn ""',
    '\t}',
    '\tb[6] = (b[6] & 0x0f) | 0x40',
    '\tb[8] = (b[8] & 0x3f) | 0x80',
    '\treturn fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])',
    '}',
    '',
    '// QueuePublish appends a message to a topic. The envelope is the Node',
    '// runtime one, so one broker serves both languages; Go sorts map keys,',
    '// and JSON makes the order irrelevant. The bool is the Node receipt:',
    '// true once the broker accepted the message.',
    'func (io *IO) QueuePublish(topic string, message any) (bool, error) {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn false, ErrNoQueue',
    '\t}',
    '\ttext, err := json.Marshal(map[string]any{"payload": message, "attempts": 0, "id": queueMessageID()})',
    '\tif err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\tif _, err := client.call("RPUSH", queuePrefix+topic, string(text)); err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\treturn true, nil',
    '}',
    '',
    '// queueLaterSeq keeps sorted-set members apart: a set holds a member once,',
    '// so two identical payloads would collapse into one. The nonce is stripped',
    '// when the member is promoted.',
    'var queueLaterSeq int64',
    '',
    '// QueueLater parks a message until its due moment. The wire is the Node',
    '// runtime one (B25): the member waits in "arcod:q:<topic>:later" scored by',
    '// the moment, and QueueReceive promotes what is due.',
    'func (io *IO) QueueLater(topic string, message any, delay time.Duration) (bool, error) {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn false, ErrNoQueue',
    '\t}',
    '\tif delay < 0 {',
    '\t\treturn false, errors.New("arcodio: QueueLater needs a non-negative delay")',
    '\t}',
    '\ttext, err := json.Marshal(map[string]any{"payload": message, "attempts": 0, "id": queueMessageID()})',
    '\tif err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\tnow := time.Now()',
    '\tnonce := strconv.FormatInt(now.UnixNano(), 36) + "-" + strconv.FormatInt(atomic.AddInt64(&queueLaterSeq, 1), 36)',
    '\tdue := strconv.FormatInt(now.Add(delay).UnixMilli(), 10)',
    '\tif _, err := client.call("ZADD", queuePrefix+topic+":later", due, nonce+" "+string(text)); err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\treturn true, nil',
    '}',
    '',
    '// queuePromote moves the due members of a topic into its list. ZREM is the',
    '// claim: two replicas polling one topic race here and only the one that',
    '// removed the member pushes it, so a delayed message is delivered once.',
    'func queuePromote(topic string) error {',
    '\tclient := queueConnection()',
    '\treply, err := client.call("ZRANGEBYSCORE", queuePrefix+topic+":later", "-inf", strconv.FormatInt(time.Now().UnixMilli(), 10), "LIMIT", "0", "100")',
    '\tif err != nil {',
    '\t\treturn err',
    '\t}',
    '\titems, ok := reply.([]any)',
    '\tif !ok {',
    '\t\treturn nil',
    '\t}',
    '\tfor _, item := range items {',
    '\t\tmember, ok := item.(string)',
    '\t\tif !ok {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\tclaimed, err := client.call("ZREM", queuePrefix+topic+":later", member)',
    '\t\tif err != nil {',
    '\t\t\treturn err',
    '\t\t}',
    '\t\tif count, ok := claimed.(int64); !ok || count <= 0 {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\ttext := member',
    '\t\tif index := strings.Index(member, " "); index >= 0 {',
    '\t\t\ttext = member[index+1:]',
    '\t\t}',
    '\t\tif _, err := client.call("RPUSH", queuePrefix+topic, text); err != nil {',
    '\t\t\treturn err',
    '\t\t}',
    '\t}',
    '\treturn nil',
    '}',
    '',
    '// QueueReceive takes the oldest message of a topic. The bool says the topic',
    '// was not empty: an idle poll is not an error, and the caller sleeps',
    '// instead of spinning. The Node runtime drains the same key with LPOP, so',
    '// either side can consume the other side\'s messages.',
    'func (io *IO) QueueReceive(topic string) (string, bool, error) {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn "", false, ErrNoQueue',
    '\t}',
    '\tif err := queuePromote(topic); err != nil {',
    '\t\treturn "", false, err',
    '\t}',
    '\treply, err := client.call("LPOP", queuePrefix+topic)',
    '\tif err != nil {',
    '\t\treturn "", false, err',
    '\t}',
    '\ttext, ok := reply.(string)',
    '\tif !ok {',
    '\t\treturn "", false, nil',
    '\t}',
    '\treturn text, true, nil',
    '}',
    '',
    '// QueueRequeue puts a failed attempt back at the head of the topic: the',
    '// retry is the next message the loop sees, as LPUSH is in the Node runtime.',
    'func (io *IO) QueueRequeue(topic, text string) error {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn ErrNoQueue',
    '\t}',
    '\t_, err := client.call("LPUSH", queuePrefix+topic, text)',
    '\treturn err',
    '}',
    '',
    '// QueueDead appends a message to the topic\'s dead letter, where',
    '// io.queueDead reads it in both runtimes.',
    'func (io *IO) QueueDead(topic, text string) error {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn ErrNoQueue',
    '\t}',
    '\t_, err := client.call("RPUSH", queuePrefix+topic+":dead", text)',
    '\treturn err',
    '}',
    '',
    '// QueueDeadLetter is one line of a topic\'s dead letter as the contract',
    '// declares it: the payload, the attempt count and the last error. A plain',
    '// line that is not an envelope is a payload with no retry history, the',
    '// reading the Node and Python kits make.',
    'type QueueDeadLetter struct {',
    '\tPayload   any    `json:"payload"`',
    '\tAttempts  int    `json:"attempts"`',
    '\tLastError string `json:"lastError"`',
    '}',
    '',
    'func queueDeadEntry(line string) QueueDeadLetter {',
    '\tvar record map[string]any',
    '\tif err := json.Unmarshal([]byte(line), &record); err == nil && record != nil {',
    '\t\tif payload, ok := record["payload"]; ok {',
    '\t\t\tentry := QueueDeadLetter{Payload: payload}',
    '\t\t\tif attempts, ok := record["attempts"].(float64); ok {',
    '\t\t\t\tentry.Attempts = int(attempts)',
    '\t\t\t}',
    '\t\t\tif lastError, ok := record["lastError"].(string); ok {',
    '\t\t\t\tentry.LastError = lastError',
    '\t\t\t}',
    '\t\t\treturn entry',
    '\t\t}',
    '\t}',
    '\treturn QueueDeadLetter{Payload: line}',
    '}',
    '',
    '// queueDeadLines reads a whole dead letter list: LLEN then LRANGE, two',
    '// commands the memory store answers under KV_DRIVER=memory as well.',
    'func queueDeadLines(client *KV, topic string) ([]string, error) {',
    '\tkey := queuePrefix + topic + ":dead"',
    '\treply, err := client.call("LLEN", key)',
    '\tif err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\tcount, ok := reply.(int64)',
    '\tif !ok || count <= 0 {',
    '\t\treturn nil, nil',
    '\t}',
    '\treply, err = client.call("LRANGE", key, "0", strconv.FormatInt(count-1, 10))',
    '\tif err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\titems, ok := reply.([]any)',
    '\tif !ok {',
    '\t\treturn nil, nil',
    '\t}',
    '\tlines := make([]string, 0, len(items))',
    '\tfor _, item := range items {',
    '\t\tif line, ok := item.(string); ok {',
    '\t\t\tlines = append(lines, line)',
    '\t\t}',
    '\t}',
    '\treturn lines, nil',
    '}',
    '',
    '// QueueDeadLetters reads the topic\'s dead letter list \u2014 the Node io.dead',
    '// answer, spelled for a Go body. Entries keep the wire order.',
    'func (io *IO) QueueDeadLetters(topic string) ([]QueueDeadLetter, error) {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn nil, ErrNoQueue',
    '\t}',
    '\tlines, err := queueDeadLines(client, topic)',
    '\tif err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\tentries := make([]QueueDeadLetter, 0, len(lines))',
    '\tfor _, line := range lines {',
    '\t\tentries = append(entries, queueDeadEntry(line))',
    '\t}',
    '\treturn entries, nil',
    '}',
    '',
    '// QueueDrop takes the first dead letter carrying payload out of the list,',
    '// as io.drop does in Node and Python: false when no line carries it. The',
    '// payload compares as JSON, so a map, a slice or a scalar matches the',
    '// line the publisher wrote.',
    'func (io *IO) QueueDrop(topic string, payload any) (bool, error) {',
    '\tclient := queueConnection()',
    '\tif client == nil {',
    '\t\treturn false, ErrNoQueue',
    '\t}',
    '\tlines, err := queueDeadLines(client, topic)',
    '\tif err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\twanted, err := json.Marshal(payload)',
    '\tif err != nil {',
    '\t\treturn false, err',
    '\t}',
    '\tfor _, line := range lines {',
    '\t\tcarried, err := json.Marshal(queueDeadEntry(line).Payload)',
    '\t\tif err != nil || string(carried) != string(wanted) {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\tremoved, err := client.call("LREM", queuePrefix+topic+":dead", "1", line)',
    '\t\tif err != nil {',
    '\t\t\treturn false, err',
    '\t\t}',
    '\t\tcount, _ := removed.(int64)',
    '\t\treturn count > 0, nil',
    '\t}',
    '\treturn false, nil',
    '}',
  ];
  if (outbox) {
    const importAt = lines.indexOf('\t"fmt"');
    lines.splice(importAt + 1, 0, '\t"log"');
    const publishAt = lines.indexOf('func (io *IO) QueuePublish(topic string, message any) (bool, error) {');
    lines.splice(publishAt + 1, 0, '\tif outboxEnabled {', '\t\treturn io.outboxPublish(topic, message, 0)', '\t}');
    const laterAt = lines.indexOf('func (io *IO) QueueLater(topic string, message any, delay time.Duration) (bool, error) {');
    lines.splice(laterAt + 1, 0, '\tif outboxEnabled {', '\t\tif delay < 0 {', '\t\t\treturn false, errors.New("arcodio: QueueLater needs a non-negative delay")', '\t\t}', '\t\treturn io.outboxPublish(topic, message, time.Now().Add(delay).UnixMilli())', '\t}');
    lines.push(
      '',
      '// outboxEnabled routes publishes through arcod_outbox: a service that has',
      '// both sql and queue writes the event in the caller transaction and the',
      '// relay later pushes it, as Node and Python do.',
      'var outboxEnabled bool',
      '',
      '// EnableOutbox switches QueuePublish and QueueLater to the outbox row. main',
      '// calls it and starts OutboxLoop when the service binds sql and queue.',
      'func EnableOutbox() { outboxEnabled = true }',
      '',
      '// outboxPublish writes one event row in the caller transaction: the row id',
      '// is the relay handle and the envelope carries its own message id, matching',
      '// the Node and Python publishers.',
      'func (io *IO) outboxPublish(topic string, message any, dueAt int64) (bool, error) {',
      '\ttext, err := json.Marshal(map[string]any{"payload": message, "attempts": 0, "id": queueMessageID()})',
      '\tif err != nil {',
      '\t\treturn false, err',
      '\t}',
      '\tif dueAt <= 0 {',
      '\t\tdueAt = time.Now().UnixMilli()',
      '\t}',
      '\tif err := io.OutboxAppend(queueMessageID(), topic, string(text), dueAt); err != nil {',
      '\t\treturn false, err',
      '\t}',
      '\treturn true, nil',
      '}',
      '',
      '// outboxLastLog keeps one line per 30 seconds for each kind of failure, as',
      '// the Node dispatcher does: an unreachable database or broker must not',
      '// flood the log on every sweep or for every row.',
      'var outboxLastLog = map[string]int64{}',
      '',
      'func outboxLog(kind string, err error) {',
      '\tnow := time.Now().UnixMilli()',
      '\tif seen, ok := outboxLastLog[kind]; ok && now-seen < 30000 {',
      '\t\treturn',
      '\t}',
      '\toutboxLastLog[kind] = now',
      '\tlog.Printf("outbox %s failed: %v", kind, err)',
      '}',
      '',
      '// OutboxLoop drains the due rows: each stored envelope is pushed to its',
      '// topic as-is and the row is then stamped published. A failed push leaves',
      '// the row pending for the next sweep (at-least-once).',
      'func OutboxLoop(arc *IO) {',
      '\tfor {',
      '\t\trows, err := arc.OutboxPending(20)',
      '\t\tif err != nil {',
      '\t\t\toutboxLog("poll", err)',
      '\t\t\ttime.Sleep(250 * time.Millisecond)',
      '\t\t\tcontinue',
      '\t\t}',
      '\t\tif len(rows) == 0 {',
      '\t\t\ttime.Sleep(100 * time.Millisecond)',
      '\t\t\tcontinue',
      '\t\t}',
      '\t\tfor _, row := range rows {',
      '\t\t\tclient := queueConnection()',
      '\t\t\tif client == nil {',
      '\t\t\t\toutboxLog("publish", errors.New("no queue bound"))',
      '\t\t\t\ttime.Sleep(250 * time.Millisecond)',
      '\t\t\t\tbreak',
      '\t\t\t}',
      '\t\t\tif _, err := client.call("RPUSH", queuePrefix+row.Topic, row.Payload); err != nil {',
      '\t\t\t\toutboxLog("publish", err)',
      '\t\t\t\tcontinue',
      '\t\t\t}',
      '\t\t\tif err := arc.OutboxMark(row.ID); err != nil {',
      '\t\t\t\toutboxLog("mark", err)',
      '\t\t\t}',
      '\t\t}',
      '\t}',
      '}',
    );
  }
  return lines.join('\n');
}
