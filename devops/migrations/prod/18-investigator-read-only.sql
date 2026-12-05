/*
 * Migration prod/18: `investigator` reads the vlab and tarot databases too.
 *
 * The user, its system privileges and chatroach come from
 * devops/migrations/43-investigator-read-only.sql; apply that first.
 *
 * Idempotent.
 */

GRANT CONNECT ON DATABASE vlab, tarot TO investigator;
GRANT USAGE ON SCHEMA vlab.public, tarot.public TO investigator;
GRANT SELECT ON ALL TABLES IN SCHEMA vlab.public, tarot.public TO investigator;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA vlab.public, tarot.public TO investigator;
USE vlab;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON TABLES TO investigator;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON SEQUENCES TO investigator;
USE tarot;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON TABLES TO investigator;
ALTER DEFAULT PRIVILEGES FOR ALL ROLES IN SCHEMA public GRANT SELECT ON SEQUENCES TO investigator;
