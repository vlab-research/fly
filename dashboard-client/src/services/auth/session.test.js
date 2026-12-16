import { sessionExpiresAt } from './session';

describe('sessionExpiresAt', () => {
  it('converts Auth0 expiresIn seconds to an epoch-ms deadline', () => {
    const now = Date.UTC(2026, 11, 16, 12, 0, 0);
    expect(sessionExpiresAt(7200, now)).toBe(now + 2 * 60 * 60 * 1000);
  });

  it('is now for a token that expires immediately', () => {
    expect(sessionExpiresAt(0, 1000)).toBe(1000);
  });
});
