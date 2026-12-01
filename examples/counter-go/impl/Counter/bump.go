func opBump(io *arcodio.IO, in map[string]any) (any, error) {
	key, _ := in["key"].(string)
	by, _ := in["by"].(float64)
	return io.KV.Incr(key, int64(by))
}
