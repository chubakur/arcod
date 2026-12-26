// The Postgres store of a Go service (B144). The kit carries no modules — a
// Go build in CI runs without network — so this is the twin of the Node
// pg-store (src/emit/pg-store.ts): the frontend/backend text protocol over
// net, written by hand. Slice 1 is the connection: startup, trust/cleartext/
// MD5/SCRAM-SHA-256 auth, simple query, RowDescription/DataRow and SQLSTATE
// errors. The kv facade (StoreGet/StoreSet/StoreDel/StoreHas/StoreScan) reads
// and writes the same arcod_kv rows as the Node and Python runtimes, so one
// database serves a writer of one language and a reader of another.
//
// One connection per query: a pool is a later slice, and a wrong shared
// socket would be worse than a dial. The connection opens only when a body
// calls the store, so a service boots while the database is still starting.
//
// B283: the kit also carries the changelog the build wrote beside it and
// applies it under a database-held lock, with the same ledger and checksums as
// the Node pg-store. The plan numbers every service from 0001, so the ledger
// row is keyed (service, version) and one database serves several services.
export interface PgMigration {
  version: string;
  name: string;
  checksum: string;
  up: string;
}

export function arcodioPgSource(migrations: PgMigration[] = [], service = '', tables: Record<string, string> = {}, migrateOnBoot = true, sqlAlias = ''): string {
  // B100.2a: compose and the k8s chart name every sql base after the alias
  // that opens it (DATABASE_URL_<ALIAS>). Read it after PG_URL and before the
  // plain DATABASE_URL, so a single-store service addresses its own base.
  const aliasEnv = sqlAlias ? 'DATABASE_URL_' + sqlAlias.toUpperCase().replace(/[^A-Z0-9]/g, '_') : '';
  const aliasProbe = aliasEnv ? '\tif raw == "" {\n\t\traw = os.Getenv("' + aliasEnv + '")\n\t}\n' : '';
  const tableRows = Object.keys(tables)
    .sort()
    .map((type) => '\t' + JSON.stringify(type) + ': ' + JSON.stringify(tables[type]) + ',')
    .join('\n');
  const rows = migrations
    .map((migration) => '\t{Version: ' + JSON.stringify(migration.version) + ', Name: ' + JSON.stringify(migration.name) + ', Checksum: ' + JSON.stringify(migration.checksum) + ', Up: ' + JSON.stringify(migration.up) + '},')
    .join('\n');
  return `// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// Package arcodio: the postgres half. io.StoreGet/StoreSet/StoreDel/StoreHas/
// StoreScan speak the dialect of the Node runtime over arcod_kv; PG.Query is
// the raw escape hatch a body uses for a statement the facade does not cover.
package arcodio

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// PGError is a SQLSTATE answer. The code carries the meaning: 23505 is a
// unique violation (the kit's Conflict), P0002/02000 a missing row (NotFound).
type PGError struct {
	Code     string
	Message  string
	Severity string
}

func (e *PGError) Error() string { return "postgres " + e.Code + ": " + e.Message }

// Conflict says whether the server refused a duplicate write (SQLSTATE 23505).
func (e *PGError) Conflict() bool { return e.Code == "23505" }

// NotFound says whether a statement matched no row (P0002, or 02000 no data).
func (e *PGError) NotFound() bool { return e.Code == "P0002" || e.Code == "02000" }

// PGResult is the answer of one simple query: column names, text cells (empty
// for NULL) and the command tag count (INSERT 0 3 -> 3).
type PGResult struct {
	Fields   []string
	// Types is the type OID of each column, in Fields order: the record verbs
	// turn a text cell back into the value the column declares (bool, int,
	// float), so a Go body reads the type a Node body reads.
	Types    []uint32
	Rows     [][]string
	// Nulls marks the NULL cells of each row, which a text cell cannot say.
	Nulls    [][]bool
	Affected int
}

// StoreItem is one alive arcod_kv row a scan returns.
type StoreItem struct {
	Key   string
	Value string
}

type pgOptions struct {
	user     string
	password string
	host     string
	port     string
	database string
}

// pgParseURL reads the same postgres:// URL the compose provider writes. A
// malformed URL is a wiring error and is named as such, not left to the dialer.
func pgParseURL(raw string) (pgOptions, error) {
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") {
		return pgOptions{}, errors.New("postgres: cannot parse DATABASE_URL")
	}
	options := pgOptions{user: "arcod", host: "localhost", port: "5432", database: "arcod"}
	if parsed.User != nil {
		options.user = parsed.User.Username()
		options.password, _ = parsed.User.Password()
	}
	if host := parsed.Hostname(); host != "" {
		options.host = host
	}
	if port := parsed.Port(); port != "" {
		options.port = port
	}
	if database := strings.TrimPrefix(parsed.Path, "/"); database != "" {
		options.database = database
	}
	return options, nil
}

// PG is the store client of one service; the mutex keeps one statement in
// flight per client, exactly as the Node runtimes queue statements.
type PG struct {
	mu      sync.Mutex
	options pgOptions
}

// NewPG points a client at a postgres:// URL; the socket opens on the query.
func NewPG(raw string) (*PG, error) {
	options, err := pgParseURL(raw)
	if err != nil {
		return nil, err
	}
	return &PG{options: options}, nil
}

// PGConnect builds the client from the environment the compose provider
// writes: PG_URL first, the alias URL (DATABASE_URL_<ALIAS>), the plain
// DATABASE_URL as the fallback.
func PGConnect() (*PG, error) {
	raw := os.Getenv("PG_URL")
${aliasProbe}	if raw == "" {
		raw = os.Getenv("DATABASE_URL")
	}
	if raw == "" {
		return nil, errors.New("arcodio: DATABASE_URL is not set: a sql service names its base")
	}
	return NewPG(raw)
}

// dial opens one socket and completes the startup handshake.
func (pg *PG) dial() (net.Conn, *bufio.Reader, *bufio.Writer, error) {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(pg.options.host, pg.options.port), 5*time.Second)
	if err != nil {
		return nil, nil, nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(conn)
	w := bufio.NewWriter(conn)
	if err := pg.startup(conn, r, w); err != nil {
		conn.Close()
		return nil, nil, nil, err
	}
	return conn, r, w, nil
}

// pgRun sends one simple-query statement on an open connection and reads its
// rows. A SQLSTATE error is returned as *PGError; the connection stays open
// for the next statement (a transaction reuses it across BEGIN..COMMIT).
func pgRun(w *bufio.Writer, r *bufio.Reader, sql string) (*PGResult, error) {
	if err := pgSend(w, 'Q', append([]byte(sql), 0)); err != nil {
		return nil, err
	}
	result := &PGResult{}
	var failure error
	for {
		kind, payload, err := pgReadMessage(r)
		if err != nil {
			return nil, err
		}
		switch kind {
		case 'T':
			result.Fields = pgFields(payload)
			result.Types = pgFieldTypes(payload)
		case 'D':
			cells, nulls, err := pgRow(payload)
			if err != nil {
				return nil, err
			}
			result.Rows = append(result.Rows, cells)
			result.Nulls = append(result.Nulls, nulls)
		case 'C':
			result.Affected = pgTagCount(payload)
		case 'E':
			if failure == nil {
				failure = pgError(payload)
			}
		case 'Z':
			if failure != nil {
				return nil, failure
			}
			return result, nil
		}
	}
}

// Query runs one simple-query statement and answers its rows; the socket is
// opened and closed for the statement.
func (pg *PG) Query(sql string) (*PGResult, error) {
	pg.mu.Lock()
	defer pg.mu.Unlock()
	conn, r, w, err := pg.dial()
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	return pgRun(w, r, sql)
}

// pgTx pins one connection for the statements of a transactional body. The
// socket is opened at BEGIN and closed at COMMIT/ROLLBACK, so every store
// call inside the body lands in the same transaction (B392).
type pgTx struct {
	pg   *PG
	conn net.Conn
	r    *bufio.Reader
	w    *bufio.Writer
	done bool
}

func (tx *pgTx) query(sql string) (*PGResult, error) {
	if tx == nil || tx.done {
		return nil, errors.New("arcodio: transaction is closed")
	}
	_ = tx.conn.SetDeadline(time.Now().Add(5 * time.Second))
	return pgRun(tx.w, tx.r, sql)
}

// BeginTx opens a transaction on its own connection and returns a copy of the
// facade whose store verbs use it. The original facade is untouched, so two
// concurrent requests never share a transaction.
func BeginTx(io *IO) (*IO, error) {
	client, err := pgFor()
	if err != nil {
		return nil, err
	}
	client.mu.Lock()
	conn, r, w, err := client.dial()
	client.mu.Unlock()
	if err != nil {
		return nil, err
	}
	tx := &pgTx{pg: client, conn: conn, r: r, w: w}
	if _, err := tx.query("BEGIN"); err != nil {
		tx.done = true
		conn.Close()
		return nil, err
	}
	copied := IO{}
	if io != nil {
		copied = *io
	}
	copied.tx = tx
	return &copied, nil
}

// CommitTx commits the transaction pinned on io and closes its socket. A
// failed COMMIT is returned after the socket is closed; the caller answers 500.
func CommitTx(io *IO) error {
	if io == nil {
		return nil
	}
	tx, ok := io.tx.(*pgTx)
	if !ok || tx == nil {
		return nil
	}
	if tx.done {
		return errors.New("arcodio: transaction is closed")
	}
	_, err := tx.query("COMMIT")
	tx.done = true
	tx.conn.Close()
	return err
}

// RollbackTx aborts the transaction pinned on io; a failed ROLLBACK is not
// reported, because the body error is the answer the caller needs.
func RollbackTx(io *IO) {
	if io == nil {
		return
	}
	tx, ok := io.tx.(*pgTx)
	if !ok || tx == nil {
		return
	}
	if !tx.done {
		_, _ = tx.query("ROLLBACK")
		tx.done = true
	}
	tx.conn.Close()
}

// pgQuery routes one store statement through the pinned transaction when io
// carries one, else dials the one-statement connection.
func (s *IO) pgQuery(sql string) (*PGResult, error) {
	if s != nil {
		if tx, ok := s.tx.(*pgTx); ok && tx != nil {
			return tx.query(sql)
		}
	}
	client, err := pgFor()
	if err != nil {
		return nil, err
	}
	return client.Query(sql)
}

func (pg *PG) startup(conn net.Conn, r *bufio.Reader, w *bufio.Writer) error {
	var body bytes.Buffer
	var number [4]byte
	binary.BigEndian.PutUint32(number[:], 196608)
	body.Write(number[:])
	for _, pair := range [][2]string{
		{"user", pg.options.user},
		{"database", pg.options.database},
		{"client_encoding", "UTF8"},
	} {
		body.WriteString(pair[0])
		body.WriteByte(0)
		body.WriteString(pair[1])
		body.WriteByte(0)
	}
	body.WriteByte(0)
	var frame bytes.Buffer
	binary.BigEndian.PutUint32(number[:], uint32(body.Len()+4))
	frame.Write(number[:])
	frame.Write(body.Bytes())
	if _, err := w.Write(frame.Bytes()); err != nil {
		return err
	}
	if err := w.Flush(); err != nil {
		return err
	}
	raw := make([]byte, 18)
	if _, err := rand.Read(raw); err != nil {
		return err
	}
	nonce := base64.StdEncoding.EncodeToString(raw)
	clientFirstBare := "n=,r=" + nonce
	serverSignature := ""
	for {
		kind, payload, err := pgReadMessage(r)
		if err != nil {
			return err
		}
		switch kind {
		case 'R':
			if len(payload) < 4 {
				return errors.New("postgres: short authentication message")
			}
			code := int32(binary.BigEndian.Uint32(payload[:4]))
			switch code {
			case 0:
				// AuthenticationOk: nothing to send.
			case 3:
				if err := pgSend(w, 'p', append([]byte(pg.options.password), 0)); err != nil {
					return err
				}
			case 5:
				if len(payload) < 8 {
					return errors.New("postgres: short md5 challenge")
				}
				inner := md5.Sum([]byte(pg.options.password + pg.options.user))
				outer := md5.Sum(append([]byte(hex.EncodeToString(inner[:])), payload[4:8]...))
				if err := pgSend(w, 'p', append([]byte("md5"+hex.EncodeToString(outer[:])), 0)); err != nil {
					return err
				}
			case 10:
				offered := strings.Split(string(payload[4:]), "\\x00")
				found := false
				for _, name := range offered {
					if name == "SCRAM-SHA-256" {
						found = true
					}
				}
				if !found {
					return fmt.Errorf("postgres: server offers no SCRAM-SHA-256 (%s)", strings.Join(offered, ", "))
				}
				first := "n,," + clientFirstBare
				message := []byte("SCRAM-SHA-256")
				message = append(message, 0)
				binary.BigEndian.PutUint32(number[:], uint32(len(first)))
				message = append(message, number[:]...)
				message = append(message, first...)
				if err := pgSend(w, 'p', message); err != nil {
					return err
				}
			case 11:
				serverFirst := string(payload[4:])
				attrs := pgAttrs(serverFirst)
				if !strings.HasPrefix(attrs["r"], nonce) {
					return errors.New("postgres: SCRAM nonce mismatch")
				}
				clientFinal, signature, err := pgScramFinal(pg.options.password, serverFirst, clientFirstBare)
				if err != nil {
					return err
				}
				serverSignature = signature
				if err := pgSend(w, 'p', []byte(clientFinal)); err != nil {
					return err
				}
			case 12:
				attrs := pgAttrs(string(payload[4:]))
				if !hmac.Equal([]byte(attrs["v"]), []byte(serverSignature)) {
					return errors.New("postgres: SCRAM server signature mismatch")
				}
			default:
				return fmt.Errorf("postgres: unsupported auth method %d", code)
			}
		case 'E':
			return pgError(payload)
		case 'Z':
			return nil
		}
	}
}

func pgSend(w *bufio.Writer, kind byte, payload []byte) error {
	head := make([]byte, 5)
	head[0] = kind
	binary.BigEndian.PutUint32(head[1:], uint32(len(payload)+4))
	if _, err := w.Write(head); err != nil {
		return err
	}
	if _, err := w.Write(payload); err != nil {
		return err
	}
	return w.Flush()
}

func pgReadMessage(r *bufio.Reader) (byte, []byte, error) {
	head := make([]byte, 5)
	if _, err := io.ReadFull(r, head); err != nil {
		return 0, nil, err
	}
	length := int(binary.BigEndian.Uint32(head[1:]))
	if length < 4 {
		return 0, nil, errors.New("postgres: bad message length")
	}
	payload := make([]byte, length-4)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	return head[0], payload, nil
}

func pgError(payload []byte) *PGError {
	fields := map[byte]string{}
	for at := 0; at < len(payload) && payload[at] != 0; {
		key := payload[at]
		at++
		end := bytes.IndexByte(payload[at:], 0)
		if end < 0 {
			end = len(payload) - at
		}
		fields[key] = string(payload[at : at+end])
		at += end + 1
	}
	code := fields['C']
	if code == "" {
		code = "XX000"
	}
	message := fields['M']
	if message == "" {
		message = "server error"
	}
	severity := fields['S']
	if severity == "" {
		severity = "ERROR"
	}
	return &PGError{Code: code, Message: message, Severity: severity}
}

func pgFields(payload []byte) []string {
	if len(payload) < 2 {
		return nil
	}
	count := int(binary.BigEndian.Uint16(payload[:2]))
	fields := make([]string, 0, count)
	at := 2
	for i := 0; i < count; i++ {
		end := bytes.IndexByte(payload[at:], 0)
		if end < 0 {
			break
		}
		fields = append(fields, string(payload[at:at+end]))
		// name c-string, table oid, column, type oid, size, modifier, format.
		at += end + 1 + 4 + 2 + 4 + 2 + 4 + 2
	}
	return fields
}

func pgRow(payload []byte) ([]string, []bool, error) {
	if len(payload) < 2 {
		return nil, nil, errors.New("postgres: short data row")
	}
	count := int(binary.BigEndian.Uint16(payload[:2]))
	row := make([]string, 0, count)
	nulls := make([]bool, 0, count)
	at := 2
	for i := 0; i < count; i++ {
		if at+4 > len(payload) {
			return nil, nil, errors.New("postgres: short data row")
		}
		length := int(int32(binary.BigEndian.Uint32(payload[at : at+4])))
		at += 4
		if length < 0 {
			row = append(row, "")
			nulls = append(nulls, true)
			continue
		}
		if at+length > len(payload) {
			return nil, nil, errors.New("postgres: short data row")
		}
		row = append(row, string(payload[at:at+length]))
		nulls = append(nulls, false)
		at += length
	}
	return row, nulls, nil
}

// pgFieldTypes reads the type OID of each RowDescription column. The record
// verbs use it to hand a body the same value kinds a Node body sees: a bool
// column answers a bool, not the text "t".
func pgFieldTypes(payload []byte) []uint32 {
	if len(payload) < 2 {
		return nil
	}
	count := int(binary.BigEndian.Uint16(payload[:2]))
	types := make([]uint32, 0, count)
	at := 2
	for i := 0; i < count; i++ {
		end := bytes.IndexByte(payload[at:], 0)
		if end < 0 {
			break
		}
		// name c-string, table oid, column number, then the type oid.
		at += end + 1 + 4 + 2
		if at+4 > len(payload) {
			break
		}
		types = append(types, binary.BigEndian.Uint32(payload[at:at+4]))
		at += 4 + 2 + 4 + 2
	}
	return types
}

// pgTagCount reads the row count of a command tag: INSERT 0 3, UPDATE 2,
// DELETE 1; a tag without one (BEGIN) counts zero.
func pgTagCount(payload []byte) int {
	text := strings.TrimSpace(strings.ReplaceAll(string(payload), "\\x00", ""))
	parts := strings.Fields(text)
	if len(parts) == 0 {
		return 0
	}
	count, err := strconv.Atoi(parts[len(parts)-1])
	if err != nil {
		return 0
	}
	return count
}

func pgAttrs(list string) map[string]string {
	out := map[string]string{}
	for _, part := range strings.Split(list, ",") {
		if at := strings.Index(part, "="); at > 0 {
			out[part[:at]] = part[at+1:]
		}
	}
	return out
}

// pbkdf2SHA256 is RFC 8018 PBKDF2 with HMAC-SHA-256. The stdlib has no
// pbkdf2, and importing golang.org/x/crypto would break the no-modules rule.
func pbkdf2SHA256(password, salt []byte, iterations, length int) []byte {
	hashLen := sha256.Size
	blocks := (length + hashLen - 1) / hashLen
	out := make([]byte, 0, blocks*hashLen)
	for block := 1; block <= blocks; block++ {
		mac := hmac.New(sha256.New, password)
		mac.Write(salt)
		var index [4]byte
		binary.BigEndian.PutUint32(index[:], uint32(block))
		mac.Write(index[:])
		u := mac.Sum(nil)
		t := append([]byte(nil), u...)
		for i := 1; i < iterations; i++ {
			mac.Reset()
			mac.Write(u)
			u = mac.Sum(nil)
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:length]
}

func pgHMAC(key []byte, text string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(text))
	return mac.Sum(nil)
}

// pgScramFinal is the RFC 5802/7677 client-final for SCRAM-SHA-256, the same
// computation as pgScramFinal in src/emit/pg-store.ts: the published vector in
// the test is the oracle, so both clients answer a server alike.
func pgScramFinal(password, serverFirst, clientFirstBare string) (string, string, error) {
	attrs := pgAttrs(serverFirst)
	if attrs["r"] == "" || attrs["s"] == "" || attrs["i"] == "" {
		return "", "", errors.New("postgres: malformed SCRAM server-first message")
	}
	salt, err := base64.StdEncoding.DecodeString(attrs["s"])
	if err != nil {
		return "", "", err
	}
	iterations, err := strconv.Atoi(attrs["i"])
	if err != nil || iterations <= 0 {
		return "", "", errors.New("postgres: malformed SCRAM iteration count")
	}
	salted := pbkdf2SHA256([]byte(password), salt, iterations, sha256.Size)
	clientKey := pgHMAC(salted, "Client Key")
	stored := sha256.Sum256(clientKey)
	withoutProof := "c=biws,r=" + attrs["r"]
	authMessage := clientFirstBare + "," + serverFirst + "," + withoutProof
	signature := pgHMAC(stored[:], authMessage)
	proof := make([]byte, len(clientKey))
	for i := range proof {
		proof[i] = clientKey[i] ^ signature[i]
	}
	serverSignature := pgHMAC(pgHMAC(salted, "Server Key"), authMessage)
	return withoutProof + ",p=" + base64.StdEncoding.EncodeToString(proof),
		base64.StdEncoding.EncodeToString(serverSignature), nil
}

// pgQuote renders a text literal; every value travels quoted, never spliced
// from a request body.
func pgQuote(text string) string {
	return "'" + strings.ReplaceAll(text, "'", "''") + "'"
}

// pgBytes renders a bytea literal: the Node stores the body value as bytes, so
// a Go writer and a Node reader see the same cell.
func pgBytes(value string) string {
	return "decode('" + hex.EncodeToString([]byte(value)) + "', 'hex')"
}

// pgTextOf reads a BYTEA text cell (backslash-x hex) back into a string.
func pgTextOf(cell string) string {
	if strings.HasPrefix(cell, "\\\\x") {
		if raw, err := hex.DecodeString(cell[2:]); err == nil {
			return string(raw)
		}
	}
	return cell
}

var (
	pgOnce   sync.Once
	pgClient *PG
	pgErr    error
)

// pgFor is the one client of this process; the environment is read on the
// first store call, not at boot, so the service starts before the database.
func pgFor() (*PG, error) {
	pgOnce.Do(func() {
		pgClient, pgErr = PGConnect()
	})
	return pgClient, pgErr
}

func pgNow(ttl time.Duration) int64 {
	// B124: no ttl keeps the row; MAX_SAFE_INTEGER is the no-expiry stamp a
	// unique claim writes, so every expires_at > now filter reads it alive.
	if ttl > 0 {
		return time.Now().UnixMilli() + ttl.Milliseconds()
	}
	return 9007199254740991
}

// StoreSet writes a kv row. The value is the body's payload string; a ttl of
// zero means no expiry.
func (s *IO) StoreSet(key, value string, ttl time.Duration) error {
	sql := "INSERT INTO arcod_kv (k, v, expires_at) VALUES (" + pgQuote(key) + ", " + pgBytes(value) + ", " +
		strconv.FormatInt(pgNow(ttl), 10) + ") ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at"
	_, err := s.pgQuery(sql)
	return err
}

// StoreGet reads a kv row; found is false for a missing or expired key.
func (s *IO) StoreGet(key string) (string, bool, error) {
	result, err := s.pgQuery("SELECT v FROM arcod_kv WHERE k = " + pgQuote(key) +
		" AND expires_at > " + strconv.FormatInt(time.Now().UnixMilli(), 10) + " LIMIT 1")
	if err != nil {
		return "", false, err
	}
	if len(result.Rows) == 0 {
		return "", false, nil
	}
	return pgTextOf(result.Rows[0][0]), true, nil
}

// StoreDel drops a kv row; removed is false when there was nothing to drop.
func (s *IO) StoreDel(key string) (bool, error) {
	result, err := s.pgQuery("DELETE FROM arcod_kv WHERE k = " + pgQuote(key))
	if err != nil {
		return false, err
	}
	return result.Affected > 0, nil
}

// StoreHas answers whether the key is still alive.
func (s *IO) StoreHas(key string) (bool, error) {
	result, err := s.pgQuery("SELECT k FROM arcod_kv WHERE k = " + pgQuote(key) +
		" AND expires_at > " + strconv.FormatInt(time.Now().UnixMilli(), 10) + " LIMIT 1")
	if err != nil {
		return false, err
	}
	return len(result.Rows) > 0, nil
}

// StoreScan lists the alive rows, filtered by prefix when one is named. The
// shape matches the Node scan: {key, value}.
func (s *IO) StoreScan(prefix string) ([]StoreItem, error) {
	result, err := s.pgQuery("SELECT k, v FROM arcod_kv WHERE expires_at > " +
		strconv.FormatInt(time.Now().UnixMilli(), 10))
	if err != nil {
		return nil, err
	}
	items := make([]StoreItem, 0, len(result.Rows))
	for _, row := range result.Rows {
		key := pgTextOf(row[0])
		if prefix != "" && !strings.HasPrefix(key, prefix) {
			continue
		}
		items = append(items, StoreItem{Key: key, Value: pgTextOf(row[1])})
	}
	return items, nil
}

// OutboxRow is one event waiting for the relay: the row id (which the relay
// hands the broker as the envelope message id), the topic and the JSON payload.
type OutboxRow struct {
	ID      string
	Topic   string
	Payload string
}

// OutboxAppend writes an event row in the open transaction, the same
// arcod_outbox table the Node and Python runtimes relay. dueAt is the
// millisecond moment the event becomes due; zero means now. The DDL predates
// delayed publishes, so the due moment is stored in created_at (which the
// pending query compares against now), not in a separate column.
func (s *IO) OutboxAppend(id, topic, payload string, dueAt int64) error {
	created := dueAt
	if created <= 0 {
		created = time.Now().UnixMilli()
	}
	_, err := s.pgQuery("INSERT INTO arcod_outbox (id, topic, payload, created_at) VALUES (" +
		pgQuote(id) + ", " + pgQuote(topic) + ", " + pgQuote(payload) + ", " + strconv.FormatInt(created, 10) + ")")
	return err
}

// OutboxPending lists the due rows no relay has sent yet, oldest first.
func (s *IO) OutboxPending(limit int) ([]OutboxRow, error) {
	if limit <= 0 {
		limit = 100
	}
	result, err := s.pgQuery("SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= " +
		strconv.FormatInt(time.Now().UnixMilli(), 10) + " ORDER BY created_at LIMIT " + strconv.Itoa(limit))
	if err != nil {
		return nil, err
	}
	rows := make([]OutboxRow, 0, len(result.Rows))
	for _, row := range result.Rows {
		if len(row) < 3 {
			continue
		}
		rows = append(rows, OutboxRow{ID: row[0], Topic: row[1], Payload: row[2]})
	}
	return rows, nil
}

// OutboxMark stamps published_at so the next sweep skips the row.
func (s *IO) OutboxMark(id string) error {
	_, err := s.pgQuery("UPDATE arcod_outbox SET published_at = " + strconv.FormatInt(time.Now().UnixMilli(), 10) +
		" WHERE id = " + pgQuote(id))
	return err
}

// StoreRecord is one row of a declared table: column name to value. A nil
// value is SQL NULL; every other value travels as a quoted literal and
// postgres casts it to the type the table declares, so a Go writer and a Node
// writer store the same rows in the same columns.
type StoreRecord map[string]any

// pgIdent quotes a table or column name the way postgres does.
func pgIdent(name string) string {
	return "\\\"" + strings.ReplaceAll(name, "\\\"", "\\\"\\\"") + "\\\""
}

// storeTables is the model's record type to the table its migration creates:
// Document names document. A verb given the type name writes the real table
// instead of quoting a camel-case identifier postgres never made (B282).
var storeTables = map[string]string{
${tableRows}
}

// pgTable resolves a store verb's argument. The type name from the spec wins;
// the table name itself is accepted, so a hand-written call keeps working; an
// unknown name fails with the list before a query, not as 42P01. A model with
// no declared records keeps the raw name: it has nothing to resolve.
func pgTable(name string) (string, error) {
	if table, ok := storeTables[name]; ok {
		return table, nil
	}
	for _, table := range storeTables {
		if table == name {
			return name, nil
		}
	}
	if len(storeTables) == 0 {
		return name, nil
	}
	known := make([]string, 0, len(storeTables))
	for _, table := range storeTables {
		known = append(known, table)
	}
	sort.Strings(known)
	return "", fmt.Errorf("arcodio: store: unknown table %q; the model declares %s", name, strings.Join(known, ", "))
}

// pgLiteral renders one record value for a simple-query statement. The column
// type does the cast: '2026-11-12T00:00:00Z' lands in a timestamptz column,
// '3' in an int one. Nothing is ever spliced from a body as bare text.
func pgLiteral(value any) string {
	switch typed := value.(type) {
	case nil:
		return "NULL"
	case bool:
		if typed {
			return "TRUE"
		}
		return "FALSE"
	case []byte:
		return pgBytes(string(typed))
	case string:
		return pgQuote(typed)
	case int:
		return strconv.FormatInt(int64(typed), 10)
	case int32:
		return strconv.FormatInt(int64(typed), 10)
	case int64:
		return strconv.FormatInt(typed, 10)
	case float32:
		return strconv.FormatFloat(float64(typed), 'g', -1, 32)
	case float64:
		return strconv.FormatFloat(typed, 'g', -1, 64)
	case time.Time:
		return pgQuote(typed.UTC().Format(time.RFC3339Nano))
	}
	return pgQuote(fmt.Sprint(value))
}

func pgRecordNames(record StoreRecord) []string {
	names := make([]string, 0, len(record))
	for name := range record {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// pgCellValue turns one text cell back into the value its column declares:
// bool (OID 16), int8/int4 (20/21/23), float (700/701), everything else text.
func pgCellValue(oid uint32, cell string) any {
	switch oid {
	case 16:
		return cell == "t" || cell == "true"
	case 20, 21, 23, 26:
		value, err := strconv.ParseInt(cell, 10, 64)
		if err != nil {
			return cell
		}
		return value
	case 700, 701, 1700:
		value, err := strconv.ParseFloat(cell, 64)
		if err != nil {
			return cell
		}
		return value
	}
	return cell
}

// pgRecordOf turns the first row of a result into a record by its column
// names. A NULL cell answers nil, a bool cell answers a bool.
func pgRecordOf(result *PGResult) StoreRecord {
	if result == nil || len(result.Rows) == 0 {
		return nil
	}
	row := result.Rows[0]
	record := make(StoreRecord, len(result.Fields))
	for index, name := range result.Fields {
		if index >= len(row) {
			break
		}
		if len(result.Nulls) > 0 && index < len(result.Nulls[0]) && result.Nulls[0][index] {
			record[name] = nil
			continue
		}
		oid := uint32(0)
		if index < len(result.Types) {
			oid = result.Types[index]
		}
		record[name] = pgCellValue(oid, row[index])
	}
	return record
}

// StoreInsert writes one row of a declared table. A unique violation comes
// back as *PGError with Conflict() true; the body maps it to its declared
// error, exactly as the Node runtime turns 23505 into Conflict.
func (s *IO) StoreInsert(table string, record StoreRecord) (StoreRecord, error) {
	target, err := pgTable(table)
	if err != nil {
		return nil, err
	}
	names := pgRecordNames(record)
	if len(names) == 0 {
		_, err := s.pgQuery("INSERT INTO " + pgIdent(target) + " DEFAULT VALUES")
		return StoreRecord{}, err
	}
	columns := make([]string, 0, len(names))
	values := make([]string, 0, len(names))
	for _, name := range names {
		columns = append(columns, pgIdent(name))
		values = append(values, pgLiteral(record[name]))
	}
	if _, err := s.pgQuery("INSERT INTO " + pgIdent(target) + " (" + strings.Join(columns, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"); err != nil {
		return nil, err
	}
	return record, nil
}

// StoreFetch reads one row by id; found is false when the row is missing.
func (s *IO) StoreFetch(table, id string) (StoreRecord, bool, error) {
	target, err := pgTable(table)
	if err != nil {
		return nil, false, err
	}
	result, err := s.pgQuery("SELECT * FROM " + pgIdent(target) + " WHERE " + pgIdent("id") + " = " + pgQuote(id) + " LIMIT 1")
	if err != nil {
		return nil, false, err
	}
	if len(result.Rows) == 0 {
		return nil, false, nil
	}
	return pgRecordOf(result), true, nil
}

// StoreUpdate merges patch into the current row and writes every column, the
// same read-merge-write the Node store makes; a missing row is *PGError with
// NotFound() true, so the body can answer its declared NotFound.
func (s *IO) StoreUpdate(table, id string, patch StoreRecord) (StoreRecord, error) {
	target, err := pgTable(table)
	if err != nil {
		return nil, err
	}
	current, found, err := s.StoreFetch(target, id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, &PGError{Code: "P0002", Message: "no row " + id + " in " + target, Severity: "ERROR"}
	}
	next := make(StoreRecord, len(current))
	for name, value := range current {
		next[name] = value
	}
	for name, value := range patch {
		next[name] = value
	}
	names := pgRecordNames(next)
	sets := make([]string, 0, len(names))
	for _, name := range names {
		sets = append(sets, pgIdent(name)+" = "+pgLiteral(next[name]))
	}
	if _, err := s.pgQuery("UPDATE " + pgIdent(target) + " SET " + strings.Join(sets, ", ") + " WHERE " + pgIdent("id") + " = " + pgQuote(id)); err != nil {
		return nil, err
	}
	return next, nil
}

// StoreRemove deletes one row; removed is false when there was nothing to
// delete, the same answer the Node remove gives.
func (s *IO) StoreRemove(table, id string) (bool, error) {
	target, err := pgTable(table)
	if err != nil {
		return false, err
	}
	result, err := s.pgQuery("DELETE FROM " + pgIdent(target) + " WHERE " + pgIdent("id") + " = " + pgQuote(id))
	if err != nil {
		return false, err
	}
	return result.Affected > 0, nil
}

// Migration is one generated changelog entry: the build writes the same rows
// to changelog.json beside this kit.
type Migration struct {
	Version  string
	Name     string
	Checksum string
	Up       string
}

// kitService is the name the ledger rows carry. B279: one database serves
// several services, and every plan is numbered from 0001, so a ledger row
// without the service would read another plan's 0001 as its own.
var kitService = ${JSON.stringify(service)}

// B390: migrations: manual — the operator owns DDL, so a replica starting
// during a rolling update never alters the schema old replicas still serve.
var kitMigrateOnBoot = ${migrateOnBoot ? 'true' : 'false'}

var migrations = []Migration{
${rows}
}

// migrationUpgraded names the two harmless failures of the ledger upgrade: a
// column that is already there (42701) and a primary key that is already the
// one the kit wants (42P16). Either way the table has the shape it needs.
func migrationUpgraded(err error) bool {
	text := err.Error()
	return strings.Contains(text, "already exists") || strings.Contains(text, "multiple primary keys") ||
		strings.Contains(text, "42701") || strings.Contains(text, "42P16")
}

// Migrate applies the changelog through the same connection the bodies use;
// the generated main calls it once at startup and exits with the reason when
// it fails.
func (s *IO) Migrate() error {
	if !kitMigrateOnBoot {
		return nil
	}
	flag := strings.ToLower(strings.TrimSpace(os.Getenv("ARCod_MIGRATE")))
	if flag == "" {
		flag = strings.ToLower(strings.TrimSpace(os.Getenv("ARCOD_MIGRATE")))
	}
	switch flag {
	case "0", "false", "off", "manual":
		return nil
	}
	return s.MigrateForce()
}

// migrationMode reports only-forward when an edited applied migration should
// warn instead of refusing to boot (B390).
func migrationMode() string {
	flag := strings.ToLower(strings.TrimSpace(os.Getenv("ARCod_MIGRATE")))
	if flag == "" {
		flag = strings.ToLower(strings.TrimSpace(os.Getenv("ARCOD_MIGRATE")))
	}
	if flag == "only-forward" {
		return "only-forward"
	}
	return "strict"
}

// MigrateForce applies the changelog unconditionally: the pre-deploy Job runs
// the image with a migrate argument even when replicas skip DDL on boot.
func (s *IO) MigrateForce() error {
	client, err := pgFor()
	if err != nil {
		return err
	}
	return client.ApplyMigrations()
}

// ApplyMigrations applies the generated changelog deterministically. A version
// already recorded for this service is skipped; a checksum that changed stops
// the service with the version, its name and the service, so the reason is in
// the log instead of "the service did not start". A session advisory lock
// serializes two services that boot against one database.
func (pg *PG) ApplyMigrations() error {
	if len(migrations) == 0 {
		return nil
	}
	service := kitService
	if _, err := pg.Query("SELECT pg_advisory_lock(hashtext('arcod:' || current_database()))"); err != nil {
		return err
	}
	defer func() { _, _ = pg.Query("SELECT pg_advisory_unlock(hashtext('arcod:' || current_database()))") }()
	// B279: one ledger, one database, a changelog per service.
	if _, err := pg.Query("CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL, PRIMARY KEY (service, version))"); err != nil {
		return err
	}
	for _, statement := range []string{
		"ALTER TABLE arcod_migrations ADD COLUMN IF NOT EXISTS service VARCHAR(64) NOT NULL DEFAULT ''",
		"ALTER TABLE arcod_migrations DROP CONSTRAINT IF EXISTS arcod_migrations_pkey",
		"ALTER TABLE arcod_migrations ADD PRIMARY KEY (service, version)",
	} {
		if _, err := pg.Query(statement); err != nil && !migrationUpgraded(err) {
			return err
		}
	}
	for _, migration := range migrations {
		rows, err := pg.Query("SELECT service, checksum FROM arcod_migrations WHERE version = " + pgQuote(migration.Version))
		if err != nil {
			return err
		}
		mine, adopted := false, false
		for _, row := range rows.Rows {
			if len(row) < 2 {
				continue
			}
			if row[0] == service {
				if row[1] != migration.Checksum {
					report := fmt.Sprintf("migration %s (%s) was edited after it was applied on service %s: checksum mismatch (applied %s, current %s)", migration.Version, migration.Name, service, row[1], migration.Checksum)
					if migrationMode() == "only-forward" {
						fmt.Fprintln(os.Stderr, "arcod migrate (only-forward): "+report+"; keeping the applied schema and moving forward")
						mine = true
						continue
					}
					return fmt.Errorf("%s; add an expand/contract migration instead of editing an applied file", report)
				}
				mine = true
				continue
			}
			if row[0] == "" {
				// An older table has rows with no owner; the first service whose
				// checksum matches adopts them instead of failing.
				if row[1] != migration.Checksum {
					return fmt.Errorf("migration %s (%s) collides with another service on this database: checksum mismatch", migration.Version, migration.Name)
				}
				adopted = true
			}
		}
		if mine {
			continue
		}
		if adopted {
			if _, err := pg.Query("UPDATE arcod_migrations SET service = " + pgQuote(service) + " WHERE service = '' AND version = " + pgQuote(migration.Version)); err != nil {
				return err
			}
			continue
		}
		if _, err := pg.Query(migration.Up); err != nil {
			return fmt.Errorf("migration %s (%s) failed on service %s: %w", migration.Version, migration.Name, service, err)
		}
		if _, err := pg.Query("INSERT INTO arcod_migrations (service, version, checksum, applied_at) VALUES (" + pgQuote(service) + ", " + pgQuote(migration.Version) + ", " + pgQuote(migration.Checksum) + ", " + strconv.FormatInt(time.Now().UnixMilli(), 10) + ")"); err != nil {
			return err
		}
	}
	return nil
}
`;
}
