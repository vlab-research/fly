package messageworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/vlab-research/fly/message-worker/types"
)

// Turn.io send support for WhatsApp accounts whose credentials row carries
// details.provider = "turn". Everything here is pure; the HTTP call is in
// WhatsAppClient.sendTurn. API facts and their sources are in
// planning/whatsapp-resilience/research-turn.md §1 and planning/turn-integration.md.

const DefaultTurnBaseURL = "https://whatsapp.turn.io"

// turnRateLimitCode is the Cloud API code for an account throughput limit. A
// Turn 429 that carries no Meta code of its own is reported as this, because
// Turn's limit is per number like 130429, and a send that exhausts its retries
// must land on a code dean's blocked sweep already retries rather than on a
// bare HTTP status it does not know.
const turnRateLimitCode = 130429

// ErrTurnMediaHandle is returned for a media message addressed by a media id on
// a Turn account. Our cached media ids (media_handle) are Meta Cloud API ids,
// which Turn cannot resolve; Turn needs ids from its own /v1/media upload.
var ErrTurnMediaHandle = errors.New("media id cannot be sent through Turn: cached media ids are Meta-scoped and Turn media upload is not implemented")

// turnSendRequest is the /v1/messages body: the Cloud API body without
// messaging_product, which no Turn example carries.
type turnSendRequest struct {
	RecipientType string `json:"recipient_type,omitempty"`
	To            string `json:"to"`
	types.WhatsAppMessage
}

func turnMessagesURL(baseURL string) string {
	return strings.TrimRight(baseURL, "/") + "/v1/messages"
}

func buildTurnSendBody(to string, msg types.WhatsAppMessage) ([]byte, error) {
	if err := checkTurnSendable(msg); err != nil {
		return nil, err
	}
	return json.Marshal(turnSendRequest{
		RecipientType:   "individual",
		To:              to,
		WhatsAppMessage: msg,
	})
}

// checkTurnSendable refuses messages that would send something Turn cannot
// resolve. Media by link passes; see the decisions log in
// planning/turn-integration.md for why that is an open assumption.
func checkTurnSendable(msg types.WhatsAppMessage) error {
	media := []struct {
		kind  string
		media *types.WhatsAppMedia
	}{
		{"image", msg.Image}, {"video", msg.Video}, {"audio", msg.Audio}, {"document", msg.Document},
	}
	for _, m := range media {
		if m.media != nil && m.media.ID != "" {
			return fmt.Errorf("%w (%s id %s)", ErrTurnMediaHandle, m.kind, m.media.ID)
		}
	}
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

// turnErrorItem is one entry of an on-premise-style `errors` array. code is
// read leniently because the shape is not documented by Turn.
type turnErrorItem struct {
	Code    flexInt `json:"code"`
	Title   string  `json:"title"`
	Details string  `json:"details"`
}

type turnResponse struct {
	Messages []struct {
		ID string `json:"id"`
	} `json:"messages"`
	Errors []turnErrorItem `json:"errors"`
	Error  *FacebookError  `json:"error"`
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

// turnBodyError extracts the platform error from a Turn response body, in
// either Graph `{"error":{...}}` or on-premise `{"errors":[...]}` form. ok is
// false when the body carries neither.
func turnBodyError(resp turnResponse) (code int, message string, ok bool) {
	if resp.Error != nil {
		return resp.Error.Code, resp.Error.Message, true
	}
	if len(resp.Errors) > 0 {
		e := resp.Errors[0]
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

// classifyTurnError turns a failed Turn send into a *PlatformError carrying the
// Meta error code, so reportError, the in-worker retry codes and dean's blocked
// sweep treat it exactly as they treat the same code from the Cloud API.
//
// A 429 is Turn's own per-number limit and is always retriable, after
// retryAfter. Other statuses are retriable by code (retriableCode) when the
// body has one, else by HTTP status.
func classifyTurnError(status int, retryAfter time.Duration, body []byte, retriableCode func(int) bool) *PlatformError {
	var resp turnResponse
	code, message, hasCode := 0, "", false
	if err := json.Unmarshal(body, &resp); err == nil {
		code, message, hasCode = turnBodyError(resp)
	}
	if message == "" {
		message = string(body)
	}

	if status == http.StatusTooManyRequests {
		if !hasCode || code == 0 {
			code = turnRateLimitCode
		}
		return &PlatformError{StatusCode: code, Message: message, Retriable: true, RetryAfter: retryAfter}
	}

	if hasCode && code != 0 {
		return &PlatformError{StatusCode: code, Message: message, Retriable: retriableCode(code)}
	}
	return &PlatformError{StatusCode: status, Message: message, Retriable: isRetriableHTTPStatus(status)}
}

// parseTurnSuccess reads a 2xx Turn response. A 2xx body that nonetheless
// carries an error is treated as that error, as the Cloud API path does.
func parseTurnSuccess(body []byte, retriableCode func(int) bool) (string, error) {
	var resp turnResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return "", fmt.Errorf("failed to unmarshal turn response: %w", err)
	}
	if code, message, ok := turnBodyError(resp); ok {
		return "", &PlatformError{StatusCode: code, Message: message, Retriable: retriableCode(code)}
	}
	if len(resp.Messages) == 0 {
		return "", nil
	}
	return resp.Messages[0].ID, nil
}
