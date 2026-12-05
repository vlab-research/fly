/*
 * Migration 39: one database login per service.
 *
 * Plan: planning/cockroach-secure-mode.md.
 *
 * Each service connects as its own user, so a leaked credential exposes one
 * service and can be revoked without touching the others, and
 * SHOW CLUSTER SESSIONS names who is connected.
 *
 * Each user is a member of `chatroach` and inherits exactly the privileges the
 * shared `chatroach` login has, so moving a service to its own user changes who
 * it is, not what it can do. Narrowing each user to the tables it needs is a
 * separate step.
 *
 * Passwords are set outside this file (they cannot be committed, and CockroachDB
 * refuses them while a cluster runs --insecure). Until a user has one, migration
 * 40's host-based-auth rule lets it in without.
 *
 * Usernames may not contain hyphens.
 *
 * Idempotent.
 */

CREATE USER IF NOT EXISTS replybot;
CREATE USER IF NOT EXISTS scribble;
CREATE USER IF NOT EXISTS dean;
CREATE USER IF NOT EXISTS formcentral;
CREATE USER IF NOT EXISTS dinersclub;
CREATE USER IF NOT EXISTS exodus;
CREATE USER IF NOT EXISTS message_worker;
CREATE USER IF NOT EXISTS dashboard;
CREATE USER IF NOT EXISTS exporter;
CREATE USER IF NOT EXISTS sql_exporter;
CREATE USER IF NOT EXISTS bailer;

GRANT chatroach TO replybot, scribble, dean, formcentral, dinersclub, exodus,
  message_worker, dashboard, exporter, sql_exporter, bailer;
