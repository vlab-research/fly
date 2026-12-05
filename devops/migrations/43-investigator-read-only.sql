/*
 * Migration 43: `investigator`, a read-only login for people and agents.
 *
 * Plan: planning/cockroach-secure-mode.md. Usage: devops/cockroach-ro.sh, and
 * documentation/secrets.md § Database logins.
 *
 * Reads every table in chatroach, including tables created later, and the
 * cluster's own activity: live and past statements, sessions, insights,
 * contention, jobs, settings, ranges and system tables. It cannot write: it
 * holds no write privilege, and its sessions default to read-only.
 *
 * Its password is not in the cockroach-users Secret, so no pod has it; it
 * lives in the gitignored devops/cockroach/.env-investigator-<env>.
 *
 * Other databases: migrations/prod/18-investigator-read-only.sql.
 *
 * Idempotent.
 */

CREATE USER IF NOT EXISTS investigator;

GRANT SYSTEM VIEWACTIVITY, VIEWCLUSTERMETADATA, VIEWCLUSTERSETTING, VIEWDEBUG,
  VIEWJOB, VIEWSYSTEMTABLE TO investigator;

GRANT CONNECT ON DATABASE chatroach TO investigator;
GRANT USAGE ON SCHEMA chatroach.public TO investigator;
GRANT SELECT ON ALL TABLES IN SCHEMA chatroach.public TO investigator;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA chatroach.public TO investigator;
USE chatroach;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON TABLES TO investigator;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON SEQUENCES TO investigator;

-- A forgotten LIMIT on messages (100M+ rows) slows every live conversation.
-- Raise it for one session with SET statement_timeout = '30m' (or 0).
ALTER ROLE investigator SET default_transaction_read_only = 'on';
ALTER ROLE investigator SET statement_timeout = '5m';
ALTER ROLE investigator SET application_name = 'investigator';
