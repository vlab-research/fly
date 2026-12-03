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

// WhatsAppClient sends messages via the WhatsApp Cloud API, or via the partner
// provider an account's credentials name (waProviders). It mirrors
// MessengerClient: a configurable base URL per provider (pointed at a mock in
// tests), a TokenStore for the per-phone-number credential and provider, and a
// 30s HTTP client.
type WhatsAppClient struct {
	tokenStore TokenStore
	httpClient *http.Client
	retryCodes map[int]bool
	routes     map[Provider]waRoute
}

// waRoute is a provider as configured: where it is and how fast it may be sent to.
type waRoute struct {
	waProvider
	baseURL string
	pacer   *Pacer // nil: unpaced
}

// ProviderConfig is a partner provider's API root and its rate per number per
// minute, per replica; 0 leaves it unpaced.
type ProviderConfig struct {
	BaseURL       string
	RatePerMinute int
}

func newWARoute(p waProvider, cfg ProviderConfig) waRoute {
	route := waRoute{waProvider: p, baseURL: cfg.BaseURL}
	if cfg.RatePerMinute > 0 {
		route.pacer = NewPacer(cfg.RatePerMinute)
	}
	return route
}

// NewWhatsAppClient sends Meta accounts' messages to the Cloud API at baseURL,
// and partner providers' to their default API roots at their default rates
// until WithProviders says otherwise.
func NewWhatsAppClient(baseURL string, tokenStore TokenStore) *WhatsAppClient {
	routes := make(map[Provider]waRoute, len(waProviders))
	for name, p := range waProviders {
		routes[name] = newWARoute(p, ProviderConfig{BaseURL: p.defaultBaseURL, RatePerMinute: p.defaultRate})
	}
	routes[ProviderMeta] = newWARoute(waProviders[ProviderMeta], ProviderConfig{BaseURL: baseURL})
	return &WhatsAppClient{
		tokenStore: tokenStore,
		httpClient: &http.Client{Timeout: 30 * time.Second},
		routes:     routes,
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

// WithProviders configures partner providers (Config.Providers).
func (c *WhatsAppClient) WithProviders(configs map[Provider]ProviderConfig) *WhatsAppClient {
	for name, cfg := range configs {
		c.routes[name] = newWARoute(waProviders[name], cfg)
	}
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

	route, ok := c.routes[account.Provider]
	if !ok {
		return nil, fmt.Errorf("account %s: no WhatsApp send path for provider %q", platformAccountID, account.Provider)
	}

	data, err := route.body(userID, waMsg)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal request: %w", err)
	}

	// The account id paces even where the provider does not need it in the URL.
	if route.pacer != nil {
		if err := route.pacer.Wait(ctx, platformAccountID); err != nil {
			return nil, err
		}
	}

	httpReq, err := http.NewRequestWithContext(ctx, "POST", route.url(route.baseURL, platformAccountID), bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	route.auth(httpReq.Header, account.Token)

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

	retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	messageID, err := parseSendResponse(route.waProvider, resp.StatusCode, retryAfter, body, c.isRetriable)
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
