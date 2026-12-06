'use strict';

/*
 * Per-provider media configuration and the account decisions built on it.
 * PURE. The contract is in documentation/media.md ("Providers"):
 * MEDIA_PROVIDERS is one JSON value shared with message-worker, which reads
 * `modes` and ignores `handle_ttl`.
 */

const { PROVIDERS, accountProvider, accountKey, isKnownProvider } = require('../../utils/providers');
const { canonicalPlatform, parseDuration, handleTtlFor } = require('./media.core');
const { uploadSpecFor } = require('./media.upload-specs');

const DAY = 24 * 60 * 60 * 1000;
const MODES = ['handle', 'link'];
const ENTRY_KEYS = ['modes', 'handle_ttl'];

// handleTtlMs: undefined -> the platform's TTL (Messenger 90 d, WhatsApp 30 d),
// null -> never expires, a number -> that lifetime from upload.
const DEFAULT_MEDIA_PROVIDERS = Object.freeze({
  [PROVIDERS.META]: { modes: ['handle', 'link'], handleTtlMs: undefined },
  [PROVIDERS.TURN]: { modes: ['handle'], handleTtlMs: 30 * DAY },
  [PROVIDERS.D360]: { modes: ['link'], handleTtlMs: 30 * DAY },
});

/**
 * Parses MEDIA_PROVIDERS. Unset or empty -> the defaults; a provider missing
 * from the JSON keeps its default. Throws on an unknown provider, an unknown
 * key or mode, an empty `modes`, or a `handle_ttl` that is not a duration with
 * a unit or "none", so a bad value stops the service at startup.
 *
 * @param {string|undefined} raw
 * @returns {Object<string, {modes:string[], handleTtlMs:(number|null|undefined)}>}
 */
function parseMediaProviders(raw) {
  const result = {};
  for (const [name, entry] of Object.entries(DEFAULT_MEDIA_PROVIDERS)) {
    result[name] = { modes: entry.modes.slice(), handleTtlMs: entry.handleTtlMs };
  }
  if (raw === undefined || raw === null || String(raw).trim() === '') return result;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`MEDIA_PROVIDERS is not valid JSON: ${e.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('MEDIA_PROVIDERS must be a JSON object keyed by provider');
  }

  for (const [name, entry] of Object.entries(parsed)) {
    if (!isKnownProvider(name)) throw new Error(`MEDIA_PROVIDERS: unknown provider "${name}"`);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`MEDIA_PROVIDERS.${name} must be an object`);
    }
    const unknownKey = Object.keys(entry).find(k => !ENTRY_KEYS.includes(k));
    if (unknownKey) throw new Error(`MEDIA_PROVIDERS.${name}: unknown key "${unknownKey}"`);

    if (!Array.isArray(entry.modes) || entry.modes.length === 0) {
      throw new Error(`MEDIA_PROVIDERS.${name} needs at least one of the modes "handle", "link"`);
    }
    const badMode = entry.modes.find(m => !MODES.includes(m));
    if (badMode !== undefined) throw new Error(`MEDIA_PROVIDERS.${name}: unknown mode "${badMode}"`);

    let handleTtlMs = result[name].handleTtlMs;
    if (entry.handle_ttl !== undefined) {
      if (entry.handle_ttl === 'none') {
        handleTtlMs = null;
      } else {
        handleTtlMs = typeof entry.handle_ttl === 'string' ? parseDuration(entry.handle_ttl) : null;
        if (!handleTtlMs) {
          throw new Error(
            `MEDIA_PROVIDERS.${name}.handle_ttl must be a duration with a unit ("30d", "720h") or "none"`,
          );
        }
      }
    }
    result[name] = { modes: Array.from(new Set(entry.modes)), handleTtlMs };
  }
  return result;
}

/**
 * Whether we keep handles for one messaging account, and what to upload with.
 * Accounts that get no handles: an unknown provider, a provider whose modes
 * lack "handle" (sent by link, so a handle would never be read), a pair with
 * no upload spec, and a row with no key.
 *
 * @param {{entity:string, key:string, details:Object}} account - a credentials row
 * @param {Object} mediaProviders - from parseMediaProviders
 * @returns {{ok:true, accountId, platform, provider, token}|{ok:false, accountId, platform, provider, reason}}
 */
function classifyAccount(account, mediaProviders) {
  const details = (account && account.details) || {};
  const accountId = String(account.key);
  const platform = canonicalPlatform(account.entity);
  const provider = accountProvider(details);
  const skip = reason => ({ ok: false, accountId, platform, provider, reason });

  if (!isKnownProvider(provider)) return skip('unknown_provider');
  const entry = (mediaProviders || DEFAULT_MEDIA_PROVIDERS)[provider];
  if (!entry || !entry.modes.includes('handle')) return skip('link_only');
  if (!uploadSpecFor(platform, provider)) return skip('no_upload_spec');
  const token = accountKey(details);
  if (!token) return skip('no_token');
  return { ok: true, accountId, platform, provider, token };
}

module.exports = { DEFAULT_MEDIA_PROVIDERS, parseMediaProviders, handleTtlFor, classifyAccount };
