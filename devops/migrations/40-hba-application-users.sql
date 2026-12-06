/*
 * Migration 40: who may log in without a password.
 *
 * Plan: planning/cockroach-secure-mode.md.
 *
 * Ignored while the cluster runs --insecure; takes effect the moment it runs
 * secure. Application users listed on the `trust` line connect with no password
 * and no TLS (the nodes run --accept-sql-without-tls), exactly as they did on
 * the insecure cluster. Every other user, root and admin included, must present
 * a client certificate or a password.
 *
 * `trust` is listed by user on purpose: a blanket `host all all all trust`
 * would let anyone log in as `admin`, which holds ALL on every database.
 *
 * The trust line is temporary. Once every service sends its password, a later
 * migration replaces this setting and the trust line goes.
 *
 * Idempotent.
 */

SET CLUSTER SETTING server.host_based_authentication.configuration = '
host all root all cert-password
host all chatroach,chatreader,adopt,vlab,replybot,scribble,dean,formcentral,dinersclub,exodus,message_worker,dashboard,exporter,sql_exporter,bailer all trust
host all all all cert-password
';
