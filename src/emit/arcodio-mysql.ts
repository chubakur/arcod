// The MySQL store of a Go service (B392). The kit carries no modules — a Go
// build in CI runs without network — so this is the twin of the Node
// sql-store MySQL wire client: handshake v10, mysql_native_password and
// caching_sha2_password (fast auth and RSA full auth), COM_QUERY text
// protocol and the same arcod_kv rows the Node and Python runtimes write.
// One connection per query plus a pinned socket for a transaction, like pg.go.
export interface MysqlMigration {
  version: string;
  name: string;
  checksum: string;
  up: string;
}

export function arcodioMysqlSource(migrations: MysqlMigration[] = [], service = '', tables: Record<string, string> = {}, migrateOnBoot = true, sqlAlias = ''): string {
  // B100.2a: compose and the k8s chart name every sql base after the alias
  // that opens it (DATABASE_URL_<ALIAS>). Read it after MYSQL_URL and before
  // the plain DATABASE_URL, so a single-store service addresses its own base.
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
// Package arcodio: the mysql half. io.StoreGet/StoreSet/StoreDel/StoreHas/
// StoreScan speak the dialect of the Node runtime over arcod_kv; MySQL.Query
// is the raw escape hatch a body uses for a statement the facade does not cover.
package arcodio

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MySQLError is a server error packet. 1062 is a duplicate key (Conflict);
// 1329 (No data) is the kit's own missing-row answer for StoreUpdate.
type MySQLError struct {
	Code    uint16
	Message string
}

func (e *MySQLError) Error() string { return "mysql " + strconv.Itoa(int(e.Code)) + ": " + e.Message }

// Conflict says whether the server refused a duplicate write (ER_DUP_ENTRY).
func (e *MySQLError) Conflict() bool { return e.Code == 1062 }

// NotFound says whether the row a verb asked for is missing.
func (e *MySQLError) NotFound() bool { return e.Code == 1329 }

// MySQLField is one result column: its name and its MySQL type byte.
type MySQLField struct {
	Name string
	Type byte
}

// MySQLCell is one text-protocol cell; Null marks the 0xfb NULL cell.
type MySQLCell struct {
	Null bool
	Text string
}

// MySQLResult is the answer of one COM_QUERY statement.
type MySQLResult struct {
	Fields   []MySQLField
	Rows     [][]MySQLCell
	Affected int
}

// StoreItem is one alive arcod_kv row a scan returns.
type StoreItem struct {
	Key   string
	Value string
}

type mysqlOptions struct {
	user     string
	password string
	host     string
	port     string
	database string
}

func mysqlParseURL(raw string) (mysqlOptions, error) {
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "mysql" && parsed.Scheme != "mariadb") {
		return mysqlOptions{}, errors.New("mysql: cannot parse DATABASE_URL")
	}
	options := mysqlOptions{user: "arcod", host: "localhost", port: "3306", database: "arcod"}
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

// MySQL is the store client of one service; the mutex keeps one statement in
// flight per client, exactly as the Node runtime queues statements.
type MySQL struct {
	mu      sync.Mutex
	options mysqlOptions
}

// NewMySQL points a client at a mysql:// URL; the socket opens on the query.
func NewMySQL(raw string) (*MySQL, error) {
	options, err := mysqlParseURL(raw)
	if err != nil {
		return nil, err
	}
	return &MySQL{options: options}, nil
}

// MySQLConnect builds the client from the environment the compose provider
// writes: the alias URL (DATABASE_URL_<ALIAS>) after MYSQL_URL, the plain
// DATABASE_URL as the fallback.
func MySQLConnect() (*MySQL, error) {
	raw := os.Getenv("MYSQL_URL")
${aliasProbe}	if raw == "" {
		raw = os.Getenv("DATABASE_URL")
	}
	if raw == "" {
		return nil, errors.New("arcodio: DATABASE_URL is not set: a sql service names its base")
	}
	return NewMySQL(raw)
}

func mysqlTimeout() time.Duration {
	for _, name := range []string{"ARCod_SQL_TIMEOUT_MS", "ARCOD_SQL_TIMEOUT_MS", "ARCod_STORE_TIMEOUT_MS"} {
		if raw := strings.TrimSpace(os.Getenv(name)); raw != "" {
			if value, err := strconv.Atoi(raw); err == nil && value > 0 {
				return time.Duration(value) * time.Millisecond
			}
		}
	}
	return 5 * time.Second
}

type mysqlConn struct {
	conn net.Conn
	r    *bufio.Reader
	w    *bufio.Writer
	seq  byte
}

func (c *mysqlConn) readPacket() ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(c.r, header[:]); err != nil {
		return nil, err
	}
	length := int(header[0]) | int(header[1])<<8 | int(header[2])<<16
	c.seq = header[3] + 1
	payload := make([]byte, length)
	if _, err := io.ReadFull(c.r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func (c *mysqlConn) writePacket(payload []byte) error {
	var header [4]byte
	header[0] = byte(len(payload))
	header[1] = byte(len(payload) >> 8)
	header[2] = byte(len(payload) >> 16)
	header[3] = c.seq
	c.seq++
	if _, err := c.w.Write(header[:]); err != nil {
		return err
	}
	if _, err := c.w.Write(payload); err != nil {
		return err
	}
	return c.w.Flush()
}

func mysqlLenencInt(payload []byte, at int) (uint64, int) {
	if at >= len(payload) {
		return 0, at
	}
	first := payload[at]
	switch first {
	case 0xfc:
		if at+3 > len(payload) {
			return 0, len(payload)
		}
		return uint64(payload[at+1]) | uint64(payload[at+2])<<8, at + 3
	case 0xfd:
		if at+4 > len(payload) {
			return 0, len(payload)
		}
		return uint64(payload[at+1]) | uint64(payload[at+2])<<8 | uint64(payload[at+3])<<16, at + 4
	case 0xfe:
		if at+9 > len(payload) {
			return 0, len(payload)
		}
		return binary.LittleEndian.Uint64(payload[at+1 : at+9]), at + 9
	}
	return uint64(first), at + 1
}

func mysqlLenencBytes(payload []byte, at int) ([]byte, int, bool) {
	if at >= len(payload) {
		return nil, at, true
	}
	first := payload[at]
	if first == 0xfb {
		return nil, at + 1, true
	}
	var length int
	switch first {
	case 0xfc:
		if at+3 > len(payload) {
			return nil, len(payload), false
		}
		length = int(payload[at+1]) | int(payload[at+2])<<8
		at += 3
	case 0xfd:
		if at+4 > len(payload) {
			return nil, len(payload), false
		}
		length = int(payload[at+1]) | int(payload[at+2])<<8 | int(payload[at+3])<<16
		at += 4
	case 0xfe:
		if at+9 > len(payload) {
			return nil, len(payload), false
		}
		length = int(binary.LittleEndian.Uint64(payload[at+1 : at+9]))
		at += 9
	default:
		length = int(first)
		at++
	}
	if at+length > len(payload) {
		return nil, len(payload), false
	}
	return payload[at : at+length], at + length, false
}

func mysqlError(payload []byte) *MySQLError {
	if len(payload) < 3 {
		return &MySQLError{Code: 0, Message: "malformed error packet"}
	}
	code := uint16(payload[1]) | uint16(payload[2])<<8
	if len(payload) >= 9 && payload[3] == '#' {
		return &MySQLError{Code: code, Message: string(payload[9:])}
	}
	return &MySQLError{Code: code, Message: string(payload[3:])}
}

func mysqlScramble(password string, salt []byte, plugin string) []byte {
	if password == "" {
		return nil
	}
	if plugin == "caching_sha2_password" {
		first := sha256.Sum256([]byte(password))
		second := sha256.Sum256(first[:])
		hash := sha256.New()
		hash.Write(second[:])
		hash.Write(salt)
		third := hash.Sum(nil)
		out := make([]byte, len(first))
		for i := range first {
			out[i] = first[i] ^ third[i%len(third)]
		}
		return out
	}
	first := sha1.Sum([]byte(password))
	second := sha1.Sum(first[:])
	hash := sha1.New()
	hash.Write(salt)
	hash.Write(second[:])
	third := hash.Sum(nil)
	out := make([]byte, len(first))
	for i := range first {
		out[i] = first[i] ^ third[i%len(third)]
	}
	return out
}

func mysqlHandshake(conn net.Conn, r *bufio.Reader, w *bufio.Writer, options mysqlOptions) (*mysqlConn, error) {
	c := &mysqlConn{conn: conn, r: r, w: w}
	greeting, err := c.readPacket()
	if err != nil {
		return nil, err
	}
	if len(greeting) == 0 {
		return nil, errors.New("mysql: empty greeting")
	}
	if greeting[0] == 0xff {
		return nil, mysqlError(greeting)
	}
	at := 1
	end := bytes.IndexByte(greeting[at:], 0)
	if end < 0 {
		return nil, errors.New("mysql: malformed greeting")
	}
	at += end + 1
	at += 4
	if at+8 > len(greeting) {
		return nil, errors.New("mysql: malformed greeting")
	}
	salt := append([]byte(nil), greeting[at:at+8]...)
	at += 8 + 1
	if at+2 > len(greeting) {
		return nil, errors.New("mysql: malformed greeting")
	}
	capsLow := binary.LittleEndian.Uint16(greeting[at:])
	at += 2 + 1 + 2
	if at+2 > len(greeting) {
		return nil, errors.New("mysql: malformed greeting")
	}
	capsHigh := binary.LittleEndian.Uint16(greeting[at:])
	at += 2
	caps := uint32(capsLow) | uint32(capsHigh)<<16
	authLen := 0
	if at < len(greeting) {
		authLen = int(greeting[at])
		at++
	}
	at += 10
	if at > len(greeting) {
		return nil, errors.New("mysql: malformed greeting")
	}
	secondLen := 13
	if authLen-8 > secondLen {
		secondLen = authLen - 8
	}
	if at+secondLen > len(greeting) {
		secondLen = len(greeting) - at
	}
	salt2 := greeting[at : at+secondLen]
	at += secondLen
	if len(salt2) > 0 && salt2[len(salt2)-1] == 0 {
		salt2 = salt2[:len(salt2)-1]
	}
	salt = append(salt, salt2...)
	if len(salt) > 20 {
		salt = salt[:20]
	}
	plugin := "mysql_native_password"
	if caps&0x00080000 != 0 && at < len(greeting) {
		tail := greeting[at:]
		end := bytes.IndexByte(tail, 0)
		if end < 0 {
			end = len(tail)
		}
		if end > 0 {
			plugin = string(tail[:end])
		}
	}

	flags := uint32(0x00000001 | 0x00000004 | 0x00000008 | 0x00000200 | 0x00002000 | 0x00008000 | 0x00080000)
	auth := mysqlScramble(options.password, salt, plugin)
	var out bytes.Buffer
	_ = binary.Write(&out, binary.LittleEndian, flags)
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x01000000))
	out.WriteByte(45)
	out.Write(make([]byte, 23))
	out.WriteString(options.user)
	out.WriteByte(0)
	out.WriteByte(byte(len(auth)))
	out.Write(auth)
	out.WriteString(options.database)
	out.WriteByte(0)
	out.WriteString(plugin)
	out.WriteByte(0)
	c.seq = 1
	if err := c.writePacket(out.Bytes()); err != nil {
		return nil, err
	}
	reply, err := c.readPacket()
	if err != nil {
		return nil, err
	}
	for step := 0; step < 4; step++ {
		if len(reply) == 0 {
			return nil, errors.New("mysql: empty auth reply")
		}
		if reply[0] == 0x00 || reply[0] == 0xff {
			break
		}
		if reply[0] == 0xfe {
			rest := reply[1:]
			end := bytes.IndexByte(rest, 0)
			if end < 0 {
				return nil, errors.New("mysql: bad auth switch")
			}
			plugin = string(rest[:end])
			salt = append([]byte(nil), rest[end+1:]...)
			if len(salt) > 0 && salt[len(salt)-1] == 0 {
				salt = salt[:len(salt)-1]
			}
			if err := c.writePacket(mysqlScramble(options.password, salt, plugin)); err != nil {
				return nil, err
			}
			reply, err = c.readPacket()
			if err != nil {
				return nil, err
			}
			continue
		}
		if len(reply) >= 2 && reply[0] == 0x01 && reply[1] == 0x03 {
			reply, err = c.readPacket()
			if err != nil {
				return nil, err
			}
			continue
		}
		if len(reply) >= 2 && reply[0] == 0x01 && reply[1] == 0x04 {
			// caching_sha2_password full auth: ask for the server's RSA key and
			// send the password XOR salt, OAEP-encrypted, as the Node client does.
			if len(salt) == 0 {
				return nil, errors.New("mysql: no salt for full authentication")
			}
			if err := c.writePacket([]byte{0x02}); err != nil {
				return nil, err
			}
			keyPacket, err := c.readPacket()
			if err != nil {
				return nil, err
			}
			pemData := keyPacket
			if len(pemData) > 0 && pemData[0] == 0x01 {
				pemData = pemData[1:]
			}
			block, _ := pem.Decode(pemData)
			if block == nil {
				return nil, errors.New("mysql: cannot parse server public key")
			}
			parsedKey, err := x509.ParsePKIXPublicKey(block.Bytes)
			if err != nil {
				return nil, err
			}
			public, ok := parsedKey.(*rsa.PublicKey)
			if !ok {
				return nil, errors.New("mysql: unexpected server key")
			}
			plain := append([]byte(options.password), 0)
			xored := make([]byte, len(plain))
			for i := range plain {
				xored[i] = plain[i] ^ salt[i%len(salt)]
			}
			encrypted, err := rsa.EncryptOAEP(sha1.New(), rand.Reader, public, xored, nil)
			if err != nil {
				return nil, err
			}
			if err := c.writePacket(encrypted); err != nil {
				return nil, err
			}
			reply, err = c.readPacket()
			if err != nil {
				return nil, err
			}
			continue
		}
		return nil, fmt.Errorf("mysql: unexpected auth packet %d", reply[0])
	}
	if len(reply) == 0 {
		return nil, errors.New("mysql: empty auth reply")
	}
	if reply[0] == 0xff {
		return nil, mysqlError(reply)
	}
	if reply[0] != 0x00 {
		return nil, errors.New("mysql: authentication failed")
	}
	return c, nil
}

func (client *MySQL) dial() (*mysqlConn, error) {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(client.options.host, client.options.port), mysqlTimeout())
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(mysqlTimeout()))
	r := bufio.NewReader(conn)
	w := bufio.NewWriter(conn)
	opened, err := mysqlHandshake(conn, r, w, client.options)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return opened, nil
}

func mysqlColumn(payload []byte) MySQLField {
	at := 0
	name := ""
	for index := 0; index < 6; index++ {
		cell, next, _ := mysqlLenencBytes(payload, at)
		at = next
		if index == 4 {
			name = string(cell)
		}
	}
	if at < len(payload) && payload[at] == 0x0c {
		at++
	}
	at += 2 + 4
	field := MySQLField{Name: name}
	if at < len(payload) {
		field.Type = payload[at]
	}
	return field
}

func mysqlRun(c *mysqlConn, sql string) (*MySQLResult, error) {
	_ = c.conn.SetDeadline(time.Now().Add(mysqlTimeout()))
	c.seq = 0
	command := append([]byte{0x03}, []byte(sql)...)
	if err := c.writePacket(command); err != nil {
		return nil, err
	}
	first, err := c.readPacket()
	if err != nil {
		return nil, err
	}
	if len(first) == 0 {
		return nil, errors.New("mysql: empty result")
	}
	if first[0] == 0xff {
		return nil, mysqlError(first)
	}
	if first[0] == 0x00 {
		affected, _ := mysqlLenencInt(first, 1)
		return &MySQLResult{Affected: int(affected)}, nil
	}
	countValue, _ := mysqlLenencInt(first, 0)
	count := int(countValue)
	result := &MySQLResult{Fields: make([]MySQLField, 0, count)}
	for index := 0; index < count; index++ {
		column, err := c.readPacket()
		if err != nil {
			return nil, err
		}
		if len(column) > 0 && column[0] == 0xff {
			return nil, mysqlError(column)
		}
		result.Fields = append(result.Fields, mysqlColumn(column))
	}
	marker, err := c.readPacket()
	if err != nil {
		return nil, err
	}
	if len(marker) > 0 && marker[0] == 0xff {
		return nil, mysqlError(marker)
	}
	for {
		packet, err := c.readPacket()
		if err != nil {
			return nil, err
		}
		if len(packet) == 0 {
			return nil, errors.New("mysql: empty row packet")
		}
		if packet[0] == 0xff {
			return nil, mysqlError(packet)
		}
		if packet[0] == 0xfe && len(packet) < 9 {
			break
		}
		at := 0
		row := make([]MySQLCell, 0, count)
		for index := 0; index < count; index++ {
			cell, next, isNull := mysqlLenencBytes(packet, at)
			at = next
			if isNull {
				row = append(row, MySQLCell{Null: true})
			} else {
				row = append(row, MySQLCell{Text: string(cell)})
			}
		}
		result.Rows = append(result.Rows, row)
	}
	return result, nil
}

// Query runs one COM_QUERY statement on its own socket.
func (client *MySQL) Query(sql string) (*MySQLResult, error) {
	client.mu.Lock()
	defer client.mu.Unlock()
	conn, err := client.dial()
	if err != nil {
		return nil, err
	}
	defer conn.conn.Close()
	return mysqlRun(conn, sql)
}

type mysqlTx struct {
	client *MySQL
	conn   *mysqlConn
	done   bool
}

func (tx *mysqlTx) query(sql string) (*MySQLResult, error) {
	if tx == nil || tx.done {
		return nil, errors.New("arcodio: transaction is closed")
	}
	return mysqlRun(tx.conn, sql)
}

// BeginTx opens a transaction on its own connection and returns a copy of the
// facade whose store verbs use it (B392).
func BeginTx(io *IO) (*IO, error) {
	client, err := mysqlFor()
	if err != nil {
		return nil, err
	}
	client.mu.Lock()
	conn, err := client.dial()
	client.mu.Unlock()
	if err != nil {
		return nil, err
	}
	tx := &mysqlTx{client: client, conn: conn}
	if _, err := tx.query("START TRANSACTION"); err != nil {
		tx.done = true
		conn.conn.Close()
		return nil, err
	}
	copied := IO{}
	if io != nil {
		copied = *io
	}
	copied.tx = tx
	return &copied, nil
}

// CommitTx commits the transaction pinned on io and closes its socket.
func CommitTx(io *IO) error {
	if io == nil {
		return nil
	}
	tx, ok := io.tx.(*mysqlTx)
	if !ok || tx == nil {
		return nil
	}
	if tx.done {
		return errors.New("arcodio: transaction is closed")
	}
	_, err := tx.query("COMMIT")
	tx.done = true
	tx.conn.conn.Close()
	return err
}

// RollbackTx aborts the transaction pinned on io.
func RollbackTx(io *IO) {
	if io == nil {
		return
	}
	tx, ok := io.tx.(*mysqlTx)
	if !ok || tx == nil {
		return
	}
	if !tx.done {
		_, _ = tx.query("ROLLBACK")
		tx.done = true
	}
	tx.conn.conn.Close()
}

func (s *IO) mysqlQuery(sql string) (*MySQLResult, error) {
	if s != nil {
		if tx, ok := s.tx.(*mysqlTx); ok && tx != nil {
			return tx.query(sql)
		}
	}
	client, err := mysqlFor()
	if err != nil {
		return nil, err
	}
	return client.Query(sql)
}

var (
	mysqlOnce   sync.Once
	mysqlClient *MySQL
	mysqlErr    error
)

func mysqlFor() (*MySQL, error) {
	mysqlOnce.Do(func() {
		mysqlClient, mysqlErr = MySQLConnect()
	})
	return mysqlClient, mysqlErr
}

var mysqlTableRows = map[string]string{
${tableRows}
}

func mysqlQuoteIdent(name string) string {
	quote := string(rune(96))
	return quote + strings.ReplaceAll(name, quote, quote+quote) + quote
}

func mysqlTable(name string) (string, error) {
	if table, ok := mysqlTableRows[name]; ok {
		return table, nil
	}
	for _, table := range mysqlTableRows {
		if table == name {
			return name, nil
		}
	}
	if len(mysqlTableRows) == 0 {
		return name, nil
	}
	known := make([]string, 0, len(mysqlTableRows))
	for _, table := range mysqlTableRows {
		known = append(known, table)
	}
	sort.Strings(known)
	return "", fmt.Errorf("arcodio: store: unknown table %q; the model declares %s", name, strings.Join(known, ", "))
}

// mysqlHex renders a value as a byte-exact binary literal (UNHEX), the same
// spelling the Node MySQL store uses, so one database serves both writers.
func mysqlHex(value string) string {
	return "UNHEX('" + hex.EncodeToString([]byte(value)) + "')"
}

// mysqlUtf8 renders a JSON column value as UTF-8 text (mysql 3144 rejects a
// binary-charset string in a JSON column).
func mysqlUtf8(value string) string {
	return "_utf8mb4 0x" + hex.EncodeToString([]byte(value))
}

func mysqlNow(ttl time.Duration) int64 {
	if ttl > 0 {
		return time.Now().UnixMilli() + ttl.Milliseconds()
	}
	return 9007199254740991
}

// StoreSet writes a kv row; ttl zero keeps it.
func (s *IO) StoreSet(key, value string, ttl time.Duration) error {
	sql := "INSERT INTO arcod_kv (k, v, expires_at) VALUES (" + mysqlHex(key) + ", " + mysqlHex(value) + ", " +
		strconv.FormatInt(mysqlNow(ttl), 10) + ") ON DUPLICATE KEY UPDATE v = VALUES(v), expires_at = VALUES(expires_at)"
	_, err := s.mysqlQuery(sql)
	return err
}

// StoreGet reads a kv row; found is false for a missing or expired key.
func (s *IO) StoreGet(key string) (string, bool, error) {
	result, err := s.mysqlQuery("SELECT v FROM arcod_kv WHERE k = " + mysqlHex(key) +
		" AND expires_at > " + strconv.FormatInt(time.Now().UnixMilli(), 10) + " LIMIT 1")
	if err != nil {
		return "", false, err
	}
	if len(result.Rows) == 0 || len(result.Rows[0]) == 0 || result.Rows[0][0].Null {
		return "", false, nil
	}
	return result.Rows[0][0].Text, true, nil
}

// StoreDel drops a kv row; removed is false when there was nothing to drop.
func (s *IO) StoreDel(key string) (bool, error) {
	result, err := s.mysqlQuery("DELETE FROM arcod_kv WHERE k = " + mysqlHex(key))
	if err != nil {
		return false, err
	}
	return result.Affected > 0, nil
}

// StoreHas answers whether the key is still alive.
func (s *IO) StoreHas(key string) (bool, error) {
	result, err := s.mysqlQuery("SELECT k FROM arcod_kv WHERE k = " + mysqlHex(key) +
		" AND expires_at > " + strconv.FormatInt(time.Now().UnixMilli(), 10) + " LIMIT 1")
	if err != nil {
		return false, err
	}
	return len(result.Rows) > 0, nil
}

// StoreScan lists the alive rows, filtered by prefix when one is named.
func (s *IO) StoreScan(prefix string) ([]StoreItem, error) {
	result, err := s.mysqlQuery("SELECT k, v FROM arcod_kv WHERE expires_at > " +
		strconv.FormatInt(time.Now().UnixMilli(), 10))
	if err != nil {
		return nil, err
	}
	items := make([]StoreItem, 0, len(result.Rows))
	for _, row := range result.Rows {
		if len(row) < 2 || row[0].Null {
			continue
		}
		key := row[0].Text
		if prefix != "" && !strings.HasPrefix(key, prefix) {
			continue
		}
		value := ""
		if !row[1].Null {
			value = row[1].Text
		}
		items = append(items, StoreItem{Key: key, Value: value})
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
	_, err := s.mysqlQuery("INSERT INTO arcod_outbox (id, topic, payload, created_at) VALUES (" +
		mysqlHex(id) + ", " + mysqlHex(topic) + ", " + mysqlHex(payload) + ", " + strconv.FormatInt(created, 10) + ")")
	return err
}

// OutboxPending lists the due rows no relay has sent yet, oldest first.
func (s *IO) OutboxPending(limit int) ([]OutboxRow, error) {
	if limit <= 0 {
		limit = 100
	}
	result, err := s.mysqlQuery("SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= " +
		strconv.FormatInt(time.Now().UnixMilli(), 10) + " ORDER BY created_at LIMIT " + strconv.Itoa(limit))
	if err != nil {
		return nil, err
	}
	rows := make([]OutboxRow, 0, len(result.Rows))
	for _, row := range result.Rows {
		if len(row) < 3 {
			continue
		}
		rows = append(rows, OutboxRow{ID: row[0].Text, Topic: row[1].Text, Payload: row[2].Text})
	}
	return rows, nil
}

// OutboxMark stamps published_at so the next sweep skips the row.
func (s *IO) OutboxMark(id string) error {
	_, err := s.mysqlQuery("UPDATE arcod_outbox SET published_at = " + strconv.FormatInt(time.Now().UnixMilli(), 10) +
		" WHERE id = " + mysqlHex(id))
	return err
}

// StoreRecord is one row of a declared table: column name to value.
type StoreRecord map[string]any

func mysqlLiteral(value any) string {
	switch typed := value.(type) {
	case nil:
		return "NULL"
	case bool:
		if typed {
			return "1"
		}
		return "0"
	case []byte:
		return mysqlHex(string(typed))
	case string:
		return mysqlHex(typed)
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
		return mysqlHex(typed.UTC().Format("2006-01-02 15:04:05"))
	}
	kind := reflect.TypeOf(value).Kind()
	if kind == reflect.Map || kind == reflect.Slice || kind == reflect.Struct {
		if encoded, err := json.Marshal(value); err == nil {
			return mysqlUtf8(string(encoded))
		}
	}
	return mysqlHex(fmt.Sprint(value))
}

func mysqlRecordNames(record StoreRecord) []string {
	names := make([]string, 0, len(record))
	for name := range record {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func mysqlCellValue(field MySQLField, cell MySQLCell) any {
	if cell.Null {
		return nil
	}
	switch field.Type {
	case 0x01: // TINYINT: the kit's bool column
		return cell.Text == "1"
	case 0x02, 0x03, 0x08, 0x09, 0x0d: // ints
		if value, err := strconv.ParseInt(cell.Text, 10, 64); err == nil {
			return value
		}
	case 0x04, 0x05, 0xf6: // float, double, newdecimal
		if value, err := strconv.ParseFloat(cell.Text, 64); err == nil {
			return value
		}
	}
	return cell.Text
}

func mysqlRecordOf(result *MySQLResult) StoreRecord {
	if result == nil || len(result.Rows) == 0 {
		return nil
	}
	row := result.Rows[0]
	record := make(StoreRecord, len(result.Fields))
	for index, field := range result.Fields {
		if index >= len(row) {
			break
		}
		record[field.Name] = mysqlCellValue(field, row[index])
	}
	return record
}

// StoreInsert writes one row of a declared table.
func (s *IO) StoreInsert(table string, record StoreRecord) (StoreRecord, error) {
	target, err := mysqlTable(table)
	if err != nil {
		return nil, err
	}
	names := mysqlRecordNames(record)
	if len(names) == 0 {
		_, err := s.mysqlQuery("INSERT INTO " + mysqlQuoteIdent(target) + " () VALUES ()")
		return StoreRecord{}, err
	}
	columns := make([]string, 0, len(names))
	values := make([]string, 0, len(names))
	for _, name := range names {
		columns = append(columns, mysqlQuoteIdent(name))
		values = append(values, mysqlLiteral(record[name]))
	}
	if _, err := s.mysqlQuery("INSERT INTO " + mysqlQuoteIdent(target) + " (" + strings.Join(columns, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"); err != nil {
		return nil, err
	}
	return record, nil
}

// StoreFetch reads one row by id; found is false when the row is missing.
func (s *IO) StoreFetch(table, id string) (StoreRecord, bool, error) {
	target, err := mysqlTable(table)
	if err != nil {
		return nil, false, err
	}
	result, err := s.mysqlQuery("SELECT * FROM " + mysqlQuoteIdent(target) + " WHERE " + mysqlQuoteIdent("id") + " = " + mysqlHex(id) + " LIMIT 1")
	if err != nil {
		return nil, false, err
	}
	if len(result.Rows) == 0 {
		return nil, false, nil
	}
	return mysqlRecordOf(result), true, nil
}

// StoreUpdate merges patch into the current row and writes every column.
func (s *IO) StoreUpdate(table, id string, patch StoreRecord) (StoreRecord, error) {
	target, err := mysqlTable(table)
	if err != nil {
		return nil, err
	}
	current, found, err := s.StoreFetch(target, id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, &MySQLError{Code: 1329, Message: "no row " + id + " in " + target}
	}
	next := make(StoreRecord, len(current))
	for name, value := range current {
		next[name] = value
	}
	for name, value := range patch {
		next[name] = value
	}
	names := mysqlRecordNames(next)
	sets := make([]string, 0, len(names))
	for _, name := range names {
		sets = append(sets, mysqlQuoteIdent(name)+" = "+mysqlLiteral(next[name]))
	}
	if _, err := s.mysqlQuery("UPDATE " + mysqlQuoteIdent(target) + " SET " + strings.Join(sets, ", ") + " WHERE " + mysqlQuoteIdent("id") + " = " + mysqlHex(id)); err != nil {
		return nil, err
	}
	return next, nil
}

// StoreRemove deletes one row; removed is false when there was nothing to delete.
func (s *IO) StoreRemove(table, id string) (bool, error) {
	target, err := mysqlTable(table)
	if err != nil {
		return false, err
	}
	result, err := s.mysqlQuery("DELETE FROM " + mysqlQuoteIdent(target) + " WHERE " + mysqlQuoteIdent("id") + " = " + mysqlHex(id))
	if err != nil {
		return false, err
	}
	return result.Affected > 0, nil
}

// Migration is one generated changelog entry.
type Migration struct {
	Version  string
	Name     string
	Checksum string
	Up       string
}

var kitService = ${JSON.stringify(service)}

var kitMigrateOnBoot = ${migrateOnBoot ? 'true' : 'false'}

var migrations = []Migration{
${rows}
}

func migrationUpgraded(err error) bool {
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "duplicate column") || strings.Contains(text, "1060")
}

// Migrate applies the changelog at boot unless the operator turned it off.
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

// MigrateForce applies the changelog unconditionally (the pre-deploy Job).
func (s *IO) MigrateForce() error {
	client, err := mysqlFor()
	if err != nil {
		return err
	}
	return client.ApplyMigrations()
}

// ApplyMigrations applies the generated changelog deterministically under a
// database-held lock (GET_LOCK is session-bound, so one socket runs the pass).
func (client *MySQL) ApplyMigrations() error {
	if len(migrations) == 0 {
		return nil
	}
	conn, err := client.dial()
	if err != nil {
		return err
	}
	defer conn.conn.Close()
	service := kitService
	held, err := mysqlRun(conn, "SELECT GET_LOCK('arcod_migrations', 30)")
	if err != nil {
		return err
	}
	if len(held.Rows) == 0 || len(held.Rows[0]) == 0 || held.Rows[0][0].Text != "1" {
		return errors.New("arcod_migrations: another service holds the migration lock")
	}
	defer func() { _, _ = mysqlRun(conn, "SELECT RELEASE_LOCK('arcod_migrations')") }()
	if _, err := mysqlRun(conn, "CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL, PRIMARY KEY (service, version)) ENGINE=InnoDB"); err != nil {
		return err
	}
	if _, err := mysqlRun(conn, "ALTER TABLE arcod_migrations ADD COLUMN service VARCHAR(64) NOT NULL DEFAULT '', DROP PRIMARY KEY, ADD PRIMARY KEY (service, version)"); err != nil && !migrationUpgraded(err) {
		return err
	}
	for _, migration := range migrations {
		rows, err := mysqlRun(conn, "SELECT service, checksum FROM arcod_migrations WHERE version = "+mysqlHex(migration.Version))
		if err != nil {
			return err
		}
		mine, adopted := false, false
		for _, row := range rows.Rows {
			if len(row) < 2 || row[0].Null || row[1].Null {
				continue
			}
			owner, checksum := row[0].Text, row[1].Text
			if owner == service {
				if checksum != migration.Checksum {
					report := fmt.Sprintf("migration %s (%s) was edited after it was applied on service %s: checksum mismatch (applied %s, current %s)", migration.Version, migration.Name, service, checksum, migration.Checksum)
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
			if owner == "" {
				if checksum != migration.Checksum {
					return fmt.Errorf("migration %s (%s) collides with another service on this database: checksum mismatch", migration.Version, migration.Name)
				}
				adopted = true
			}
		}
		if mine {
			continue
		}
		if adopted {
			if _, err := mysqlRun(conn, "UPDATE arcod_migrations SET service = "+mysqlHex(service)+" WHERE service = "+mysqlHex("")+" AND version = "+mysqlHex(migration.Version)); err != nil {
				return err
			}
			continue
		}
		if _, err := mysqlRun(conn, migration.Up); err != nil {
			return fmt.Errorf("migration %s (%s) failed on service %s: %w", migration.Version, migration.Name, service, err)
		}
		if _, err := mysqlRun(conn, "INSERT INTO arcod_migrations (service, version, checksum, applied_at) VALUES ("+mysqlHex(service)+", "+mysqlHex(migration.Version)+", "+mysqlHex(migration.Checksum)+", "+strconv.FormatInt(time.Now().UnixMilli(), 10)+")"); err != nil {
			return err
		}
	}
	return nil
}
`;
}
