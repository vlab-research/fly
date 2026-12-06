/*
 * Migration 46: API keys v2 — opaque fly_ keys replace api_token JWTs.
 *
 * Plan: planning/credentials-and-api-keys.md §3 Phase 1.
 *
 * THE CLEAN BREAK
 *
 * Researcher API keys stop being HS256 JWTs in the shared-secret space and
 * become opaque fly_<public_id>_<secret> tokens, stored as SHA-256(secret) in
 * the new api_keys table. Legacy keys are NOT migrated: every api_token row is
 * deleted below — the one destructive statement in this file — and every
 * existing researcher token stops verifying the moment dashboard-server
 * deploys the verifier and routes that replace /auth/api-token. Owners
 * recreate keys through the dashboard's Access page; scripts switch from
 * POST /auth/api-token to POST /auth/api-keys with explicit scopes.
 *
 * api_keys is a new table rather than another credentials entity because keys
 * grant access INTO Fly while credentials grant access OUT of it (plan §1.1):
 * different lifecycles, different readers, and no generic writer can ever
 * touch a key row — that is what closes the C1 escalation class.
 *
 * Soft revoke: revoked_at is set, never deleted, so history survives and the
 * partial unique index frees the name for reuse the moment a key is revoked.
 *
 * credential_events: one row per management mutation from day one (plan §1.6
 * invariant 4) — cheap now, and what a later per-item history view reads.
 * No FK to users: audit history outlives the rows it describes (api_keys
 * cascade-deletes with its user; events stay).
 *
 * ADDITIVE except the api_token delete. Idempotent: CREATE IF NOT EXISTS and
 * GRANT re-run as no-ops, and the DELETE finds no rows the second time.
 */

CREATE TABLE IF NOT EXISTS chatroach.api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  userid       UUID NOT NULL REFERENCES chatroach.users(id) ON DELETE CASCADE,
  public_id    VARCHAR NOT NULL,
  secret_hash  BYTES NOT NULL,             -- SHA-256 of the secret half; 256-bit input needs no slow hash
  name         VARCHAR NOT NULL,
  scopes       STRING[] NOT NULL,          -- explicit; '*' must be asked for
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,       -- mint + 365 days, fixed (plan §4)
  last_used_at TIMESTAMPTZ,
  created_via  VARCHAR NOT NULL,           -- 'dashboard' | 'api:<public_id>'
  revoked_at   TIMESTAMPTZ
);

/*
 * The verifier's hot path: public_id -> the row that authenticates it. STORING
 * every field the verifier reads makes it an index-only read, mirroring
 * migration 32's unique_api_token_jti. UNIQUE is an integrity guard: public_id
 * is a server-generated 8-char base62 id, so a duplicate means a generation
 * bug, and this turns that bug into an error instead of an ambiguous lookup.
 */
CREATE UNIQUE INDEX IF NOT EXISTS unique_api_key_public_id
    ON chatroach.api_keys (public_id)
    STORING (userid, secret_hash, scopes, expires_at, revoked_at);

/*
 * A name is unique among a user's ACTIVE keys only: revocation frees it. The
 * partial predicate is what makes soft revoke compatible with name reuse.
 */
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_key_name_per_user
    ON chatroach.api_keys (userid, name)
    WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS chatroach.credential_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  userid     UUID NOT NULL,
  entity     VARCHAR NOT NULL,             -- 'api_key' | credentials entity
  object_key VARCHAR NOT NULL,             -- public_id or credentials key
  action     VARCHAR NOT NULL,             -- created | replaced | rotated | revoked | deleted | updated
  actor      VARCHAR NOT NULL,             -- 'dashboard' | 'api:<public_id>' | 'oauth:<provider>'
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Serves both the per-owner and the per-item history read (prefix scans).
CREATE INDEX IF NOT EXISTS credential_events_history
    ON chatroach.credential_events (userid, entity, object_key, at DESC);

/*
 * THE CUTOVER. Every legacy key row dies here; nothing is migrated. The rows
 * ARE the validity of the old tokens (the token itself is stored nowhere), so
 * this delete is the revocation of every researcher key minted before v2:
 * their JWTs stop verifying when the release that carries the new verifier
 * deploys. Announce ahead of that deploy (plan §3 Phase 1).
 */
DELETE FROM chatroach.credentials WHERE entity = 'api_token';

/*
 * Permissions, per migration 41's pattern: only the service that touches a
 * table gets it. api_keys and credential_events are dashboard-only — the
 * verifier reads api_keys on every bearer request and the management routes
 * write both. No DELETE grant on api_keys: revocation is an UPDATE of
 * revoked_at, and key history is kept by design.
 */
GRANT SELECT, INSERT, UPDATE ON TABLE chatroach.api_keys TO dashboard;
GRANT SELECT, INSERT ON TABLE chatroach.credential_events TO dashboard;
