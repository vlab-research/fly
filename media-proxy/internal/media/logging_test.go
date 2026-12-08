package media

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/vlab-research/fly/logging"
)

func TestStorageFailureIsOneJSONErrorLine(t *testing.T) {
	var buf bytes.Buffer
	h := NewHandler(&stubStore{err: errors.New("connection refused")}, "a/",
		logging.New(&buf, "media-proxy", slog.LevelInfo))

	if rec := serve(h, http.MethodGet, "/a/"+testUUID); rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rec.Code)
	}

	raw := strings.TrimSpace(buf.String())
	var line map[string]any
	if err := json.Unmarshal([]byte(raw), &line); err != nil {
		t.Fatalf("not one JSON line: %q: %v", raw, err)
	}
	want := map[string]any{
		"level": "error", "service": "media-proxy", "msg": "storage read failed",
		"key": "a/" + testUUID, "err": "connection refused",
	}
	for k, v := range want {
		if line[k] != v {
			t.Errorf("%s = %v, want %v", k, line[k], v)
		}
	}
	if line["ts"] == nil {
		t.Error("missing ts")
	}
}

func TestMissingObjectIsNotLogged(t *testing.T) {
	var buf bytes.Buffer
	h := NewHandler(&stubStore{err: ErrNotFound}, "a/", logging.New(&buf, "media-proxy", slog.LevelInfo))
	serve(h, http.MethodGet, "/a/"+testUUID)
	if buf.Len() != 0 {
		t.Errorf("a 404 must not log, got %q", buf.String())
	}
}
