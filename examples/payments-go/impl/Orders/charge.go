func opCharge(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	order, _ := in["order"].(string)
	// An `int` parameter arrives coerced: the generated runtime turns the JSON
	// number into int64 (main.go coerce), not float64. Reading float64 here
	// silently left amount at 0 and rejected every real charge (B230).
	amount, _ := in["amount"].(int64)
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
		// A refusal with a JSON body is an answer, not a transport failure:
		// the far side's 409 becomes the declared Declined, the same status
		// travelling out (B212). A route's own status is fixed by the
		// contract, so the body cannot return 409 as a bare result.
		if answer.Status == 409 {
			return nil, &OpError{Name: "Declined", Status: answer.Status, Message: "ledger declined the charge"}
		}
		return nil, &OpError{Name: "Unavailable", Status: 502, Message: "ledger answered an unexpected status"}
	}
	id, _ := receipt["id"].(string)
	if err := io.KV.Set("order:"+order, id, 0); err != nil {
		return nil, err
	}
	return receipt, nil
}
