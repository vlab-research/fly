/*
 * Prod migration 17: a `vlab` login for the vlab platform.
 *
 * Plan: planning/cockroach-secure-mode.md.
 *
 * The vlab platform (helm release `vlab`: dashboards, adopt and source jobs,
 * swoosh) uses only the `vlab` database. It gets ALL on that database and its
 * objects, which is what it needs to run, and nothing on chatroach.
 *
 * Schema migrations for `vlab` run from the vlab repo's pre-upgrade hook and
 * create objects as root; the default privileges below extend the grant to
 * those objects as they are created.
 *
 * Prod-only: the `vlab` database exists only in vprod.
 *
 * Idempotent.
 */

CREATE USER IF NOT EXISTS vlab;

GRANT ALL ON DATABASE vlab TO vlab;
GRANT ALL ON SCHEMA vlab.public TO vlab;
GRANT ALL ON ALL TABLES IN SCHEMA vlab.public TO vlab;
GRANT ALL ON ALL SEQUENCES IN SCHEMA vlab.public TO vlab;

ALTER DEFAULT PRIVILEGES FOR ROLE root IN SCHEMA vlab.public GRANT ALL ON TABLES TO vlab;
ALTER DEFAULT PRIVILEGES FOR ROLE root IN SCHEMA vlab.public GRANT ALL ON SEQUENCES TO vlab;
