#!/usr/bin/env bash
set -euo pipefail
# Set each CockroachDB login's password from an env file of `username=password`
# lines (devops/cockroach/.env-<env>, gitignored; template in .env-example).
#
# Usage: bash devops/cockroach/set-passwords.sh <namespace> <env-file>
#
# The same file feeds the `cockroach-users` Secret the services read:
#   bash devops/secrets.sh <namespace> cockroach-users <env-file>
# Run both, then restart the services, whenever a password changes.
#
# The statements go to the database over stdin, so passwords appear in no pod
# spec, command line or process list.

if [[ $# -ne 2 ]]; then
    echo "Usage: $(basename "$0") <namespace> <env-file>" >&2
    exit 1
fi
NAMESPACE=$1
ENV_FILE=$2

if grep -q '__FILL_' "$ENV_FILE"; then
    echo "ERROR: $ENV_FILE still contains __FILL_ placeholders" >&2
    exit 1
fi

sql=""
while IFS='=' read -r user password; do
    [[ -z "$user" || "$user" == \#* ]] && continue
    if [[ ! "$user" =~ ^[a-z_][a-z0-9_]*$ ]]; then
        echo "ERROR: '$user' is not a valid CockroachDB username" >&2
        exit 1
    fi
    if [[ ! "$password" =~ ^[0-9a-f]{64}$ ]]; then
        echo "ERROR: password for '$user' is not 64 hex characters (openssl rand -hex 32)" >&2
        exit 1
    fi
    sql+="ALTER USER ${user} WITH PASSWORD '${password}';"$'\n'
done < "$ENV_FILE"

printf '%s' "$sql" | bash "$(dirname "$0")/../cockroach-sql.sh" "$NAMESPACE" --format=tsv
