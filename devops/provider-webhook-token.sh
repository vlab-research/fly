#!/usr/bin/env bash

set -euo pipefail

# Print the webhook token hermes expects for one partner-provider account
# (Turn, 360dialog): lowercase hex(HMAC-SHA256(PROVIDER_WEBHOOK_TOKEN_KEY, account_id)).
# Paste it into the provider's webhook settings, as the X-Vlab-Webhook-Token
# header or as the last segment of the webhook URL.
#
# The key is read from the same gitignored env file that feeds the
# provider-webhook secret, so the token always matches what hermes computes.
#
# Usage: bash provider-webhook-token.sh <env-file> <account_id>
# Example:
#   bash devops/provider-webhook-token.sh dashboard-server/.env-provider-webhook-production 108760574464144
#
# See documentation/turn-whatsapp.md and documentation/360dialog-whatsapp.md.

if [[ $# -ne 2 ]]; then
    echo "Usage: $(basename "$0") <env-file> <account_id>" >&2
    exit 1
fi

ENV_FILE=$1
ACCOUNT_ID=$2

if [[ ! -r "$ENV_FILE" ]]; then
    echo "Cannot read $ENV_FILE" >&2
    exit 1
fi

KEY=$(grep -E '^PROVIDER_WEBHOOK_TOKEN_KEY=' "$ENV_FILE" | tail -n1 | cut -d= -f2-)
if [[ -z "$KEY" ]]; then
    echo "PROVIDER_WEBHOOK_TOKEN_KEY is not set in $ENV_FILE" >&2
    exit 1
fi

printf %s "$ACCOUNT_ID" | openssl dgst -sha256 -hmac "$KEY" | awk '{print $NF}'
