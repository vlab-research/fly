package logging

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Values that must never reach a log line, whatever the call site does.
var personal = []string{
	"+2348031234567", // payout number
	"2348031234567",
	"1500.75",                      // amount
	"MTN Nigeria",                  // operator
	"my answer is that I feel sad", // free-text answer
	"hunter2",                      // secret
	"Bearer abc.def",
}

type paymentDetails struct {
	AccountNumber string  `json:"account_number"`
	Operator      string  `json:"operator"`
	Amount        float64 `json:"amount"`
}

func lines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	sc := bufio.NewScanner(bytes.NewReader(buf.Bytes()))
	for sc.Scan() {
		var m map[string]any
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			t.Fatalf("line is not JSON: %q: %v", sc.Text(), err)
		}
		out = append(out, m)
	}
	return out
}

func assertNoPersonalData(t *testing.T, out string) {
	t.Helper()
	for _, s := range personal {
		if strings.Contains(out, s) {
			t.Errorf("log output contains %q:\n%s", s, out)
		}
	}
}

func TestGuardDropsPayloadsAtEveryLevel(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, "dinersclub", slog.LevelDebug)

	details := paymentDetails{"+2348031234567", "MTN Nigeria", 1500.75}
	state := map[string]any{
		"md": map[string]any{"phone": "+2348031234567"},
		"qa": [][]string{{"feeling", "my answer is that I feel sad"}},
	}

	for _, lvl := range []slog.Level{slog.LevelDebug, slog.LevelInfo, slog.LevelWarn, slog.LevelError} {
		logger.Log(context.Background(), lvl, "payment processed",
			slog.String("user_id", "u-1"),
			slog.String("account_id", "acc-1"),
			slog.String("error_code", "PIN_DRIFT"),
			// Leaf keys that are never logged.
			slog.String("text", "my answer is that I feel sad"),
			slog.String("message", "MTN Nigeria rejected +2348031234567"),
			slog.String("body", `{"amount":1500.75}`),
			slog.String("phone", "+2348031234567"),
			slog.String("authorization", "Bearer abc.def"),
			slog.String("password", "hunter2"),
			// Never-log groups, at depth.
			slog.Group("payment",
				slog.String("provider", "dingconnect"),
				slog.Group("details",
					slog.String("operator", "MTN Nigeria"),
					slog.Float64("amount", 1500.75),
					slog.String("number", "+2348031234567"),
				),
			),
			slog.Group("state", slog.Group("md", slog.String("hidden", "+2348031234567"))),
			// Whole structures the handler would marshal without asking
			// ReplaceAttr about their keys.
			slog.Any("event", details),
			slog.Any("state_dump", state),
			slog.Any("raw", json.RawMessage(`{"account_number":"+2348031234567"}`)),
		)
	}
	logger.WithGroup("payment").Debug("step", slog.Any("details", details))
	logger.With(slog.Group("newState", slog.String("x", "MTN Nigeria"))).Info("with")

	out := buf.String()
	assertNoPersonalData(t, out)

	ls := lines(t, &buf)
	if len(ls) != 6 {
		t.Fatalf("expected 6 lines, got %d:\n%s", len(ls), out)
	}
	first := ls[0]
	for k, want := range map[string]string{
		"msg": "payment processed", "service": "dinersclub", "level": "debug",
		"user_id": "u-1", "account_id": "acc-1", "error_code": "PIN_DRIFT",
	} {
		if first[k] != want {
			t.Errorf("%s = %v, want %q", k, first[k], want)
		}
	}
	if p, ok := first["payment"].(map[string]any); !ok || p["provider"] != "dingconnect" {
		t.Errorf("payment.provider should survive, got %v", first["payment"])
	}
}

func TestLevelsAreLowercase(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, "svc", slog.LevelDebug)
	logger.Debug("d")
	logger.Info("i")
	logger.Warn("w")
	logger.Error("e")
	logger.Log(context.Background(), slog.LevelError+4, "custom")

	want := []string{"debug", "info", "warn", "error", "error"}
	for i, l := range lines(t, &buf) {
		if l["level"] != want[i] {
			t.Errorf("line %d level = %v, want %s", i, l["level"], want[i])
		}
	}
}

func TestLevelGate(t *testing.T) {
	var buf bytes.Buffer
	New(&buf, "svc", slog.LevelInfo).Debug("hidden")
	if buf.Len() != 0 {
		t.Errorf("debug line written at info: %s", buf.String())
	}
}

var tsFormat = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`)

func TestTimestampIsUTCMillis(t *testing.T) {
	var buf bytes.Buffer
	New(&buf, "svc", slog.LevelInfo).Info("x")
	l := lines(t, &buf)[0]
	ts, _ := l["ts"].(string)
	if !tsFormat.MatchString(ts) {
		t.Errorf("ts = %q, want RFC 3339 UTC with ms", ts)
	}
	if _, ok := l["time"]; ok {
		t.Error("slog's time key should be renamed to ts")
	}
}

func TestStdlibLogBridgesToJSON(t *testing.T) {
	prevDefault := slog.Default()
	prevFlags := log.Flags()
	t.Cleanup(func() {
		slog.SetDefault(prevDefault)
		log.SetFlags(prevFlags)
	})

	var buf bytes.Buffer
	slog.SetDefault(New(&buf, "svc", slog.LevelInfo))
	log.Printf("legacy line %d", 7)

	ls := lines(t, &buf)
	if len(ls) != 1 {
		t.Fatalf("expected one line, got %q", buf.String())
	}
	l := ls[0]
	if l["msg"] != "legacy line 7" || l["level"] != "info" || l["service"] != "svc" {
		t.Errorf("bridged line = %v", l)
	}
	if !tsFormat.MatchString(l["ts"].(string)) {
		t.Errorf("bridged ts = %v", l["ts"])
	}
}

func TestErrAndStack(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, "svc", slog.LevelInfo)
	logger.Error("failed", Err(errors.New("boom\nsecond line")), Stack())
	logger.Info("ok", Err(nil))

	ls := lines(t, &buf)
	if ls[0]["err"] != "boom\nsecond line" {
		t.Errorf("err = %v", ls[0]["err"])
	}
	if s, _ := ls[0]["stack"].(string); !strings.Contains(s, "TestErrAndStack") {
		t.Errorf("stack missing caller: %q", s)
	}
	if _, ok := ls[1]["err"]; ok {
		t.Error("a nil error should add no err field")
	}
	if strings.Count(buf.String(), "\n") != 2 {
		t.Error("each record must be exactly one physical line")
	}
}

func TestAllowedKindsSurvive(t *testing.T) {
	var buf bytes.Buffer
	New(&buf, "svc", slog.LevelInfo).Info("x",
		slog.Any("command_ids", []string{"a", "b"}),
		slog.Duration("elapsed", time.Second),
		slog.Int("partition", 3),
		slog.Int64("offset", 42),
		slog.Bool("published", true),
	)
	l := lines(t, &buf)[0]
	if ids, ok := l["command_ids"].([]any); !ok || len(ids) != 2 {
		t.Errorf("command_ids = %v", l["command_ids"])
	}
	if l["partition"] != float64(3) || l["offset"] != float64(42) || l["published"] != true {
		t.Errorf("scalars lost: %v", l)
	}
}

func TestParseLevel(t *testing.T) {
	for in, want := range map[string]slog.Level{
		"": slog.LevelInfo, "INFO": slog.LevelInfo, "debug": slog.LevelDebug,
		"warn": slog.LevelWarn, "warning": slog.LevelWarn, "error": slog.LevelError,
	} {
		got, err := ParseLevel(in)
		if err != nil || got != want {
			t.Errorf("ParseLevel(%q) = %v, %v", in, got, err)
		}
	}
	if _, err := ParseLevel("verbose"); err == nil {
		t.Error("an unknown level must be an error")
	}
}
