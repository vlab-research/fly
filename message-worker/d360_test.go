package messageworker

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"

	"github.com/vlab-research/fly/message-worker/types"
)

// ---- pure functions -------------------------------------------------------

func TestD360MessagesURL(t *testing.T) {
	assert.Equal(t, "https://waba-v2.360dialog.io/messages", d360MessagesURL(DefaultD360BaseURL))
	assert.Equal(t, "http://facebot:3000/d360/messages", d360MessagesURL("http://facebot:3000/d360/"))
}

func TestBuildCloudSendBody_CarriesFields360dialogRequires(t *testing.T) {
	body, err := buildCloudSendBody("27123", types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}})
	require.NoError(t, err)
	assert.JSONEq(t,
		`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`,
		string(body))
}

func TestProviderError_DecodesObjectOrString(t *testing.T) {
	var obj, str providerError
	require.NoError(t, json.Unmarshal([]byte(`{"code":131047,"message":"Re-engagement message","type":"OAuthException"}`), &obj))
	assert.Equal(t, providerError{Code: 131047, Message: "Re-engagement message"}, obj)

	require.NoError(t, json.Unmarshal([]byte(`"Invalid recipient"`), &str))
	assert.Equal(t, providerError{Message: "Invalid recipient"}, str)

	var bad providerError
	assert.Error(t, json.Unmarshal([]byte(`42`), &bad))
}

func TestRateLimitError(t *testing.T) {
	got := rateLimitError(0, "slow down", 3*time.Second)
	assert.Equal(t, &PlatformError{StatusCode: throughputLimitCode, Message: "slow down", Retriable: true, RetryAfter: 3 * time.Second}, got)

	kept := rateLimitError(131048, "spam rate limit", 0)
	assert.Equal(t, 131048, kept.StatusCode)
	assert.True(t, kept.Retriable)
}

func TestClassifyD360Error(t *testing.T) {
	retriable := func(code int) bool { return code == 131056 }
	cases := []struct {
		name       string
		status     int
		retryAfter time.Duration
		body       string
		wantCode   int
		wantRetry  bool
		wantMsg    string
	}{
		{
			name: "graph error keeps its meta code", status: 400,
			body:     `{"error":{"message":"(#131047) Re-engagement message","type":"OAuthException","code":131047}}`,
			wantCode: 131047, wantRetry: false, wantMsg: "(#131047) Re-engagement message",
		},
		{
			name: "graph error with a retriable code", status: 400,
			body:     `{"error":{"message":"pair rate limit","code":131056}}`,
			wantCode: 131056, wantRetry: true, wantMsg: "pair rate limit",
		},
		{
			name: "string error falls back to the HTTP status", status: 400,
			body:     `{"error":"Parameter value is not valid"}`,
			wantCode: 400, wantRetry: false, wantMsg: "Parameter value is not valid",
		},
		{
			name: "string error 401 (bad key) is not retriable", status: 401,
			body:     `{"error":"Invalid api key"}`,
			wantCode: 401, wantRetry: false, wantMsg: "Invalid api key",
		},
		{
			name: "string error 500 is retriable", status: 500,
			body:     `{"error":"internal error"}`,
			wantCode: 500, wantRetry: true, wantMsg: "internal error",
		},
		{
			name: "403 sending blocked is a plain 403", status: 403,
			body:     `{"error":"Sending is blocked for this number"}`,
			wantCode: 403, wantRetry: false, wantMsg: "Sending is blocked for this number",
		},
		{
			name: "429 without a body is a throughput limit", status: 429, retryAfter: 2 * time.Second,
			body:     ``,
			wantCode: throughputLimitCode, wantRetry: true, wantMsg: "",
		},
		{
			name: "429 with a string error", status: 429,
			body:     `{"error":"Too many requests"}`,
			wantCode: throughputLimitCode, wantRetry: true, wantMsg: "Too many requests",
		},
		{
			name: "429 keeps a forwarded meta code", status: 429,
			body:     `{"error":{"message":"spam rate limit","code":131048}}`,
			wantCode: 131048, wantRetry: true, wantMsg: "spam rate limit",
		},
		{
			name: "unparseable 502 falls back to HTTP status", status: 502,
			body:     `<html>bad gateway</html>`,
			wantCode: 502, wantRetry: true, wantMsg: "<html>bad gateway</html>",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := classifyD360Error(tc.status, tc.retryAfter, []byte(tc.body), retriable)
			var got *PlatformError
			require.True(t, errors.As(err, &got), "want *PlatformError, got %T %v", err, err)
			assert.Equal(t, tc.wantCode, got.StatusCode)
			assert.Equal(t, tc.wantRetry, got.Retriable)
			assert.Equal(t, tc.wantMsg, got.Message)
			if tc.status == 429 {
				assert.Equal(t, tc.retryAfter, got.RetryAfter)
			} else {
				assert.Zero(t, got.RetryAfter)
			}
		})
	}
}

func TestClassifyD360Error_InsufficientBalanceIsNotAPlatformError(t *testing.T) {
	err := classifyD360Error(403, 0, []byte(`{"code":"insufficient_balance","error":"Insufficient balance"}`), func(int) bool { return true })
	require.ErrorIs(t, err, ErrD360InsufficientBalance)
	assert.False(t, IsPlatformError(err), "an empty balance must go to ERROR, not BLOCKED")
	assert.False(t, IsRetriable(err))
	assert.Contains(t, err.Error(), "Insufficient balance")
}

func TestClassifyD360Error_NumericCodeDoesNotBreakDecoding(t *testing.T) {
	err := classifyD360Error(400, 0, []byte(`{"code":131026,"error":{"code":131026,"message":"undeliverable"}}`), func(int) bool { return false })
	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.Equal(t, 131026, pe.StatusCode)
}

func TestParseD360Success(t *testing.T) {
	retriable := func(code int) bool { return false }

	id, err := parseD360Success([]byte(`{"messaging_product":"whatsapp","contacts":[{"input":"27123","wa_id":"27123"}],"messages":[{"id":"wamid.360","message_status":"accepted"}]}`), retriable)
	require.NoError(t, err)
	assert.Equal(t, "wamid.360", id)

	_, err = parseD360Success([]byte(`{"error":{"code":131026,"message":"undeliverable"}}`), retriable)
	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.Equal(t, 131026, pe.StatusCode)

	_, err = parseD360Success([]byte(`{"error":"something odd"}`), retriable)
	require.Error(t, err)
	assert.False(t, IsPlatformError(err))
}

// ---- HTTP: WhatsAppClient through 360dialog --------------------------------

type d360Req struct {
	path, apiKey, auth, contentType string
	body                            []byte
}

type d360Server struct {
	server  *httptest.Server
	mu      sync.Mutex
	reqs    []d360Req
	respond func(w http.ResponseWriter, n int)
}

func newD360Server(respond func(w http.ResponseWriter, n int)) *d360Server {
	s := &d360Server{respond: respond}
	s.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.reqs = append(s.reqs, d360Req{r.URL.Path, r.Header.Get("D360-API-KEY"), r.Header.Get("Authorization"), r.Header.Get("Content-Type"), body})
		n := len(s.reqs)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		s.respond(w, n)
	}))
	return s
}

func (s *d360Server) requests() []d360Req {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]d360Req(nil), s.reqs...)
}

func d360OK(w http.ResponseWriter, _ int) {
	_, _ = w.Write([]byte(`{"messaging_product":"whatsapp","contacts":[{"input":"27123","wa_id":"27123"}],"messages":[{"id":"wamid.d360","message_status":"accepted"}]}`))
}

func newD360Client(url string, ratePerMinute int) *WhatsAppClient {
	store := NewStaticTokenStore("d360-key").WithProvider(ProviderD360)
	return NewWhatsAppClient("http://meta.invalid", store).
		WithRetryCodes([]int{131056}).
		WithD360(url, ratePerMinute)
}

func TestD360Send_Text(t *testing.T) {
	srv := newD360Server(d360OK)
	defer srv.server.Close()

	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}}
	resp, err := newD360Client(srv.server.URL, 0).SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
	require.NoError(t, err)
	assert.Equal(t, &SendMessageResponse{MessageID: "wamid.d360", Success: true}, resp)

	reqs := srv.requests()
	require.Len(t, reqs, 1)
	r := reqs[0]
	assert.Equal(t, "/messages", r.path, "no phone number in the path: the key selects the number")
	assert.Equal(t, "d360-key", r.apiKey)
	assert.Empty(t, r.auth, "360dialog authenticates by D360-API-KEY, not Bearer")
	assert.Equal(t, "application/json", r.contentType)
	assert.JSONEq(t,
		`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`,
		string(r.body))
}

func TestD360Send_MediaByLinkPassesThrough(t *testing.T) {
	srv := newD360Server(d360OK)
	defer srv.server.Close()

	msg := types.WhatsAppMessage{Type: "image", Image: &types.WhatsAppMedia{Link: "https://media.example.com/a/x.png"}}
	_, err := newD360Client(srv.server.URL, 0).SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
	require.NoError(t, err)
	assert.JSONEq(t,
		`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"image","image":{"link":"https://media.example.com/a/x.png"}}`,
		string(srv.requests()[0].body))
}

func TestD360Send_429IsRetriedAfterRetryAfter(t *testing.T) {
	srv := newD360Server(func(w http.ResponseWriter, n int) {
		if n == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"Too many requests"}`))
			return
		}
		d360OK(w, n)
	})
	defer srv.server.Close()
	client := newD360Client(srv.server.URL, 0)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	cfg := RetryConfig{MaxAttempts: 3, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	start := time.Now()
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		_, e := client.SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
		return e
	})
	require.NoError(t, err)
	assert.Equal(t, 2, attempts)
	assert.GreaterOrEqual(t, time.Since(start), time.Second)
}

func TestD360Send_GraphBlockIsNotRetried(t *testing.T) {
	srv := newD360Server(func(w http.ResponseWriter, _ int) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"code":131047,"message":"Re-engagement message"}}`))
	})
	defer srv.server.Close()
	client := newD360Client(srv.server.URL, 0)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	cfg := RetryConfig{MaxAttempts: 3, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		_, e := client.SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
		return e
	})
	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.Equal(t, 131047, pe.StatusCode)
	assert.Equal(t, 1, attempts)
}

func TestD360Send_NotConfiguredFailsLoud(t *testing.T) {
	store := NewStaticTokenStore("d360-key").WithProvider(ProviderD360)
	client := NewWhatsAppClient("http://meta.invalid", store)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	_, err := client.SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "D360_BASE_URL")
	assert.False(t, IsPlatformError(err))
}

func TestD360Send_UnpacedByDefault_PacedWhenConfigured(t *testing.T) {
	srv := newD360Server(d360OK)
	defer srv.server.Close()
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	assert.Nil(t, newD360Client(srv.server.URL, 0).d360Pacer)

	client := newD360Client(srv.server.URL, 60)
	pacer, slept := fakePacer(60)
	client.d360Pacer = pacer
	for i := 0; i < 3; i++ {
		_, err := client.SendMessage(context.Background(), "WA_D360", "27123", msg, nil)
		require.NoError(t, err)
	}
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *slept)
	assert.Len(t, srv.requests(), 3)
}

// The Meta path must not change at all when the 360dialog client is
// configured: same URL, same headers, same bytes.
func TestMetaSend_UnchangedWithD360Configured(t *testing.T) {
	d360 := newD360Server(d360OK)
	defer d360.server.Close()
	meta := newCapturingWAServer(http.StatusOK, waOKResponse)
	defer meta.Close()

	client := NewWhatsAppClient(meta.server.URL, NewStaticTokenStore("meta-token")).
		WithD360(d360.server.URL, 0)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}}

	_, err := client.SendMessage(context.Background(), "PHONE_1", "27123", msg, nil)
	require.NoError(t, err)
	assert.Empty(t, d360.requests())
	require.Len(t, meta.paths, 1)
	assert.Equal(t, "/PHONE_1/messages", meta.paths[0])
	assert.Equal(t, "Bearer meta-token", meta.auth[0])
}

// ---- worker: error state and media --------------------------------------

// An exhausted balance reaches botserver as STATE_ACTIONS (ERROR, which dean
// retries) after a single attempt.
func TestWorker_D360InsufficientBalanceReportsStateActions(t *testing.T) {
	srv := newD360Server(func(w http.ResponseWriter, _ int) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"code":"insufficient_balance","error":"Insufficient balance"}`))
	})
	defer srv.server.Close()
	mockBot := newMockBotserver()
	defer mockBot.Close()

	clients := map[types.PlatformType]MessageSender{types.PlatformWhatsApp: newD360Client(srv.server.URL, 0)}
	w := NewWorker(clients, &mockEventProducer{}, mockBot.URL(), zap.NewNop())

	cmd := types.SendMessageCommand{
		CommandID: "cmd_1", UserID: "27123", Platform: types.PlatformWhatsApp, PlatformAccountID: "WA_D360",
		Message: types.MessageContent{Type: types.MessageTypeText, Text: stringPtr("hi")},
	}
	err := w.processSendMessage(context.Background(), cmd)
	require.ErrorIs(t, err, ErrD360InsufficientBalance)
	assert.Len(t, srv.requests(), 1)

	require.Len(t, mockBot.requests, 1)
	var event SyntheticEvent
	require.NoError(t, json.Unmarshal(mockBot.requests[0], &event))
	var report MachineReportValue
	require.NoError(t, json.Unmarshal(*event.Event.Value, &report))
	assert.Equal(t, "STATE_ACTIONS", report.Error.Tag)
	assert.Zero(t, report.Error.Code)
}

func TestLinkOnlyProvider(t *testing.T) {
	assert.True(t, linkOnlyProvider(ProviderD360))
	assert.False(t, linkOnlyProvider(ProviderMeta))
	assert.False(t, linkOnlyProvider(ProviderTurn))
}

type stubAccounts struct {
	account Account
	err     error
}

func (s stubAccounts) GetAccount(ctx context.Context, platform, platformAccountID string) (Account, error) {
	return s.account, s.err
}

func TestResolveMedia_D360AccountSkipsHandleLookupAndSendsByLink(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "platform_media_123"}}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, true).WithAccounts(stubAccounts{account: Account{Token: "k", Provider: ProviderD360}})

	require.NoError(t, w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL)))
	assert.Zero(t, store.calls, "no handle lookup for a 360dialog account")
	msg := sender.lastMessage.(types.WhatsAppMessage)
	require.NotNil(t, msg.Image)
	assert.Equal(t, testAssetURL, msg.Image.Link)
	assert.Empty(t, msg.Image.ID)
}

func TestResolveMedia_MetaAccountStillSendsByID(t *testing.T) {
	for name, accounts := range map[string]AccountLookup{
		"meta account":         stubAccounts{account: Account{Token: "k", Provider: ProviderMeta}},
		"account lookup fails": stubAccounts{err: errors.New("db down")},
	} {
		t.Run(name, func(t *testing.T) {
			store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "platform_media_123"}}
			sender := &capturingMessageSender{}
			w := newMediaWorker(t, sender, store, true).WithAccounts(accounts)

			require.NoError(t, w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL)))
			assert.Equal(t, 1, store.calls)
			assert.Equal(t, "platform_media_123", sender.lastMessage.(types.WhatsAppMessage).Image.ID)
		})
	}
}

// ---- config -----------------------------------------------------------------

func TestLoadConfig_D360DefaultsAndValidation(t *testing.T) {
	for _, v := range requiredEnv {
		t.Setenv(v.name, "1")
	}
	t.Setenv("D360_BASE_URL", "")
	t.Setenv("D360_RATE_PER_MINUTE", "")

	cfg, err := LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, "https://waba-v2.360dialog.io", cfg.D360BaseURL)
	assert.Equal(t, 0, cfg.D360RatePerMinute)

	t.Setenv("D360_BASE_URL", "http://facebot:3000/d360")
	t.Setenv("D360_RATE_PER_MINUTE", "4800")
	cfg, err = LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, "http://facebot:3000/d360", cfg.D360BaseURL)
	assert.Equal(t, 4800, cfg.D360RatePerMinute)

	t.Setenv("D360_RATE_PER_MINUTE", "-1")
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "D360_RATE_PER_MINUTE")
}
