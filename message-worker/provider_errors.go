package messageworker

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// What every WhatsApp provider's answer to a send becomes. Whatever a provider
// answers, a failed send leaves this service as a *PlatformError carrying a
// Meta error code, or the HTTP status when the provider gave no code, so
// reportError, the in-worker retry codes and dean's sweeps never need to know
// which provider sent. The two exceptions are errors that are not the
// participant's: an error without a code, and an AccountError.

// throughputLimitCode is the Cloud API code for an account throughput limit. A
// provider 429 that carries no Meta code of its own is reported as this:
// partner limits are per number like 130429, and a send that exhausts its
// retries must land on a code dean's blocked sweep already retries rather than
// on a bare HTTP status it does not know.
const throughputLimitCode = 130429

// AccountError is a send refused because of the sending account rather than
// the participant (an exhausted prepaid balance, for one). It is deliberately
// not a *PlatformError: reportError tags it STATE_ACTIONS, so the conversation
// goes to ERROR, which dean retries, rather than BLOCKED; and it needs a
// person to act, so the consumer logs it as an error.
type AccountError struct {
	Provider Provider
	Reason   string
	Message  string
}

func (e *AccountError) Error() string {
	return fmt.Sprintf("%s account cannot send (%s): %s", e.Provider, e.Reason, e.Message)
}

// ProviderMessageError is a 2xx answer that carried an error without a code.
// Its text includes the provider's message, which reaches botserver in the
// machine_report; a log line carries the status alone.
type ProviderMessageError struct {
	Status  int
	Message string
}

func (e *ProviderMessageError) Error() string {
	return fmt.Sprintf("provider answered HTTP %d with an error and no code: %s", e.Status, e.Message)
}

// sendResponse is any provider's answer to a send, decoded leniently: Graph's
// {"error":{...}} or a bare string `error`, the on-premise {"errors":[...]}
// Turn may send, and 360dialog's top-level `code`, kept raw because it is a
// string there and a number elsewhere.
type sendResponse struct {
	Messages []struct {
		ID string `json:"id"`
	} `json:"messages"`
	Error  *providerError  `json:"error"`
	Errors []errorItem     `json:"errors"`
	Code   json.RawMessage `json:"code"`
}

// bodyError is the error the body carries, if any; code is 0 when it has none.
func (r sendResponse) bodyError() (code int, message string, ok bool) {
	if r.Error != nil {
		return r.Error.Code, r.Error.Message, true
	}
	if len(r.Errors) > 0 {
		e := r.Errors[0]
		message = e.Title
		if e.Details != "" {
			if message != "" {
				message += ": "
			}
			message += e.Details
		}
		return int(e.Code), message, true
	}
	return 0, "", false
}

// parseSendResponse turns a provider's HTTP answer into the sent message id or
// the error the pipeline expects:
//   - a 2xx body carrying an error is that error, as a failure would be; one
//     with no code is a plain error, since a *PlatformError without a code
//     would leave the conversation BLOCKED where no retry reaches it;
//   - the provider's account-level failure is its AccountError, and so is a
//     partner's 401/403 without a Meta code (partnerCredentialError);
//   - a 429 that is the provider's own limit is a rateLimitError;
//   - a body with a Meta code is a *PlatformError with that code, retriable by
//     retriableCode, exactly as on the Cloud API;
//   - anything else is a *PlatformError with the HTTP status, retriable for
//     5xx, 408 and 429.
func parseSendResponse(p waProvider, status int, retryAfter time.Duration, body []byte, retriableCode func(int) bool) (string, error) {
	var r sendResponse
	decodeErr := json.Unmarshal(body, &r)

	if status < 400 {
		if decodeErr != nil {
			return "", fmt.Errorf("failed to unmarshal response: %w", decodeErr)
		}
		code, message, ok := r.bodyError()
		switch {
		case !ok && len(r.Messages) > 0:
			return r.Messages[0].ID, nil
		case !ok:
			return "", nil
		case code == 0:
			return "", &ProviderMessageError{Status: status, Message: message}
		default:
			return "", &PlatformError{StatusCode: code, Message: message, Retriable: retriableCode(code)}
		}
	}

	if decodeErr != nil {
		r = sendResponse{}
	}
	code, message, _ := r.bodyError()
	if p.accountError != nil {
		if err := p.accountError(status, r, message); err != nil {
			return "", err
		}
	}
	if message == "" {
		message = string(body)
	}
	if err := partnerCredentialError(p.name, status, code, message); err != nil {
		return "", err
	}
	if status == http.StatusTooManyRequests && p.ownRateLimit {
		return "", rateLimitError(code, message, retryAfter)
	}
	if code != 0 {
		return "", &PlatformError{StatusCode: code, Message: message, Retriable: retriableCode(code)}
	}
	return "", &PlatformError{StatusCode: status, Message: message, Retriable: isRetriableHTTPStatus(status)}
}

// partnerCredentialError is a partner provider's refusal of our credential: a
// 401 or 403 with no Meta code, which Turn answers when its token expires.
// As a *PlatformError it would carry the bare HTTP status, which dean's
// blocked sweep does not know, stranding every conversation on the number.
// Meta is excluded: Graph's auth failures carry codes (190 and kin) that dean
// and the dashboard already classify.
func partnerCredentialError(p Provider, status, code int, message string) error {
	if p == ProviderMeta || code != 0 || (status != http.StatusUnauthorized && status != http.StatusForbidden) {
		return nil
	}
	return &AccountError{
		Provider: p,
		Reason:   "credential_rejected",
		Message:  fmt.Sprintf("the provider refused our credential; rotate it (HTTP %d: %s)", status, message),
	}
}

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

// errorItem is one entry of an on-premise `errors` array. code is read
// leniently because Turn does not document the shape.
type errorItem struct {
	Code    flexInt `json:"code"`
	Title   string  `json:"title"`
	Details string  `json:"details"`
}

// flexInt accepts a JSON number or a numeric string.
type flexInt int

func (f *flexInt) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return err
	}
	*f = flexInt(n)
	return nil
}

// parseRetryAfter reads an HTTP Retry-After value: delay-seconds (what Turn
// sends) or an HTTP-date. Anything unparseable or in the past is zero.
func parseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if secs, err := strconv.Atoi(value); err == nil {
		if secs <= 0 {
			return 0
		}
		return time.Duration(secs) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return 0
}
