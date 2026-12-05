/*
 * Migration 44: log every SQL connection and authentication.
 *
 * Plan: planning/cockroach-client-tls.md.
 *
 * Each node writes connection and authentication events (user, client
 * address, method, transport) to the SESSIONS channel, in
 * cockroach-data/logs/cockroach-sql-auth.log. Before migration 45 they show
 * which clients still connect without TLS; afterwards, who logged in from
 * where. Volume is one line per connection and pools reuse connections, so it
 * is small.
 *
 * Idempotent.
 */

SET CLUSTER SETTING server.auth_log.sql_connections.enabled = true;
SET CLUSTER SETTING server.auth_log.sql_sessions.enabled = true;
