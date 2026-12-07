/*
 * Migration 48: privileges CockroachDB needs to enforce foreign keys on delete.
 *
 * A delete is checked as the deleting user against every table whose foreign
 * key points at the deleted rows.
 *
 * exodus: bail_events.bail_id is ON DELETE SET NULL, so deleting a bail that
 * has events updates bail_events.
 *
 * dashboard: campaigns has a foreign key on credentials (NO ACTION), so
 * deleting a credential reads campaigns.
 *
 * Idempotent: granting an already granted privilege is a no-op.
 */

GRANT UPDATE ON TABLE chatroach.bail_events TO exodus;
GRANT SELECT ON TABLE chatroach.campaigns TO dashboard;
