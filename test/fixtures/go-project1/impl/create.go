// The author's Go body for create. It is spliced into ops.go verbatim, so it
// has no package clause and no import block: the kit adds the stdlib imports
// whose identifiers the body spells (encoding/json, strconv here).
func opCreate(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	author, _ := in["author"].(string)
	body, _ := in["body"].(string)
	if len(author) < 1 || len(author) > 255 {
		return nil, ErrInvalid
	}
	if len(body) < 1 || len(body) > 65536 {
		return nil, ErrInvalid
	}
	id, err := newMessageId(io)
	if err != nil {
		return nil, err
	}
	// Set wraps the value in the shared envelope itself (B174): the body
	// passes the id and the value, and the 'msg:' prefix stays inside the kit.
	if err := io.KV.SetValue(id, map[string]any{"author": author, "body": body}, 0); err != nil {
		return nil, err
	}
	return id, nil
}

// newMessageId counts in the store instead of asking for a uuid capability:
// the first Go kit carries kv only.
func newMessageId(io *arcodio.IO) (string, error) {
	next, err := io.KV.Incr("counter", 1)
	if err != nil {
		return "", err
	}
	return "id-" + strconv.FormatInt(next, 10), nil
}
