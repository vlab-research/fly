'use strict';

/*
 * api_keys + credential_events (migration 46) — researcher access INTO Fly.
 * Written only by the /auth/api-keys routes and the verifier's last_used_at
 * touch; there is deliberately no generic writer for key rows (plan §1.4:
 * that is what closes the C1 escalation class).
 *
 * Ownership is enforced in SQL like every other query here: every mutation
 * is gated on userid = (SELECT id FROM users WHERE email = $n), so a
 * public_id can only ever be acted on by its owner.
 */

/*
 * The verifier's hot path: public_id -> the row that authenticates a fly_
 * token. Served as an index-only read of unique_api_key_public_id plus the
 * users PK join.
 *
 * Revoked and expired rows are returned, not filtered: the middleware caches
 * this row by public id and re-checks revoked_at/expires_at against the clock
 * on every request, so revocation lands at eviction time locally and within
 * the cache TTL on other replicas, and a key expires exactly at expires_at
 * rather than whenever a lookup happened to re-run.
 */
async function getForVerification ({publicId}) {
  const q = `
    SELECT k.secret_hash, k.scopes, k.expires_at, k.revoked_at, u.email
    FROM api_keys k
    JOIN users u ON k.userid = u.id
    WHERE k.public_id = $1
  `;
  const {rows} = await this.query(q, [publicId]);
  return rows[0];
}

/*
 * Every key the owner has, revoked ones included: soft revoke keeps history,
 * and the Access page's "Show revoked" toggle needs the rows. Sorting by
 * severity is the client's job (a pure function over `now` there).
 */
async function listByOwner ({email}) {
  const q = `
    SELECT k.public_id, k.name, k.scopes, k.created_at, k.expires_at,
           k.last_used_at, k.revoked_at
    FROM api_keys k
    JOIN users u ON k.userid = u.id
    WHERE u.email = $1
    ORDER BY k.created_at DESC
  `;
  const {rows} = await this.query(q, [email]);
  return rows;
}

/*
 * The pre-mutation read for PATCH/rotate: distinguishes 404 (no such key for
 * this owner) from a revoked row (everything but revoke refuses a revoked
 * key — soft-revoked is history, not a parked key).
 */
async function getByOwner ({email, publicId}) {
  const q = `
    SELECT k.public_id, k.name, k.scopes, k.expires_at, k.revoked_at
    FROM api_keys k
    JOIN users u ON k.userid = u.id
    WHERE u.email = $1 AND k.public_id = $2
  `;
  const {rows} = await this.query(q, [email, publicId]);
  return rows[0];
}

async function create ({email, publicId, secretHash, name, scopes, expiresAt, createdVia}) {
  const q = `
    INSERT INTO api_keys (userid, public_id, secret_hash, name, scopes, expires_at, created_via)
    VALUES ((SELECT id FROM users WHERE email = $1), $2, $3, $4, $5, $6, $7)
    RETURNING public_id, name, scopes, created_at, expires_at, last_used_at, revoked_at
  `;
  const values = [email, publicId, secretHash, name, scopes, expiresAt, createdVia];
  const {rows} = await this.query(q, values);
  return rows[0];
}

/*
 * PATCH: rename and/or narrow scopes. Both columns are always written — the
 * route passes the effective pair, so a name-only PATCH rewrites the same
 * scopes harmlessly. `revoked_at IS NULL` keeps a revoked key frozen.
 */
async function update ({email, publicId, name, scopes}) {
  const q = `
    UPDATE api_keys SET name = $3, scopes = $4
    WHERE public_id = $2
    AND userid = (SELECT id FROM users WHERE email = $1)
    AND revoked_at IS NULL
    RETURNING public_id, name, scopes, created_at, expires_at, last_used_at, revoked_at
  `;
  const {rows} = await this.query(q, [email, publicId, name, scopes]);
  return rows[0];
}

/*
 * Rotate: a new secret on the same row — public_id, name and scopes are
 * untouched, and expires_at is reset (plan §4: one 365-day lifetime, and
 * rotating an expired key re-arms it).
 */
async function rotate ({email, publicId, secretHash, expiresAt}) {
  const q = `
    UPDATE api_keys SET secret_hash = $3, expires_at = $4
    WHERE public_id = $2
    AND userid = (SELECT id FROM users WHERE email = $1)
    AND revoked_at IS NULL
    RETURNING public_id, name, scopes, created_at, expires_at, last_used_at, revoked_at
  `;
  const {rows} = await this.query(q, [email, publicId, secretHash, expiresAt]);
  return rows[0];
}

/*
 * Soft revoke. No row comes back when the key is missing, someone else's, or
 * already revoked; the route tells those apart with getByOwner so an
 * already-revoked key answers 200 idempotently rather than 404.
 */
async function revoke ({email, publicId, revokedAt}) {
  const q = `
    UPDATE api_keys SET revoked_at = $3
    WHERE public_id = $2
    AND userid = (SELECT id FROM users WHERE email = $1)
    AND revoked_at IS NULL
    RETURNING public_id, name
  `;
  const {rows} = await this.query(q, [email, publicId, revokedAt]);
  return rows[0];
}

/*
 * last_used_at, bounded to one write per key per hour entirely in SQL: the
 * WHERE refuses the update while the stored value is fresh, so racing
 * replicas cannot stampede it and the caller needs no read-before-write.
 * The cutoff is computed here and bound as a timestamptz rather than written
 * as `$n - INTERVAL` — CockroachDB resolves that expression's parameter as
 * an interval and refuses the comparison.
 *
 * Fire-and-forget from the verifier — a lost write costs nothing (the next
 * cache miss retries) and must never fail a request.
 */
const LAST_USED_MIN_INTERVAL_MS = 60 * 60 * 1000;

async function touchLastUsed ({publicId, at}) {
  const q = `
    UPDATE api_keys SET last_used_at = $2
    WHERE public_id = $1
    AND (last_used_at IS NULL OR last_used_at <= $3)
  `;
  await this.query(q, [publicId, at, new Date(at.getTime() - LAST_USED_MIN_INTERVAL_MS)]);
}

/*
 * One row per management mutation (plan §1.6 invariant 4). `at` defaults to
 * now() in the table. No FK to users: events are audit history and outlive
 * the rows they describe.
 */
async function recordEvent ({email, entity, objectKey, action, actor}) {
  const q = `
    INSERT INTO credential_events (userid, entity, object_key, action, actor)
    VALUES ((SELECT id FROM users WHERE email = $1), $2, $3, $4, $5)
  `;
  await this.query(q, [email, entity, objectKey, action, actor]);
}

module.exports = {
  name: 'ApiKey',
  queries: pool => ({
    getForVerification: getForVerification.bind(pool),
    listByOwner: listByOwner.bind(pool),
    getByOwner: getByOwner.bind(pool),
    create: create.bind(pool),
    update: update.bind(pool),
    rotate: rotate.bind(pool),
    revoke: revoke.bind(pool),
    touchLastUsed: touchLastUsed.bind(pool),
    recordEvent: recordEvent.bind(pool),
  }),
};
