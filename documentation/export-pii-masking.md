# Export PII Masking

A WhatsApp `userid` is the participant's phone number (`event-envelope.md`). Every
CSV export — `responses`, `chat_log`, `full_messages` (`exports-storage.md`) —
therefore carries a phone number per row unless it is masked. Masking is an
export option, `mask_pii`, **on by default** for every export type and every
platform.

## What masking does

With `mask_pii` on, the `userid` column is replaced by a pseudonym:

```
p_<first 16 hex chars of HMAC-SHA256(EXPORT_PSEUDONYM_KEY, owner_users_id + "\0" + userid)>
```

| Property | Why |
|---|---|
| **Keyed** (HMAC, not a plain hash) | Phone numbers are low-entropy. An unkeyed hash is reversed by hashing a country's whole number range in minutes. |
| **Deterministic** | The same participant gets the same pseudonym in every export, so a `responses` CSV still joins to a `chat_log` or `full_messages` CSV, and re-runs line up. |
| **Scoped to the survey owner** (`users.id` of the export requester) | Stable across all of one account's surveys (longitudinal follow-ups link up), but two accounts' exports cannot be joined on participant. |
| **Applied last** | Masking runs after all preprocessing (`keep_final_answer`, `drop_duplicated_users`, `pivot`, …), which operate on the real `userid`. Row counts and shapes are identical with masking on or off. |

`pageid` is not masked: for WhatsApp it is the business `phone_number_id`, not a
participant identifier.

### What masking does not cover

Masking is column-level and covers `userid` only (`MASKED_COLUMNS` in
`exporter/exporter/pii.py`). These can still carry PII and are passed through
untouched — requesting them is the requester's decision, and the export forms
say so:

- `metadata` (responses, chat_log) and metadata keys projected into columns —
  hidden fields such as `{{hidden:phone}}` land here.
- `raw_payload` (chat_log) and `raw_json` (full_messages) — the platform webhook,
  which for WhatsApp includes the sender's number and profile name.
- Free-text `response` / `content` values.

## Turning it off

Any survey owner can export raw ids by sending `mask_pii: false` (dashboard switch
"Mask participant IDs", or the MCP `start_export` option). The choice is recorded
in `export_status.options`, so which exports were unmasked is auditable. An
`export_status` row without the key — every row written before this option
existed — is masked if it is ever retried.

## The key

`EXPORT_PSEUDONYM_KEY`, at least 32 characters, lives in the `exporter` secret
(`secrets.md`). With `mask_pii` on and the key missing or short, the export fails
immediately — before any data is queried — with an error naming the variable;
exports with `mask_pii: false` still run.

**Never rotate it.** Rotation silently changes every pseudonym, and researchers'
joins against earlier exports break without any error. Staging and production
use different keys, so pseudonyms do not match across environments.

## Extending to field-level PII

The masker applies a list of columns, so flagging more fields as PII means adding
to what it applies to, not a second mechanism. The planned next steps (a `pii`
flag on survey questions, per-survey PII metadata keys, and the MCP read tools
that still return raw `userid`) are in `planning/export-pii-masking.md`.

## Key files

| Component | File |
|---|---|
| Pure core (pseudonymize, mask frame/row, key loading) | `exporter/exporter/pii.py` |
| Wiring into each export (`build_masker`, `get_owner_id`) | `exporter/exporter/exporter.py` |
| Option models (`mask_pii`) | `exporter/exporter/exporter.py` (`ExportOptions`), `exporter/exporter/main.py` |
| Dashboard switch | `dashboard-client/src/components/MaskPiiFormItem` |
| MCP option schema | `dashboard-server/api/mcp/mcp.core.js` (`MASK_PII_OPTION`) |
