package messageworker

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A Messenger page whose credential names a partner provider is refused before
// any call to Graph, so the partner's key never leaves for Meta.
func TestMessengerClient_RefusesNonMetaProvider(t *testing.T) {
	var calls atomic.Int32
	graph := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		_, _ = w.Write([]byte(`{"message_id":"m1"}`))
	}))
	defer graph.Close()

	ctx := context.Background()
	client := NewMessengerClient(graph.URL, NewStaticTokenStore("partner-key").WithProvider(ProviderTurn))

	_, err := client.SendMessage(ctx, "PAGE_1", "user-1", map[string]string{"text": "hi"}, nil)
	var ae *AccountError
	require.True(t, errors.As(err, &ae), "got %T %v", err, err)
	assert.Equal(t, ProviderTurn, ae.Provider)
	assert.Equal(t, "provider_not_supported", ae.Reason)
	assert.False(t, IsPlatformError(err))

	err = client.PassThreadControl(ctx, "user-1", "PAGE_1", "app-1", "")
	require.True(t, errors.As(err, &ae), "got %T %v", err, err)

	assert.Zero(t, calls.Load(), "nothing may be sent to Graph")
}
