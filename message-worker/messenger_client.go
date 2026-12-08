package messageworker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/vlab-research/fly/message-worker/types"
)

type MessengerClient struct {
	baseURL    string
	tokenStore TokenStore
	httpClient *http.Client
	retryCodes map[int]bool
}

func NewMessengerClient(baseURL string, tokenStore TokenStore) *MessengerClient {
	return &MessengerClient{
		baseURL:    baseURL,
		tokenStore: tokenStore,
		httpClient: &http.Client{Timeout: 30 * time.Second},
	}
}

// WithRetryCodes replaces the set of Graph API error codes treated as
// retriable. An empty or nil set disables code-based retries; HTTP status
// classification is unaffected.
func (c *MessengerClient) WithRetryCodes(codes []int) *MessengerClient {
	set := make(map[int]bool, len(codes))
	for _, code := range codes {
		set[code] = true
	}
	c.retryCodes = set
	return c
}

func (c *MessengerClient) isRetriable(code int) bool {
	return c.retryCodes[code]
}

type FacebookSendRequest struct {
	Recipient FacebookRecipient `json:"recipient"`
	// MessagingType and Tag surface a field's message tag (sendParams) or
	// the hardcoded UTILITY class for utility_message templates. They ride
	// at the top level of the Send API request, alongside "message" — see
	// types.MessengerSendRequest, which is how the translator/worker hand
	// these off to SendMessage without baking them into the message body.
	MessagingType string      `json:"messaging_type,omitempty"`
	Tag           string      `json:"tag,omitempty"`
	Message       interface{} `json:"message"`
}

type FacebookRecipient struct {
	ID                string `json:"id,omitempty"`
	OneTimeNotifToken string `json:"one_time_notif_token,omitempty"`
}

type FacebookSendResponse struct {
	RecipientID string         `json:"recipient_id,omitempty"`
	MessageID   string         `json:"message_id,omitempty"`
	Error       *FacebookError `json:"error,omitempty"`
}

type FacebookError struct {
	Message      string `json:"message"`
	Type         string `json:"type"`
	Code         int    `json:"code"`
	ErrorSubcode int    `json:"error_subcode,omitempty"`
	FBTraceID    string `json:"fbtrace_id,omitempty"`
}

// metaToken is the page's token, refusing any account whose provider is not
// Meta: Messenger has no partner provider, and a partner's credential must
// never be sent to Graph.
func (c *MessengerClient) metaToken(ctx context.Context, platformAccountID string) (string, error) {
	account, err := c.tokenStore.GetAccount(ctx, string(types.PlatformMessenger), platformAccountID)
	if err != nil {
		return "", err
	}
	if account.Provider != ProviderMeta {
		return "", &AccountError{
			Provider: account.Provider,
			Reason:   "provider_not_supported",
			Message:  fmt.Sprintf("Messenger page %s is configured for provider %q; Messenger sends only through Meta", platformAccountID, account.Provider),
		}
	}
	return account.Token, nil
}

func (c *MessengerClient) SendMessage(ctx context.Context, platformAccountID, userID string, message interface{}, platformContext json.RawMessage) (*SendMessageResponse, error) {
	ids := []any{slog.String("user_id", userID), slog.String("account_id", platformAccountID)}
	slog.Debug("messenger send", ids...)

	token, err := c.metaToken(ctx, platformAccountID)
	if err != nil {
		// NOT a *PlatformError. A token lookup failure never reached the
		// platform, so classifying it as one is wrong twice over: reportError
		// tags *PlatformError as "FB", which the state machine turns into
		// BLOCKED, and dean's Blocked retry keys on fb_error_code -- which a
		// lookup miss does not have (StatusCode was 0, stored as NULL). The
		// conversation was therefore stranded permanently, unreachable by
		// either retry path. Reproduced on production 2026-08-25.
		//
		// Returning a plain error leaves reportError's default tag,
		// STATE_ACTIONS, which is in DEAN_ERROR_TAGS, so the state goes to
		// ERROR and dean's Errored query retries it -- the same treatment an
		// EXPIRED credential already gets via fb code 190.
		return nil, fmt.Errorf("failed to get token: %w", err)
	}

	recipient := c.buildRecipient(userID, platformContext)

	req := FacebookSendRequest{Recipient: recipient}
	switch m := message.(type) {
	case types.MessengerSendRequest:
		req.Message = m.Message
		req.MessagingType = m.MessagingType
		req.Tag = m.Tag
	default:
		req.Message = message
	}

	data, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal request: %w", err)
	}

	url := c.baseURL + "/me/messages"
	httpReq, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	slog.Debug("messenger request", append(ids, slog.String("endpoint", "messages"), slog.Int("request_bytes", len(data)))...)
	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		slog.Debug("messenger request failed", append(ids, slog.String("endpoint", "messages"))...)
		return nil, &PlatformError{
			StatusCode: 0,
			Message:    fmt.Sprintf("HTTP request failed: %v", err),
			Retriable:  true,
			Transport:  true,
		}
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("failed to read response body: %w", err)
	}
	slog.Debug("messenger response", append(ids, slog.String("endpoint", "messages"),
		slog.Int("status", resp.StatusCode), slog.Int("response_bytes", len(body)))...)

	if resp.StatusCode >= 400 {
		return nil, c.parseHTTPError(resp.StatusCode, body)
	}

	var fbResp FacebookSendResponse
	if err := json.Unmarshal(body, &fbResp); err != nil {
		return nil, fmt.Errorf("failed to unmarshal response: %w", err)
	}

	if fbResp.Error != nil {
		slog.Debug("messenger api error", append(ids, slog.Int("error_code", fbResp.Error.Code))...)
		return nil, c.parseFacebookError(fbResp.Error)
	}

	slog.Debug("messenger send ok", append(ids, slog.String("message_id", fbResp.MessageID))...)
	return &SendMessageResponse{
		MessageID: fbResp.MessageID,
		Success:   true,
	}, nil
}

func (c *MessengerClient) buildRecipient(userID string, platformContext json.RawMessage) FacebookRecipient {
	if len(platformContext) > 0 {
		var pc struct {
			OneTimeNotifToken string `json:"one_time_notif_token"`
		}
		if err := json.Unmarshal(platformContext, &pc); err == nil && pc.OneTimeNotifToken != "" {
			return FacebookRecipient{OneTimeNotifToken: pc.OneTimeNotifToken}
		}
	}
	return FacebookRecipient{ID: userID}
}

func (c *MessengerClient) parseHTTPError(statusCode int, body []byte) *PlatformError {
	var fbResp FacebookSendResponse
	if err := json.Unmarshal(body, &fbResp); err == nil && fbResp.Error != nil {
		return c.parseFacebookError(fbResp.Error)
	}
	return &PlatformError{
		StatusCode: statusCode,
		Message:    string(body),
		Retriable:  isRetriableHTTPStatus(statusCode),
	}
}

func (c *MessengerClient) parseFacebookError(fbErr *FacebookError) *PlatformError {
	return &PlatformError{
		StatusCode: fbErr.Code,
		Message:    fbErr.Message,
		Retriable:  c.isRetriable(fbErr.Code),
	}
}

func isRetriableHTTPStatus(statusCode int) bool {
	switch statusCode {
	case 408, 429:
		return true
	case 500, 502, 503, 504:
		return true
	default:
		return false
	}
}

func (c *MessengerClient) PassThreadControl(ctx context.Context, userID, platformAccountID, targetAppID, metadata string) error {
	ids := []any{slog.String("user_id", userID), slog.String("account_id", platformAccountID)}
	slog.Debug("messenger pass thread control", append(ids, slog.String("target_app_id", targetAppID))...)

	token, err := c.metaToken(ctx, platformAccountID)
	if err != nil {
		// NOT a *PlatformError. A token lookup failure never reached the
		// platform, so classifying it as one is wrong twice over: reportError
		// tags *PlatformError as "FB", which the state machine turns into
		// BLOCKED, and dean's Blocked retry keys on fb_error_code -- which a
		// lookup miss does not have (StatusCode was 0, stored as NULL). The
		// conversation was therefore stranded permanently, unreachable by
		// either retry path. Reproduced on production 2026-08-25.
		//
		// Returning a plain error leaves reportError's default tag,
		// STATE_ACTIONS, which is in DEAN_ERROR_TAGS, so the state goes to
		// ERROR and dean's Errored query retries it -- the same treatment an
		// EXPIRED credential already gets via fb code 190.
		return fmt.Errorf("failed to get token: %w", err)
	}

	body := map[string]interface{}{
		"recipient": map[string]string{
			"id": userID,
		},
		"target_app_id": targetAppID,
		"metadata":      metadata,
	}
	bodyBytes, _ := json.Marshal(body)

	url := c.baseURL + "/me/pass_thread_control"
	httpReq, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}

	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	slog.Debug("messenger request", append(ids, slog.String("endpoint", "pass_thread_control"), slog.Int("request_bytes", len(bodyBytes)))...)
	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		slog.Debug("messenger request failed", append(ids, slog.String("endpoint", "pass_thread_control"))...)
		return &PlatformError{
			StatusCode: 0,
			Message:    fmt.Sprintf("HTTP request failed: %v", err),
			Retriable:  true,
			Transport:  true,
		}
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("failed to read response body: %w", err)
	}
	slog.Debug("messenger response", append(ids, slog.String("endpoint", "pass_thread_control"),
		slog.Int("status", resp.StatusCode), slog.Int("response_bytes", len(respBody)))...)

	if resp.StatusCode >= 400 {
		return c.parseHTTPError(resp.StatusCode, respBody)
	}

	var fbResp FacebookSendResponse
	if err := json.Unmarshal(respBody, &fbResp); err != nil {
		return fmt.Errorf("failed to unmarshal response: %w", err)
	}

	if fbResp.Error != nil {
		slog.Debug("messenger api error", append(ids, slog.Int("error_code", fbResp.Error.Code))...)
		return c.parseFacebookError(fbResp.Error)
	}

	slog.Debug("messenger pass thread control ok", ids...)
	return nil
}
