package messageworker

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/vlab-research/fly/message-worker/types"
)

// MediaStore looks up the cached media id for one (asset, account, provider).
//
// Read-only: handles are written by dashboard-server's upload fan-out and its
// reconciler. account_id is credentials.key, globally unique across messaging
// platforms (migration 20). provider is part of the lookup because a number
// that moves provider keeps its account_id, and the old provider's ids would
// otherwise still look fresh (migration 38).
type MediaStore interface {
	// GetHandle returns nil, nil when no handle exists. A miss is an ordinary,
	// expected outcome -- not an error -- because the caller degrades to a URL
	// send.
	GetHandle(ctx context.Context, assetID, accountID string, provider Provider) (*types.MediaHandle, error)
	Close()
}

// PostgresMediaStore implements MediaStore against CockroachDB, using the same
// connection style as PostgresTokenStore.
//
// Deliberately uncached, unlike tokens: handles are refreshed by the reconciler
// and a stale cache entry would mean sending an id we have already replaced. The
// query is a primary-key seek, so the database is the right cache.
type PostgresMediaStore struct {
	pool *pgxpool.Pool
}

// NewPostgresMediaStore creates a MediaStore backed by its own pool.
func NewPostgresMediaStore(ctx context.Context, databaseURL string) (*PostgresMediaStore, error) {
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		return nil, fmt.Errorf("failed to create media store pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("failed to ping database for media store: %w", err)
	}
	return &PostgresMediaStore{pool: pool}, nil
}

// GetHandle is a primary-key seek on (asset_id, account_id) filtered to the
// provider. A row from another provider is not found.
//
// Returns (nil, nil) when there is no row, and (nil, err) only on a database
// failure, which the caller treats as a miss.
func (s *PostgresMediaStore) GetHandle(ctx context.Context, assetID, accountID string, provider Provider) (*types.MediaHandle, error) {
	var h types.MediaHandle
	var mediaID *string

	err := s.pool.QueryRow(ctx, `
		SELECT platform_media_id, expires_at
		FROM media_handle
		WHERE asset_id = $1 AND account_id = $2 AND provider = $3
	`, assetID, accountID, string(provider)).Scan(&mediaID, &h.ExpiresAt)

	if errors.Is(err, pgx.ErrNoRows) {
		// Ordinary: fan-out or the reconciler has not reached this account yet.
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("media handle lookup failed for asset %s account %s provider %s: %w", assetID, accountID, provider, err)
	}

	// platform_media_id IS NULL records a known-dead handle: an empty id.
	if mediaID != nil {
		h.PlatformMediaID = *mediaID
	}
	return &h, nil
}

// Close closes the database pool.
func (s *PostgresMediaStore) Close() {
	if s.pool != nil {
		s.pool.Close()
	}
}
