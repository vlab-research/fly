#!/usr/bin/env bash
set -euo pipefail
# Open a root SQL session on a namespace's CockroachDB, authenticated by the
# chart's root client certificate. Runs a short-lived client pod that mounts
# the certificate Secret, so the certificate never leaves the cluster and keeps
# working when the chart's self-signer rotates it.
#
# Usage:
#   bash cockroach-sql.sh <namespace> [cockroach sql flags...]
#
# Examples:
#   bash cockroach-sql.sh vstag -e "SHOW USERS"
#   bash cockroach-sql.sh vprod --database chatroach < migrations/39-service-db-users.sql
#   bash cockroach-sql.sh vprod --format=tsv -e "SHOW CLUSTER SESSIONS"
#
# Flags after the namespace are passed to `cockroach sql` unchanged. SQL on
# stdin is forwarded to the pod.

if [[ $# -lt 1 ]]; then
    echo "Usage: $(basename "$0") <namespace> [cockroach sql flags...]" >&2
    exit 1
fi

NAMESPACE=$1
shift

IMAGE="cockroachdb/cockroach:v24.1.28"
HOST="gbv-cockroachdb-public"
CLIENT_SECRET="gbv-cockroachdb-client-secret"

if ! kubectl get secret -n "$NAMESPACE" "$CLIENT_SECRET" > /dev/null 2>&1; then
    echo "ERROR: secret $NAMESPACE/$CLIENT_SECRET not found -- is CockroachDB in $NAMESPACE running in secure mode?" >&2
    exit 1
fi

# A terminal on both ends gives an interactive shell; piped SQL needs none.
if [[ -t 0 && -t 1 ]]; then
    tty=true; tty_flag=-t
else
    tty=false; tty_flag=""
fi

# The Secret is type kubernetes.io/tls (tls.crt/tls.key); `cockroach sql`
# looks for client.root.crt/client.root.key in --certs-dir.
if [[ $# -gt 0 ]]; then
    args_json=$(printf '%s\n' "$@" | jq -R . | jq -s .)
else
    args_json='[]'
fi
overrides=$(jq -n \
    --arg image "$IMAGE" \
    --arg host "$HOST" \
    --arg secret "$CLIENT_SECRET" \
    --argjson args "$args_json" \
    --argjson tty "$tty" \
    '{spec: {
        volumes: [{name: "certs", secret: {secretName: $secret, defaultMode: 256, items: [
            {key: "ca.crt", path: "ca.crt"},
            {key: "tls.crt", path: "client.root.crt"},
            {key: "tls.key", path: "client.root.key"}]}}],
        containers: [{
            name: "cockroach-sql",
            image: $image,
            stdin: true,
            stdinOnce: true,
            tty: $tty,
            command: (["/cockroach/cockroach", "sql", "--certs-dir=/certs", "--host=\($host)"] + $args),
            volumeMounts: [{name: "certs", mountPath: "/certs"}]}]}}')

exec kubectl run -n "$NAMESPACE" "cockroach-sql-$$" \
    -i $tty_flag --rm --quiet --restart=Never \
    --pod-running-timeout=5m \
    --image="$IMAGE" \
    --overrides="$overrides"
