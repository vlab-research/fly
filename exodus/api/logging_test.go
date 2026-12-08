package api

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vlab-research/fly/logging"
)

func TestAccessLog_JSONAndSkipsProbes(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(logging.New(&buf, "exodus", slog.LevelInfo))
	t.Cleanup(func() { slog.SetDefault(prev) })

	server := New(&mockDB{})
	for _, path := range []string{"/health", "/ready", "/live", "/nope?secret=1"} {
		rec := httptest.NewRecorder()
		server.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	}

	raw := strings.TrimSpace(buf.String())
	if strings.Count(raw, "\n") != 0 || raw == "" {
		t.Fatalf("want exactly one access line (only /nope), got:\n%s", raw)
	}
	var line map[string]any
	if err := json.Unmarshal([]byte(raw), &line); err != nil {
		t.Fatalf("not JSON: %v", err)
	}
	want := map[string]any{"msg": "http request", "level": "info", "service": "exodus", "method": "GET", "path": "/nope", "status": float64(404)}
	for k, v := range want {
		if line[k] != v {
			t.Errorf("%s = %v, want %v", k, line[k], v)
		}
	}
	if _, ok := line["duration_ms"]; !ok {
		t.Error("missing duration_ms")
	}
	if strings.Contains(raw, "secret") {
		t.Error("query string must not be logged")
	}
}
