func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	value, ok, err := io.KV.Get(key)
	if err != nil {
		return nil, err
	}
	if !ok {
		return "", nil
	}
	return value, nil
}
