func opSet(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	value, _ := in["value"].(string)
	if err := io.KV.Set(key, value, 0); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
