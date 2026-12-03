package messageworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// 360dialog send support for WhatsApp accounts whose credentials row carries
// details.provider = "360dialog". Everything here is pure; the HTTP call is in
// WhatsAppClient.sendD360. API facts and their sources are in
// planning/360dialog-integration.md ("What we know").

const DefaultD360BaseURL = "https://waba-v2.360dialog.io"

// d360InsufficientBalance is the `code` 360dialog puts on a 403 when the
// client's prepaid balance has run out.
const d360InsufficientBalance = "insufficient_balance"

// ErrD360InsufficientBalance is a send refused because the 360dialog account
// has no prepaid balance left. It is deliberately not a *PlatformError: the
// participant did nothing wrong, so the conversation must go to ERROR (which
// dean retries) rather than BLOCKED.
var ErrD360InsufficientBalance = errors.New("360dialog account balance is exhausted; the account owner must top it up")

func d360MessagesURL(baseURL string) string {
	return strings.TrimRight(baseURL, "/") + "/messages"
}

// d360Response is a 360dialog /messages body, success or failure. Its own
// errors are `{"error":"<string>"}`, or `{"code":"insufficient_balance",
// "error":"..."}`; a Meta-side rejection may arrive Graph-shaped. code is kept
// raw so a numeric code cannot fail the whole decode.
type d360Response struct {
	Messages []struct {
		ID string `json:"id"`
	} `json:"messages"`
	Error *providerError  `json:"error"`
	Code  json.RawMessage `json:"code"`
}

func (r d360Response) insufficientBalance() bool {
	var code string
	return json.Unmarshal(r.Code, &code) == nil && code == d360InsufficientBalance
}

// classifyD360Error turns a failed 360dialog send into the error the rest of
// the pipeline expects:
//   - insufficient balance: ErrD360InsufficientBalance (ERROR, not BLOCKED);
//   - 429: rateLimitError, the rule Turn uses;
//   - a body with a Meta code: a *PlatformError with that code, retriable by
//     retriableCode, exactly as on the Cloud API;
//   - anything else: a *PlatformError with the HTTP status, 5xx retriable and
//     other 4xx not, which is also 360dialog's own guidance.
func classifyD360Error(status int, retryAfter time.Duration, body []byte, retriableCode func(int) bool) error {
	var resp d360Response
	code, message := 0, ""
	if err := json.Unmarshal(body, &resp); err == nil {
		if resp.Error != nil {
			code, message = resp.Error.Code, resp.Error.Message
		}
		if resp.insufficientBalance() {
			return fmt.Errorf("%w (HTTP %d: %s)", ErrD360InsufficientBalance, status, message)
		}
	}
	if message == "" {
		message = string(body)
	}

	if status == http.StatusTooManyRequests {
		return rateLimitError(code, message, retryAfter)
	}
	if code != 0 {
		return &PlatformError{StatusCode: code, Message: message, Retriable: retriableCode(code)}
	}
	return &PlatformError{StatusCode: status, Message: message, Retriable: isRetriableHTTPStatus(status)}
}

// parseD360Success reads a 2xx 360dialog response and returns the message id.
// A 2xx body that nonetheless carries an error is treated as that error, as
// the Cloud API path does; one without a Meta code is a plain error, since
// there is no code to report.
func parseD360Success(body []byte, retriableCode func(int) bool) (string, error) {
	var resp d360Response
	if err := json.Unmarshal(body, &resp); err != nil {
		return "", fmt.Errorf("failed to unmarshal 360dialog response: %w", err)
	}
	if resp.Error != nil {
		if resp.Error.Code != 0 {
			return "", &PlatformError{StatusCode: resp.Error.Code, Message: resp.Error.Message, Retriable: retriableCode(resp.Error.Code)}
		}
		return "", fmt.Errorf("360dialog answered 2xx with an error: %s", resp.Error.Message)
	}
	if len(resp.Messages) == 0 {
		return "", nil
	}
	return resp.Messages[0].ID, nil
}
