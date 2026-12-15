# Export PII masking

WhatsApp is now most live traffic, and a WhatsApp `userid` is the participant's
phone number. Every CSV export (`responses`, `chat_log`, `full_messages`) ships
`userid` verbatim. This plan adds an export option, **on by default**, that
replaces it with a keyed pseudonym.

## Decisions (agreed 2026-09-18)

| Question | Decision |
|---|---|
| Mechanism | Keyed HMAC-SHA256, not a plain hash — phone numbers are low-entropy and an unkeyed hash is reversed by enumerating a country's number space. |
| Pseudonym scope | **Per survey owner**: `HMAC(key, owner users.id ‖ userid)`. Stable across all of one account's surveys and re-exports, so exports of different types and over time still join; two accounts cannot link participants to each other. |
| Platforms | **All** — masking keys on the column, not the platform. Messenger PSIDs are stable identifiers too. |
| Raw columns (`raw_json`, `raw_payload`, `metadata`) | **Untouched.** They can carry phone numbers and WhatsApp profile names; asking for them is the requester's decision. The UI says so. |
| Opt-out | Any survey owner, per export. The choice is recorded in `export_status.options` (`mask_pii`). |

## Phase 1 — `userid` in CSV exports

- `exporter/exporter/pii.py`: pure core — `pseudonymize(key, scope, value)`, a
  cached masker, `mask_frame`, `mask_row`, and `MASKED_COLUMNS = ("userid",)`.
- `exporter.py`: each export resolves the owner's `users.id`, builds a masker when
  `mask_pii` is true, and applies it as the last step before writing.
- `mask_pii: bool = True` on `ExportOptions`, `ChatLogExportOptions`,
  `FullMessagesExportOptions`. Old rows without the key are masked on retry.
- Key: `EXPORT_PSEUDONYM_KEY` in the `exporter` secret. Missing or short key with
  `mask_pii` on → the export fails with a message naming the variable. **Never
  rotate it**: rotation silently changes every pseudonym and breaks researchers'
  joins against earlier exports.
- dashboard-client: a "Mask participant IDs" switch (default on) on all three
  export forms. dashboard-server MCP: `mask_pii` added to each option schema.

## Deploy order

1. Add `EXPORT_PSEUDONYM_KEY` to the `exporter` secret in each namespace
   (`devops/secrets.sh`), restart the exporter.
2. Roll the exporter image. (Reversed order makes every default export fail
   loudly until the key lands — safe, but noisy.)
3. Roll dashboard-server / dashboard-client.

## Later — field-level PII flags

The masker applies a list of columns. Generalising to "flag a field as PII":

- Survey questions: a `pii: true` flag in the field's Description YAML (the
  existing Typeform-YAML channel); the responses export then pseudonymizes or
  drops `response` values for those `question_ref`s (and their pivoted columns).
- Metadata keys: a per-survey list of metadata keys (e.g. hidden `phone`) to
  mask when projected into columns, and to strip from the `metadata` blob.
- Other surfaces still returning raw `userid`: MCP `get_responses`,
  `get_participant_state`, `list_states`, and the dashboard states views.
