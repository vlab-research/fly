package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/fly/logging"
)

func captureLogs(t *testing.T, level slog.Level) func() []map[string]any {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(logging.New(&buf, "exodus", level))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return func() []map[string]any {
		var lines []map[string]any
		for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
			if raw == "" {
				continue
			}
			var line map[string]any
			if err := json.Unmarshal([]byte(raw), &line); err != nil {
				t.Fatalf("not JSON: %q: %v", raw, err)
			}
			lines = append(lines, line)
		}
		return lines
	}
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

func TestRun_LogsOneTickSummaryAtInfo(t *testing.T) {
	lines := captureLogs(t, slog.LevelInfo)

	ready := createTestBail(uuid.New(), "immediate_bail", "immediate", nil, nil, nil)
	timeOfDay, tz := "03:00", "UTC"
	notReady := createTestBail(uuid.New(), "scheduled_bail", "scheduled", &timeOfDay, &tz, nil)
	lastExec := time.Now().Add(-time.Hour)

	store := &mockBailStore{bails: []*db.Bail{ready, notReady}, lastExecution: &lastExec}
	query := &mockQueryExecutor{results: []map[string]interface{}{
		{"userid": "user1", "pageid": "page1", "platform": "messenger"},
	}}
	// lastExecution applies to both bails, so the immediate one is ready and the
	// scheduled one is not.
	if err := New(store, query, &mockBailSender{}, 100).Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	got := lines()
	ticks := linesWithMsg(got, "bail tick")
	if len(ticks) != 1 {
		t.Fatalf("want one tick summary, got %d in %v", len(ticks), got)
	}
	tick := ticks[0]
	for _, k := range []string{"ts", "level", "service", "msg", "duration_ms"} {
		if _, ok := tick[k]; !ok {
			t.Errorf("tick missing %q: %v", k, tick)
		}
	}
	if tick["level"] != "info" || tick["service"] != "exodus" {
		t.Errorf("unexpected level/service: %v", tick)
	}
	want := map[string]float64{"bails_seen": 2, "ready": 1, "users_bailed": 1, "errors": 0}
	for k, v := range want {
		if tick[k] != v {
			t.Errorf("%s = %v, want %v", k, tick[k], v)
		}
	}
	for _, l := range got {
		if l["level"] == "debug" {
			t.Errorf("debug line at info level: %v", l)
		}
		if l["msg"] == "bail not ready" || l["msg"] == "processing bail" {
			t.Errorf("per-bail trace leaked into info: %v", l)
		}
	}
}

func TestRun_PerBailTracesAreDebugWithBailFields(t *testing.T) {
	lines := captureLogs(t, slog.LevelDebug)

	timeOfDay, tz := "03:00", "UTC"
	bail := createTestBail(uuid.New(), "scheduled_bail", "scheduled", &timeOfDay, &tz, nil)
	lastExec := time.Now().Add(-time.Hour)
	store := &mockBailStore{bails: []*db.Bail{bail}, lastExecution: &lastExec}

	if err := New(store, &mockQueryExecutor{}, &mockBailSender{}, 100).Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	got := linesWithMsg(lines(), "bail not ready")
	if len(got) != 1 {
		t.Fatalf("want one 'bail not ready' line, got %d", len(got))
	}
	if got[0]["level"] != "debug" || got[0]["bail_id"] != bail.ID.String() || got[0]["bail_name"] != "scheduled_bail" {
		t.Errorf("unexpected line: %v", got[0])
	}
}

func TestRun_FailedExecutionStaysAtError(t *testing.T) {
	lines := captureLogs(t, slog.LevelInfo)

	bail := createTestBail(uuid.New(), "broken_bail", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}, startRunError: context.DeadlineExceeded}
	query := &mockQueryExecutor{results: []map[string]interface{}{
		{"userid": "user1", "pageid": "page1", "platform": "messenger"},
	}}

	if err := New(store, query, &mockBailSender{}, 100).Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	got := lines()
	failed := linesWithMsg(got, "bail execution failed")
	if len(failed) != 1 {
		t.Fatalf("want one failure line, got %d", len(failed))
	}
	f := failed[0]
	if f["level"] != "error" || f["bail_name"] != "broken_bail" || f["bail_id"] != bail.ID.String() {
		t.Errorf("unexpected failure line: %v", f)
	}
	if !strings.Contains(f["err"].(string), "failed to start run") {
		t.Errorf("err should carry the reason: %v", f["err"])
	}
	if tick := linesWithMsg(got, "bail tick"); len(tick) != 1 || tick[0]["errors"] != float64(1) {
		t.Errorf("tick should count the error: %v", tick)
	}
}
