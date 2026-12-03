package messageworker

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/vlab-research/fly/message-worker/types"
)

// waProvider is everything that differs between the APIs a WhatsApp number
// can be sent through. WhatsAppClient.SendMessage and parseSendResponse are
// shared by all of them. API facts and their sources are in
// documentation/turn-whatsapp.md and documentation/360dialog-whatsapp.md.
type waProvider struct {
	// Config is read from <envPrefix>_BASE_URL and <envPrefix>_RATE_PER_MINUTE;
	// empty for Meta, whose URL is WHATSAPP_GRAPH_URL.
	envPrefix      string
	defaultBaseURL string
	// defaultRate is sends per minute per number, per replica; 0 is unpaced.
	defaultRate int
	// mustPace refuses a rate of 0.
	mustPace bool

	url  func(baseURL, accountID string) string
	auth func(h http.Header, credential string)
	body func(to string, msg types.WhatsAppMessage) ([]byte, error)

	// ownRateLimit: a 429 is the provider's own per-number limit, retried
	// after its Retry-After (rateLimitError). Meta's 429s are classified like
	// any other failure: its account-wide limits are deliberately not retried
	// in the worker (WHATSAPP_RETRY_CODES in devops/values).
	ownRateLimit bool
	// accountError recognises a failure that belongs to the sending account
	// rather than the participant; nil when the provider has none.
	accountError func(status int, r sendResponse, message string) error
}

var waProviders = map[Provider]waProvider{
	ProviderMeta: {
		url: func(baseURL, accountID string) string {
			return fmt.Sprintf("%s/%s/messages", baseURL, accountID)
		},
		auth: bearerAuth,
		body: buildCloudSendBody,
	},

	// Turn identifies the number by its token, so no number is in the path.
	// Its documented default limit is 60 calls a minute per number.
	ProviderTurn: {
		envPrefix:      "TURN",
		defaultBaseURL: "https://whatsapp.turn.io",
		defaultRate:    60,
		mustPace:       true,
		url:            func(baseURL, _ string) string { return strings.TrimRight(baseURL, "/") + "/v1/messages" },
		auth:           bearerAuth,
		body:           buildTurnSendBody,
		ownRateLimit:   true,
	},

	// 360dialog takes the Cloud API body as is; the API key selects the number.
	// It allows 80 msg/s per number by default, as the Cloud API does, so it
	// is unpaced like Meta and its 429s are retried after Retry-After.
	ProviderD360: {
		envPrefix:      "D360",
		defaultBaseURL: "https://waba-v2.360dialog.io",
		url:            func(baseURL, _ string) string { return strings.TrimRight(baseURL, "/") + "/messages" },
		auth:           func(h http.Header, key string) { h.Set("D360-API-KEY", key) },
		body:           buildCloudSendBody,
		ownRateLimit:   true,
		accountError:   d360AccountError,
	},
}

func bearerAuth(h http.Header, token string) {
	h.Set("Authorization", "Bearer "+token)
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

func buildCloudSendBody(to string, msg types.WhatsAppMessage) ([]byte, error) {
	return json.Marshal(WhatsAppSendRequest{
		MessagingProduct: "whatsapp",
		RecipientType:    "individual",
		To:               to,
		WhatsAppMessage:  msg,
	})
}

// turnSendRequest is the Cloud API body without messaging_product, which no
// Turn example carries.
type turnSendRequest struct {
	RecipientType string `json:"recipient_type,omitempty"`
	To            string `json:"to"`
	types.WhatsAppMessage
}

func buildTurnSendBody(to string, msg types.WhatsAppMessage) ([]byte, error) {
	return json.Marshal(turnSendRequest{RecipientType: "individual", To: to, WhatsAppMessage: msg})
}

// d360AccountError recognises 360dialog's 403 {"code":"insufficient_balance"}:
// the client's prepaid balance has run out.
func d360AccountError(status int, r sendResponse, message string) error {
	var code string
	if json.Unmarshal(r.Code, &code) != nil || code != "insufficient_balance" {
		return nil
	}
	return &AccountError{
		Provider: ProviderD360,
		Reason:   "insufficient_balance",
		Message:  fmt.Sprintf("the prepaid balance is exhausted; the account owner must top it up (HTTP %d: %s)", status, message),
	}
}
