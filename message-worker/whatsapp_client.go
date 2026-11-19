package messageworker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/vlab-research/fly/message-worker/types"
)

// WhatsAppClient sends messages via the WhatsApp Cloud API, or via Turn.io for
// accounts whose provider is Turn. It mirrors MessengerClient: a configurable
// baseURL (pointed at a mock in tests), a TokenStore for the per-phone-number
// access token and provider, and a 30s HTTP client.
type WhatsAppClient struct {
	baseURL    string
	tokenStore TokenStore
	httpClient *http.Client
	retryCodes map[int]bool

	turnBaseURL string
	turnPacer   *Pacer
}

func NewWhatsAppClient(baseURL string, tokenStore TokenStore) *WhatsAppClient {
	return &WhatsAppClient{
		baseURL:    baseURL,
		tokenStore: tokenStore,
		httpClient: &http.Client{Timeout: 30 * time.Second},
	}
}

// WithRetryCodes replaces the set of Cloud API error codes treated as
// retriable. An empty or nil set disables code-based retries entirely; HTTP
// status classification is unaffected.
func (c *WhatsAppClient) WithRetryCodes(codes []int) *WhatsAppClient {
	set := make(map[int]bool, len(codes))
	for _, code := range codes {
		set[code] = true
	}
	c.retryCodes = set
	return c
}

// WithTurn enables sends for Turn.io accounts: baseURL is Turn's API root and
// ratePerMinute paces each Turn number. Without it a Turn account's send fails.
func (c *WhatsAppClient) WithTurn(baseURL string, ratePerMinute int) *WhatsAppClient {
	c.turnBaseURL = baseURL
	c.turnPacer = NewPacer(ratePerMinute)
	return c
}

// isRetriable reports whether a Cloud API error code should be retried.
//
// WhatsApp gets its own classification rather than borrowing Messenger's:
// isRetriableFacebookError knows 1200 and 551, both Messenger-era codes, and
// no WhatsApp rate-limit code at all.
func (c *WhatsAppClient) isRetriable(code int) bool {
	return c.retryCodes[code]
}

// WhatsAppSendRequest is the Cloud API send envelope. It embeds the translated
// WhatsAppMessage (Type + type-specific body) alongside the messaging_product
// and recipient fields the API requires; embedding flattens the message fields
// (type, text, interactive, ...) to the top level of the JSON body.
type WhatsAppSendRequest struct {
	MessagingProduct string `json:"messaging_product"`
	RecipientType    string `json:"recipient_type,omitempty"`
	To               string `json:"to"`
	types.WhatsAppMessage
}

type WhatsAppSendResponse struct {
	Messages []struct {
		ID string `json:"id"`
	} `json:"messages"`
	Error *FacebookError `json:"error,omitempty"`
}

func (c *WhatsAppClient) SendMessage(ctx context.Context, platformAccountID, userID string, message interface{}, platformContext json.RawMessage) (*SendMessageResponse, error) {
	account, err := c.tokenStore.GetAccount(ctx, string(types.PlatformWhatsApp), platformAccountID)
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

	waMsg, ok := message.(types.WhatsAppMessage)
	if !ok {
		return nil, fmt.Errorf("whatsapp client expected types.WhatsAppMessage, got %T", message)
	}

	if account.Provider == ProviderTurn {
		return c.sendTurn(ctx, platformAccountID, account.Token, userID, waMsg)
	}
	token := account.Token

	req := WhatsAppSendRequest{
		MessagingProduct: "whatsapp",
		RecipientType:    "individual",
		To:               userID,
		WhatsAppMessage:  waMsg,
	}

	data, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal request: %w", err)
	}

	// WhatsApp Cloud API: POST /{phone_number_id}/messages
	url := fmt.Sprintf("%s/%s/messages", c.baseURL, platformAccountID)
	httpReq, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, &PlatformError{
			StatusCode: 0,
			Message:    fmt.Sprintf("HTTP request failed: %v", err),
			Retriable:  true,
		}
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("failed to read response body: %w", err)
	}

	if resp.StatusCode >= 400 {
		return nil, c.parseHTTPError(resp.StatusCode, body)
	}

	var waResp WhatsAppSendResponse
	if err := json.Unmarshal(body, &waResp); err != nil {
		return nil, fmt.Errorf("failed to unmarshal response: %w", err)
	}
	if waResp.Error != nil {
		return nil, &PlatformError{
			StatusCode: waResp.Error.Code,
			Message:    waResp.Error.Message,
			Retriable:  c.isRetriable(waResp.Error.Code),
		}
	}

	messageID := ""
	if len(waResp.Messages) > 0 {
		messageID = waResp.Messages[0].ID
	}
	return &SendMessageResponse{MessageID: messageID, Success: true}, nil
}

func (c *WhatsAppClient) parseHTTPError(statusCode int, body []byte) *PlatformError {
	var waResp WhatsAppSendResponse
	if err := json.Unmarshal(body, &waResp); err == nil && waResp.Error != nil {
		return &PlatformError{
			StatusCode: waResp.Error.Code,
			Message:    waResp.Error.Message,
			Retriable:  c.isRetriable(waResp.Error.Code),
		}
	}
	return &PlatformError{
		StatusCode: statusCode,
		Message:    string(body),
		Retriable:  isRetriableHTTPStatus(statusCode),
	}
}

// sendTurn sends through Turn's POST /v1/messages. Turn identifies the sending
// number by the token, so the account id is used only to pace.
//
// Errors that are not *PlatformError (no Turn URL configured, a Meta media id)
// are our own misconfiguration rather than the participant's: reportError tags
// them STATE_ACTIONS, so the conversation goes to ERROR, not BLOCKED.
func (c *WhatsAppClient) sendTurn(ctx context.Context, platformAccountID, token, userID string, msg types.WhatsAppMessage) (*SendMessageResponse, error) {
	if c.turnBaseURL == "" || c.turnPacer == nil {
		return nil, fmt.Errorf("account %s uses provider turn but the Turn client is not configured (TURN_BASE_URL)", platformAccountID)
	}

	data, err := buildTurnSendBody(userID, msg)
	if err != nil {
		return nil, fmt.Errorf("account %s: %w", platformAccountID, err)
	}

	if err := c.turnPacer.Wait(ctx, platformAccountID); err != nil {
		return nil, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, "POST", turnMessagesURL(c.turnBaseURL), bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, &PlatformError{
			StatusCode: 0,
			Message:    fmt.Sprintf("HTTP request failed: %v", err),
			Retriable:  true,
		}
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("failed to read response body: %w", err)
	}

	if resp.StatusCode >= 400 {
		retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
		return nil, classifyTurnError(resp.StatusCode, retryAfter, body, c.isRetriable)
	}

	messageID, err := parseTurnSuccess(body, c.isRetriable)
	if err != nil {
		return nil, err
	}
	return &SendMessageResponse{MessageID: messageID, Success: true}, nil
}

// PassThreadControl is a no-op for WhatsApp: the Cloud API has no thread-control
// / handoff primitive (unlike Messenger's pass_thread_control). Returning nil
// keeps a survey that hands off on WhatsApp from erroring the worker; a proper
// WhatsApp handoff mechanism is deferred.
func (c *WhatsAppClient) PassThreadControl(ctx context.Context, userID, platformAccountID, targetAppID, metadata string) error {
	return nil
}
