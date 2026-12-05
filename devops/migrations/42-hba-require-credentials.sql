/*
 * Migration 42: every login needs a credential.
 *
 * Plan: planning/cockroach-secure-mode.md.
 *
 * Replaces migration 40's setting and removes its `trust` line: every user must
 * present a client certificate or a password. Services send the password from
 * the `cockroach-users` Secret (devops/cockroach/set-passwords.sh sets the same
 * values in the database).
 *
 * The shared logins that no service uses any more stop being logins. `chatroach`
 * stays as a role so its grants remain inspectable; nothing should log in as it.
 *
 * APPLY ONLY AFTER every client sends a password: SHOW CLUSTER SESSIONS shows
 * who is connected as whom. To roll back, re-run migration 40.
 *
 * Idempotent.
 */

SET CLUSTER SETTING server.host_based_authentication.configuration = '
host all root all cert-password
host all all  all cert-password
';

ALTER ROLE chatroach WITH NOLOGIN;
ALTER ROLE chatreader WITH NOLOGIN;
ALTER ROLE adopt WITH NOLOGIN;
DROP USER IF EXISTS test;
