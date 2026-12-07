/*
 * Migration 47: exodus reads `users`.
 *
 * bails.user_id references users(id), and CockroachDB checks a foreign key as
 * the user doing the write. Without SELECT on users, every bail create fails
 * with SQLSTATE 42501.
 *
 * Idempotent: granting an already granted privilege is a no-op.
 */

GRANT SELECT ON TABLE chatroach.users TO exodus;
