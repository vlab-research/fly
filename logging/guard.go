package logging

import "strings"

// neverLog holds keys whose values are payloads, participant data or
// secrets. An attr with one of these keys is dropped, and so is everything
// inside a group with one of these names. Matching is case-insensitive.
var neverLog = map[string]bool{
	// Conversation state and answers.
	"md":         true,
	"qa":         true,
	"state_json": true,
	"newstate":   true,
	"responses":  true,

	// Message bodies, inbound and outbound.
	"text":    true,
	"body":    true,
	"message": true,

	// Payment details: the payout number and who it belongs to.
	"payment.details":   true,
	"phone":             true,
	"account_number":    true,
	"custom_identifier": true,

	// Secrets.
	"authorization": true,
	"cookie":        true,
	"token":         true,
	"access_token":  true,
	"refresh_token": true,
	"password":      true,
	"secret":        true,
	"api_key":       true,
	"apikey":        true,
}

// neverLogUnder holds keys that are only forbidden inside a named group:
// `details` is harmless in general but is the payout block under `payment`.
var neverLogUnder = map[string]string{
	"details": "payment",
}

// forbidden reports whether an attr at this group path must be dropped.
func forbidden(groups []string, key string) bool {
	k := strings.ToLower(key)
	if neverLog[k] {
		return true
	}
	for i, g := range groups {
		g = strings.ToLower(g)
		if neverLog[g] {
			return true
		}
		if parent, ok := neverLogUnder[g]; ok && i > 0 && strings.ToLower(groups[i-1]) == parent {
			return true
		}
	}
	if parent, ok := neverLogUnder[k]; ok && len(groups) > 0 && strings.ToLower(groups[len(groups)-1]) == parent {
		return true
	}
	return false
}
