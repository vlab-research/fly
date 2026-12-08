package messageworker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/vlab-research/fly/logging"
	"github.com/vlab-research/fly/message-worker/types"
)

// What a command carries that must never reach a log line.
var participantData = []string{"+2348031234567", "2348031234567", "PIPED_ANSWER_TEXT", "Bearer test-token", "test-token"}

// captureLogs installs a debug-level logger writing to a buffer for the
// duration of the test.
func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	var buf bytes.Buffer
	slog.SetDefault(logging.New(&buf, "message-worker", slog.LevelDebug))
	return &buf
}

func logLines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	sc := bufio.NewScanner(bytes.NewReader(buf.Bytes()))
	for sc.Scan() {
		var m map[string]any
		require.NoError(t, json.Unmarshal(sc.Bytes(), &m), "not a JSON line: %s", sc.Text())
		out = append(out, m)
	}
	return out
}

func linesWithMsg(lines []map[string]any, msg string) []map[string]any {
	var out []map[string]any
	for _, l := range lines {
		if l["msg"] == msg {
			out = append(out, l)
		}
	}
	return out
}

func assertNoParticipantData(t *testing.T, buf *bytes.Buffer) {
	t.Helper()
	for _, s := range participantData {
		assert.NotContains(t, buf.String(), s)
	}
}

func assertStandardShape(t *testing.T, lines []map[string]any) {
	t.Helper()
	require.NotEmpty(t, lines)
	for _, l := range lines {
		for _, k := range []string{"ts", "level", "service", "msg"} {
			assert.Contains(t, l, k, "line missing %s: %v", k, l)
		}
		assert.Equal(t, "message-worker", l["service"])
	}
}

// graphServer answers every Graph call with status and body, and echoes the
// recipient's number and text into the body the way a real error can.
func graphServer(status int, body string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		fmt.Fprint(w, body)
	}))
}

func sensitiveCommand() []byte {
	b, _ := json.Marshal(map[string]any{
		"type":                "send_message",
		"command_id":          "cmd-1",
		"user_id":             "user-1",
		"platform":            "messenger",
		"platform_account_id": "page-1",
		"message": map[string]any{
			"type": "text",
			"text": "Call +2348031234567 now, you said PIPED_ANSWER_TEXT",
		},
	})
	return b
}

func recordOf(value []byte) Record {
	return Record{Topic: "vlab-prod-reply", Partition: 3, Offset: 42, Value: value}
}

func newTestWorker(t *testing.T, graphURL string) (*Worker, *mockBotserver) {
	t.Helper()
	bot := newMockBotserver()
	t.Cleanup(bot.Close)
	client := NewMessengerClient(graphURL, NewStaticTokenStore("test-token"))
	clients := map[types.PlatformType]MessageSender{types.PlatformMessenger: client}
	return NewWorker(clients, &mockEventProducer{}, bot.URL()), bot
}

func TestLogs_SuccessIsOneInfoLineWithIdsOnly(t *testing.T) {
	buf := captureLogs(t)
	graph := graphServer(200, `{"recipient_id":"user-1","message_id":"m_1","echo":"+2348031234567 PIPED_ANSWER_TEXT"}`)
	defer graph.Close()
	w, _ := newTestWorker(t, graph.URL)

	require.NoError(t, w.HandleRecord(context.Background(), recordOf(sensitiveCommand())))

	lines := logLines(t, buf)
	assertStandardShape(t, lines)
	assertNoParticipantData(t, buf)

	done := linesWithMsg(lines, "command processed successfully")
	require.Len(t, done, 1)
	l := done[0]
	assert.Equal(t, "info", l["level"])
	assert.Equal(t, "cmd-1", l["command_id"])
	assert.Equal(t, "user-1", l["user_id"])
	assert.Equal(t, "page-1", l["account_id"])
	assert.Equal(t, "messenger", l["platform"])
	assert.Equal(t, "send_message", l["type"])
	assert.Equal(t, "vlab-prod-reply", l["topic"])
	assert.EqualValues(t, 3, l["partition"])
	assert.EqualValues(t, 42, l["offset"])
	assert.Contains(t, l, "duration_ms")
	assert.NotContains(t, l, "platform_account_id")
	assert.NotContains(t, l, "value")

	for _, line := range lines {
		if line["level"] == "info" {
			assert.Equal(t, "command processed successfully", line["msg"], "only one info line per command")
		}
	}
}

func TestLogs_ClientTraceIsDebugWithoutBodiesOrUrls(t *testing.T) {
	buf := captureLogs(t)
	graph := graphServer(200, `{"message_id":"m_1","echo":"+2348031234567 PIPED_ANSWER_TEXT"}`)
	defer graph.Close()
	w, _ := newTestWorker(t, graph.URL)

	require.NoError(t, w.HandleRecord(context.Background(), recordOf(sensitiveCommand())))

	lines := logLines(t, buf)
	debug := 0
	for _, l := range lines {
		if l["level"] == "debug" {
			debug++
		}
	}
	assert.GreaterOrEqual(t, debug, 3)
	resp := linesWithMsg(lines, "messenger response")
	require.Len(t, resp, 1)
	assert.EqualValues(t, 200, resp[0]["status"])
	assert.Contains(t, resp[0], "response_bytes")
	assert.NotContains(t, buf.String(), graph.URL)
	assert.NotContains(t, buf.String(), "[MESSENGER-CLIENT]")
	assertNoParticipantData(t, buf)
}

func TestLogs_MetaRejectionIsOneWarnWithCodeAndNoBody(t *testing.T) {
	buf := captureLogs(t)
	graph := graphServer(400, `{"error":{"message":"(#551) +2348031234567 unavailable, PIPED_ANSWER_TEXT","type":"OAuthException","code":551}}`)
	defer graph.Close()
	w, bot := newTestWorker(t, graph.URL)

	require.NoError(t, w.HandleRecord(context.Background(), recordOf(sensitiveCommand())))

	lines := logLines(t, buf)
	assertStandardShape(t, lines)
	assertNoParticipantData(t, buf)

	rejected := linesWithMsg(lines, "command send failed but handled/reported")
	require.Len(t, rejected, 1)
	l := rejected[0]
	assert.Equal(t, "warn", l["level"])
	assert.EqualValues(t, 551, l["error_code"])
	assert.Equal(t, "platform API error (status 551)", l["err"])
	assert.Equal(t, "cmd-1", l["command_id"])
	for _, line := range lines {
		assert.NotEqual(t, "error", line["level"])
	}

	// The report to botserver keeps the provider's message: it is the wire
	// contract, not a log line.
	require.Len(t, bot.requests, 1)
	assert.Contains(t, string(bot.requests[0]), "(#551)")
}

func TestLogs_ProviderAnswerWithoutCodeLogsStatusOnly(t *testing.T) {
	buf := captureLogs(t)
	_, err := parseSendResponse(waProvider{name: ProviderTurn}, 200, 0,
		[]byte(`{"error":"cannot reach +2348031234567: PIPED_ANSWER_TEXT"}`), func(int) bool { return false })
	require.Error(t, err)

	slog.Warn("probe", errAttrs(err)...)
	assertNoParticipantData(t, buf)
	l := logLines(t, buf)[0]
	assert.EqualValues(t, 200, l["error_code"])
}

func TestLogs_TranslationErrorLogsTheSentinelNotTheQuotedValue(t *testing.T) {
	buf := captureLogs(t)
	err := fmt.Errorf("%w (field %q): buttonText %q is 40 characters", types.ErrWebviewButtonTextTooLong, "ref", "PIPED_ANSWER_TEXT")

	slog.Warn("probe", errAttrs(err)...)

	assertNoParticipantData(t, buf)
	assert.Equal(t, types.ErrWebviewButtonTextTooLong.Error(), logLines(t, buf)[0]["err"])
}

func TestLogs_BotserverRefusalKeepsItsText(t *testing.T) {
	buf := captureLogs(t)
	graph := graphServer(400, `{"error":{"message":"x","code":551}}`)
	defer graph.Close()
	bot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer bot.Close()
	client := NewMessengerClient(graph.URL, NewStaticTokenStore("test-token"))
	w := NewWorker(map[types.PlatformType]MessageSender{types.PlatformMessenger: client}, &mockEventProducer{}, bot.URL)

	require.NoError(t, w.HandleRecord(context.Background(), recordOf(sensitiveCommand())))

	undelivered := linesWithMsg(logLines(t, buf), "machine_report not delivered")
	require.Len(t, undelivered, 1)
	assert.Equal(t, "Non 200 response from Botserver: 500", undelivered[0]["err"])
	assert.Equal(t, "cmd-1", undelivered[0]["command_id"])
}

func TestLogs_UnparseableCommandNamesItsPlaceNotItsContent(t *testing.T) {
	buf := captureLogs(t)
	w, _ := newTestWorker(t, "http://unused")

	require.NoError(t, w.HandleRecord(context.Background(), recordOf([]byte(`{"PIPED_ANSWER_TEXT" +2348031234567`))))

	lines := logLines(t, buf)
	assertStandardShape(t, lines)
	assertNoParticipantData(t, buf)
	require.Len(t, lines, 1)
	assert.Equal(t, "error", lines[0]["level"])
	assert.EqualValues(t, 42, lines[0]["offset"])
}

func TestLogs_UnknownCommandTypeIsAnErrorWithIds(t *testing.T) {
	buf := captureLogs(t)
	w, _ := newTestWorker(t, "http://unused")
	raw := []byte(`{"type":"mystery","command_id":"cmd-9","user_id":"user-9","platform_account_id":"page-9","platform":"whatsapp"}`)

	require.Error(t, w.HandleRecord(context.Background(), recordOf(raw)))

	fail := linesWithMsg(logLines(t, buf), "failed to process command")
	require.Len(t, fail, 1)
	assert.Equal(t, "cmd-9", fail[0]["command_id"])
	assert.Equal(t, "page-9", fail[0]["account_id"])
	assert.Equal(t, "error", fail[0]["level"])
}

func TestLogs_AccountFailureIsAnError(t *testing.T) {
	buf := captureLogs(t)
	bot := newMockBotserver()
	defer bot.Close()
	sender := &mockMessageSender{err: &AccountError{Provider: ProviderD360, Reason: "insufficient_balance", Message: "+2348031234567 PIPED_ANSWER_TEXT"}}
	w := NewWorker(map[types.PlatformType]MessageSender{types.PlatformMessenger: sender}, &mockEventProducer{}, bot.URL())

	require.NoError(t, w.HandleRecord(context.Background(), recordOf(sensitiveCommand())))

	assertNoParticipantData(t, buf)
	rejected := linesWithMsg(logLines(t, buf), "command send failed but handled/reported")
	require.Len(t, rejected, 1)
	assert.Equal(t, "error", rejected[0]["level"])
	assert.Equal(t, "insufficient_balance", rejected[0]["reason"])
	assert.False(t, strings.Contains(fmt.Sprint(rejected[0]), "PIPED"))
}
