package messageworker

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/vlab-research/fly/message-worker/mediaresolve"
)

// MediaProviders holds the media modes of every known provider.
type MediaProviders map[Provider]mediaresolve.Modes

// DefaultMediaProviders is what each provider does when MEDIA_PROVIDERS does
// not name it. Meta matches the handle layer as it ran before per-provider
// modes. Turn is handle-only and 360dialog link-only until the live probe
// (planning/provider-media.md §8) says otherwise.
func DefaultMediaProviders() MediaProviders {
	return MediaProviders{
		ProviderMeta: {Handle: true, Link: true},
		ProviderTurn: {Handle: true},
		ProviderD360: {Link: true},
	}
}

// Modes returns a provider's modes. A provider with no entry sends by link,
// which never needs a handle to exist.
func (m MediaProviders) Modes(p Provider) mediaresolve.Modes {
	if modes, ok := m[p]; ok {
		return modes
	}
	return mediaresolve.Modes{Link: true}
}

// String renders the modes for the startup log.
func (m MediaProviders) String() string {
	parts := make([]string, 0, len(m))
	for p, modes := range m {
		var on []string
		if modes.Handle {
			on = append(on, "handle")
		}
		if modes.Link {
			on = append(on, "link")
		}
		parts = append(parts, fmt.Sprintf("%s=%s", p, strings.Join(on, "+")))
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

type mediaProviderEntry struct {
	Modes []string `json:"modes"`
	// HandleTTL is dashboard-server's; it is accepted here so both services
	// can read the same value.
	HandleTTL *string `json:"handle_ttl"`
}

// ParseMediaProviders reads MEDIA_PROVIDERS, the JSON shared with
// dashboard-server: {"<provider>": {"modes": ["handle","link"], "handle_ttl": "30d"}}.
// An empty value gives the defaults; a provider it omits keeps its default.
// Anything malformed is an error, so the worker refuses to start on it.
func ParseMediaProviders(raw string) (MediaProviders, error) {
	out := DefaultMediaProviders()
	if strings.TrimSpace(raw) == "" {
		return out, nil
	}

	var entries map[string]mediaProviderEntry
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&entries); err != nil {
		return nil, fmt.Errorf("MEDIA_PROVIDERS is not valid JSON of the expected shape: %w", err)
	}

	for name, entry := range entries {
		p, err := ParseProvider(name)
		if err != nil || name == "" {
			return nil, fmt.Errorf("MEDIA_PROVIDERS: unknown provider %q", name)
		}
		if len(entry.Modes) == 0 {
			return nil, fmt.Errorf("MEDIA_PROVIDERS: provider %q needs at least one of the modes \"handle\", \"link\"", name)
		}
		var modes mediaresolve.Modes
		for _, mode := range entry.Modes {
			switch mode {
			case "handle":
				modes.Handle = true
			case "link":
				modes.Link = true
			default:
				return nil, fmt.Errorf("MEDIA_PROVIDERS: provider %q has unknown mode %q (want \"handle\" or \"link\")", name, mode)
			}
		}
		out[p] = modes
	}
	return out, nil
}
