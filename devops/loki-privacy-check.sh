#!/usr/bin/env bash
# Privacy check over Loki: do any Fly log lines in a namespace and time window
# hold participant data? Exit 0 when clean, 1 when a check finds lines, 2 on a
# usage or connection error. The queries are S9 of planning/logging-normalization.md.
#
# Loki is not exposed, so open a port-forward first (devops/LOGGING.md):
#   kubectl -n monitoring port-forward svc/loki 3100:3100
#
# Usage:
#   devops/loki-privacy-check.sh [-n namespace] [-s since] [-e until] [-l loki-url]
#                                [-j json-containers] [-r raw-containers] [--reveal]
#   devops/loki-privacy-check.sh --selftest
#
#   -n  namespace, default vprod
#   -s  window start: anything `date -d` accepts, or 30m / 6h / 2d shorthand. Default 24h
#   -e  window end, default now
#   -l  Loki base URL, default http://localhost:3100
#   -j  containers that log JSON (checks 1 and 2)
#   -r  containers that do not yet log JSON (check 3)
#   --reveal  print the matching lines in full. By default digit runs are masked
#             and key matches print only the key names, so the report itself does
#             not copy personal data into a terminal or a ticket.
#
# Checks:
#   1  S9: a 9-15 digit run in msg/err/tag of a JSON line. user_id and account_id
#      are separate fields and are not looked at.
#   2  a never-log key (md, qa, state_json, body, text, ...) present as a JSON key.
#   3  raw-text services: a 9-15 digit run after known id fields are removed.
#   4  leftovers of the old dumps: `EVENT:`/`STATE:`/`REPORT:` lines, `[Object]`.
#
# What check 3 still gets wrong (documentation/logging.md):
#   false positives  an unnamed 9+ digit number: a byte count, an epoch in an
#                    unlabelled position. Name the field or
#                    add it to ID_FIELDS below.
#   false negatives  a number glued to letters (`123456789ns`, hex ids), a phone
#                    number written with spaces or dashes, a number of
#                    fewer than 9 digits, a free-text answer that is not digits.
#                    Check 2 covers those answers only while they sit under a
#                    never-log key.
set -euo pipefail

NS=vprod
SINCE=24h
UNTIL=now
LOKI=${LOKI_URL:-http://localhost:3100}
JSON_CONTAINERS='replybot|message-worker|dinersclub|hermes|dean|exodus'
RAW_CONTAINERS='scribble|linksniffer|formcentral|dashboard|exporter|exodus|dean|media-proxy|replybot'
REVEAL=0
LIMIT=5000
MAX_PAGES=20

# Field names whose numeric value is an id or a timestamp, not personal data.
ID_FIELDS='user_?id|user|account_?id|account|page_?id|page|platform_account_id|command_?ids?|event_?id|event_ts|timestamp|ts|offset|partition|id|key|export_?id|payment_?id|bail_?id|duration_?ms|started|created'
NEVER_LOG_KEYS='md|qa|state_json|newState|responses|body|text|phone|authorization|access_token|refresh_token|token|password|secret|api_key|apikey|custom_identifier|account_number|details'

# jq: true when the line still holds a 9-15 digit run after id fields and
# Graph API URL ids are blanked.
SCRUB_JQ='
def scrub:
  gsub("(?<![A-Za-z0-9])(?<k>(?i:'"$ID_FIELDS"'))(?<sep>\"?\\s*[:=]\\s*\"?)[0-9]+"; "\(.k)\(.sep)0")
  | gsub("(?<k>facebook\\.com/(v[0-9.]+/)?)[0-9]+"; "\(.k)0");
def holds_digits: scrub | test("(^|[^0-9A-Za-z_])[0-9]{9,15}([^0-9A-Za-z_]|$)");
'

die() { echo "loki-privacy-check: $*" >&2; exit 2; }

to_epoch() {
  local v=$1
  case $v in
    now) date -u +%s ;;
    # Matched before `date -d`, which reads a bare "10m" as 10:00 in military zone M.
    *[0-9]m) date -u -d "${v%m} minutes ago" +%s ;;
    *[0-9]h) date -u -d "${v%h} hours ago" +%s ;;
    *[0-9]d) date -u -d "${v%d} days ago" +%s ;;
    *) date -u -d "$v" +%s ;;
  esac
}

selftest() {
  local fail=0
  check() { # expected-exit text
    local got=0
    jq -e -n --arg l "$2" "$SCRUB_JQ"'$l | holds_digits' >/dev/null || got=$?
    # jq -e exits 1 on false/null, 0 on true
    local holds=$((got == 0 ? 1 : 0))
    if [ "$holds" != "$1" ]; then echo "selftest FAIL (want holds=$1): $2" >&2; fail=1; fi
  }
  check 0 'event processed user_id=4521234567890123 account_id=109876543210987 event_ts=1796126397000'
  check 0 '{"user_id":"2348031234567","event_ts":1796126397000,"offset":123456789,"duration_ms":1234567890}'
  check 0 '2026/12/08 20:00:00 [LINKSNIFFER_PLATFORM_ASSUMED] id=2348031234567 account=109876543210987'
  check 0 'POST https://graph.facebook.com/v22.0/109876543210987/messages status 200'
  check 0 'command 474aec6b5b971634 sent in 12ms'
  check 1 'payout to 2348031234567 failed'
  check 1 'typed answer: my number is 08031234567'
  check 1 'sent to +2348031234567 ok'
  check 0 'took 123456789ns'
  check 1 'took 123456789 bytes'
  [ "$fail" = 0 ] && echo "loki-privacy-check selftest: ok" || exit 1
}

while [ $# -gt 0 ]; do
  case $1 in
    -n) NS=$2; shift 2 ;;
    -s) SINCE=$2; shift 2 ;;
    -e) UNTIL=$2; shift 2 ;;
    -l) LOKI=$2; shift 2 ;;
    -j) JSON_CONTAINERS=$2; shift 2 ;;
    -r) RAW_CONTAINERS=$2; shift 2 ;;
    --reveal) REVEAL=1; shift ;;
    --selftest) command -v jq >/dev/null || die "jq is required"; selftest; exit 0 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

command -v curl >/dev/null || die "curl is required"
command -v jq >/dev/null || die "jq is required"
START=$(to_epoch "$SINCE") || die "cannot parse -s $SINCE"
END=$(to_epoch "$UNTIL") || die "cannot parse -e $UNTIL"
[ "$START" -lt "$END" ] || die "window is empty: $SINCE .. $UNTIL"

# One page of query_range, forward, as `container<TAB>ts_ns<TAB>line` rows.
page() { # query start_ns end_ns
  local out
  out=$(curl -sS -G "$LOKI/loki/api/v1/query_range" \
    --data-urlencode "query=$1" --data-urlencode "start=$2" --data-urlencode "end=$3" \
    --data-urlencode "limit=$LIMIT" --data-urlencode direction=forward) \
    || die "cannot reach Loki at $LOKI (is the port-forward open?)"
  jq -e '.status == "success"' >/dev/null <<<"$out" || die "Loki error: $(head -c 300 <<<"$out")"
  jq -r '.data.result[] | (.stream.container // "?") as $c | .values[] | [$c, .[0], .[1]] | @tsv' <<<"$out"
}

# All rows of a query over the window, following the cursor past the page limit.
fetch() { # query
  local start="${START}000000000" end="${END}000000000" pages=0 rows n last
  while :; do
    rows=$(page "$1" "$start" "$end")
    [ -n "$rows" ] || break
    printf '%s\n' "$rows"
    n=$(wc -l <<<"$rows")
    [ "$n" -ge "$LIMIT" ] || break
    pages=$((pages + 1))
    [ "$pages" -lt "$MAX_PAGES" ] || { echo "loki-privacy-check: stopped after $MAX_PAGES pages; narrow the window" >&2; break; }
    last=$(tail -n1 <<<"$rows" | cut -f2)
    start=$((last + 1))
  done
}

FOUND=0
report() { # check-name; rows (container, ts, text) on stdin. Not piped to, so FOUND survives.
  local name=$1 n
  local rows; rows=$(cat)
  if [ -z "$rows" ]; then echo "ok    $name"; return; fi
  n=$(wc -l <<<"$rows")
  FOUND=$((FOUND + n))
  echo "FOUND $name: $n line(s)"
  if [ "$REVEAL" = 1 ]; then
    cut -c1-400 <<<"$rows" | sed 's/^/    /'
  else
    # Mask the digit runs in what we print; the timestamp column is epoch ns, so keep it.
    awk -F'\t' '{ t=$3; gsub(/[0-9]{9,15}/, "<digits>", t); printf "    %s %s %s\n", $1, $2, substr(t, 1, 160) }' <<<"$rows"
  fi
}

echo "namespace=$NS window=$(date -u -d "@$START" +%FT%TZ)..$(date -u -d "@$END" +%FT%TZ) loki=$LOKI"

# Loki must answer before any check can say "clean".
curl -fsS "$LOKI/loki/api/v1/labels" >/dev/null 2>&1 || die "cannot reach Loki at $LOKI (is the port-forward open?)"

# 1. S9 over JSON services.
q1='{namespace="'"$NS"'",container=~"'"$JSON_CONTAINERS"'"} | json | line_format "{{.msg}} {{.err}} {{.tag}}" |~ "[0-9]{9,15}"'
rows=$(fetch "$q1")
report "digit run in msg/err/tag (JSON services)" <<<"$rows"

# 2. Never-log keys present in a JSON line. Report only which keys matched.
q2='{namespace="'"$NS"'",container=~"'"$JSON_CONTAINERS"'"} |~ "\"('"$NEVER_LOG_KEYS"')\":"'
rows=$(fetch "$q2" | jq -R -r --arg re "\"($NEVER_LOG_KEYS)\":" '
  split("\t") as $f
  | ($f[2] | [match($re; "g").captures[0].string] | unique | join(",")) as $keys
  | [$f[0], $f[1], "keys: " + $keys] | @tsv')
report "never-log key present (JSON services)" <<<"$rows"

# 3. Raw-text services: narrow in Loki, then drop id fields client-side.
q3='{namespace="'"$NS"'",container=~"'"$RAW_CONTAINERS"'"} |~ "[0-9]{9,15}"'
rows=$(fetch "$q3" | jq -R -r "$SCRUB_JQ"'
  split("\t") as $f | select($f[2] | holds_digits)
  | [$f[0], $f[1], $f[2]] | @tsv')
report "digit run in raw-text services" <<<"$rows"

# 4. Leftovers of whole-object dumps.
q4='{namespace="'"$NS"'",container=~"'"$JSON_CONTAINERS"'"} |~ "^(EVENT|STATE|REPORT):|\\[Object\\]|\\[Array\\]"'
rows=$(fetch "$q4")
report "whole-object dump markers" <<<"$rows"

if [ "$FOUND" -gt 0 ]; then
  echo "loki-privacy-check: $FOUND line(s) need review" >&2
  exit 1
fi
echo "loki-privacy-check: clean"
