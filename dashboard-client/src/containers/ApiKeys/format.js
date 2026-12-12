// Pure helpers for the Access page's API-keys card.
//
// Everything here is a pure function of its arguments — every time-dependent
// function takes `now` — so it is tested without rendering anything (the
// Media/format.js and StatesExplorer/healthNav.js convention; the repo has no
// component renderer in tests).
//
// Design: planning/api-key-ui-designs.md §1 (Option C, decided 2026-12-06);
// contract: planning/credentials-and-api-keys.md §1.4/§1.5.

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRING_WINDOW_DAYS = 14;
const UNUSED_WINDOW_DAYS = 30;

/*
 * The resources a key can be scoped to — the verifier's ROUTE_RESOURCES
 * values, minus `auth`. Key management is never granted by a preset or by
 * Custom: the only key that can mint or revoke keys is the badged Full
 * access one, and that line is the whole point of the preset list.
 */
export const KEY_RESOURCES = [
  'surveys',
  'responses',
  'exports',
  'media',
  'credentials',
  'templates',
  'tickets',
  'users',
  'platform',
];

/*
 * THE ROLE PRESETS (decided 2026-12-06). One explainable line separates the
 * default from Full access: a Full study management key can do everything
 * except create and revoke API keys.
 */
export const STUDY_SCOPES = KEY_RESOURCES.map(r => `${r}:*`);
export const READONLY_SCOPES = KEY_RESOURCES.map(r => `${r}:read`);

export const PRESETS = [
  {
    id: 'study',
    label: 'Full study management',
    scopes: STUDY_SCOPES,
    blurb: 'Everything except creating and revoking API keys. The default for agents and scripts.',
  },
  {
    id: 'readonly',
    label: 'Read-only',
    scopes: READONLY_SCOPES,
    blurb: 'See every study, its participants and its data. No writes of any kind.',
  },
  {
    id: 'custom',
    label: 'Custom…',
    scopes: null,
    blurb: 'Pick exactly what this key may do. Key management is not offered here — only Full access grants it.',
  },
  {
    id: 'full',
    label: 'Full access — not recommended',
    scopes: ['*'],
    blurb: null, // the warning Alert in the modal carries it
  },
];

/*
 * Pulls the server's message out of whatever the API client threw.
 *
 * services/api/fetcher.js throws `new Error(await res.text())` on any
 * non-2xx, so err.message is the raw response body — normally
 * `{"error": {"message": "..."}}` (Phase 0's one error shape). The server's
 * strings are specific by design ("A key named X already exists. Revoke it
 * first or choose another name."), so they are surfaced VERBATIM; the
 * fallback is only for when there is genuinely no server string.
 */
export const parseApiError = (err, fallback = 'Request failed') => {
  const raw = (err && err.message) || '';
  if (!raw) return fallback;

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string' && parsed) return parsed;
    if (parsed && typeof parsed.error === 'string' && parsed.error) return parsed.error;
    if (parsed && parsed.error && typeof parsed.error.message === 'string') {
      return parsed.error.message;
    }
    if (parsed && typeof parsed.message === 'string' && parsed.message) return parsed.message;
    return fallback;
  } catch (e) {
    return raw;
  }
};

const pad2 = n => String(n).padStart(2, '0');

/** "2026-12-12 09:05:07" in the browser's time zone; "" for a missing or bad date. */
export const fullTimestamp = (date) => {
  if (!date) return '';
  const d = new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

/** "just now" / "3 m ago" / "3 h ago" / "40 d ago" / "never". */
export const relativeTime = (date, now) => {
  if (!date) return 'never';
  const then = new Date(date).getTime();
  if (!Number.isFinite(then)) return 'never';

  const ms = now - then;
  if (ms < 60 * 1000) return 'just now';
  const mins = Math.floor(ms / (60 * 1000));
  if (mins < 60) return `${mins} m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
};

const daysUntil = (date, now) => {
  const t = new Date(date).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.ceil((t - now) / DAY_MS);
};

/** "in 61 d" / "expires today" / "expired 3 d ago". */
export const expiryText = (key, now) => {
  const days = daysUntil(key.expires_at, now);
  if (days === null) return '—';
  if (days > 0) return `in ${days} d`;
  if (days === 0) return 'expired today';
  return `expired ${-days} d ago`;
};

/** True inside the orange window: expires within 14 days, not yet expired. */
export const isExpiringSoon = (key, now) => {
  const days = daysUntil(key.expires_at, now);
  return days !== null && days > 0 && days < EXPIRING_WINDOW_DAYS;
};

export const isExpired = (key, now) => {
  const days = daysUntil(key.expires_at, now);
  return days !== null && days <= 0;
};

const isUnused = (key, now) => {
  if (!key.last_used_at) return true;
  return now - new Date(key.last_used_at).getTime() > UNUSED_WINDOW_DAYS * DAY_MS;
};

export const isFullAccess = scopes => Array.isArray(scopes) && scopes.includes('*');

/*
 * Problem-first order (design §1.3). First match wins, top down:
 *
 *   0 full access          — power is the loudest fact about a key
 *   1 expires within 14 d  — still working, dies soon
 *   2 expired              — already dead
 *   3 never used / unused > 30 d
 *   4 healthy
 *   5 revoked              — history, shown only via the toggle, sinks last
 */
export const severityRank = (key, now) => {
  if (key.revoked_at) return 5;
  if (isFullAccess(key.scopes)) return 0;
  if (isExpired(key, now)) return 2;
  if (isExpiringSoon(key, now)) return 1;
  if (isUnused(key, now)) return 3;
  return 4;
};

/** Ties break newest-first, so a fresh key is easy to find at the top. */
export const sortKeys = (keys, now) => [...(keys || [])].sort(
  (a, b) => severityRank(a, now) - severityRank(b, now)
    || new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
);

export const visibleKeys = (keys, showRevoked) => (showRevoked
  ? [...(keys || [])]
  : (keys || []).filter(k => !k.revoked_at));

/*
 * Set-equality against the study preset, order-insensitive: a key minted from
 * the preset and a key whose scopes were narrowed to exactly that set both
 * read as what they are.
 */
export const isStudyScopes = scopes => Array.isArray(scopes)
  && scopes.length === STUDY_SCOPES.length
  && STUDY_SCOPES.every(s => scopes.includes(s));

/*
 * How the Scopes cell collapses a list: ["*"] and the study set get their
 * named badge; anything else renders tag-per-scope in the table.
 */
export const scopesSummary = (scopes) => {
  if (isFullAccess(scopes)) return { kind: 'full' };
  if (isStudyScopes(scopes)) return { kind: 'study' };
  return { kind: 'list', scopes: Array.isArray(scopes) ? scopes : [] };
};

/*
 * Custom-selection normalization: `write` implies `read` on the same
 * resource (the verifier's rule), so picking a write adds its read instead of
 * letting the list understate what the key grants.
 */
export const normalizeCustomScopes = (selected) => {
  const set = new Set((selected || []).map(String));
  KEY_RESOURCES.forEach((r) => {
    if (set.has(`${r}:write`)) set.add(`${r}:read`);
  });
  return Array.from(set).sort();
};
