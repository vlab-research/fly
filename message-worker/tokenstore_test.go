package messageworker

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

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

// Every provider ParseProvider accepts has a send path.
func TestEveryProviderHasASendPath(t *testing.T) {
	for _, raw := range []string{"meta", "turn", "360dialog"} {
		p, err := ParseProvider(raw)
		require.NoError(t, err)
		assert.Contains(t, waProviders, p)
	}
}

func TestTokenCache_KeepsAnUnknownProviderError(t *testing.T) {
	c := &tokenCache{entries: map[string]*cacheEntry{}}
	_, _, ok := c.get("whatsapp:1")
	assert.False(t, ok)

	c.set("whatsapp:1", Account{}, ErrUnknownProvider, time.Minute)
	_, err, ok := c.get("whatsapp:1")
	assert.True(t, ok)
	assert.ErrorIs(t, err, ErrUnknownProvider)

	c.set("whatsapp:2", Account{Token: "t"}, nil, -time.Second)
	_, _, ok = c.get("whatsapp:2")
	assert.False(t, ok, "an expired entry is a miss")
}
