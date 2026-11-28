// The author's Go body for read: at-most-once lives here, because the kit
// emits no invariant code (the Node runtime does not either — the body is the
// promise). Take is one EVAL (B116): the value, the delete and the gone marker
// share a single step, so two concurrent readers cannot both answer 200. The
// marker outlives the record, so a second read is Gone; without it, the id was
// never issued, which is NotFound.
func opRead(io *arcodio.IO, in map[string]any) (any, error) {
	id, _ := in["id"].(string)
	value, state, err := io.KV.Take("msg:"+id, "seen:"+id, 999*time.Second)
	if err != nil {
		return nil, err
	}
	if state == "gone" {
		return nil, ErrGone
	}
	if state == "missing" {
		return nil, ErrNotFound
	}
	var record struct {
		B map[string]any `json:"b"`
	}
	if err := json.Unmarshal([]byte(value), &record); err != nil {
		return nil, err
	}
	return record.B, nil
}
