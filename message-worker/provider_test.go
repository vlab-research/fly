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

var helloText = types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}}

// ---- the provider table ----------------------------------------------------

func TestProviderURLs(t *testing.T) {
	assert.Equal(t, "http://graph/PHONE_1/messages", waProviders[ProviderMeta].url("http://graph", "PHONE_1"))
	assert.Equal(t, "https://whatsapp.turn.io/v1/messages", waProviders[ProviderTurn].url("https://whatsapp.turn.io", "WA"))
	assert.Equal(t, "http://facebot:3000/v1/messages", waProviders[ProviderTurn].url("http://facebot:3000/", "WA"))
	assert.Equal(t, "https://waba-v2.360dialog.io/messages", waProviders[ProviderD360].url("https://waba-v2.360dialog.io", "WA"))
	assert.Equal(t, "http://facebot:3000/d360/messages", waProviders[ProviderD360].url("http://facebot:3000/d360/", "WA"))
}

func TestBuildCloudSendBody(t *testing.T) {
	body, err := buildCloudSendBody("27123", helloText)
	require.NoError(t, err)
	assert.JSONEq(t,
		`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`,
		string(body))
}

func TestBuildTurnSendBody(t *testing.T) {
	cases := map[string]struct {
		msg  types.WhatsAppMessage
		want string
	}{
		"text": {
			msg:  types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}},
			want: `{"recipient_type":"individual","to":"27123","type":"text","text":{"body":"hi"}}`,
		},
		"image by link": {
			msg:  types.WhatsAppMessage{Type: "image", Image: &types.WhatsAppMedia{Link: "https://x/a.jpg", Caption: "c"}},
			want: `{"recipient_type":"individual","to":"27123","type":"image","image":{"link":"https://x/a.jpg","caption":"c"}}`,
		},
		// A media id reaching the Turn path was looked up for provider turn.
		"image by id": {
			msg:  types.WhatsAppMessage{Type: "image", Image: &types.WhatsAppMedia{ID: "turn-media-1"}},
			want: `{"recipient_type":"individual","to":"27123","type":"image","image":{"id":"turn-media-1"}}`,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := buildTurnSendBody("27123", tc.msg)
			require.NoError(t, err)
			assert.JSONEq(t, tc.want, string(got))
		})
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	cases := map[string]time.Duration{
		"":     0,
		"1":    time.Second,
		" 30 ": 30 * time.Second,
		"0":    0,
		"-5":   0,
		"soon": 0,
		now.Add(10 * time.Second).Format(http.TimeFormat):  10 * time.Second,
		now.Add(-10 * time.Second).Format(http.TimeFormat): 0,
	}
	for in, want := range cases {
		assert.Equal(t, want, parseRetryAfter(in, now), in)
	}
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

// ---- parseSendResponse -------------------------------------------------------

func TestParseSendResponse_Failures(t *testing.T) {
	retriable := func(code int) bool { return code == 131056 }
	cases := []struct {
		name       string
		provider   Provider
		status     int
		retryAfter time.Duration
		body       string
		wantCode   int
		wantRetry  bool
		wantMsg    string
	}{
		// Turn
		{"turn errors[] carries the meta code", ProviderTurn, 400,
			0, `{"errors":[{"code":131026,"title":"Message undeliverable","details":"recipient cannot receive"}]}`,
			131026, false, "Message undeliverable: recipient cannot receive"},
		{"turn errors[] retriable code", ProviderTurn, 400,
			0, `{"errors":[{"code":131056,"title":"pair rate limit"}]}`, 131056, true, "pair rate limit"},
		{"turn string code", ProviderTurn, 400,
			0, `{"errors":[{"code":"131047","title":"Re-engagement message"}]}`, 131047, false, "Re-engagement message"},
		{"turn graph error{}", ProviderTurn, 400,
			0, `{"error":{"message":"(#131026) undeliverable","type":"OAuthException","code":131026}}`, 131026, false, "(#131026) undeliverable"},
		{"turn 429 without a code is a throughput limit", ProviderTurn, 429,
			2 * time.Second, `rate limited`, throughputLimitCode, true, "rate limited"},
		{"turn 429 keeps a forwarded meta code", ProviderTurn, 429,
			0, `{"errors":[{"code":131048,"title":"spam rate limit"}]}`, 131048, true, "spam rate limit"},
		{"turn unparseable 5xx falls back to HTTP status", ProviderTurn, 503,
			0, `<html>bad gateway</html>`, 503, true, "<html>bad gateway</html>"},
		{"turn unparseable 401 is not retriable", ProviderTurn, 401,
			0, `{"detail":"invalid token"}`, 401, false, `{"detail":"invalid token"}`},

		// 360dialog
		{"360dialog graph error keeps its meta code", ProviderD360, 400,
			0, `{"error":{"message":"(#131047) Re-engagement message","type":"OAuthException","code":131047}}`,
			131047, false, "(#131047) Re-engagement message"},
		{"360dialog string error falls back to the HTTP status", ProviderD360, 400,
			0, `{"error":"Parameter value is not valid"}`, 400, false, "Parameter value is not valid"},
		{"360dialog 401 (bad key) is not retriable", ProviderD360, 401,
			0, `{"error":"Invalid api key"}`, 401, false, "Invalid api key"},
		{"360dialog 500 is retriable", ProviderD360, 500,
			0, `{"error":"internal error"}`, 500, true, "internal error"},
		{"360dialog 429 without a body", ProviderD360, 429,
			2 * time.Second, ``, throughputLimitCode, true, ""},
		{"360dialog 429 with a string error", ProviderD360, 429,
			0, `{"error":"Too many requests"}`, throughputLimitCode, true, "Too many requests"},
		{"360dialog numeric top-level code does not break decoding", ProviderD360, 400,
			0, `{"code":131026,"error":{"code":131026,"message":"undeliverable"}}`, 131026, false, "undeliverable"},

		// Meta: a 429 is not the partner rule; it is classified like any other status.
		{"meta graph error", ProviderMeta, 400,
			0, `{"error":{"message":"Invalid token","code":190}}`, 190, false, "Invalid token"},
		{"meta 429 with a code keeps it", ProviderMeta, 429,
			3 * time.Second, `{"error":{"message":"throughput","code":130429}}`, 130429, false, "throughput"},
		{"meta 429 without a body is an HTTP 429", ProviderMeta, 429,
			3 * time.Second, `oops`, 429, true, "oops"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseSendResponse(waProviders[tc.provider], tc.status, tc.retryAfter, []byte(tc.body), retriable)
			var got *PlatformError
			require.True(t, errors.As(err, &got), "want *PlatformError, got %T %v", err, err)
			assert.Equal(t, tc.wantCode, got.StatusCode)
			assert.Equal(t, tc.wantRetry, got.Retriable)
			assert.Equal(t, tc.wantMsg, got.Message)
			if tc.status == 429 && tc.provider != ProviderMeta {
				assert.Equal(t, tc.retryAfter, got.RetryAfter)
			} else {
				assert.Zero(t, got.RetryAfter)
			}
		})
	}
}

func TestParseSendResponse_Success(t *testing.T) {
	never := func(int) bool { return false }
	for name, body := range map[string]string{
		"meta":      waOKResponse,
		"360dialog": `{"messaging_product":"whatsapp","contacts":[{"input":"27123","wa_id":"27123"}],"messages":[{"id":"wamid.test","message_status":"accepted"}]}`,
		"turn":      `{"messages":[{"id":"wamid.test"}]}`,
	} {
		id, err := parseSendResponse(waProviders[Provider(name)], 200, 0, []byte(body), never)
		require.NoError(t, err, name)
		assert.Equal(t, "wamid.test", id, name)
	}

	id, err := parseSendResponse(waProviders[ProviderTurn], 201, 0, []byte(`{}`), never)
	require.NoError(t, err)
	assert.Empty(t, id)

	_, err = parseSendResponse(waProviders[ProviderMeta], 200, 0, []byte(`not json`), never)
	require.ErrorContains(t, err, "failed to unmarshal response")
	assert.False(t, IsPlatformError(err))
}

// A 2xx body carrying an error is that error. One with a Meta code blocks the
// participant as the code says; one without a code must not become a
// *PlatformError, which would leave the conversation BLOCKED with no code for
// dean to retry.
func TestParseSendResponse_ErrorIn2xx(t *testing.T) {
	never := func(int) bool { return false }
	for _, p := range []Provider{ProviderMeta, ProviderTurn, ProviderD360} {
		t.Run(string(p), func(t *testing.T) {
			_, err := parseSendResponse(waProviders[p], 200, 0, []byte(`{"error":{"code":131026,"message":"undeliverable"}}`), never)
			var pe *PlatformError
			require.True(t, errors.As(err, &pe))
			assert.Equal(t, 131026, pe.StatusCode)

			for _, codeless := range []string{
				`{"error":"something odd"}`,
				`{"error":{"message":"no code"}}`,
				`{"errors":[{"title":"no code"}]}`,
				`{"errors":[{"code":0,"title":"zero code"}]}`,
			} {
				_, err := parseSendResponse(waProviders[p], 200, 0, []byte(codeless), never)
				require.Error(t, err, codeless)
				assert.False(t, IsPlatformError(err), codeless)
			}
		})
	}
}

func TestParseSendResponse_InsufficientBalanceIsAnAccountError(t *testing.T) {
	_, err := parseSendResponse(waProviders[ProviderD360], 403, 0,
		[]byte(`{"code":"insufficient_balance","error":"Insufficient balance"}`), func(int) bool { return true })
	var ae *AccountError
	require.True(t, errors.As(err, &ae))
	assert.Equal(t, "insufficient_balance", ae.Reason)
	assert.Equal(t, ProviderD360, ae.Provider)
	assert.Contains(t, err.Error(), "Insufficient balance")
	assert.False(t, IsPlatformError(err), "an empty balance must go to ERROR, not BLOCKED")
	assert.False(t, IsRetriable(err))

	// Only 360dialog has this failure.
	_, err = parseSendResponse(waProviders[ProviderTurn], 403, 0,
		[]byte(`{"code":"insufficient_balance","error":"Insufficient balance"}`), func(int) bool { return true })
	assert.False(t, errors.As(err, &ae))
}

func TestRateLimitError(t *testing.T) {
	got := rateLimitError(0, "slow down", 3*time.Second)
	assert.Equal(t, &PlatformError{StatusCode: throughputLimitCode, Message: "slow down", Retriable: true, RetryAfter: 3 * time.Second}, got)

	kept := rateLimitError(131048, "spam rate limit", 0)
	assert.Equal(t, 131048, kept.StatusCode)
	assert.True(t, kept.Retriable)
}

// ---- HTTP: WhatsAppClient through each provider -----------------------------

type providerReq struct {
	path   string
	header http.Header
	body   []byte
}

// providerServer captures every request and answers with respond(w, n), n
// counting from 1.
type providerServer struct {
	server  *httptest.Server
	mu      sync.Mutex
	reqs    []providerReq
	respond func(w http.ResponseWriter, n int)
}

func newProviderServer(respond func(w http.ResponseWriter, n int)) *providerServer {
	s := &providerServer{respond: respond}
	s.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.reqs = append(s.reqs, providerReq{r.URL.Path, r.Header.Clone(), body})
		n := len(s.reqs)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		s.respond(w, n)
	}))
	return s
}

func (s *providerServer) requests() []providerReq {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]providerReq(nil), s.reqs...)
}

func answer(body string) func(http.ResponseWriter, int) {
	return func(w http.ResponseWriter, _ int) { _, _ = w.Write([]byte(body)) }
}

// providerClient sends every account through provider p at url, unpaced, with
// the Meta Cloud API at metaURL.
func providerClient(p Provider, url, metaURL string) *WhatsAppClient {
	store := NewStaticTokenStore("cred").WithProvider(p)
	return NewWhatsAppClient(metaURL, store).
		WithRetryCodes([]int{131056}).
		WithProviders(map[Provider]ProviderConfig{p: {BaseURL: url}})
}

func TestProviderSend_Request(t *testing.T) {
	cases := []struct {
		provider   Provider
		path       string
		authHeader string
		authValue  string
		body       string
	}{
		{ProviderTurn, "/v1/messages", "Authorization", "Bearer cred",
			`{"recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`},
		{ProviderD360, "/messages", "D360-API-KEY", "cred",
			`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`},
	}
	for _, tc := range cases {
		t.Run(string(tc.provider), func(t *testing.T) {
			srv := newProviderServer(answer(`{"messages":[{"id":"wamid.p"}]}`))
			defer srv.server.Close()

			resp, err := providerClient(tc.provider, srv.server.URL, "http://meta.invalid").
				SendMessage(context.Background(), "WA_P", "27123", helloText, nil)
			require.NoError(t, err)
			assert.Equal(t, &SendMessageResponse{MessageID: "wamid.p", Success: true}, resp)

			reqs := srv.requests()
			require.Len(t, reqs, 1)
			assert.Equal(t, tc.path, reqs[0].path, "the credential selects the number, not the path")
			assert.Equal(t, tc.authValue, reqs[0].header.Get(tc.authHeader))
			assert.Equal(t, "application/json", reqs[0].header.Get("Content-Type"))
			assert.JSONEq(t, tc.body, string(reqs[0].body))
		})
	}
}

// The Meta path is the same whatever partner providers are configured: same
// URL, headers and bytes, and nothing reaches a partner.
func TestMetaSend_UnchangedWithPartnersConfigured(t *testing.T) {
	for _, p := range []Provider{ProviderTurn, ProviderD360} {
		t.Run(string(p), func(t *testing.T) {
			partner := newProviderServer(answer(`{}`))
			defer partner.server.Close()
			meta := newCapturingWAServer(http.StatusOK, waOKResponse)
			defer meta.Close()

			client := NewWhatsAppClient(meta.server.URL, NewStaticTokenStore("meta-token")).
				WithProviders(map[Provider]ProviderConfig{p: {BaseURL: partner.server.URL, RatePerMinute: 60}})
			resp, err := client.SendMessage(context.Background(), "PHONE_1", "27123", helloText, nil)
			require.NoError(t, err)
			assert.Equal(t, "wamid.test", resp.MessageID)

			assert.Empty(t, partner.requests())
			require.Len(t, meta.paths, 1)
			assert.Equal(t, "/PHONE_1/messages", meta.paths[0])
			assert.Equal(t, "Bearer meta-token", meta.auth[0])
			assert.Equal(t,
				`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`,
				string(meta.bodies[0]))
		})
	}
}

func TestProviderSend_429IsRetriedAfterRetryAfter(t *testing.T) {
	for _, p := range []Provider{ProviderTurn, ProviderD360} {
		t.Run(string(p), func(t *testing.T) {
			srv := newProviderServer(func(w http.ResponseWriter, n int) {
				if n == 1 {
					w.Header().Set("Retry-After", "7")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				_, _ = w.Write([]byte(`{"messages":[{"id":"wamid.p"}]}`))
			})
			defer srv.server.Close()
			client := providerClient(p, srv.server.URL, "http://meta.invalid")

			cfg := RetryConfig{MaxAttempts: 3, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
			slept := recordSleeps(&cfg)
			attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
				_, e := client.SendMessage(context.Background(), "WA_P", "27123", helloText, nil)
				return e
			})
			require.NoError(t, err)
			assert.Equal(t, 2, attempts)
			assert.Equal(t, []time.Duration{7 * time.Second}, *slept)
		})
	}
}

func TestProviderSend_MetaBlockIsNotRetried(t *testing.T) {
	srv := newProviderServer(func(w http.ResponseWriter, _ int) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"code":131047,"message":"Re-engagement message"}}`))
	})
	defer srv.server.Close()
	client := providerClient(ProviderD360, srv.server.URL, "http://meta.invalid")

	cfg := RetryConfig{MaxAttempts: 3, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		_, e := client.SendMessage(context.Background(), "WA_P", "27123", helloText, nil)
		return e
	})
	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.Equal(t, 131047, pe.StatusCode)
	assert.Equal(t, 1, attempts)
}

func TestProviderSend_Pacing(t *testing.T) {
	srv := newProviderServer(answer(`{"messages":[{"id":"wamid.p"}]}`))
	defer srv.server.Close()

	// Turn is paced by default; 360dialog is not.
	assert.NotNil(t, NewWhatsAppClient("", nil).routes[ProviderTurn].pacer)
	assert.Nil(t, NewWhatsAppClient("", nil).routes[ProviderD360].pacer)
	assert.Nil(t, NewWhatsAppClient("", nil).routes[ProviderMeta].pacer)

	client := providerClient(ProviderTurn, srv.server.URL, "http://meta.invalid")
	pacer, slept := fakePacer(60)
	route := client.routes[ProviderTurn]
	route.pacer = pacer
	client.routes[ProviderTurn] = route
	for i := 0; i < 3; i++ {
		_, err := client.SendMessage(context.Background(), "WA_P", "27123", helloText, nil)
		require.NoError(t, err)
	}
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *slept)
	assert.Len(t, srv.requests(), 3)
}

// ---- worker -------------------------------------------------------------------

// An exhausted balance reaches botserver as STATE_ACTIONS (ERROR, which dean
// retries) after a single attempt.
func TestWorker_D360InsufficientBalanceReportsStateActions(t *testing.T) {
	srv := newProviderServer(func(w http.ResponseWriter, _ int) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"code":"insufficient_balance","error":"Insufficient balance"}`))
	})
	defer srv.server.Close()
	mockBot := newMockBotserver()
	defer mockBot.Close()

	client := providerClient(ProviderD360, srv.server.URL, "http://meta.invalid")
	w := NewWorker(map[types.PlatformType]MessageSender{types.PlatformWhatsApp: client}, &mockEventProducer{}, mockBot.URL(), zap.NewNop())

	cmd := types.SendMessageCommand{
		CommandID: "cmd_1", UserID: "27123", Platform: types.PlatformWhatsApp, PlatformAccountID: "WA_D360",
		Message: types.MessageContent{Type: types.MessageTypeText, Text: stringPtr("hi")},
	}
	err := w.processSendMessage(context.Background(), cmd)
	var ae *AccountError
	require.True(t, errors.As(err, &ae), "got %T %v", err, err)
	assert.Len(t, srv.requests(), 1)

	require.Len(t, mockBot.requests, 1)
	var event SyntheticEvent
	require.NoError(t, json.Unmarshal(mockBot.requests[0], &event))
	var report MachineReportValue
	require.NoError(t, json.Unmarshal(*event.Event.Value, &report))
	assert.Equal(t, "STATE_ACTIONS", report.Error.Tag)
	assert.Zero(t, report.Error.Code)
}

// ---- config -----------------------------------------------------------------

func TestLoadConfig_ProviderDefaultsAndValidation(t *testing.T) {
	for _, v := range requiredEnv {
		t.Setenv(v.name, "1")
	}
	for _, name := range []string{"TURN_BASE_URL", "TURN_RATE_PER_MINUTE", "D360_BASE_URL", "D360_RATE_PER_MINUTE"} {
		t.Setenv(name, "")
	}

	cfg, err := LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, map[Provider]ProviderConfig{
		ProviderTurn: {BaseURL: "https://whatsapp.turn.io", RatePerMinute: 60},
		ProviderD360: {BaseURL: "https://waba-v2.360dialog.io", RatePerMinute: 0},
	}, cfg.Providers)

	t.Setenv("TURN_BASE_URL", "http://facebot:3000")
	t.Setenv("TURN_RATE_PER_MINUTE", "600")
	t.Setenv("D360_BASE_URL", "http://facebot:3000/d360")
	t.Setenv("D360_RATE_PER_MINUTE", "4800")
	cfg, err = LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, map[Provider]ProviderConfig{
		ProviderTurn: {BaseURL: "http://facebot:3000", RatePerMinute: 600},
		ProviderD360: {BaseURL: "http://facebot:3000/d360", RatePerMinute: 4800},
	}, cfg.Providers)

	t.Setenv("TURN_RATE_PER_MINUTE", "0")
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "TURN_RATE_PER_MINUTE must be a positive integer")

	t.Setenv("TURN_RATE_PER_MINUTE", "60")
	t.Setenv("D360_RATE_PER_MINUTE", "-1")
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "D360_RATE_PER_MINUTE must be zero (unpaced) or a positive integer")
}
