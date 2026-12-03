package messageworker

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// TokenStore retrieves messaging account tokens by (platform, account ID).
// The credentials natural key is (entity, key), where key holds the platform
// account id (facebook_page page_id, whatsapp_business phone_number_id).
// When the platform is known it maps to an entity (platformToEntity) and the
// lookup is by that natural key. When the platform is absent or unmapped, the
// lookup falls back to key alone across messaging entities — safe because the
// unique_messaging_account partial index on credentials(key) WHERE entity IN
// ('facebook_page', 'whatsapp_business') guarantees account ids are globally
// unique across messaging platforms.
//
// GetAccount returns the token together with the account's provider, from the
// same row and the same cached query; GetToken is the token alone.
type TokenStore interface {
	GetToken(ctx context.Context, platform, platformAccountID string) (string, error)
	GetAccount(ctx context.Context, platform, platformAccountID string) (Account, error)
	Close()
}

// Provider is the API a messaging account is sent through. It is a property of
// the account (credentials.details.provider), not of the platform: a Turn.io or
// 360dialog number is still platform "whatsapp".
type Provider string

const (
	ProviderMeta Provider = "meta"
	ProviderTurn Provider = "turn"
	ProviderD360 Provider = "360dialog"
)

// Account is what a send needs to know about the sending account.
type Account struct {
	Token    string
	Provider Provider
}

// ErrUnknownProvider is returned for a credentials row whose details.provider
// names an API this worker cannot send through.
var ErrUnknownProvider = fmt.Errorf("unknown messaging provider")

// ParseProvider maps credentials.details.provider to a Provider. It is the one
// spelling shared with dashboard-server (testdata/provider/provider-spellings.json).
// Absent means Meta, which is every account that predates the field.
func ParseProvider(raw string) (Provider, error) {
	switch Provider(raw) {
	case "", ProviderMeta:
		return ProviderMeta, nil
	case ProviderTurn, ProviderD360:
		return Provider(raw), nil
	default:
		return "", fmt.Errorf("%w: %q", ErrUnknownProvider, raw)
	}
}

// platformToEntity maps a messaging platform name to its credentials entity
// type. The platform values match types.PlatformType; entity values are the
// credentials.entity discriminator.
var platformToEntity = map[string]string{
	"messenger": "facebook_page",
	"whatsapp":  "whatsapp_business",
}

// ErrTokenNotFound is returned when no token is found for a platform account
var ErrTokenNotFound = fmt.Errorf("token not found for platform account")

// PostgresTokenStore implements TokenStore using database lookup with caching
type PostgresTokenStore struct {
	pool  *pgxpool.Pool
	cache *tokenCache
	ttl   time.Duration
}

// tokenCache is a simple TTL cache for tokens
type tokenCache struct {
	mu      sync.RWMutex
	entries map[string]*cacheEntry
}

// cacheEntry is an account, or the error a row that will not change gave (an
// unknown provider), so such a row is not queried again on every send.
type cacheEntry struct {
	account   Account
	err       error
	expiresAt time.Time
}

// NewPostgresTokenStore creates a new PostgresTokenStore
func NewPostgresTokenStore(ctx context.Context, databaseURL string, cacheTTL time.Duration) (*PostgresTokenStore, error) {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, fmt.Errorf("failed to create database pool: %w", err)
	}

	// Test connection
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("failed to ping database: %w", err)
	}

	return &PostgresTokenStore{
		pool: pool,
		cache: &tokenCache{
			entries: make(map[string]*cacheEntry),
		},
		ttl: cacheTTL,
	}, nil
}

// GetToken retrieves the access token for a messaging account. See GetAccount.
func (s *PostgresTokenStore) GetToken(ctx context.Context, platform, platformAccountID string) (string, error) {
	account, err := s.GetAccount(ctx, platform, platformAccountID)
	if err != nil {
		return "", err
	}
	return account.Token, nil
}

// GetAccount retrieves the access token and provider for a messaging account.
// (entity, key) is the credentials natural key: when platform maps to a known
// entity the lookup is WHERE entity = $1 AND key = $2. When platform is empty
// or unmapped it falls back to WHERE key = $1 AND entity IN ('facebook_page',
// 'whatsapp_business') — the unique_messaging_account partial index guards
// this fallback by keeping account ids globally unique across messaging
// platforms. Note: testrunner uses 'token' key; production uses 'access_token'.
func (s *PostgresTokenStore) GetAccount(ctx context.Context, platform, platformAccountID string) (Account, error) {
	cacheKey := platform + ":" + platformAccountID

	if account, err, ok := s.cache.get(cacheKey); ok {
		return account, err
	}

	var token, rawProvider string
	var err error
	if entity, ok := platformToEntity[platform]; ok {
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(details->>'access_token', details->>'token', '') AS token,
			       COALESCE(details->>'provider', '') AS provider
			FROM credentials
			WHERE entity = $1 AND key = $2
			ORDER BY created DESC
			LIMIT 1
		`, entity, platformAccountID).Scan(&token, &rawProvider)
	} else {
		// Fallback: platform absent/unknown — key alone identifies the
		// account thanks to unique_messaging_account.
		err = s.pool.QueryRow(ctx, `
			SELECT COALESCE(details->>'access_token', details->>'token', '') AS token,
			       COALESCE(details->>'provider', '') AS provider
			FROM credentials
			WHERE key = $1 AND entity IN ('facebook_page', 'whatsapp_business')
			ORDER BY created DESC
			LIMIT 1
		`, platformAccountID).Scan(&token, &rawProvider)
	}

	if err != nil {
		return Account{}, fmt.Errorf("%w: %s (db error: %v)", ErrTokenNotFound, platformAccountID, err)
	}

	if token == "" {
		return Account{}, fmt.Errorf("%w: %s (empty token)", ErrTokenNotFound, platformAccountID)
	}

	provider, err := ParseProvider(rawProvider)
	if err != nil {
		err = fmt.Errorf("account %s: %w", platformAccountID, err)
		s.cache.set(cacheKey, Account{}, err, s.ttl)
		return Account{}, err
	}

	account := Account{Token: token, Provider: provider}
	s.cache.set(cacheKey, account, nil, s.ttl)
	return account, nil
}

// Close closes the database pool
func (s *PostgresTokenStore) Close() {
	if s.pool != nil {
		s.pool.Close()
	}
}

// Cache methods
func (c *tokenCache) get(key string) (Account, error, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	entry, ok := c.entries[key]
	if !ok || time.Now().After(entry.expiresAt) {
		return Account{}, nil, false
	}
	return entry.account, entry.err, true
}

func (c *tokenCache) set(key string, account Account, err error, ttl time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.entries[key] = &cacheEntry{
		account:   account,
		err:       err,
		expiresAt: time.Now().Add(ttl),
	}
}

// StaticTokenStore implements TokenStore with a static token (for testing/facebot mock)
type StaticTokenStore struct {
	token    string
	provider Provider
}

// NewStaticTokenStore creates a TokenStore that returns a static token for a
// Meta account.
func NewStaticTokenStore(token string) *StaticTokenStore {
	return &StaticTokenStore{token: token, provider: ProviderMeta}
}

// WithProvider makes every account this store returns use provider.
func (s *StaticTokenStore) WithProvider(provider Provider) *StaticTokenStore {
	s.provider = provider
	return s
}

// GetAccount returns the static token and provider.
func (s *StaticTokenStore) GetAccount(ctx context.Context, platform, platformAccountID string) (Account, error) {
	if s.token == "" {
		return Account{}, ErrTokenNotFound
	}
	return Account{Token: s.token, Provider: s.provider}, nil
}

// GetToken returns the static token
func (s *StaticTokenStore) GetToken(ctx context.Context, platform, platformAccountID string) (string, error) {
	if s.token == "" {
		return "", ErrTokenNotFound
	}
	return s.token, nil
}

// Close is a no-op for static token store
func (s *StaticTokenStore) Close() {}
