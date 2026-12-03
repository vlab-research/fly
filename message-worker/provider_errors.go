package messageworker

import (
	"encoding/json"
	"time"
)

// Rules shared by the partner providers (Turn, 360dialog). Whatever a provider
// answers, a failed send leaves this service as a *PlatformError carrying a
// Meta error code, or the HTTP status when the provider gave no code, so
// reportError, the in-worker retry codes and dean's sweeps never need to know
// which provider sent.

// throughputLimitCode is the Cloud API code for an account throughput limit. A
// provider 429 that carries no Meta code of its own is reported as this:
// partner limits are per number like 130429, and a send that exhausts its
// retries must land on a code dean's blocked sweep already retries rather than
// on a bare HTTP status it does not know.
const throughputLimitCode = 130429

// rateLimitError classifies a provider 429. It is always retriable, after the
// provider's Retry-After when it gave one. A Meta code forwarded in the body is
// kept; without one the error is throughputLimitCode.
func rateLimitError(code int, message string, retryAfter time.Duration) *PlatformError {
	if code == 0 {
		code = throughputLimitCode
	}
	return &PlatformError{StatusCode: code, Message: message, Retriable: true, RetryAfter: retryAfter}
}

// providerError is a response's `error` member decoded leniently: a Graph
// object `{"code":131047,"message":"..."}` or a bare string, which carries no
// code. Decoding it as *FacebookError alone would make a string `error` fail
// the whole body.
type providerError struct {
	Code    int
	Message string
}

func (e *providerError) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*e = providerError{Message: s}
		return nil
	}
	var graph FacebookError
	if err := json.Unmarshal(b, &graph); err != nil {
		return err
	}
	*e = providerError{Code: graph.Code, Message: graph.Message}
	return nil
}
