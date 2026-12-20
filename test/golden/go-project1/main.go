// Code generated from main.arc by arcod. DO NOT EDIT.
//
// The routes and the input table come from the contract IR; the bodies
// live in ops.go, one function per operation.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	arcodio "arcod/onetimemessage/arcodio"
)

// OpError is an error the contract declares by name.
type OpError struct {
	Name    string
	Status  int
	Message string
}

func (e *OpError) Error() string { return e.Name }

var (
	ErrGone = &OpError{Name: "Gone", Status: 410, Message: "already consumed"}
	ErrInvalid = &OpError{Name: "Invalid", Status: 400, Message: "invalid request"}
	ErrNotFound = &OpError{Name: "NotFound", Status: 404, Message: "not found"}
)

var arc = arcodio.Connect()

func main() {
	mux := http.NewServeMux()
	// A probe is a read: POST /healthz stays a 404, as in the Node runtime.
	mux.HandleFunc("GET /healthz", health)
	mux.HandleFunc("POST /v1/api/messages", handleCreate)
	mux.HandleFunc("GET /v1/api/messages/{id}", handleRead)
	log.Printf("arcod go service %s listening on %s", "OneTimeMessage", addr())
	ln, err := net.Listen("tcp", addr())
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(http.Serve(headerGuard{ln}, connectReject(normalizePath(encodedRouteGuard([]string{
		"/healthz", "/v1/api/messages", "/v1/api/messages/:id",
	}, exactPath([]string{}, mux))))))
}

func addr() string {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	return ":" + port
}

func health(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": "OneTimeMessage"})
}

// bodyLimit is the bytes range one operation declares (B309); the zero
// value keeps the 64 KiB default for every other route.
type bodyLimit struct {
	Min  int64
	Max  int64
	Name string
}

var bodyLimits = map[string]bodyLimit{
	"create": {Min: 1, Max: 255, Name: "author"},
}
func gTruth(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case int:
		return x != 0
	case int64:
		return x != 0
	}
	return true
}

func gNumber(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	}
	return 0, false
}

func gEq(a, b any) bool {
	an, aok := gNumber(a)
	bn, bok := gNumber(b)
	if aok && bok {
		return an == bn
	}
	ja, ea := json.Marshal(a)
	jb, eb := json.Marshal(b)
	return ea == nil && eb == nil && string(ja) == string(jb)
}

func gCmp(op string, a, b any) bool {
	an, aok := gNumber(a)
	bn, bok := gNumber(b)
	if aok && bok {
		switch op {
		case "<":
			return an < bn
		case ">":
			return an > bn
		case "<=":
			return an <= bn
		case ">=":
			return an >= bn
		}
	}
	as, aok := a.(string)
	bs, bok := b.(string)
	if aok && bok {
		switch op {
		case "<":
			return as < bs
		case ">":
			return as > bs
		case "<=":
			return as <= bs
		case ">=":
			return as >= bs
		}
	}
	return false
}

func gMath(op string, a, b any) any {
	if op == "+" {
		if as, aok := a.(string); aok {
			if bs, bok := b.(string); bok {
				return as + bs
			}
		}
	}
	an, aok := gNumber(a)
	bn, bok := gNumber(b)
	if !aok || !bok {
		return nil
	}
	switch op {
	case "+":
		return an + bn
	case "-":
		return an - bn
	case "*":
		return an * bn
	case "/":
		if bn == 0 {
			return nil
		}
		return an / bn
	case "%":
		if bn == 0 {
			return nil
		}
		return float64(int64(an) % int64(bn))
	}
	return nil
}

func gNeg(v any) any {
	n, ok := gNumber(v)
	if !ok {
		return nil
	}
	return -n
}

func gIn(a, b any) bool {
	items, ok := b.([]any)
	if !ok {
		return false
	}
	for _, item := range items {
		if gEq(a, item) {
			return true
		}
	}
	return false
}

func gField(v any, name string) any {
	if m, ok := v.(map[string]any); ok {
		return m[name]
	}
	return nil
}

func gIndex(v any, i any) any {
	if items, ok := v.([]any); ok {
		if n, nok := gNumber(i); nok && n >= 0 && int(n) < len(items) {
			return items[int(n)]
		}
	}
	if m, ok := v.(map[string]any); ok {
		return m[fmt.Sprint(i)]
	}
	return nil
}

func gKVHas(io *arcodio.IO, key any) any {
	if io == nil || io.KV == nil {
		return false
	}
	ok, err := io.KV.Has(fmt.Sprint(key))
	return err == nil && ok
}

func gKVGet(io *arcodio.IO, key any) any {
	if io == nil || io.KV == nil {
		return nil
	}
	value, ok, err := io.KV.GetValue(fmt.Sprint(key))
	if err != nil || !ok {
		return nil
	}
	return value
}

func gKVCounter(io *arcodio.IO, key any) any {
	if io == nil || io.KV == nil {
		return int64(0)
	}
	n, _, err := io.KV.Counter(fmt.Sprint(key))
	if err != nil {
		return int64(0)
	}
	return n
}

var preGuards = map[string]func(map[string]any, *arcodio.IO) bool{
}

var postGuards = map[string]func(map[string]any, any, *arcodio.IO) bool{
	"create": func(in map[string]any, result any, io *arcodio.IO) bool { return gTruth((!gEq(result, nil))) },
	"read": func(in map[string]any, result any, io *arcodio.IO) bool { return gTruth((!gTruth(gKVHas(io, in["id"])))) },
}

func preGuard(name string, in map[string]any, io *arcodio.IO) error {
	fn, ok := preGuards[name]
	if !ok {
		return nil
	}
	passed := false
	func() {
		defer func() {
			if recover() != nil {
				passed = false
			}
		}()
		passed = fn(in, io)
	}()
	if !passed {
		return &OpError{Name: "PreconditionFailed", Status: 422, Message: "precondition failed: " + name}
	}
	return nil
}

func postGuard(name string, in map[string]any, result any, io *arcodio.IO) error {
	fn, ok := postGuards[name]
	if !ok {
		return nil
	}
	passed := false
	func() {
		defer func() {
			if recover() != nil {
				passed = false
			}
		}()
		passed = fn(in, result, io)
	}()
	if !passed {
		return &OpError{Name: "Internal", Status: 500, Message: "postcondition failed: " + name}
	}
	return nil
}


func handleCreate(w http.ResponseWriter, r *http.Request) {
	in, err := input(w, r, nil, []string{"author", "body"}, []string{"author", "body"}, []string{"author", "body"}, nil, bodyLimits["create"])
	if err != nil {
		fail(w, err)
		return
	}
	if err := preGuard("create", in, arc); err != nil {
		fail(w, err)
		return
	}
	reqArc := arc.WithRequest(requestInfo(r, false))
	out, err := opCreate(reqArc, in, nil)
	if err != nil {
		fail(w, err)
		return
	}
	if err := postGuard("create", in, out, arc); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 201, out)
}

func handleRead(w http.ResponseWriter, r *http.Request) {
	in, err := input(w, r, nil, []string{"id"}, []string{"id"}, []string{"id"}, nil, bodyLimits["read"])
	if err != nil {
		fail(w, err)
		return
	}
	if err := preGuard("read", in, arc); err != nil {
		fail(w, err)
		return
	}
	reqArc := arc.WithRequest(requestInfo(r, false))
	out, err := opRead(reqArc, in, nil)
	if err != nil {
		fail(w, err)
		return
	}
	if err := postGuard("read", in, out, arc); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// overBound answers a body past the route ceiling the way the Node runtime
// does: a bare Invalid without a declared bytes parameter, else the name and
// the byte count the contract publishes (B309).
func overBound(limit bodyLimit) error {
	if limit.Name == "" {
		return &OpError{Name: "Invalid", Status: 400}
	}
	return &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at most " + strconv.FormatInt(limit.Max, 10) + " bytes"}
}

// isJSONBody mirrors the Node runtime: only a JSON media type is a body of
// named parameters; any other type can fill the one missing parameter (B310).
func isJSONBody(r *http.Request) bool {
	raw := r.Header.Get("Content-Type")
	mediaType, _, err := mime.ParseMediaType(raw)
	// B330: a parameter without a value ("application/json; charset") is
	// a parse error for mime.ParseMediaType, but a malformed parameter never
	// changes the media type: the token before the first semicolon is the
	// type, the way the Node and Python kits read the field.
	if err != nil {
		mediaType = strings.ToLower(strings.TrimSpace(strings.SplitN(raw, ";", 2)[0]))
	}
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}

// B356: queryForm reads the query string the way Node's URLSearchParams and
// Python's parse_qs do: '+' is a space, a valid %XX escape is decoded, and a
// malformed escape stays literal. net/url drops the whole pair on a bad
// escape, so Go saw a null parameter where the other kits saw the text.
func queryForm(raw string) map[string][]string {
	// B358: a fragment is not part of the query. net/http keeps the
	// target after # inside RawQuery, while URLSearchParams and urlparse
	// drop it; cutting here gives all three kits the same text.
	if at := strings.IndexByte(raw, '#'); at >= 0 {
		raw = raw[:at]
	}
	out := map[string][]string{}
	for _, pair := range strings.Split(raw, "&") {
		if pair == "" {
			continue
		}
		name, value, _ := strings.Cut(pair, "=")
		name = lenientUnescape(name)
		value = lenientUnescape(value)
		out[name] = append(out[name], value)
	}
	return out
}

func lenientUnescape(s string) string {
	if !strings.ContainsAny(s, "%+") {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '+' {
			b.WriteByte(' ')
		} else if c == '%' && i+2 < len(s) && isHexDigit(s[i+1]) && isHexDigit(s[i+2]) {
			b.WriteByte(hexValue(s[i+1])<<4 | hexValue(s[i+2]))
			i += 2
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}

func isHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func hexValue(c byte) byte {
	switch {
	case c >= '0' && c <= '9':
		return c - '0'
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10
	default:
		return c - 'A' + 10
	}
}

// requestInfo builds the snapshot an operation body reads through
// io.Request(): method, escaped path, wildcard suffix, query and headers.
// Query keeps the last value of a repeated key (URLSearchParams) and header
// names are lowercase, as Node request() carries them. A wildcard route
// passes wildcard true so Suffix is the remainder after the prefix.
func requestInfo(r *http.Request, wildcard bool) *arcodio.RequestInfo {
	query := map[string]string{}
	for name, values := range queryForm(r.URL.RawQuery) {
		if len(values) > 0 {
			query[name] = values[len(values)-1]
		}
	}
	headers := map[string]string{}
	for name, values := range r.Header {
		headers[strings.ToLower(name)] = strings.Join(values, ", ")
	}
	if r.Host != "" {
		headers["host"] = r.Host
	}
	path := r.URL.EscapedPath()
	if path == "" {
		path = "/"
	}
	suffix := ""
	if wildcard {
		rest := strings.TrimRight(r.PathValue("arcodRest"), "/")
		suffix = "/" + rest
	}
	return &arcodio.RequestInfo{Method: r.Method, Path: path, Suffix: suffix, Query: query, Headers: headers}
}

// input reads the path captures, the query string and the JSON body into
// one map, then coerces the scalars a URL carries as text.
func input(w http.ResponseWriter, r *http.Request, kinds map[string]string, names, required, strict []string, defaults map[string]any, limit bodyLimit) (map[string]any, error) {
	query := queryForm(r.URL.RawQuery)
	in := map[string]any{}
	fromURL := map[string]bool{}
	for _, name := range names {
		if value := r.PathValue(name); value != "" {
			in[name] = value
			fromURL[name] = true
		}
		if values, ok := query[name]; ok && len(values) > 0 {
			in[name] = values[0]
			fromURL[name] = true
		}
	}
	missing := []string{}
	for _, name := range names {
		if _, ok := in[name]; !ok {
			missing = append(missing, name)
		}
	}
	sawBody := false
	if r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch {
		// B309: the operation ceiling is its declared bytes bound or the 64 KiB
		// default; Content-Length is refused before the read, MaxBytesReader
		// catches a chunked body that lied about its size.
		ceiling := int64(64 * 1024)
		if limit.Max > 0 {
			ceiling = limit.Max
		}
		if r.ContentLength > ceiling+4096 {
			return nil, overBound(limit)
		}
		r.Body = http.MaxBytesReader(w, r.Body, ceiling+4096)
		// B310: the body is read once, then judged by its media type. A JSON
		// body is an object of named parameters; anything else fills the one
		// parameter the URL did not carry, as the Node runtime reads a file.
		raw, readErr := io.ReadAll(r.Body)
		var tooLarge *http.MaxBytesError
		if readErr != nil && errors.As(readErr, &tooLarge) {
			return nil, overBound(limit)
		}
		if readErr != nil {
			return nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}
		}
		if len(raw) > 0 {
			sawBody = true
		}
		if isJSONBody(r) {
			var body map[string]any
			decodeErr := json.Unmarshal(raw, &body)
			if decodeErr != nil && len(raw) > 0 {
				return nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}
			}
			// B376: unmarshalling null into a map leaves it nil without an error,
			// so a JSON null body was read as an empty object and answered 201
			// while Node and Python refuse anything but an object.
			if body == nil && len(raw) > 0 {
				return nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}
			}
			for name, value := range body {
				if _, taken := in[name]; !taken {
					in[name] = value
				}
			}
		} else if len(raw) > 0 {
			if len(missing) != 1 {
				return nil, &OpError{Name: "Invalid", Status: 400}
			}
			in[missing[0]] = string(raw)
		}
	}
	if err := coerce(in, kinds, fromURL); err != nil {
		return nil, err
	}
	// B309: the value the contract sized is measured after parsing, so a
	// 178 KiB JSON string passes a bytes(max: 1mb) route, and an empty body
	// names the minimum instead of an absent field.
	if limit.Name != "" && !fromURL[limit.Name] {
		raw, present := in[limit.Name]
		// B311: an empty body names the minimum only when the route declares
		// one; bytes(max:) without min is a missing parameter, as in Node.
		if !present && !sawBody && limit.Min > 0 {
			return nil, &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at least " + strconv.FormatInt(limit.Min, 10) + " bytes"}
		}
		if text, isText := raw.(string); isText {
			if int64(len(text)) < limit.Min {
				return nil, &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at least " + strconv.FormatInt(limit.Min, 10) + " bytes"}
			}
			if int64(len(text)) > limit.Max {
				return nil, overBound(limit)
			}
		}
	}
	for _, name := range required {
		if _, ok := in[name]; !ok {
			return nil, &OpError{Name: "Invalid", Status: 400, Message: "missing parameter " + name}
		}
	}
	// A declared default fills only an omitted parameter, and a non-? one
	// is not null even when the caller writes it (B171).
	for name, fallback := range defaults {
		if _, taken := in[name]; !taken {
			in[name] = fallback
		}
	}
	for _, name := range strict {
		if value, ok := in[name]; ok && value == nil {
			return nil, &OpError{Name: "Invalid", Status: 400, Message: "parameter " + name + " must not be null"}
		}
	}
	return in, nil
}

func coerce(in map[string]any, kinds map[string]string, fromURL map[string]bool) error {
	for name, kind := range kinds {
		raw, ok := in[name]
		if !ok || raw == nil {
			continue
		}
		// A URL carries text, so its "3" is the int 3. A JSON body is
		// already typed: a string there is wrong for an int and 3.7 is not
		// 3, exactly as the Node runtime validates the body (B232).
		if !fromURL[name] {
			switch kind {
			case "int":
				number, isNumber := raw.(float64)
				if !isNumber || number != float64(int64(number)) {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be an integer"}
				}
				in[name] = int64(number)
			case "number", "decimal", "float":
				if _, isNumber := raw.(float64); !isNumber {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be a number"}
				}
			case "bool":
				if _, isBool := raw.(bool); !isBool {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be a bool"}
				}
			}
			continue
		}
		switch kind {
		case "int":
			switch value := raw.(type) {
			case float64:
				in[name] = int64(value)
			case string:
				parsed, err := strconv.ParseInt(value, 10, 64)
				if err != nil {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be an int"}
				}
				in[name] = parsed
			}
		case "number", "decimal", "float":
			switch value := raw.(type) {
			case string:
				parsed, err := strconv.ParseFloat(value, 64)
				if err != nil {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be a number"}
				}
				in[name] = parsed
			}
		case "bool":
			switch value := raw.(type) {
			case string:
				parsed, err := strconv.ParseBool(value)
				if err != nil {
					return &OpError{Name: "Invalid", Status: 400, Message: name + " must be a bool"}
				}
				in[name] = parsed
			}
		}
	}
	return nil
}

// fail answers a declared error by its status and name; anything else is
// Internal, exactly as the Node runtime treats an undeclared error.
func fail(w http.ResponseWriter, err error) {
	var declared *OpError
	if errors.As(err, &declared) {
		writeJSON(w, declared.Status, map[string]any{"error": declared.Name, "message": declared.Message})
		return
	}
	log.Printf("internal error: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "Internal"})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if body == nil {
		return
	}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("write response: %v", err)
	}
}

// connectReject refuses the authority-form CONNECT target before the mux,
// as the Node kit refuses an invalid request target (B333).
func connectReject(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodConnect {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid", "message": "invalid request target"})
			return
		}
		next.ServeHTTP(w, r)
	})
}
// B357: ServeMux cleans a double slash with a 307 redirect to the collapsed
// path; Node and Python match routes against the exact path and answer 404.
// A request target with '//' in its path is no route here either.
func exactPath(prefixes []string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "//") {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "no such route"})
			return
		}
		if len(r.URL.Path) > 1 && strings.HasSuffix(r.URL.Path, "/") {
			allowed := false
			for _, prefix := range prefixes {
				if prefix == "" || r.URL.Path == prefix || strings.HasPrefix(r.URL.Path, prefix+"/") {
					allowed = true
					break
				}
			}
			if !allowed {
				writeJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "no such route"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
// B368: WHATWG URL removes dot segments from the path, including the
// percent-encoded spellings (%2e), before routing. net/http handed
// /v1/../v1/echo to ServeMux, which answered a 307 redirect, while Node
// routed the cleaned path and Python answered 404. The path is cleaned
// on the escaped form so an encoded slash stays one segment.
func normalizePath(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		escaped := r.URL.EscapedPath()
		if escaped == "" {
			escaped = "/"
		}
		uri := r.RequestURI
		if strings.HasPrefix(uri, "/") {
			raw := uri
			if i := strings.IndexAny(raw, "?#"); i >= 0 {
				raw = raw[:i]
			}
			if strings.Contains(raw, string(rune(92))) {
				escaped = raw
			}
		} else if i := strings.Index(uri, "://"); i > 0 {
			rest := uri[i+3:]
			if slash := strings.IndexByte(rest, '/'); slash >= 0 {
				raw := rest[slash:]
				if j := strings.IndexAny(raw, "?#"); j >= 0 {
					raw = raw[:j]
				}
				if strings.Contains(raw, string(rune(92))) {
					escaped = raw
				}
			}
		}
		cleaned := cleanEscapedPath(escaped)
		// B370: an absolute target without a path has an empty path, which
		// the mux answers with a slash redirect instead of the Node 404.
		if cleaned != r.URL.EscapedPath() || r.URL.Path == "" {
			if decoded, err := url.PathUnescape(cleaned); err == nil {
				u := *r.URL
				u.Path = decoded
				u.RawPath = cleaned
				r.URL = &u
			}
		}
		next.ServeHTTP(&jsonNotFound{ResponseWriter: w}, r)
	})
}
// B370: WHATWG URL keeps percent-encoding in the pathname and the Node
// and Python routers match route literals verbatim, while net/http
// unescapes each segment and matched /v1/%65cho to /v1/echo. A route
// with a wildcard still takes an encoded segment (a path parameter);
// an encoded literal segment matches no escaped pattern and is 404.
func encodedRouteGuard(patterns []string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		escaped := r.URL.EscapedPath()
		if !strings.Contains(escaped, "%") {
			next.ServeHTTP(w, r)
			return
		}
		segments := strings.Split(escaped, "/")
		for _, pattern := range patterns {
			wildcard := strings.HasSuffix(pattern, "/*")
			base := pattern
			if wildcard {
				base = strings.TrimSuffix(pattern, "/*")
			}
			parts := strings.Split(base, "/")
			if wildcard && len(segments) < len(parts) {
				continue
			}
			if !wildcard && len(parts) != len(segments) {
				continue
			}
			matched := true
			for i := range parts {
				if strings.HasPrefix(parts[i], ":") {
					continue
				}
				if parts[i] != segments[i] {
					matched = false
					break
				}
			}
			if matched {
				next.ServeHTTP(w, r)
				return
			}
		}
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "not found"})
	})
}

// cleanEscapedPath treats backslash as a separator (WHATWG special URLs)
// and drops . and .. segments, recognizing %2e as a dot.
func cleanEscapedPath(p string) string {
	p = strings.ReplaceAll(p, string(rune(92)), "/")
	if !strings.HasPrefix(p, "/") {
		return p
	}
	segments := strings.Split(p[1:], "/")
	out := make([]string, 0, len(segments))
	trailing := false
	for i, segment := range segments {
		last := i == len(segments)-1
		switch strings.ToLower(segment) {
		case ".", "%2e":
			if last {
				trailing = true
			}
			continue
		case "..", ".%2e", "%2e.", "%2e%2e":
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
			if last {
				trailing = true
			}
			continue
		}
		out = append(out, segment)
	}
	result := "/" + strings.Join(out, "/")
	if trailing && !strings.HasSuffix(result, "/") {
		result += "/"
	}
	return result
}

// jsonNotFound answers net/http's plain-text unmatched-route 404 in the
// JSON shape Node and Python use. A plain 404 from a handler is the mux
// default; every declared error is already application/json.
type jsonNotFound struct {
	http.ResponseWriter
	replaced bool
}

func (w *jsonNotFound) WriteHeader(code int) {
	if code == http.StatusNotFound && strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain") {
		w.replaced = true
		writeJSON(w.ResponseWriter, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "not found"})
		return
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *jsonNotFound) Write(b []byte) (int, error) {
	if w.replaced {
		return len(b), nil
	}
	return w.ResponseWriter.Write(b)
}
// B359: net/http unfolds an obs-fold header line ("X: a\r\n b" becomes "a b")
// and serves the request, while llhttp and the Python kit answer 400. A
// listener wrapper checks each request head on the raw stream before net/http
// parses it and refuses a folded line with the invalid header line answer.
type headerGuard struct{ net.Listener }

func (l headerGuard) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &guardedConn{Conn: c}, nil
}

// guardedConn tracks the request framing on the byte stream so the next
// head is checked where the previous body ended, keep-alive included.
type guardedConn struct {
	net.Conn
	in   []byte
	out  []byte
	mode byte
	left int64
	dead bool
}

func (c *guardedConn) Read(p []byte) (int, error) {
	for len(c.out) == 0 {
		if c.dead {
			return 0, io.EOF
		}
		tmp := make([]byte, 4096)
		n, err := c.Conn.Read(tmp)
		if n > 0 {
			c.in = append(c.in, tmp[:n]...)
			c.advance()
			if c.dead {
				return 0, io.EOF
			}
		}
		if err != nil {
			if len(c.out) > 0 {
				break
			}
			return 0, err
		}
	}
	n := copy(p, c.out)
	c.out = c.out[n:]
	return n, nil
}

func (c *guardedConn) reject() {
	body := "{\"error\":\"Invalid\",\"message\":\"invalid header line\"}"
	resp := "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: " +
		strconv.Itoa(len(body)) + "\r\nConnection: close\r\n\r\n" + body
	c.Conn.Write([]byte(resp))
	if tcp, ok := c.Conn.(*net.TCPConn); ok {
		tcp.CloseWrite()
	}
	c.dead = true
}

func (c *guardedConn) advance() {
	for !c.dead {
		switch c.mode {
		case 0:
			for bytes.HasPrefix(c.in, []byte("\r\n")) {
				c.in = c.in[2:]
			}
			if lf := bytes.Index(c.in, []byte("\n\n")); lf >= 0 {
				if crlf := bytes.Index(c.in, []byte("\r\n\r\n")); crlf < 0 || lf < crlf {
					c.reject()
					return
				}
			}
			i := bytes.Index(c.in, []byte("\r\n\r\n"))
			if i < 0 {
				return
			}
			head := c.in[:i+4]
			c.in = c.in[i+4:]
			if !validHead(head) {
				c.reject()
				return
			}
			upgraded := head
			if nl := bytes.IndexByte(head, '\n'); nl > 0 && bytes.HasSuffix(head[:nl], []byte(" HTTP/1.0\r")) {
				var probe int64
				if headBodyMode(head, &probe) == 2 {
					upgraded = append([]byte(nil), head...)
					copy(upgraded[nl-9:nl-1], []byte("HTTP/1.1"))
				}
			}
			c.out = append(c.out, upgraded...)
			c.left = 0
			c.mode = headBodyMode(head, &c.left)
		case 1:
			if len(c.in) == 0 {
				return
			}
			take := len(c.in)
			if int64(take) > c.left {
				take = int(c.left)
			}
			c.out = append(c.out, c.in[:take]...)
			c.in = c.in[take:]
			c.left -= int64(take)
			if c.left == 0 {
				c.mode = 0
			}
		case 2:
			j := bytes.Index(c.in, []byte("\r\n"))
			if j < 0 {
				return
			}
			line := string(c.in[:j])
			if semi := strings.IndexByte(line, ';'); semi >= 0 {
				line = line[:semi]
			}
			c.out = append(c.out, c.in[:j+2]...)
			c.in = c.in[j+2:]
			if !isChunkSize(line) {
				c.reject()
				return
			}
			size, err := strconv.ParseInt(line, 16, 64)
			if err != nil || size < 0 {
				return
			}
			if size == 0 {
				c.mode = 5
			} else {
				c.mode = 3
				c.left = size
			}
		case 3:
			if len(c.in) == 0 {
				return
			}
			take := len(c.in)
			if int64(take) > c.left {
				take = int(c.left)
			}
			c.out = append(c.out, c.in[:take]...)
			c.in = c.in[take:]
			c.left -= int64(take)
			if c.left == 0 {
				c.mode = 4
			}
		case 4:
			if len(c.in) < 2 {
				return
			}
			c.out = append(c.out, c.in[:2]...)
			c.in = c.in[2:]
			c.mode = 2
		case 5:
			j := bytes.Index(c.in, []byte("\r\n"))
			if j < 0 {
				return
			}
			line := c.in[:j]
			c.out = append(c.out, c.in[:j+2]...)
			c.in = c.in[j+2:]
			if len(line) == 0 {
				c.mode = 0
			}
		}
	}
}

// B360: a chunk-size line is hex digits only; a trailing space is refused.
func isChunkSize(line string) bool {
	if line == "" {
		return false
	}
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') && (ch < 'A' || ch > 'F') {
			return false
		}
	}
	return true
}

// B363: a method token is uppercase in llhttp; lowercase or a non-token
// byte is refused before the router.
func validMethod(method []byte) bool {
	if len(method) == 0 {
		return false
	}
	for _, ch := range method {
		if ch >= 'a' && ch <= 'z' {
			return false
		}
		if !((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || strings.IndexByte("!#$%&'*+-.^_`|~", ch) >= 0) {
			return false
		}
	}
	return true
}

// validHead refuses a folded header line and a bare CR in a header line,
// as llhttp does; B363 also refuses an HTTP/1.x minor above 1 and a
// lowercase or non-token method where net/http would have routed it.
// B365: llhttp accepts only HTTP/0.9, 1.0, 1.1 and 2.0; any other
// version syntax (HTTP/3.0, HTTP/9.9) is 400 before the handler, while
// net/http answered 505, so the guard refuses it too.
func validHead(head []byte) bool {
	lines := bytes.Split(head[:len(head)-4], []byte("\r\n"))
	if len(lines) > 0 {
		parts := bytes.SplitN(lines[0], []byte(" "), 3)
		if len(parts) == 3 {
			if !validMethod(parts[0]) {
				return false
			}
			if v := parts[2]; len(v) == 8 && bytes.HasPrefix(v, []byte("HTTP/")) {
				if !bytes.Equal(v, []byte("HTTP/1.0")) && !bytes.Equal(v, []byte("HTTP/1.1")) && !bytes.Equal(v, []byte("HTTP/2.0")) {
					return false
				}
			}
		}
	}
	for _, line := range lines[1:] {
		if len(line) > 0 && (line[0] == ' ' || line[0] == '\t') {
			return false
		}
		if bytes.IndexByte(line, '\r') >= 0 {
			return false
		}
	}
	return true
}

func headBodyMode(head []byte, left *int64) byte {
	lines := bytes.Split(head[:len(head)-4], []byte("\r\n"))
	chunked := false
	for _, raw := range lines[1:] {
		colon := bytes.IndexByte(raw, ':')
		if colon < 0 {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(string(raw[:colon])))
		value := strings.TrimSpace(string(raw[colon+1:]))
		if name == "transfer-encoding" && strings.Contains(strings.ToLower(value), "chunked") {
			chunked = true
		}
		if name == "content-length" {
			if n, err := strconv.ParseInt(value, 10, 64); err == nil && n > 0 {
				*left = n
			}
		}
	}
	if chunked {
		return 2
	}
	if *left > 0 {
		return 1
	}
	return 0
}
