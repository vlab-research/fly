/*
 * Migration 38: record which provider issued each media handle.
 *
 * Design: planning/provider-media.md §3; feature doc: documentation/media.md.
 *
 * A WhatsApp number can move between providers (Meta Cloud API, Turn,
 * 360dialog) and keep its phone_number_id, which is media_handle.account_id.
 * Each provider's media ids are its own, so a handle uploaded through the old
 * provider would still look fresh for up to 30 days and be sent to the new
 * one. message-worker therefore looks handles up by (asset_id, account_id,
 * provider): a handle from another provider is not found, which is an
 * ordinary miss.
 *
 * BACKFILL. Adding the column with a default fills every existing row with
 * 'meta', which is what they are: until this migration every handle came from
 * a Graph upload.
 *
 * THE DEFAULT STAYS. An older dashboard-server still running during a rollout
 * inserts without the column and only ever uploads through Graph, so 'meta' is
 * the right value for its rows too.
 *
 * THE PRIMARY KEY STAYS (asset_id, account_id). One row per asset and number:
 * the new provider's upload overwrites the old provider's row through the
 * existing upsert, so stale rows do not accumulate.
 *
 * Spelling must match on both sides or every lookup misses:
 * testdata/provider/provider-spellings.json.
 *
 * APPLY BEFORE deploying the message-worker and dashboard-server that read the
 * column. Idempotent.
 */

ALTER TABLE chatroach.media_handle
    ADD COLUMN IF NOT EXISTS provider VARCHAR NOT NULL DEFAULT 'meta';

/*
 * VERIFY
 *
 *   SELECT provider, count(*) FROM chatroach.media_handle GROUP BY provider;
 *   -- one row: meta | <every handle>
 */
