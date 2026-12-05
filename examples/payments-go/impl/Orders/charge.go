func opCharge(io *arcodio.IO, in map[string]any) (any, error) {
	order, _ := in["order"].(string)
	amount, _ := in["amount"].(float64)
	if amount <= 0 {
		return nil, &OpError{Name: "Invalid", Status: 400, Message: "amount must be positive"}
	}
	answer, err := io.Call("Ledger", "record", map[string]any{"order": order, "amount": amount})
	if err != nil {
		return nil, &OpError{Name: "Unavailable", Status: 502, Message: "ledger is unavailable"}
	}
	body, _ := answer.Body.(map[string]any)
	receipt := map[string]any{"id": body["id"], "accepted": body["accepted"]}
	if answer.Status >= 300 {
		// A refusal keeps the far side's status; Go's return pair is
		// (result, error), so the status travels alone.
		return answer.Status, nil
	}
	id, _ := receipt["id"].(string)
	if err := io.KV.Set("order:"+order, id, 0); err != nil {
		return nil, err
	}
	return receipt, nil
}
