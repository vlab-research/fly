/*
 * Migration 41: each service gets only the privileges it uses.
 *
 * Plan: planning/cockroach-secure-mode.md.
 *
 * Replaces migration 39's blanket membership of the `chatroach` role. Each
 * grant below is the set of tables and verbs the service's code executes, as
 * found by reading every query and checked against system.statement_statistics.
 * A service that hits a table not listed here fails with SQLSTATE 42501
 * (insufficient privilege): grant it in a new migration rather than
 * re-granting `chatroach`. This migration is applied and is not re-run.
 *
 * CockroachDB needs SELECT alongside INSERT for ON CONFLICT, alongside UPDATE
 * and DELETE that filter with WHERE, and alongside UPSERT. It enforces foreign
 * keys as the writing user: writing a child table needs SELECT on its parent,
 * and deleting from a parent needs SELECT on each child (UPDATE or DELETE for
 * an ON DELETE SET NULL or CASCADE).
 *
 * `credentials` holds platform tokens and API keys; it is readable only by the
 * services that send, pay or authenticate with them.
 *
 * Idempotent: GRANT and REVOKE of an already granted or absent privilege are
 * no-ops.
 */

-- replybot: reads conversation history and the message pointer. Writes go
-- through Kafka to scribble.
GRANT SELECT ON TABLE messages, states TO replybot;

-- scribble: the only writer of conversation data. states is an UPSERT; the
-- others are INSERT ... ON CONFLICT DO NOTHING.
GRANT SELECT, INSERT, UPDATE ON TABLE states TO scribble;
GRANT SELECT, INSERT ON TABLE responses, messages, chat_log TO scribble;
GRANT SELECT ON TABLE surveys TO scribble;

-- dean: finds conversations to nudge, time out or pay; sends through botserver.
GRANT SELECT ON TABLE states, surveys, survey_settings, credentials TO dean;

-- formcentral: resolves forms and their settings.
GRANT SELECT ON TABLE surveys, survey_settings, credentials TO formcentral;

-- dinersclub: looks up payment-provider credentials.
GRANT SELECT ON TABLE credentials TO dinersclub;

-- exodus: owns bail systems and their audit log; reads who matches.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE bails TO exodus;
GRANT SELECT, INSERT ON TABLE bail_events TO exodus;
GRANT SELECT ON TABLE states, responses, surveys, credentials TO exodus;

-- message-worker: looks up send tokens and uploaded media handles.
GRANT SELECT ON TABLE credentials, media_handle TO message_worker;

-- dashboard (dashboard-server and the media-reconciler CronJob).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE credentials, media_handle, message_templates TO dashboard;
GRANT SELECT, INSERT, UPDATE ON TABLE users, survey_settings TO dashboard;
GRANT SELECT, INSERT ON TABLE surveys, export_status, media_asset TO dashboard;
GRANT SELECT ON TABLE states, responses TO dashboard;

-- exporter: reads what it exports; updates the job it claimed.
GRANT SELECT ON TABLE responses, surveys, users, messages, chat_log TO exporter;
GRANT SELECT, UPDATE ON TABLE export_status TO exporter;

-- sql-exporter: read-only Prometheus metrics.
GRANT SELECT ON TABLE states, surveys, users, credentials, media_asset, media_handle TO sql_exporter;

-- bailer (vlab-bailer-* CronJobs): read-only queries; bails go through botserver.
GRANT SELECT ON TABLE responses, states, surveys, users TO bailer;

REVOKE chatroach FROM replybot, scribble, dean, formcentral, dinersclub, exodus,
  message_worker, dashboard, exporter, sql_exporter, bailer;
