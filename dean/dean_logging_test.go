package main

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

func TestProcessLogsOneInfoLinePerEmittedEvent(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(logging.New(&buf, "dean", slog.LevelInfo))
	t.Cleanup(func() { slog.SetDefault(prev) })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	secret := "survey answer that must not be logged"
	value := json.RawMessage(`"` + secret + `"`)
	ch := make(chan *ExternalEvent, 2)
	ch <- &ExternalEvent{User: "u1", AccountID: "acct1", Platform: "whatsapp", Event: &Event{"timeout", &value}}
	ch <- &ExternalEvent{User: "u2", AccountID: "acct2", Platform: "messenger", Event: &Event{"redo", nil}}
	close(ch)

	process(&Config{Botserver: srv.URL}, ch)

	var sent []map[string]any
	var summary map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var l map[string]any
		if err := json.Unmarshal([]byte(raw), &l); err != nil {
			t.Fatalf("not JSON: %q", raw)
		}
		for _, k := range []string{"ts", "level", "service", "msg"} {
			if _, ok := l[k]; !ok {
				t.Errorf("line missing %q: %v", k, l)
			}
		}
		switch l["msg"] {
		case "event sent":
			sent = append(sent, l)
		case "dean run finished":
			summary = l
		}
	}

	if len(sent) != 2 {
		t.Fatalf("want 2 event lines, got %d", len(sent))
	}
	want := []map[string]string{
		{"user_id": "u1", "account_id": "acct1", "platform": "whatsapp", "event_type": "timeout"},
		{"user_id": "u2", "account_id": "acct2", "platform": "messenger", "event_type": "redo"},
	}
	for i, w := range want {
		for k, v := range w {
			if sent[i][k] != v {
				t.Errorf("line %d: %s = %v, want %v", i, k, sent[i][k], v)
			}
		}
		if sent[i]["level"] != "info" || sent[i]["service"] != "dean" {
			t.Errorf("line %d: unexpected level/service: %v", i, sent[i])
		}
	}
	if summary == nil || summary["events_sent"] != float64(2) {
		t.Errorf("want run summary with events_sent=2, got %v", summary)
	}
	if strings.Contains(buf.String(), secret) {
		t.Error("event value must not be logged")
	}
}
