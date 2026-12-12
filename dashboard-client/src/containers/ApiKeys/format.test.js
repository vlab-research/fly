// Pure-logic tests for the Access page's API-keys helpers. No rendering —
// the repo's test setup cannot render components (see README "Testing"), so
// the container's logic lives in format.js and is pinned here.

const DAY_MS = 24 * 60 * 60 * 1000;

const {
  KEY_RESOURCES,
  STUDY_SCOPES,
  READONLY_SCOPES,
  PRESETS,
  parseApiError,
  fullTimestamp,
  relativeTime,
  expiryText,
  severityRank,
  sortKeys,
  visibleKeys,
  isFullAccess,
  isStudyScopes,
  scopesSummary,
  normalizeCustomScopes,
} = require('./format');

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const inDays = d => new Date(NOW + d * DAY_MS).toISOString();
const agoDays = d => new Date(NOW - d * DAY_MS).toISOString();

const key = overrides => Object.assign({
  public_id: 'k7Q2mX9a',
  name: 'hpv-agent',
  scopes: ['surveys:read'],
  created_at: '2026-11-02T00:00:00.000Z',
  expires_at: new Date(NOW + 61 * DAY_MS).toISOString(),
  last_used_at: new Date(NOW - 3 * 60 * 60 * 1000).toISOString(),
  revoked_at: null,
}, overrides);

describe('presets', () => {
  it('offers the three roles plus Custom', () => {
    expect(PRESETS.map(p => p.id)).toEqual(['study', 'readonly', 'custom', 'full']);
  });

  it('gives Full study management read+write on every resource except auth', () => {
    expect(STUDY_SCOPES).toEqual(KEY_RESOURCES.map(r => `${r}:*`));
    expect(KEY_RESOURCES).not.toContain('auth');
    expect(KEY_RESOURCES).toHaveLength(9);
  });

  it('makes Read-only strictly weaker than study management', () => {
    READONLY_SCOPES.forEach((s) => {
      const resource = s.split(':')[0];
      expect(STUDY_SCOPES).toContain(`${resource}:*`);
    });
  });

  it('reserves key management for the badged Full access preset', () => {
    expect(PRESETS.find(p => p.id === 'full').scopes).toEqual(['*']);
    const grantedEverywhere = [...STUDY_SCOPES, ...READONLY_SCOPES];
    grantedEverywhere.forEach(s => expect(s.startsWith('auth:')).toBe(false));
  });
});

describe('parseApiError', () => {
  it('reads the Phase 0 error shape', () => {
    const err = new Error(JSON.stringify({ error: { message: 'A key named "x" already exists.' } }));
    expect(parseApiError(err)).toBe('A key named "x" already exists.');
  });

  it('falls back only when there is nothing to show', () => {
    expect(parseApiError(new Error(''))).toBe('Request failed');
    expect(parseApiError(new Error('network down'))).toBe('network down');
  });
});

describe('relativeTime', () => {
  it('reads never for a key that has not been used', () => {
    expect(relativeTime(null, NOW)).toBe('never');
  });

  it('escapes to just now below a minute, including clock skew', () => {
    expect(relativeTime(new Date(NOW - 30 * 1000).toISOString(), NOW)).toBe('just now');
    expect(relativeTime(new Date(NOW + 5000).toISOString(), NOW)).toBe('just now');
  });

  it('renders minutes, hours and days', () => {
    expect(relativeTime(new Date(NOW - 3 * 60 * 1000).toISOString(), NOW)).toBe('3 m ago');
    expect(relativeTime(new Date(NOW - 3 * 60 * 60 * 1000).toISOString(), NOW)).toBe('3 h ago');
    expect(relativeTime(new Date(NOW - 40 * DAY_MS).toISOString(), NOW)).toBe('40 d ago');
  });
});

describe('expiryText', () => {
  it('counts whole days remaining', () => {
    expect(expiryText(key({ expires_at: new Date(NOW + 61 * DAY_MS).toISOString() }), NOW)).toBe('in 61 d');
  });

  it('handles the day boundaries without a zero', () => {
    expect(expiryText(key({ expires_at: new Date(NOW + 6 * 60 * 60 * 1000).toISOString() }), NOW)).toBe('in 1 d');
    expect(expiryText(key({ expires_at: new Date(NOW - 6 * 60 * 60 * 1000).toISOString() }), NOW)).toBe('expired today');
    expect(expiryText(key({ expires_at: new Date(NOW - 3 * DAY_MS).toISOString() }), NOW)).toBe('expired 3 d ago');
  });
});

describe('severityRank', () => {
  it('puts full access first, whatever else is true of it', () => {
    expect(severityRank(key({ scopes: ['*'] }), NOW)).toBe(0);
    expect(severityRank(key({ scopes: ['*'], expires_at: new Date(NOW - DAY_MS).toISOString() }), NOW)).toBe(0);
  });

  it('ranks expiring-soon above expired', () => {
    expect(severityRank(key({ expires_at: inDays(13) }), NOW)).toBe(1);
    expect(severityRank(key({ expires_at: agoDays(1) }), NOW)).toBe(2);
  });

  it('leaves a healthy far-future key outside the warning window', () => {
    expect(severityRank(key({ expires_at: inDays(15) }), NOW)).toBe(4);
  });

  it('flags never-used and long-unused keys', () => {
    expect(severityRank(key({ last_used_at: null }), NOW)).toBe(3);
    expect(severityRank(key({ last_used_at: agoDays(31) }), NOW)).toBe(3);
    expect(severityRank(key({ last_used_at: agoDays(29) }), NOW)).toBe(4);
  });

  it('sinks revoked keys below healthy ones for the toggle view', () => {
    expect(severityRank(key({ revoked_at: new Date(NOW - DAY_MS).toISOString() }), NOW)).toBe(5);
  });
});

describe('sortKeys', () => {
  it('orders by severity first and newest-created second', () => {
    const full = key({ name: 'full', scopes: ['*'], created_at: '2026-10-01T00:00:00.000Z' });
    const expiring = key({ name: 'expiring', expires_at: new Date(NOW + 10 * DAY_MS).toISOString() });
    const healthyOld = key({ name: 'old', created_at: '2026-09-01T00:00:00.000Z' });
    const healthyNew = key({ name: 'new', created_at: '2026-12-01T00:00:00.000Z' });

    expect(sortKeys([healthyOld, expiring, healthyNew, full], NOW).map(k => k.name))
      .toEqual(['full', 'expiring', 'new', 'old']);
  });
});

describe('visibleKeys', () => {
  it('hides revoked keys unless asked for them', () => {
    const live = key({ name: 'live' });
    const dead = key({ name: 'dead', revoked_at: new Date(NOW).toISOString() });
    expect(visibleKeys([live, dead], false).map(k => k.name)).toEqual(['live']);
    expect(visibleKeys([live, dead], true)).toHaveLength(2);
  });
});

describe('scopesSummary', () => {
  it('badges full access', () => {
    expect(scopesSummary(['*'])).toEqual({ kind: 'full' });
  });

  it('badges the study set regardless of order or where it came from', () => {
    expect(scopesSummary(STUDY_SCOPES)).toEqual({ kind: 'study' });
    expect(scopesSummary([...STUDY_SCOPES].reverse())).toEqual({ kind: 'study' });
    expect(scopesSummary(STUDY_SCOPES.slice(0, 8))).toEqual({ kind: 'list', scopes: STUDY_SCOPES.slice(0, 8) });
  });

  it('passes anything else through as a list', () => {
    expect(scopesSummary(['surveys:read'])).toEqual({ kind: 'list', scopes: ['surveys:read'] });
    expect(scopesSummary(undefined)).toEqual({ kind: 'list', scopes: [] });
  });
});

describe('isFullAccess / isStudyScopes guards', () => {
  it('does not read a missing or malformed scope list as full access', () => {
    expect(isFullAccess(undefined)).toBe(false);
    expect(isFullAccess([])).toBe(false);
    expect(isStudyScopes(undefined)).toBe(false);
    expect(isStudyScopes(['*'])).toBe(false);
  });
});

describe('normalizeCustomScopes', () => {
  it('adds the read a write implies', () => {
    expect(normalizeCustomScopes(['surveys:write'])).toEqual(['surveys:read', 'surveys:write']);
  });

  it('is idempotent and sorted', () => {
    const once = normalizeCustomScopes(['users:write', 'surveys:read']);
    expect(normalizeCustomScopes(once)).toEqual(once);
    expect(once).toEqual([...once].sort());
  });

  it('never invents auth scopes or unknown resources', () => {
    expect(normalizeCustomScopes(['surveys:read'])).not.toContain('auth:write');
    expect(normalizeCustomScopes([])).toEqual([]);
  });
});

describe('fullTimestamp', () => {
  it('renders date and time to the second in local time, zero-padded', () => {
    expect(fullTimestamp(new Date(2026, 11, 2, 9, 5, 7).toISOString())).toBe('2026-12-02 09:05:07');
  });

  it('returns an empty string for a missing or unparseable date', () => {
    expect(fullTimestamp(null)).toBe('');
    expect(fullTimestamp('not a date')).toBe('');
  });
});
