import {
  accountProvider, isD360Account, validateApiKey, describeConnectResult,
} from './d360Connect';

describe('accountProvider / isD360Account', () => {
  it('reads an absent provider as Meta', () => {
    expect(accountProvider({ details: {} })).toBe('meta');
    expect(accountProvider({ details: { provider: '360dialog' } })).toBe('360dialog');
  });

  it('only counts whatsapp_business rows on 360dialog', () => {
    expect(isD360Account({ entity: 'whatsapp_business', details: { provider: '360dialog' } })).toBe(true);
    expect(isD360Account({ entity: 'whatsapp_business', details: {} })).toBe(false);
    expect(isD360Account({ entity: 'secrets', details: { provider: '360dialog' } })).toBe(false);
    expect(isD360Account(null)).toBe(false);
  });
});

describe('validateApiKey', () => {
  it('accepts a key, trimmed', () => {
    expect(validateApiKey('  abcDEF123  ')).toBe(null);
  });

  it('refuses an empty key or one with spaces inside', () => {
    expect(validateApiKey('')).toMatch(/Paste/);
    expect(validateApiKey(undefined)).toMatch(/Paste/);
    expect(validateApiKey('abc def')).toMatch(/spaces/);
  });
});

describe('describeConnectResult', () => {
  it('names the connected number on success', () => {
    const r = describeConnectResult(201, { phone_number_id: '1', display_phone_number: '+1 555' });
    expect(r).toEqual({ ok: true, message: 'WhatsApp +1 555 is connected through 360dialog.' });
    expect(describeConnectResult(200, { phone_number_id: '1' }).message).toMatch(/WhatsApp 1/);
  });

  it('passes the server\'s reason on', () => {
    expect(describeConnectResult(409, { error: 'already connected through Meta' }))
      .toEqual({ ok: false, message: 'already connected through Meta' });
    expect(describeConnectResult(500, null).message).toMatch(/HTTP 500/);
  });

  it('tells the researcher to retry when only the webhook failed', () => {
    const r = describeConnectResult(502, { account: { phone_number_id: '1' } });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/again/);
  });
});
