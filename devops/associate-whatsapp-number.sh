#!/usr/bin/env bash

set -euo pipefail

# Associate a WhatsApp number with a researcher, or move it to another provider.
#
# This writes ONE row to chatroach.credentials. That row is what makes an
# account id resolvable: formcentral maps it to a userid to find surveys,
# message-worker reads details.provider and details.access_token to send,
# dinersclub maps it to a userid to pay, and the dashboard scopes
# states/templates by it.
#
# Usage:
#   WHATSAPP_ACCESS_TOKEN=<token> bash associate-whatsapp-number.sh [options] \
#     <namespace> <researcher-email> <account_id> [waba_id] [display_phone_number]
#
# The token is read from the environment, never argv, and reaches the database
# through stdin, so it does not land in shell history or the process table.
#
# A 360dialog number is normally connected by its owner in the dashboard
# (POST /whatsapp/360dialog/connect), which also checks the key and sets the
# webhook. This script only writes the row; it is for provider moves, which the
# dashboard refuses.
#
# See documentation/whatsapp-onboarding.md (Meta), documentation/turn-whatsapp.md
# (Turn) and documentation/360dialog-whatsapp.md (360dialog, provider moves).

DEVOPS_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(dirname "$DEVOPS_DIR")

usage() {
    [[ "${1:-0}" == 0 ]] || echo "ERROR: expected <namespace> <email> <account_id> [waba_id] [display_phone_number]."
    cat << EOF
Usage: WHATSAPP_ACCESS_TOKEN=<token> $(basename "$0") [options] <namespace> <email> <account_id> [waba_id] [display_phone_number]

Creates (or with --update, rewrites) the 'whatsapp_business' credential row
that connects a WhatsApp number to a researcher.

Arguments:
  namespace             vprod | vstag
  email                 researcher's dashboard login (must already exist in users)
  account_id            meta, 360dialog: the number's Meta phone_number_id (digits),
                        NOT the phone number itself.
                        turn: the account id chosen for the number; use the
                        phone_number_id whenever the owner can read it.
  waba_id               Messaging account (WABA) id. Required for meta: template
                        CRUD is WABA-level and 400s without it. Unused by turn and
                        360dialog; pass '' to skip it and still give a display number.
  display_phone_number  optional, e.g. +1-555-1234 -- display metadata only

Options:
  --provider P          meta (default) | turn | 360dialog
  --update              rewrite this researcher's existing row instead of creating
                        one: a provider move, or a token/key rotation. Keeps the
                        row's other details; replaces provider, access_token and
                        waba_id.
  --dry-run             run the read-only checks, print the write, change nothing
  --token-env-file F    env file holding PROVIDER_WEBHOOK_TOKEN_KEY
                        (default dashboard-server/.env-provider-webhook-<env>)
  -h, --help            this text

Environment:
  WHATSAPP_ACCESS_TOKEN  meta: permanent System User token with
                         whatsapp_business_messaging and whatsapp_business_management.
                         turn: the number's Turn API token.
                         360dialog: the number's 360dialog API key (D360-API-KEY).
  SQL_EXEC               command that runs 'cockroach sql' reading stdin (default:
                         kubectl exec into gbv-cockroachdb-0 of <namespace>)

After writing:
  turn       prints the webhook URL to paste into Turn (token in the path)
  360dialog  the number's owner submits the same key in the dashboard's
             "WhatsApp through 360dialog" form, which checks it and sets the
             number's webhook. Prefer that form alone for a new number.

EOF
    exit "${1:-0}"
}

die() {
    for line in "$@"; do echo "ERROR: $line" >&2; done
    exit 1
}

# ---- pure helpers ----------------------------------------------------------

sql_quote() {
    printf "'%s'" "${1//\'/\'\'}"
}

env_for_namespace() {
    case "$1" in
        vprod) echo production ;;
        vstag) echo staging ;;
        *) return 1 ;;
    esac
}

# The details fields this script owns, as JSON. Meta rows carry no provider
# key: absent is how every reader spells the Cloud API.
build_details() {
    local provider=$1 account_id=$2 token=$3 waba=$4 display=$5
    jq -cn \
        --arg provider "$provider" \
        --arg id "$account_id" \
        --arg token "$token" \
        --arg waba "$waba" \
        --arg display "$display" \
        '{id: $id, access_token: $token}
         + (if $provider == "meta" then {} else {provider: $provider} end)
         + (if $waba == "" then {} else {waba_id: $waba} end)
         + (if $display == "" then {} else {display_phone_number: $display} end)'
}

insert_sql() {
    local email=$1 account_id=$2 details=$3
    cat << EOF
INSERT INTO chatroach.credentials (userid, entity, key, details)
SELECT id, 'whatsapp_business', $(sql_quote "$account_id"), $(sql_quote "$details")::JSONB
FROM chatroach.users WHERE email = $(sql_quote "$email")
RETURNING key;
EOF
}

# provider and waba_id are dropped before merging because both belong to the
# provider the number is leaving; build_details re-adds them when they apply.
update_sql() {
    local email=$1 account_id=$2 details=$3
    cat << EOF
UPDATE chatroach.credentials
SET details = (details - 'provider' - 'waba_id') || $(sql_quote "$details")::JSONB
WHERE entity = 'whatsapp_business' AND key = $(sql_quote "$account_id")
  AND userid = (SELECT id FROM chatroach.users WHERE email = $(sql_quote "$email"))
RETURNING key;
EOF
}

# ---- arguments -------------------------------------------------------------

PROVIDER=meta
UPDATE=false
DRY_RUN=false
TOKEN_ENV_FILE=""
POSITIONAL=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        -h|--help) usage ;;
        --provider) [[ -n "${2:-}" ]] || die "--provider needs meta, turn or 360dialog"
                    PROVIDER=$2; shift 2 ;;
        --provider=*) PROVIDER=${1#*=}; shift ;;
        --update) UPDATE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --token-env-file) [[ -n "${2:-}" ]] || die "--token-env-file needs a path"
                          TOKEN_ENV_FILE=$2; shift 2 ;;
        --token-env-file=*) TOKEN_ENV_FILE=${1#*=}; shift ;;
        -*) die "unknown option $1 (see --help)" ;;
        *) POSITIONAL+=("$1"); shift ;;
    esac
done

if [[ ${#POSITIONAL[@]} -lt 3 || ${#POSITIONAL[@]} -gt 5 ]]; then
    usage 1 >&2
fi

NAMESPACE=${POSITIONAL[0]}
EMAIL=${POSITIONAL[1]}
ACCOUNT_ID=${POSITIONAL[2]}
WABA_ID=${POSITIONAL[3]:-}
DISPLAY_PHONE_NUMBER=${POSITIONAL[4]:-}

case "$PROVIDER" in
    meta|turn|360dialog) ;;
    *) die "--provider must be meta, turn or 360dialog, got: $PROVIDER" ;;
esac

ENV_NAME=$(env_for_namespace "$NAMESPACE") \
    || die "namespace must be vprod or vstag, got: $NAMESPACE"

if [[ -z "${WHATSAPP_ACCESS_TOKEN:-}" ]]; then
    die "WHATSAPP_ACCESS_TOKEN is not set." \
        "Export it rather than passing it as an argument."
fi
TOKEN=$WHATSAPP_ACCESS_TOKEN

# The bare-numeric account-id namespace is reserved for Meta graph ids (see
# documentation/platform-abstraction.md); a raw phone number here would route
# correctly by accident today and collide the day a non-Meta channel is added.
# 360dialog numbers keep their Meta phone_number_id so a provider move does not
# restart every conversation. A Turn id is ours to choose and is also a URL path
# segment.
if [[ "$PROVIDER" == "turn" ]]; then
    [[ "$ACCOUNT_ID" =~ ^[A-Za-z0-9_-]+$ ]] \
        || die "account_id may only hold letters, digits, '_' and '-', got: $ACCOUNT_ID"
    if [[ ! "$ACCOUNT_ID" =~ ^[0-9]+$ ]]; then
        echo "WARNING: $ACCOUNT_ID is not a phone_number_id. Moving this number to" >&2
        echo "         another provider later will start new conversations for everyone." >&2
    fi
else
    [[ "$ACCOUNT_ID" =~ ^[0-9]+$ ]] \
        || die "account_id must be all digits, got: $ACCOUNT_ID" \
               "This is the number's Meta phone_number_id, not its phone number."
fi

if [[ "$PROVIDER" == "meta" && -z "$WABA_ID" ]]; then
    die "waba_id is required for --provider meta."
fi
if [[ -n "$WABA_ID" && ! "$WABA_ID" =~ ^[0-9]+$ ]]; then
    die "waba_id must be all digits, got: $WABA_ID"
fi

# Partner-provider webhooks: the token is derived from the same key hermes
# checks it with, read from the env file that feeds the provider-webhook secret.
WEBHOOK_BASE_URL=""
WEBHOOK_TOKEN=""
if [[ "$PROVIDER" == "turn" ]]; then
    TOKEN_ENV_FILE=${TOKEN_ENV_FILE:-$REPO_DIR/dashboard-server/.env-provider-webhook-$ENV_NAME}
    WEBHOOK_TOKEN=$(bash "$DEVOPS_DIR/provider-webhook-token.sh" "$TOKEN_ENV_FILE" "$ACCOUNT_ID") \
        || die "could not derive the webhook token from $TOKEN_ENV_FILE."

    # The dashboard sets 360dialog webhooks from this same value, so every
    # partner number of an environment points at one host.
    VALUES_FILE="$DEVOPS_DIR/values/$ENV_NAME.yaml"
    WEBHOOK_BASE_URL=$(awk '
        /- name: PROVIDER_WEBHOOK_BASE_URL/ { found = 1; next }
        found && /value:/ { v = $2; gsub(/["\047]/, "", v); print v; found = 0 }
    ' "$VALUES_FILE")
    [[ -n "$WEBHOOK_BASE_URL" && "$WEBHOOK_BASE_URL" != *$'\n'* ]] \
        || die "expected exactly one PROVIDER_WEBHOOK_BASE_URL value in $VALUES_FILE."
    WEBHOOK_BASE_URL=${WEBHOOK_BASE_URL%/}
fi

# ---- side effects ----------------------------------------------------------

SQL_EXEC=${SQL_EXEC:-"kubectl exec -n $NAMESPACE -i gbv-cockroachdb-0 --"}

# Statements go through stdin so the token never appears in argv.
sql() {
    # shellcheck disable=SC2086 # SQL_EXEC is a command line, split on purpose
    printf '%s\n' "$1" | $SQL_EXEC ./cockroach sql --insecure --database=chatroach --format=csv
}

MODE=create
[[ "$UPDATE" == true ]] && MODE=update
[[ "$DRY_RUN" == true ]] && MODE="$MODE, dry run"
echo "==> $NAMESPACE: $PROVIDER number $ACCOUNT_ID for $EMAIL ($MODE)"

echo "==> Checking researcher exists"
USER_ID=$(sql "SELECT id FROM chatroach.users WHERE email = $(sql_quote "$EMAIL");" | tail -n +2)
[[ -n "$USER_ID" ]] \
    || die "no user with email $EMAIL in $NAMESPACE." \
           "They must log into the dashboard once before a number can be assigned."
echo "    userid = $USER_ID"

# unique_messaging_account would reject a duplicate anyway; checking first turns
# an opaque constraint violation into a message naming the current owner.
echo "==> Checking who holds $ACCOUNT_ID"
EXISTING=$(sql "SELECT u.email, c.entity, COALESCE(c.details->>'provider', 'meta')
                FROM chatroach.credentials c
                JOIN chatroach.users u ON u.id = c.userid
                WHERE c.key = $(sql_quote "$ACCOUNT_ID")
                  AND c.entity IN ('facebook_page', 'whatsapp_business');" | tail -n +2)
if [[ "$UPDATE" == true ]]; then
    [[ "$EXISTING" == "$EMAIL,whatsapp_business,"* && "$EXISTING" != *$'\n'* ]] \
        || die "--update needs an existing whatsapp_business row for $ACCOUNT_ID owned by $EMAIL." \
               "Found: ${EXISTING:-nothing}"
    echo "    current provider = ${EXISTING##*,}"
elif [[ -n "$EXISTING" ]]; then
    die "account id $ACCOUNT_ID is already registered: $EXISTING" \
        "To move it to another provider or rotate its token, rerun with --update."
else
    echo "    unclaimed"
fi

write_sql() {
    local details
    details=$(build_details "$PROVIDER" "$ACCOUNT_ID" "$1" "$WABA_ID" "$DISPLAY_PHONE_NUMBER")
    if [[ "$UPDATE" == true ]]; then
        update_sql "$EMAIL" "$ACCOUNT_ID" "$details"
    else
        insert_sql "$EMAIL" "$ACCOUNT_ID" "$details"
    fi
}

if [[ "$DRY_RUN" == true ]]; then
    echo "==> Would run"
    write_sql "<redacted>" | sed 's/^/    /'
else
    echo "==> Writing whatsapp_business credential"
    WRITTEN=$(sql "$(write_sql "$TOKEN")" | tail -n +2)
    [[ "$WRITTEN" == "$ACCOUNT_ID" ]] || die "the write changed no row."
fi

if [[ "$DRY_RUN" == false ]]; then
    echo "==> Verifying"
    sql "SELECT u.email, c.entity, c.key,
                COALESCE(c.details->>'provider', 'meta') AS provider,
                c.details->>'waba_id' AS waba_id,
                c.details ? 'access_token' AS has_token
         FROM chatroach.credentials c
         JOIN chatroach.users u ON u.id = c.userid
         WHERE c.key = $(sql_quote "$ACCOUNT_ID");"
fi

echo
[[ "$DRY_RUN" == true ]] && echo "Dry run: nothing was written. With the write, it would be:"
case "$PROVIDER" in
    meta)
        echo "Done. $EMAIL's surveys are resolvable under phone_number_id $ACCOUNT_ID."
        echo "Test it by texting 'form.<shortcode>' to the number from a phone."
        ;;
    turn)
        echo "Done. In Turn, point the number's webhook (subscription 'whatsapp') at:"
        echo
        echo "    $WEBHOOK_BASE_URL/turn/$ACCOUNT_ID/$WEBHOOK_TOKEN"
        echo
        echo "The URL carries the number's webhook token; share it only with whoever configures Turn."
        echo
        echo "Turn sends media only by ids Turn issued. Upload $EMAIL's media library through Turn"
        echo "before surveys with media go live on this number (documentation/media.md):"
        echo "    kubectl exec -n $NAMESPACE deploy/gbv-dashboard -- node scripts/media-reconcile.js --account $ACCOUNT_ID"
        echo "or wait for the hourly media reconciler."
        ;;
    360dialog)
        echo "Done. Participants' messages reach Fly only once the number's webhook is set:"
        echo "have $EMAIL submit the same API key in the dashboard's \"WhatsApp through 360dialog\""
        echo "form, which checks the key and sets it (documentation/360dialog-whatsapp.md)."
        ;;
esac
if [[ "$UPDATE" == true && "$DRY_RUN" == false ]]; then
    echo "message-worker caches tokens for TOKEN_CACHE_TTL (300 s by default); sends switch after that."
fi
