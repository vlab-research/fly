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

	"github.com/vlab-research/fly/message-worker/types"
)

// ---- pure functions -------------------------------------------------------

func TestParseProvider(t *testing.T) {
	cases := []struct {
		raw     string
		want    Provider
		wantErr bool
	}{
		{"", ProviderMeta, false},
		{"meta", ProviderMeta, false},
		{"turn", ProviderTurn, false},
		{"360dialog", ProviderD360, false},
		{"Turn", "", true},
		{"360Dialog", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			got, err := ParseProvider(tc.raw)
			if tc.wantErr {
				require.ErrorIs(t, err, ErrUnknownProvider)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestTurnMessagesURL(t *testing.T) {
	assert.Equal(t, "https://whatsapp.turn.io/v1/messages", turnMessagesURL("https://whatsapp.turn.io"))
	assert.Equal(t, "http://facebot:3000/v1/messages", turnMessagesURL("http://facebot:3000/"))
}

func TestBuildTurnSendBody(t *testing.T) {
	cases := []struct {
		name string
		msg  types.WhatsAppMessage
		want string
	}{
		{
			name: "text",
			msg:  types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}},
			want: `{"recipient_type":"individual","to":"27123","type":"text","text":{"body":"hi"}}`,
		},
		{
			name: "image by link",
			msg:  types.WhatsAppMessage{Type: "image", Image: &types.WhatsAppMedia{Link: "https://x/a.jpg", Caption: "c"}},
			want: `{"recipient_type":"individual","to":"27123","type":"image","image":{"link":"https://x/a.jpg","caption":"c"}}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := buildTurnSendBody("27123", tc.msg)
			require.NoError(t, err)
			assert.JSONEq(t, tc.want, string(got))
			assert.NotContains(t, string(got), "messaging_product")
		})
	}
}

func TestBuildTurnSendBody_RefusesMetaMediaIDs(t *testing.T) {
	for name, msg := range map[string]types.WhatsAppMessage{
		"image":    {Type: "image", Image: &types.WhatsAppMedia{ID: "meta-1"}},
		"video":    {Type: "video", Video: &types.WhatsAppMedia{ID: "meta-1"}},
		"audio":    {Type: "audio", Audio: &types.WhatsAppMedia{ID: "meta-1"}},
		"document": {Type: "document", Document: &types.WhatsAppMedia{ID: "meta-1", Filename: "f.pdf"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := buildTurnSendBody("27123", msg)
			require.ErrorIs(t, err, ErrTurnMediaHandle)
			assert.False(t, IsPlatformError(err), "a Meta id on Turn is our misconfiguration, not the participant's")
		})
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		in   string
		want time.Duration
	}{
		{"", 0},
		{"1", time.Second},
		{" 30 ", 30 * time.Second},
		{"0", 0},
		{"-5", 0},
		{"soon", 0},
		{now.Add(10 * time.Second).Format(http.TimeFormat), 10 * time.Second},
		{now.Add(-10 * time.Second).Format(http.TimeFormat), 0},
	}
	for _, tc := range cases {
		t.Run(tc.in, func(t *testing.T) {
			assert.Equal(t, tc.want, parseRetryAfter(tc.in, now))
		})
	}
}

func TestClassifyTurnError(t *testing.T) {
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
			name: "turn errors[] carries the meta code", status: 400,
			body:     `{"errors":[{"code":131026,"title":"Message undeliverable","details":"recipient cannot receive"}]}`,
			wantCode: 131026, wantRetry: false, wantMsg: "Message undeliverable: recipient cannot receive",
		},
		{
			name: "turn errors[] retriable code", status: 400,
			body:     `{"errors":[{"code":131056,"title":"pair rate limit"}]}`,
			wantCode: 131056, wantRetry: true, wantMsg: "pair rate limit",
		},
		{
			name: "string code", status: 400,
			body:     `{"errors":[{"code":"131047","title":"Re-engagement message"}]}`,
			wantCode: 131047, wantRetry: false, wantMsg: "Re-engagement message",
		},
		{
			name: "graph error{}", status: 400,
			body:     `{"error":{"message":"(#131026) undeliverable","type":"OAuthException","code":131026}}`,
			wantCode: 131026, wantRetry: false, wantMsg: "(#131026) undeliverable",
		},
		{
			name: "429 without a code is a throughput limit, retriable", status: 429, retryAfter: 2 * time.Second,
			body:     `rate limited`,
			wantCode: throughputLimitCode, wantRetry: true, wantMsg: "rate limited",
		},
		{
			name: "429 keeps a forwarded meta code and is still retriable", status: 429,
			body:     `{"errors":[{"code":131048,"title":"spam rate limit"}]}`,
			wantCode: 131048, wantRetry: true, wantMsg: "spam rate limit",
		},
		{
			name: "unparseable 5xx falls back to HTTP status", status: 503,
			body:     `<html>bad gateway</html>`,
			wantCode: 503, wantRetry: true, wantMsg: "<html>bad gateway</html>",
		},
		{
			name: "unparseable 401 is not retriable", status: 401,
			body:     `{"detail":"invalid token"}`,
			wantCode: 401, wantRetry: false, wantMsg: `{"detail":"invalid token"}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyTurnError(tc.status, tc.retryAfter, []byte(tc.body), retriable)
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

func TestReserveSlot(t *testing.T) {
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name     string
		now      time.Time
		earliest time.Time
		wantWait time.Duration
		wantNext time.Time
	}{
		{"first call", t0, time.Time{}, 0, t0.Add(time.Second)},
		{"idle key", t0, t0.Add(-time.Minute), 0, t0.Add(time.Second)},
		{"too soon", t0, t0.Add(400 * time.Millisecond), 400 * time.Millisecond, t0.Add(1400 * time.Millisecond)},
		{"exactly on time", t0, t0, 0, t0.Add(time.Second)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wait, next := reserveSlot(tc.now, tc.earliest, time.Second)
			assert.Equal(t, tc.wantWait, wait)
			assert.Equal(t, tc.wantNext, next)
		})
	}
}

func TestNextWait(t *testing.T) {
	assert.Equal(t, 200*time.Millisecond, nextWait(200*time.Millisecond, 0))
	assert.Equal(t, 2*time.Second, nextWait(200*time.Millisecond, 2*time.Second))
	assert.Equal(t, time.Second, nextWait(time.Second, 500*time.Millisecond))
}

// ---- pacer ----------------------------------------------------------------

// fakePacer returns a Pacer on a frozen clock that records requested sleeps
// instead of sleeping.
func fakePacer(rate int) (*Pacer, *[]time.Duration) {
	p := NewPacer(rate)
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return t0 }
	var mu sync.Mutex
	slept := []time.Duration{}
	p.sleep = func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		defer mu.Unlock()
		slept = append(slept, d)
		return nil
	}
	return p, &slept
}

func TestPacer_SpacesCallsPerKey(t *testing.T) {
	p, slept := fakePacer(60)
	ctx := context.Background()

	for i := 0; i < 3; i++ {
		require.NoError(t, p.Wait(ctx, "acct-A"))
	}
	require.NoError(t, p.Wait(ctx, "acct-B"))

	// acct-A: immediate, then 1s, then 2s. acct-B is independent: immediate,
	// so no sleep is recorded for it.
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *slept)
}

func TestPacer_RateSetsInterval(t *testing.T) {
	p, slept := fakePacer(120)
	ctx := context.Background()
	require.NoError(t, p.Wait(ctx, "k"))
	require.NoError(t, p.Wait(ctx, "k"))
	assert.Equal(t, []time.Duration{500 * time.Millisecond}, *slept)
}

func TestPacer_RespectsContext(t *testing.T) {
	p := NewPacer(1) // one call a minute
	ctx, cancel := context.WithCancel(context.Background())
	require.NoError(t, p.Wait(ctx, "k"))
	cancel()
	assert.ErrorIs(t, p.Wait(ctx, "k"), context.Canceled)
}

// ---- retry honours Retry-After -------------------------------------------

func TestRetryWithBackoff_HonoursRetryAfter(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 2, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	calls := 0
	start := time.Now()
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		calls++
		if calls == 1 {
			return &PlatformError{StatusCode: 130429, Retriable: true, RetryAfter: 60 * time.Millisecond}
		}
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, 2, attempts)
	assert.GreaterOrEqual(t, time.Since(start), 60*time.Millisecond)
}

func TestRetryWithBackoff_RetryAfterBeyondBudgetStops(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 5, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond, MaxElapsed: 50 * time.Millisecond}
	calls := 0
	_, err := RetryWithBackoff(context.Background(), cfg, func() error {
		calls++
		return &PlatformError{StatusCode: 130429, Retriable: true, RetryAfter: time.Hour}
	})
	require.Error(t, err)
	assert.Equal(t, 1, calls, "a Retry-After past the budget must not be slept on")
}

// ---- HTTP: WhatsAppClient through Turn -----------------------------------

type turnServer struct {
	server *httptest.Server
	mu     sync.Mutex
	reqs   []capturedReq
	// respond is called per request; it writes the response.
	respond func(w http.ResponseWriter, n int)
}

type capturedReq struct {
	method, path, auth, contentType string
	body                            []byte
}

func newTurnServer(respond func(w http.ResponseWriter, n int)) *turnServer {
	s := &turnServer{respond: respond}
	s.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.reqs = append(s.reqs, capturedReq{r.Method, r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type"), body})
		n := len(s.reqs)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		s.respond(w, n)
	}))
	return s
}

func turnOK(w http.ResponseWriter, _ int) {
	_, _ = w.Write([]byte(`{"messages":[{"id":"gBEGkYiEB1VXAglK1ZEqA1YKPrU"}]}`))
}

func newTurnClient(url string) *WhatsAppClient {
	store := NewStaticTokenStore("turn-token").WithProvider(ProviderTurn)
	return NewWhatsAppClient("http://meta.invalid", store).
		WithRetryCodes([]int{131056}).
		WithTurn(url, 6000)
}

func TestTurnSend_Text(t *testing.T) {
	srv := newTurnServer(turnOK)
	defer srv.server.Close()

	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}}
	resp, err := newTurnClient(srv.server.URL).SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
	require.NoError(t, err)
	assert.Equal(t, &SendMessageResponse{MessageID: "gBEGkYiEB1VXAglK1ZEqA1YKPrU", Success: true}, resp)

	require.Len(t, srv.reqs, 1)
	r := srv.reqs[0]
	assert.Equal(t, "POST", r.method)
	assert.Equal(t, "/v1/messages", r.path, "no phone number in the path: Turn identifies the number by token")
	assert.Equal(t, "Bearer turn-token", r.auth)
	assert.Equal(t, "application/json", r.contentType)
	assert.JSONEq(t, `{"recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`, string(r.body))
}

func TestTurnSend_Interactive(t *testing.T) {
	buttons := types.WhatsAppMessage{Type: "interactive", Interactive: &types.WhatsAppInteractive{
		Type: "button",
		Body: types.WhatsAppText{Text: "Pick one"},
		Action: types.WhatsAppAction{Buttons: []types.WhatsAppButton{
			{Type: "reply", Reply: types.WhatsAppButtonReply{ID: `{"value":"y","ref":"q1"}`, Title: "Yes"}},
			{Type: "reply", Reply: types.WhatsAppButtonReply{ID: `{"value":"n","ref":"q1"}`, Title: "No"}},
		}},
	}}
	list := types.WhatsAppMessage{Type: "interactive", Interactive: &types.WhatsAppInteractive{
		Type: "list",
		Body: types.WhatsAppText{Text: "Pick a region"},
		Action: types.WhatsAppAction{Button: "Choose", Sections: []types.WhatsAppSection{{
			Rows: []types.WhatsAppRow{{ID: "r1", Title: "North"}, {ID: "r2", Title: "South"}},
		}}},
	}}

	for name, msg := range map[string]types.WhatsAppMessage{"button": buttons, "list": list} {
		t.Run(name, func(t *testing.T) {
			srv := newTurnServer(turnOK)
			defer srv.server.Close()

			_, err := newTurnClient(srv.server.URL).SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
			require.NoError(t, err)
			require.Len(t, srv.reqs, 1)

			// The interactive object is exactly the Cloud API one.
			var got map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(srv.reqs[0].body, &got))
			wantInteractive, _ := json.Marshal(msg.Interactive)
			assert.JSONEq(t, string(wantInteractive), string(got["interactive"]))
			assert.JSONEq(t, `"interactive"`, string(got["type"]))
			assert.JSONEq(t, `"27123"`, string(got["to"]))
			_, hasProduct := got["messaging_product"]
			assert.False(t, hasProduct)
		})
	}
}

func TestTurnSend_ErrorsArrayBecomesPlatformError(t *testing.T) {
	srv := newTurnServer(func(w http.ResponseWriter, _ int) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"errors":[{"code":131026,"title":"Message undeliverable","details":"x"}]}`))
	})
	defer srv.server.Close()

	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}
	_, err := newTurnClient(srv.server.URL).SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)

	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.Equal(t, 131026, pe.StatusCode, "the Meta code drives BLOCKED and dean exactly as on the Cloud API")
	assert.False(t, pe.Retriable)
}

func TestTurnSend_429IsRetriedAfterRetryAfter(t *testing.T) {
	srv := newTurnServer(func(w http.ResponseWriter, n int) {
		if n == 1 {
			w.Header().Set("Retry-After", "1")
			w.Header().Set("X-Ratelimit-Bucket", "text")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		turnOK(w, n)
	})
	defer srv.server.Close()
	client := newTurnClient(srv.server.URL)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	// A single call surfaces the classified 429.
	_, err := client.SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
	var pe *PlatformError
	require.True(t, errors.As(err, &pe))
	assert.True(t, pe.Retriable)
	assert.Equal(t, throughputLimitCode, pe.StatusCode)
	assert.Equal(t, time.Second, pe.RetryAfter)

	// Through the worker's retry loop, the retry waits out Retry-After and lands.
	srv.mu.Lock()
	srv.reqs = nil
	srv.mu.Unlock()
	cfg := RetryConfig{MaxAttempts: 3, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	start := time.Now()
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		_, e := client.SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
		return e
	})
	require.NoError(t, err)
	assert.Equal(t, 2, attempts)
	assert.GreaterOrEqual(t, time.Since(start), time.Second)
}

func TestTurnSend_MetaMediaIDFailsLoudWithoutCallingTurn(t *testing.T) {
	srv := newTurnServer(turnOK)
	defer srv.server.Close()

	msg := types.WhatsAppMessage{Type: "image", Image: &types.WhatsAppMedia{ID: "1234567890"}}
	_, err := newTurnClient(srv.server.URL).SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
	require.ErrorIs(t, err, ErrTurnMediaHandle)
	assert.False(t, IsPlatformError(err))
	assert.False(t, IsRetriable(err))
	assert.Empty(t, srv.reqs)
}

func TestTurnSend_NotConfiguredFailsLoud(t *testing.T) {
	store := NewStaticTokenStore("turn-token").WithProvider(ProviderTurn)
	client := NewWhatsAppClient("http://meta.invalid", store)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}

	_, err := client.SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "TURN_BASE_URL")
	assert.False(t, IsPlatformError(err))
}

func TestTurnSend_IsPaced(t *testing.T) {
	srv := newTurnServer(turnOK)
	defer srv.server.Close()
	client := newTurnClient(srv.server.URL)
	pacer, slept := fakePacer(60)
	client.turnPacer = pacer

	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "hi"}}
	for i := 0; i < 3; i++ {
		_, err := client.SendMessage(context.Background(), "WA_TURN", "27123", msg, nil)
		require.NoError(t, err)
	}
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *slept)
	assert.Len(t, srv.reqs, 3)
}

// The Meta path must not change at all when the Turn client is configured: same
// URL, same headers, same bytes.
func TestMetaSend_UnchangedWithTurnConfigured(t *testing.T) {
	turn := newTurnServer(turnOK)
	defer turn.server.Close()
	meta := newCapturingWAServer(http.StatusOK, waOKResponse)
	defer meta.Close()

	client := NewWhatsAppClient(meta.server.URL, NewStaticTokenStore("meta-token")).
		WithTurn(turn.server.URL, 60)
	msg := types.WhatsAppMessage{Type: "text", Text: &types.WhatsAppText{Body: "Hello"}}

	resp, err := client.SendMessage(context.Background(), "PHONE_1", "27123", msg, nil)
	require.NoError(t, err)
	assert.Equal(t, "wamid.test", resp.MessageID)

	assert.Empty(t, turn.reqs)
	require.Len(t, meta.paths, 1)
	assert.Equal(t, "/PHONE_1/messages", meta.paths[0])
	assert.Equal(t, "Bearer meta-token", meta.auth[0])
	assert.Equal(t,
		`{"messaging_product":"whatsapp","recipient_type":"individual","to":"27123","type":"text","text":{"body":"Hello"}}`,
		string(meta.bodies[0]))
}

func TestLoadConfig_TurnDefaultsAndValidation(t *testing.T) {
	for _, v := range requiredEnv {
		t.Setenv(v.name, "1")
	}
	t.Setenv("TURN_BASE_URL", "")
	t.Setenv("TURN_RATE_PER_MINUTE", "")

	cfg, err := LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, "https://whatsapp.turn.io", cfg.TurnBaseURL)
	assert.Equal(t, 60, cfg.TurnRatePerMinute)

	t.Setenv("TURN_BASE_URL", "http://facebot:3000")
	t.Setenv("TURN_RATE_PER_MINUTE", "600")
	cfg, err = LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, "http://facebot:3000", cfg.TurnBaseURL)
	assert.Equal(t, 600, cfg.TurnRatePerMinute)

	t.Setenv("TURN_RATE_PER_MINUTE", "0")
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "TURN_RATE_PER_MINUTE")
}
