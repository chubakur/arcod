// The mail effect of a Go service (B275 slice 3). Like the postgres and
// ClickHouse halves, this is the twin of the Node runtime
// (src/emit/mail-runtime.ts): a zero-dependency SMTP client — EHLO, STARTTLS,
// AUTH PLAIN/LOGIN, MAIL/RCPT/DATA — written against net/textproto, because a
// Go build in CI runs without modules and the Node runtime has no package
// either. The letter travels base64, so an eight-bit line, a lone dot and a
// long line stop being the transport's problem, exactly as in Node.
export function arcodioMailSource(): string {
  return `// Code generated from the .arc model by arcod. DO NOT EDIT.
//
// Package arcodio: the mail half. io.MailSend speaks SMTP to the relay the
// binding names, with the same settings and the same letter shape as the Node
// runtime, so one relay serves a writer of either language.
package arcodio

import (
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"net/textproto"
	"os"
	"strconv"
	"strings"
	"time"
)

// MailMessage is one letter. From falls back to SMTP_FROM when empty, the way
// the Node runtime falls back to its own default sender. To is one or more
// recipients (a Go slice is the list<email> of the model), Cc and Bcc are
// optional lists: every address is a RCPT TO of the same one letter (B297).
type MailMessage struct {
	From    string
	To      []string
	Cc      []string
	Bcc     []string
	Subject string
	Text    string
}

// MailError is a refused letter. Kind is the contract name the Node runtime
// uses (Invalid for a bad letter, Unavailable for a relay that cannot answer);
// the message carries the detail for the log and the dead letter.
type MailError struct {
	Kind    string
	Message string
}

func (e *MailError) Error() string { return e.Message }

func mailFail(kind, format string, args ...any) error {
	return &MailError{Kind: kind, Message: fmt.Sprintf(format, args...)}
}

// mailAddress is an address, not a display name: "Ann <a@b.c>" is a header,
// and a header is how a newline gets into From. The same shape the Node
// runtime accepts: no whitespace or address punctuation, one @, a dotted
// domain.
func mailHasSpaceOrControl(text string) bool {
	for _, runeValue := range text {
		if runeValue <= 0x20 || runeValue == 0x7f {
			return true
		}
	}
	return false
}

func mailIsAddress(text string) bool {
	if text == "" || len(text) > 320 {
		return false
	}
	at := strings.IndexByte(text, '@')
	if at <= 0 || at != strings.LastIndexByte(text, '@') {
		return false
	}
	local, domain := text[:at], text[at+1:]
	if mailHasSpaceOrControl(local) || mailHasSpaceOrControl(domain) {
		return false
	}
	if strings.ContainsAny(local, "@<>(),;:") || strings.ContainsAny(domain, "@<>(),;:") {
		return false
	}
	if strings.ContainsRune(local, '"') || strings.ContainsRune(domain, '"') {
		return false
	}
	dot := strings.LastIndexByte(domain, '.')
	return dot > 0 && dot < len(domain)-1
}

func mailAddress(value, field string) (string, error) {
	text := strings.TrimSpace(value)
	if text == "" {
		return "", mailFail("Invalid", "mail: %s is required", field)
	}
	if !mailIsAddress(text) {
		return "", mailFail("Invalid", "mail: %s is not an address: %q", field, value)
	}
	return text, nil
}

func mailRecipients(values []string, field string, required bool) ([]string, error) {
	if values == nil {
		if required {
			return nil, mailFail("Invalid", "mail: %s is required", field)
		}
		return nil, nil
	}
	if len(values) == 0 {
		return nil, mailFail("Invalid", "mail: %s must not be empty", field)
	}
	clean := make([]string, 0, len(values))
	for index, value := range values {
		text, err := mailAddress(value, fmt.Sprintf("%s[%d]", field, index))
		if err != nil {
			return nil, err
		}
		clean = append(clean, text)
	}
	return clean, nil
}

// mailSubject encodes a non-ASCII subject as an RFC 2047 word: a raw UTF-8
// Subject is left to the relay, and Mailpit then shows mojibake instead of the
// letter's own words. A line break is refused: it would add a header.
func mailSubject(value string) (string, error) {
	if strings.ContainsAny(value, "\\r\\n") {
		return "", mailFail("Invalid", "mail: subject must not contain a line break")
	}
	ascii := true
	for _, runeValue := range value {
		if runeValue < 0x20 || runeValue > 0x7e {
			ascii = false
			break
		}
	}
	if ascii {
		return value, nil
	}
	return "=?UTF-8?B?" + base64.StdEncoding.EncodeToString([]byte(value)) + "?=", nil
}

func mailTimeout() time.Duration {
	raw := os.Getenv("SMTP_TIMEOUT_MS")
	if raw == "" {
		return 10 * time.Second
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms <= 0 {
		return 10 * time.Second
	}
	return time.Duration(ms) * time.Millisecond
}

func mailTLSConfig(host string) *tls.Config {
	config := &tls.Config{InsecureSkipVerify: os.Getenv("SMTP_TLS_INSECURE") == "1"}
	// RFC 6066 forbids a ServerName that is an IP literal; the dev binding is
	// an address, so the name is only offered when it is actually a name.
	if net.ParseIP(host) == nil {
		config.ServerName = host
	}
	return config
}

// mailCapsOf reads an EHLO answer: capability names on the left, and the
// mechanisms of AUTH on its own line.
type mailCaps struct {
	names map[string]bool
	auth  map[string]bool
}

func mailCapsOf(message string) mailCaps {
	caps := mailCaps{names: map[string]bool{}, auth: map[string]bool{}}
	for _, line := range strings.Split(message, "\\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		name := strings.ToUpper(fields[0])
		caps.names[name] = true
		if name == "AUTH" {
			for _, mechanism := range fields[1:] {
				caps.auth[strings.ToUpper(mechanism)] = true
			}
		}
	}
	return caps
}

// mailSession is one connection and its text protocol reader.
type mailSession struct {
	conn *textproto.Conn
	raw  net.Conn
	host string
}

func (s *mailSession) expect(what string, codes ...int) (string, error) {
	s.raw.SetDeadline(time.Now().Add(mailTimeout()))
	code, message, err := s.conn.ReadResponse(-1)
	if err != nil {
		return "", mailFail("Unavailable", "mail: %s: %v", what, err)
	}
	for _, want := range codes {
		if code == want {
			return message, nil
		}
	}
	return "", mailFail("Unavailable", "mail: %s answered %d %s", what, code, message)
}

func (s *mailSession) command(line string, codes ...int) (string, error) {
	s.raw.SetDeadline(time.Now().Add(mailTimeout()))
	if err := s.conn.PrintfLine("%s", line); err != nil {
		return "", mailFail("Unavailable", "mail: %s: %v", line, err)
	}
	return s.expect(line, codes...)
}

// mailOpen dials the relay and reads its greeting. SMTP_SECURE=1 starts TLS at
// once, as in Node; otherwise STARTTLS is tried when the relay advertises it.
func mailOpen() (*mailSession, error) {
	host := os.Getenv("SMTP_HOST")
	if host == "" {
		return nil, mailFail("Unavailable", "mail: SMTP_HOST is not set")
	}
	port := 25
	if raw := os.Getenv("SMTP_PORT"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			return nil, mailFail("Unavailable", "mail: SMTP_PORT is not a port: %q", raw)
		}
		port = parsed
	}
	address := net.JoinHostPort(host, strconv.Itoa(port))
	timeout := mailTimeout()
	dialer := &net.Dialer{Timeout: timeout}
	var raw net.Conn
	var err error
	if os.Getenv("SMTP_SECURE") == "1" {
		raw, err = tls.DialWithDialer(dialer, "tcp", address, mailTLSConfig(host))
	} else {
		raw, err = dialer.Dial("tcp", address)
	}
	if err != nil {
		return nil, mailFail("Unavailable", "mail: %v", err)
	}
	session := &mailSession{conn: textproto.NewConn(raw), raw: raw, host: host}
	if _, err := session.expect("greeting", 220); err != nil {
		raw.Close()
		return nil, err
	}
	return session, nil
}

func (s *mailSession) close() {
	s.raw.Close()
}

func (s *mailSession) hello() error {
	message, err := s.command("EHLO arcod", 250)
	if err != nil {
		return err
	}
	caps := mailCapsOf(message)
	if os.Getenv("SMTP_SECURE") != "1" && os.Getenv("SMTP_STARTTLS") != "0" && caps.names["STARTTLS"] {
		if _, err := s.command("STARTTLS", 220); err != nil {
			return err
		}
		secured := tls.Client(s.raw, mailTLSConfig(s.host))
		if err := secured.Handshake(); err != nil {
			return mailFail("Unavailable", "mail: STARTTLS failed: %v", err)
		}
		s.raw = secured
		s.conn = textproto.NewConn(secured)
		message, err = s.command("EHLO arcod", 250)
		if err != nil {
			return err
		}
		caps = mailCapsOf(message)
	}
	return s.authenticate(caps)
}

func (s *mailSession) authenticate(caps mailCaps) error {
	user := os.Getenv("SMTP_USER")
	if user == "" {
		return nil
	}
	password := os.Getenv("SMTP_PASSWORD")
	if len(caps.auth) == 0 {
		return mailFail("Unavailable", "mail: %s offers no AUTH but SMTP_USER is set", s.host)
	}
	if caps.auth["PLAIN"] {
		token := base64.StdEncoding.EncodeToString([]byte(string([]byte{0}) + user + string([]byte{0}) + password))
		_, err := s.command("AUTH PLAIN "+token, 235)
		return err
	}
	if caps.auth["LOGIN"] {
		if _, err := s.command("AUTH LOGIN", 334); err != nil {
			return err
		}
		if _, err := s.command(base64.StdEncoding.EncodeToString([]byte(user)), 334); err != nil {
			return err
		}
		_, err := s.command(base64.StdEncoding.EncodeToString([]byte(password)), 235)
		return err
	}
	mechanisms := make([]string, 0, len(caps.auth))
	for name := range caps.auth {
		mechanisms = append(mechanisms, name)
	}
	return mailFail("Unavailable", "mail: %s offers only %s; PLAIN or LOGIN is required", s.host, strings.Join(mechanisms, ", "))
}

// mailBody encodes the text as base64 in 76-character lines, so a lone dot or
// a very long line is not the transport's problem.
func mailBody(text string) string {
	encoded := base64.StdEncoding.EncodeToString([]byte(text))
	lines := make([]string, 0, len(encoded)/76+1)
	for len(encoded) > 76 {
		lines = append(lines, encoded[:76])
		encoded = encoded[76:]
	}
	if encoded != "" {
		lines = append(lines, encoded)
	}
	return strings.Join(lines, "\\r\\n")
}

func mailMessageID() string {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err != nil {
		return "arcod@arcod"
	}
	return hex.EncodeToString(buffer) + "@arcod"
}

func (s *mailSession) deliver(from string, to, cc, bcc []string, subject, text string) error {
	if _, err := s.command("MAIL FROM:<"+from+">", 250); err != nil {
		return err
	}
	recipients := make([]string, 0, len(to)+len(cc)+len(bcc))
	recipients = append(recipients, to...)
	recipients = append(recipients, cc...)
	recipients = append(recipients, bcc...)
	for _, recipient := range recipients {
		if _, err := s.command("RCPT TO:<"+recipient+">", 250, 251); err != nil {
			return err
		}
	}
	if _, err := s.command("DATA", 354); err != nil {
		return err
	}
	headers := []string{
		"Date: " + time.Now().UTC().Format("Mon, 02 Jan 2006 15:04:05 GMT"),
		"From: " + from,
		"To: " + strings.Join(to, ", "),
		"Subject: " + subject,
		"Message-ID: <" + mailMessageID() + ">",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: base64",
	}
	if len(cc) > 0 {
		headers = append(headers, "Cc: "+strings.Join(cc, ", "))
	}
	head := strings.Join(headers, "\\r\\n")
	s.raw.SetDeadline(time.Now().Add(mailTimeout()))
	if err := s.conn.PrintfLine("%s\\r\\n\\r\\n%s", head, mailBody(text)); err != nil {
		return mailFail("Unavailable", "mail: the letter: %v", err)
	}
	// The lone dot ends the DATA block; the body travels base64, so no line
	// in it can be mistaken for the terminator.
	_, err := s.command(".", 250)
	return err
}

// MailSend sends one letter through the relay the environment names.
func (s *IO) MailSend(message MailMessage) error {
	from := message.From
	if from == "" {
		from = os.Getenv("SMTP_FROM")
	}
	from, err := mailAddress(from, "from")
	if err != nil {
		return err
	}
	to, err := mailRecipients(message.To, "to", true)
	if err != nil {
		return err
	}
	cc, err := mailRecipients(message.Cc, "cc", false)
	if err != nil {
		return err
	}
	bcc, err := mailRecipients(message.Bcc, "bcc", false)
	if err != nil {
		return err
	}
	subject, err := mailSubject(message.Subject)
	if err != nil {
		return err
	}
	session, err := mailOpen()
	if err != nil {
		return err
	}
	defer session.close()
	if err := session.hello(); err != nil {
		return err
	}
	if err := session.deliver(from, to, cc, bcc, subject, message.Text); err != nil {
		return err
	}
	_, err = session.command("QUIT", 221)
	return err
}
`;
}
