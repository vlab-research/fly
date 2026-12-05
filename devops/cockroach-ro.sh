#!/usr/bin/env bash
set -euo pipefail
# Read-only SQL on a namespace's CockroachDB, as `investigator`: every table in
# every database, plus the cluster's activity (statements, sessions, jobs,
# insights, settings, system tables). It cannot write. For writes, use
# cockroach-sql.sh (root).
#
# Usage:
#   bash cockroach-ro.sh <ns> [--db <database>] [psql args...]
#   bash cockroach-ro.sh <ns> [--db <database>] url
#
# Examples:
#   bash cockroach-ro.sh vprod                                   # interactive psql
#   bash cockroach-ro.sh vprod -c "SELECT count(*) FROM states"
#   bash cockroach-ro.sh vprod -A -F $'\t' -c "SHOW CLUSTER SESSIONS"   # TSV for scripts
#   bash cockroach-ro.sh vprod --db vlab -c "SELECT ..."
#   bash cockroach-ro.sh vprod < query.sql
#   bash cockroach-ro.sh vprod url        # holds a tunnel open, prints a URL for any client
#
# Connects through `kubectl port-forward` to gbv-cockroachdb-public, so it
# needs only kubectl access and psql. The password is read from the gitignored
# devops/cockroach/.env-investigator-<env> and passed to psql in PGPASSWORD,
# never on a command line.
#
# Sessions are read-only and stop any statement after 5 minutes. For a longer
# one: SET statement_timeout = '30m'. On large tables (messages has 100M+ rows),
# add AS OF SYSTEM TIME '-10s' to read a snapshot without blocking writers.

usage() {
    echo "Usage: $(basename "$0") <namespace> [--db <database>] [psql args... | url]" >&2
    exit 1
}

[[ $# -ge 1 ]] || usage
NAMESPACE=$1
shift

DATABASE=chatroach
if [[ "${1:-}" == "--db" ]]; then
    [[ $# -ge 2 ]] || usage
    DATABASE=$2
    shift 2
fi

case "$NAMESPACE" in
    vprod) ENV_NAME=production ;;
    vstag) ENV_NAME=staging ;;
    *) echo "ERROR: unknown namespace '$NAMESPACE' (expected vprod or vstag)" >&2; exit 1 ;;
esac

# The env file is gitignored, so a git worktree may not have it: fall back to
# the main worktree's copy.
script_dir=$(cd "$(dirname "$0")" && pwd)
env_file="${CRDB_RO_ENV_FILE:-$script_dir/cockroach/.env-investigator-$ENV_NAME}"
if [[ ! -f "$env_file" && -z "${CRDB_RO_ENV_FILE:-}" ]]; then
    main_worktree=$(git -C "$script_dir" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')
    [[ -n "$main_worktree" ]] && env_file="$main_worktree/devops/cockroach/.env-investigator-$ENV_NAME"
fi
if [[ ! -f "$env_file" ]]; then
    echo "ERROR: $env_file not found. It holds investigator=<password>; see documentation/secrets.md § Database logins." >&2
    exit 1
fi
PASSWORD=$(sed -n 's/^investigator=//p' "$env_file")
if [[ ! "$PASSWORD" =~ ^[0-9a-f]{64}$ ]]; then
    echo "ERROR: no investigator=<64 hex characters> line in $env_file" >&2
    exit 1
fi

# `:26257` lets kubectl pick a free local port, so several tunnels can coexist.
pf_log=$(mktemp)
kubectl port-forward -n "$NAMESPACE" svc/gbv-cockroachdb-public :26257 > "$pf_log" 2>&1 &
pf_pid=$!
trap 'kill "$pf_pid" 2>/dev/null || true; rm -f "$pf_log"' EXIT
trap 'exit 130' INT TERM HUP

port=""
for _ in $(seq 1 100); do
    port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) .*/\1/p' "$pf_log" | head -1)
    [[ -n "$port" ]] && break
    if ! kill -0 "$pf_pid" 2>/dev/null; then
        echo "ERROR: kubectl port-forward failed:" >&2
        cat "$pf_log" >&2
        exit 1
    fi
    sleep 0.1
done
if [[ -z "$port" ]]; then
    echo "ERROR: kubectl port-forward did not report a local port within 10 s" >&2
    exit 1
fi

if [[ "${1:-}" == "url" ]]; then
    echo "postgresql://investigator:${PASSWORD}@127.0.0.1:${port}/${DATABASE}?sslmode=require&application_name=investigator"
    echo "Tunnel open to $NAMESPACE; Ctrl-C (or kill $$) closes it." >&2
    wait "$pf_pid"
    exit 0
fi

PGPASSWORD="$PASSWORD" PGAPPNAME=investigator PGSSLMODE=require PGCONNECT_TIMEOUT=10 \
    psql -h 127.0.0.1 -p "$port" -U investigator -d "$DATABASE" "$@"
