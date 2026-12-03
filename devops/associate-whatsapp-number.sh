#!/usr/bin/env bash

set -euo pipefail

# Associate an org-owned WhatsApp number with a researcher ("Track A" onboarding).
#
# This writes ONE row to chatroach.credentials. That row is what makes a
# phone_number_id resolvable: formcentral maps it to a userid to find surveys,
# message-worker reads details.access_token to send, dinersclub maps it to a
# userid to pay, and the dashboard scopes states/templates by it.
#
# Usage:
#   WHATSAPP_ACCESS_TOKEN=EAAB... bash associate-whatsapp-number.sh \
#     <namespace> <researcher-email> <phone_number_id> <waba_id> [display_phone_number]
#
# The token is read from the environment, never argv, so it does not land in
# shell history or the process table.
#
# See documentation/whatsapp-onboarding.md for the surrounding runbook.

usage() {
    cat << EOF
Usage: WHATSAPP_ACCESS_TOKEN=<token> $(basename "$0") <namespace> <email> <phone_number_id> <waba_id> [display_phone_number]

Associates an org-owned WhatsApp number with a researcher by inserting a
'whatsapp_business' credential row.

Arguments:
  namespace             vprod | vstag
  email                 researcher's dashboard login (must already exist in users)
  phone_number_id       Meta graph id of the number -- NOT the phone number itself
  waba_id               WhatsApp Business Account id (required; template CRUD is
                        WABA-level and 400s without it)
  display_phone_number  optional, e.g. +1-555-1234 -- display metadata only

Environment:
  WHATSAPP_ACCESS_TOKEN  permanent System User token with whatsapp_business_messaging
                         and whatsapp_business_management

EOF
    exit 0
}

if [[ "${1:-}" == "-h" ]] || [[ "${1:-}" == "--help" ]] || [[ $# -lt 4 ]]; then
    usage
fi

NAMESPACE=$1
EMAIL=$2
PHONE_NUMBER_ID=$3
WABA_ID=$4
DISPLAY_PHONE_NUMBER=${5:-}

if [[ -z "${WHATSAPP_ACCESS_TOKEN:-}" ]]; then
    echo "ERROR: WHATSAPP_ACCESS_TOKEN is not set." >&2
    echo "       Export it rather than passing it as an argument." >&2
    exit 1
fi

# phone_number_id is a Meta graph id. The bare-numeric account-id namespace is
# reserved for Meta graph ids (see documentation/platform-abstraction.md); a raw
# phone number here would route correctly by accident today and collide the day
# a non-Meta channel is added.
if [[ ! "$PHONE_NUMBER_ID" =~ ^[0-9]+$ ]]; then
    echo "ERROR: phone_number_id must be all digits, got: $PHONE_NUMBER_ID" >&2
    echo "       This is the number's Meta graph id, not its phone number." >&2
    exit 1
fi

if [[ ! "$WABA_ID" =~ ^[0-9]+$ ]]; then
    echo "ERROR: waba_id must be all digits, got: $WABA_ID" >&2
    exit 1
fi

POD="gbv-cockroachdb-0"

sql() {
    kubectl exec -n "$NAMESPACE" -i "$POD" -- \
        ./cockroach sql --insecure --database=chatroach --format=csv -e "$1"
}

echo "==> Checking researcher exists: $EMAIL"
USER_ID=$(sql "SELECT id FROM chatroach.users WHERE email = '$EMAIL';" | tail -n +2)
if [[ -z "$USER_ID" ]]; then
    echo "ERROR: no user with email $EMAIL in $NAMESPACE." >&2
    echo "       They must log into the dashboard once before a number can be assigned." >&2
    exit 1
fi
echo "    userid = $USER_ID"

# unique_messaging_account would reject a duplicate anyway; checking first turns
# an opaque constraint violation into a message naming the current owner.
echo "==> Checking $PHONE_NUMBER_ID is unclaimed"
EXISTING=$(sql "SELECT u.email, c.entity FROM chatroach.credentials c
                JOIN chatroach.users u ON u.id = c.userid
                WHERE c.key = '$PHONE_NUMBER_ID'
                  AND c.entity IN ('facebook_page', 'whatsapp_business');" | tail -n +2)
if [[ -n "$EXISTING" ]]; then
    echo "ERROR: account id $PHONE_NUMBER_ID is already registered: $EXISTING" >&2
    exit 1
fi

DETAILS=$(jq -cn \
    --arg id "$PHONE_NUMBER_ID" \
    --arg waba "$WABA_ID" \
    --arg token "$WHATSAPP_ACCESS_TOKEN" \
    --arg display "$DISPLAY_PHONE_NUMBER" \
    '{id: $id, waba_id: $waba, access_token: $token}
     + (if $display == "" then {} else {display_phone_number: $display} end)')

echo "==> Inserting whatsapp_business credential"
sql "INSERT INTO chatroach.credentials (userid, entity, key, details)
     VALUES ('$USER_ID', 'whatsapp_business', '$PHONE_NUMBER_ID', '$DETAILS'::JSONB);" > /dev/null

echo "==> Verifying"
sql "SELECT u.email, c.entity, c.key,
            c.details->>'waba_id' AS waba_id,
            c.details ? 'access_token' AS has_token
     FROM chatroach.credentials c
     JOIN chatroach.users u ON u.id = c.userid
     WHERE c.key = '$PHONE_NUMBER_ID';"

echo
echo "Done. $EMAIL's surveys are now resolvable under phone_number_id $PHONE_NUMBER_ID."
echo "Test it by texting 'form.<shortcode>' to the number from a phone."
