package messageworker

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/vlab-research/fly/message-worker/mediaresolve"
)

// The provider spelling is shared with dashboard-server; both are tested
// against the same file so a handle written under one spelling is found under
// the other.
func TestParseProviderName_SharedFixture(t *testing.T) {
	raw, err := os.ReadFile("../testdata/provider/provider-spellings.json")
	require.NoError(t, err)
	var fixture struct {
		Cases []struct {
			Raw   *string `json:"raw"`
			Want  string  `json:"want"`
			Error bool    `json:"error"`
		} `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(raw, &fixture))
	require.NotEmpty(t, fixture.Cases)

	for _, c := range fixture.Cases {
		in := ""
		if c.Raw != nil {
			in = *c.Raw
		}
		got, err := ParseProvider(in)
		if c.Error {
			assert.ErrorIs(t, err, ErrUnknownProvider, "raw %q", in)
			continue
		}
		require.NoError(t, err, "raw %q", in)
		assert.Equal(t, Provider(c.Want), got, "raw %q", in)
	}
}

func TestParseMediaProviders(t *testing.T) {
	t.Run("unset gives defaults", func(t *testing.T) {
		got, err := ParseMediaProviders("")
		require.NoError(t, err)
		assert.Equal(t, DefaultMediaProviders(), got)
		assert.Equal(t, mediaresolve.Modes{Handle: true, Link: true}, got.Modes(ProviderMeta))
		assert.Equal(t, mediaresolve.Modes{Handle: true}, got.Modes(ProviderTurn))
		assert.Equal(t, mediaresolve.Modes{Link: true}, got.Modes(ProviderD360))
	})

	t.Run("named providers override, others keep defaults, handle_ttl accepted", func(t *testing.T) {
		got, err := ParseMediaProviders(`{"meta":{"modes":["link"]},"turn":{"modes":["handle","link"],"handle_ttl":"none"}}`)
		require.NoError(t, err)
		assert.Equal(t, mediaresolve.Modes{Link: true}, got.Modes(ProviderMeta))
		assert.Equal(t, mediaresolve.Modes{Handle: true, Link: true}, got.Modes(ProviderTurn))
		assert.Equal(t, mediaresolve.Modes{Link: true}, got.Modes(ProviderD360))
	})

	for name, raw := range map[string]string{
		"not json":         `meta=handle`,
		"unknown provider": `{"twilio":{"modes":["link"]}}`,
		"miscased":         `{"Turn":{"modes":["link"]}}`,
		"empty modes":      `{"turn":{"modes":[]}}`,
		"unknown mode":     `{"turn":{"modes":["id"]}}`,
		"unknown field":    `{"turn":{"modes":["link"],"ttl":"30d"}}`,
	} {
		t.Run("refuses "+name, func(t *testing.T) {
			_, err := ParseMediaProviders(raw)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "MEDIA_PROVIDERS")
		})
	}
}

func TestLoadConfig_MediaProviders(t *testing.T) {
	for _, v := range requiredEnv {
		t.Setenv(v.name, "1")
	}
	t.Setenv("MEDIA_PROVIDERS", `{"turn":{"modes":["link"]}}`)
	cfg, err := LoadConfigFromEnv()
	require.NoError(t, err)
	assert.Equal(t, mediaresolve.Modes{Link: true}, cfg.MediaProviders.Modes(ProviderTurn))

	t.Setenv("MEDIA_PROVIDERS", `{"turn":{"modes":[]}}`)
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "MEDIA_PROVIDERS")

	t.Setenv("MEDIA_PROVIDERS", "")
	t.Setenv("MEDIA_HANDLE_USE", "true")
	_, err = LoadConfigFromEnv()
	require.ErrorContains(t, err, "MEDIA_HANDLE_USE is retired")
}
