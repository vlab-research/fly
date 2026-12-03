package messageworker

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds all configuration for the message worker
type Config struct {
	// Kafka
	KafkaBrokers         []string
	KafkaGroupID         string
	KafkaCommandTopic    string
	KafkaEventTopic      string
	KafkaAutoOffsetReset string

	// StrictEventEnvelope makes the producer REFUSE to publish an event to the
	// event topic without top-level `account_id` and `platform`, instead of
	// reporting it as CHAT_EVENTS_ENVELOPE_MISSING and publishing anyway.
	//
	// OFF BY DEFAULT, on purpose: message-worker is a direct producer to
	// chat-events (kafka.go), and the WhatsApp echo it publishes is what
	// advances the state machine on a platform with no native echo webhook.
	// Refusing to publish stalls the conversation; publishing unstamped only
	// degrades it to an unscoped replay. Flip this on in a committed values
	// file once CHAT_EVENTS_ENVELOPE_MISSING reads zero -- staging first. See
	// kafka.go guardEnvelope.
	StrictEventEnvelope bool

	// Worker
	NumWorkers int

	// Database for token lookup
	DatabaseURL   string
	TokenCacheTTL time.Duration

	// Platform API base URLs
	FacebookGraphURL string // For Messenger/Instagram (e.g., "https://graph.facebook.com/v18.0" or "http://gbv-facebot")
	WhatsAppGraphURL string // WhatsApp Cloud API base (e.g., "https://graph.facebook.com/v18.0" or a mock)

	// Turn.io, for WhatsApp accounts whose credentials carry provider "turn".
	// TurnRatePerMinute paces each Turn number, per replica; see pacer.go.
	TurnBaseURL       string
	TurnRatePerMinute int

	// 360dialog, for WhatsApp accounts whose credentials carry provider
	// "360dialog". D360RatePerMinute paces each 360dialog number, per replica;
	// zero (the default) leaves them unpaced.
	D360BaseURL       string
	D360RatePerMinute int

	// Legacy config (kept for backwards compatibility but not used)
	MessengerURL    string
	MessengerAPIKey string
	WhatsAppURL     string
	WhatsAppAPIKey  string
	InstagramURL    string
	InstagramAPIKey string

	// Retry
	MaxRetryAttempts int
	InitialBackoffMS int
	MaxBackoffMS     int

	// MaxRetryElapsed caps total time spent retrying one send. Zero means only
	// MaxRetryAttempts bounds it. Under exponential backoff the attempt count
	// is a poor proxy for elapsed time, so size against the downstream
	// cooldown with this and let attempts fall out.
	MaxRetryElapsed time.Duration

	// MessengerRetryCodes and WhatsAppRetryCodes are the vendor error codes
	// retried in the worker, per platform. Both are required: see the
	// validation in LoadConfig for why they have no defaults.
	MessengerRetryCodes []int
	WhatsAppRetryCodes  []int

	// Error reporting
	BotserverURL string // For reporting errors to botserver /synthetic endpoint

	// Media: how each provider addresses media (MEDIA_PROVIDERS, shared with
	// dashboard-server; documentation/media.md), and how close to its
	// expires_at a handle stops being used.
	MediaProviders    MediaProviders
	MediaHandleMargin time.Duration
}

// LoadConfigFromEnv loads configuration from environment variables
func LoadConfigFromEnv() (*Config, error) {
	config := &Config{
		// Kafka defaults
		KafkaBrokers:         parseCommaSeparated(getEnvOrDefault("KAFKA_BROKERS", "localhost:9092")),
		KafkaGroupID:         os.Getenv("KAFKA_GROUP_ID"), // REQUIRED, no default — see validation below
		KafkaCommandTopic:    getEnvOrDefault("KAFKA_COMMAND_TOPIC", "commands"),
		KafkaEventTopic:      getEnvOrDefault("KAFKA_EVENT_TOPIC", "chat-events"),
		KafkaAutoOffsetReset: getEnvOrDefault("KAFKA_AUTO_OFFSET_RESET", "earliest"),

		// Envelope guard -- REPORT by default, never refuse. See the field doc.
		StrictEventEnvelope: getEnvAsBool("STRICT_EVENT_ENVELOPE", false),

		// Worker defaults
		NumWorkers: getEnvAsInt("NUM_WORKERS", 100),

		// Database for token lookup
		DatabaseURL:   os.Getenv("DATABASE_URL"),
		TokenCacheTTL: time.Duration(getEnvAsInt("TOKEN_CACHE_TTL", 300)) * time.Second,

		// Facebook Graph API URL (for Messenger/Instagram)
		FacebookGraphURL: getEnvOrDefault("FACEBOOK_GRAPH_URL", "https://graph.facebook.com/v18.0"),
		// WhatsApp Cloud API URL (defaults to the Graph API; overridden to a mock in tests)
		WhatsAppGraphURL: getEnvOrDefault("WHATSAPP_GRAPH_URL", "https://graph.facebook.com/v18.0"),

		// Turn's documented default limit is 60 calls/min per number.
		TurnBaseURL:       getEnvOrDefault("TURN_BASE_URL", DefaultTurnBaseURL),
		TurnRatePerMinute: getEnvAsInt("TURN_RATE_PER_MINUTE", 60),

		// 360dialog allows 80 msg/s per number by default, the same as the
		// Cloud API, which this worker does not pace either; its 429s are
		// retried after Retry-After.
		D360BaseURL:       getEnvOrDefault("D360_BASE_URL", DefaultD360BaseURL),
		D360RatePerMinute: getEnvAsInt("D360_RATE_PER_MINUTE", 0),

		// Legacy config (kept for backwards compatibility)
		MessengerURL:    os.Getenv("MESSENGER_URL"),
		MessengerAPIKey: os.Getenv("MESSENGER_API_KEY"),
		WhatsAppURL:     os.Getenv("WHATSAPP_URL"),
		WhatsAppAPIKey:  os.Getenv("WHATSAPP_API_KEY"),
		InstagramURL:    os.Getenv("INSTAGRAM_URL"),
		InstagramAPIKey: os.Getenv("INSTAGRAM_API_KEY"),

		// Retry defaults
		MaxRetryAttempts:    getEnvAsInt("MAX_RETRY_ATTEMPTS", 3),
		InitialBackoffMS:    getEnvAsInt("INITIAL_BACKOFF_MS", 100),
		MaxBackoffMS:        getEnvAsInt("MAX_BACKOFF_MS", 1000),
		MaxRetryElapsed:     getEnvAsDuration("MAX_RETRY_ELAPSED", 0),
		WhatsAppRetryCodes:  getEnvAsIntSlice("WHATSAPP_RETRY_CODES"),
		MessengerRetryCodes: getEnvAsIntSlice("MESSENGER_RETRY_CODES"),

		// Error reporting
		BotserverURL: os.Getenv("BOTSERVER_URL"),

		MediaHandleMargin: getEnvAsDuration("MEDIA_HANDLE_MARGIN", time.Hour),
	}

	if err := requireEnv(); err != nil {
		return nil, err
	}

	// MEDIA_PROVIDERS replaced this switch. Refusing it keeps a stale values
	// file from meaning something it no longer does.
	if _, set := os.LookupEnv("MEDIA_HANDLE_USE"); set {
		return nil, fmt.Errorf("MEDIA_HANDLE_USE is retired: set per-provider modes in MEDIA_PROVIDERS instead (documentation/media.md)")
	}
	providers, err := ParseMediaProviders(os.Getenv("MEDIA_PROVIDERS"))
	if err != nil {
		return nil, err
	}
	config.MediaProviders = providers

	if config.TurnRatePerMinute <= 0 {
		return nil, fmt.Errorf("TURN_RATE_PER_MINUTE must be a positive integer, got %q",
			os.Getenv("TURN_RATE_PER_MINUTE"))
	}

	if config.D360RatePerMinute < 0 {
		return nil, fmt.Errorf("D360_RATE_PER_MINUTE must be zero (unpaced) or a positive integer, got %q",
			os.Getenv("D360_RATE_PER_MINUTE"))
	}

	return config, nil
}

func getEnvOrDefault(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

func getEnvAsInt(key string, defaultValue int) int {
	if value := os.Getenv(key); value != "" {
		if intValue, err := strconv.Atoi(value); err == nil {
			return intValue
		}
	}
	return defaultValue
}

func getEnvAsBool(key string, defaultValue bool) bool {
	if value := os.Getenv(key); value != "" {
		if boolValue, err := strconv.ParseBool(value); err == nil {
			return boolValue
		}
	}
	return defaultValue
}

func getEnvAsDuration(key string, defaultValue time.Duration) time.Duration {
	if value := os.Getenv(key); value != "" {
		if durValue, err := time.ParseDuration(value); err == nil {
			return durValue
		}
	}
	return defaultValue
}

func parseCommaSeparated(s string) []string {
	parts := strings.Split(s, ",")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return result
}

// getEnvAsIntSlice reads a comma-separated list of integers, e.g.
// WHATSAPP_RETRY_CODES="131056,130429". Whitespace around entries is ignored.
// An entry that is not an integer is skipped rather than failing startup: a
// typo in one code should not stop the worker from sending.
//
// An unset variable yields an empty list, indistinguishable here from an empty
// one. Callers that need the distinction check os.LookupEnv themselves; see the
// required-config validation in LoadConfig.
func getEnvAsIntSlice(key string) []int {
	raw := os.Getenv(key)

	out := []int{}
	for _, field := range strings.Split(raw, ",") {
		field = strings.TrimSpace(field)
		if field == "" {
			continue
		}
		n, err := strconv.Atoi(field)
		if err != nil {
			continue
		}
		out = append(out, n)
	}
	return out
}

// requiredVar is an environment variable the service refuses to start without.
type requiredVar struct {
	name string

	// emptyIsValid marks variables where "" is a meaningful setting rather than
	// an omission -- the retry code lists, where empty means "retry nothing".
	// For those, presence is what is checked, not content.
	emptyIsValid bool

	why string
}

// requiredEnv is the set of variables that must be set explicitly.
//
// Nothing here has a default, deliberately. A default that is merely plausible
// lets a misconfigured deploy start up looking healthy, and this service has
// produced that failure repeatedly: retry limits that were read and then
// discarded, a graph URL quietly falling back to a sunset API version, error
// classification borrowed from the wrong platform. In every case the default
// was the reason nobody noticed.
//
// The bar for living here: if getting it wrong is silent, it is required.
var requiredEnv = []requiredVar{
	{name: "DATABASE_URL", why: "token lookup"},
	{name: "BOTSERVER_URL", why: "error reporting to the state machine"},
	{
		name: "KAFKA_GROUP_ID",
		why: "must be env-scoped (vlab-prod-message-worker / vlab-staging-message-worker): " +
			"one Kafka cluster is shared by production and staging, and consumer-group " +
			"alerting in devops/kafka-consumer-health/values.yaml is keyed on the exact " +
			"name, so a plausible fallback would join an unmonitored group",
	},
	{
		name:         "WHATSAPP_RETRY_CODES",
		emptyIsValid: true,
		why: "WhatsApp Cloud API error codes to retry in the worker, comma-separated " +
			"(e.g. \"131056\", the per-recipient pair rate limit). Empty disables " +
			"in-worker retries. Account-wide limits belong in dean's DEAN_FB_CODES",
	},
	{
		name:         "MESSENGER_RETRY_CODES",
		emptyIsValid: true,
		why: "Messenger Graph API error codes to retry in the worker, comma-separated " +
			"(e.g. \"1200,551\"). Empty disables in-worker retries",
	},
	{name: "MAX_RETRY_ATTEMPTS", why: "cap on retry attempts per send"},
	{name: "INITIAL_BACKOFF_MS", why: "first retry delay"},
	{name: "MAX_BACKOFF_MS", why: "ceiling on any single retry delay"},
	{
		name: "MAX_RETRY_ELAPSED",
		why: "total time budget across retries, e.g. \"120s\". Under a doubling delay " +
			"the attempt count is a poor proxy for elapsed time, so size this against " +
			"the downstream cooldown and let the attempt count fall out",
	},
}

// requireEnv reports every missing variable at once.
//
// All of them, not the first: a deploy that is missing three variables should
// learn that in one restart rather than three.
func requireEnv() error {
	var missing []string

	for _, v := range requiredEnv {
		value, present := os.LookupEnv(v.name)
		if !present || (!v.emptyIsValid && strings.TrimSpace(value) == "") {
			missing = append(missing, fmt.Sprintf("  %s — %s", v.name, v.why))
		}
	}

	if len(missing) == 0 {
		return nil
	}

	return fmt.Errorf("missing required environment variable(s):\n%s",
		strings.Join(missing, "\n"))
}
