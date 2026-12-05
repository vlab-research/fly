/*
 * Migration 45: every connection must use TLS.
 *
 * Plan: planning/cockroach-client-tls.md.
 *
 * Same credentials as migration 42 (a client certificate or a password), but
 * only over TLS: a connection without it is refused before authentication, so
 * no password crosses the network in clear. Clients set sslmode=require (Go
 * and URL clients) or PGSSLMODE=no-verify (node-postgres); see
 * documentation/secrets.md § Database logins.
 *
 * APPLY ONLY AFTER the auth log (migration 44) shows no hostnossl connection.
 * To roll back, re-run migration 42.
 *
 * Idempotent.
 */

SET CLUSTER SETTING server.host_based_authentication.configuration = '
hostssl   all root all cert-password
hostssl   all all  all cert-password
hostnossl all all  all reject
';
