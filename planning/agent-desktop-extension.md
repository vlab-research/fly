# Agent setup for non-technical researchers: connectors now, OAuth next

## Goal

A researcher who has never used a terminal connects Claude Desktop (or Codex)
to both MCP servers — Virtual Lab (recruitment) and Fly (surveys) — without
handling a secret in plain text.

Public setup page: `vlab.digital/docs/agents/` (repo `vlab-research/web`,
`docs/agents.md`). The Fly dashboard's Access page links there.

## Where we are

- Both MCP servers currently accept `Authorization: Bearer <key>` (API keys).
  OAuth support is planned (Phase B).
- **Claude custom connectors (claude.ai and Claude Desktop) accept a static
  `Authorization: Bearer` header.** Tested with the Fly server on 2026-12-15;
  Virtual Lab not yet tested through a connector (it accepts the same header).
  This is now the documented interim route for Claude users (`vlab.digital/docs/agents/`).
  Limits and details:
  - Free plan: one custom connector total (cannot add both Fly and Virtual Lab).
  - Team/Enterprise: an Owner adds the connector, and the whole org shares its key.
    This is not secure for per-user data; OAuth (Phase B) is the correct long-term solution.
  - Auth settings cannot be edited after adding; to rotate a key, remove and
    re-add the connector.
  - ChatGPT cannot send a static key (see Phase B).
  - Fly keys (v2) expire after 365 days; rotating one means removing and re-adding the connector.
  - Anthropic holds the key (until it expires or you remove the connector).
- Claude Code (`claude mcp add --scope user --header`) stores the key in plain
  text in `~/.claude.json`. Codex reads it from an env var, i.e. a shell profile.
- Earlier interim, superseded by the connector: `claude_desktop_config.json`
  running `npx mcp-remote@0.18.3 <url> --header "Authorization:${X_AUTH}"`.
  It works, and was tested against both servers, but needs Node.js and keeps
  the key in plain text. One researcher was sent these steps on 2026-12-15,
  then a follow-up with the connector steps.

**Decided 2026-12-15: Phase A (desktop extension) is dropped.** Adding a
connector with the server URL and an API key is easy enough that an extension
adds nothing. The built extensions were deleted, not merged. OAuth (Phase B,
`planning/mcp-oauth.md`, reviewed in `planning/mcp-oauth-review.md`) is backlog:
its gains are short-lived tokens, per-person identity on Team/Enterprise plans,
and ChatGPT support, none of which is urgent today.

## Plan

### Phase A — Desktop Extension (`.mcpb`)

1. **Verify assumptions** against current MCPB docs before building:
   - `user_config` with `sensitive: true` is masked and stored in the OS keychain.
   - Whether side-loaded extensions auto-update (expected: no).
   - Whether unsigned extensions show an "unverified" warning; how `mcpb sign` works.
   - Whether Team/Enterprise org policy can block custom extensions.
2. **One extension per server, in that server's repo**: `fly/mcpb/fly`
   (`fly.mcpb`) and `vlab/mcpb/vlab` (`vlab.mcpb`). No new repo. Each is a
   ~25-line `server/index.js` that checks the key with one request (so a bad key
   fails with the server's own message; on a 401 mcp-remote otherwise attempts an
   OAuth registration the server doesn't offer and dies with a misleading error),
   then hands over to a bundled, pinned `mcp-remote@0.18.3` for the stdio ↔
   Streamable HTTP proxying. No tool definitions in the extension, so tools change
   server-side and the file rarely changes. A hand-written proxy was tried and
   dropped: it mishandled notifications (empty 202 bodies) and omitted the
   `Accept` header the Virtual Lab server requires (HTTP 406).
3. **CI**: `.github/workflows/mcpb-release.yml` in each repo, on tag
   `mcpb-vX.Y.Z`, checks the tag against `manifest.json`, runs `npm ci` and
   `mcpb pack` (CLI pinned at 2.1.2), and attaches the file to a GitHub Release.
   The existing `release.yml` Docker job matches `mcpb-v*` tags too, so it now
   skips them (`if: !startsWith(github.ref_name, 'mcpb-v')`). Signing: not yet. Both repos already have 2023
   `dashboard-v*` releases, so `releases/latest` is not stable: link the per-tag
   URL `releases/download/mcpb-vX.Y.Z/<name>.mcpb`.
4. **Netlify redirects** in `vlab-research/web` `_redirects`:
   `/download/fly.mcpb` and `/download/vlab.mcpb` → the per-tag release URLs,
   bumped on each extension release.
   Docs and dashboard link only to `vlab.digital`.
5. **Rewrite `docs/agents.md`** to lead with "download, double-click, paste your
   key"; keep Claude Code and Codex sections below; note org policy may block
   extensions.
6. Later: submit to Anthropic's extension directory (review, auto-update).

### Phase B — OAuth on both MCP servers

Implement the MCP authorization spec (protected-resource metadata, PKCE,
client registration) with Auth0 as the authorization server; MCP endpoint
accepts Auth0 access tokens mapped to the same `req.user.email`; role presets
become scopes. Virtual Lab needs the same, auth model not yet checked. Keep API
keys for scripts/CI. Once landed, the docs page becomes "add this connector
URL and log in".

## Survey authoring guidance for researchers (docs content)

- Default: researcher hands the agent Word/text/Excel; agent builds the form
  with `create_typeform_form` (works in any client). Requires Typeform
  connected once in the Fly dashboard (browser OAuth).
- Excel workflows and in-place form edits / translations: `upload-typeform`
  (Go) plus a Typeform personal access token. Needs an agent that runs
  commands (Claude Code, Codex), not Claude Desktop chat.
- Do not tell researchers to clone `fly`: internal monorepo; public docs and
  MCP tool descriptions are the reference.

## Status

- [~] A1 verify assumptions. `sensitive: true` storage is confirmed in the MCPB
      MANIFEST.md. Not confirmed from docs: auto-update of side-loaded
      extensions, the unsigned-extension warning, and org-policy blocking.
      Check these by installing in Claude Desktop.
- [x] A2–A3 both extensions on `feature/mcpb` worktrees (`../fly-mcpb`,
      `../vlab-mcpb`), uncommitted. Each server/index.js was tested against the
      live server with real keys (initialize, tools/list, a tool call) and with
      bad and empty keys, and both pack with `mcpb pack`. **Not yet installed in
      Claude Desktop.**
- [ ] A4 redirects
- [x] A5 docs rewrite: `docs/agents.md` leads with Claude custom connectors
      (uncommitted in `vlab.digital`)
- [~] B OAuth: plan `planning/mcp-oauth.md`, review `planning/mcp-oauth-review.md`
