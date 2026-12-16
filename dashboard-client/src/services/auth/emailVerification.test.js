import {
  isEmailVerified, decodeJwtPayload, isEmailUnverifiedResponse, routeGate,
} from './emailVerification';

const b64url = obj => btoa(JSON.stringify(obj))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = claims => `${b64url({ alg: 'RS256' })}.${b64url(claims)}.sig`;

describe('isEmailVerified', () => {
  it('accepts only the boolean true', () => {
    expect(isEmailVerified({ email_verified: true })).toBe(true);
    expect(isEmailVerified({ email_verified: false })).toBe(false);
    expect(isEmailVerified({ email_verified: 'true' })).toBe(false);
    expect(isEmailVerified({})).toBe(false);
    expect(isEmailVerified(null)).toBe(false);
  });
});

describe('decodeJwtPayload', () => {
  it('reads the claims of a stored ID token', () => {
    expect(decodeJwtPayload(jwt({ email: 'a@b.com', email_verified: true })))
      .toEqual({ email: 'a@b.com', email_verified: true });
  });

  it('decodes base64url characters', () => {
    const claims = { email: 'a?>>?b@c.com', email_verified: false };
    expect(decodeJwtPayload(jwt(claims))).toEqual(claims);
  });

  it('returns null for anything that is not a JWT', () => {
    expect(decodeJwtPayload(undefined)).toBe(null);
    expect(decodeJwtPayload('')).toBe(null);
    expect(decodeJwtPayload('not.a-jwt.x')).toBe(null);
  });
});

describe('isEmailUnverifiedResponse', () => {
  it('matches the 403 carrying the email_unverified code', () => {
    expect(isEmailUnverifiedResponse(403, { error: { message: 'm', code: 'email_unverified' } })).toBe(true);
  });

  it('does not match the other 403s a session can get', () => {
    expect(isEmailUnverifiedResponse(403, { error: { message: 'Access denied to this survey' } })).toBe(false);
    expect(isEmailUnverifiedResponse(403, { error: { message: 'Access denied' } })).toBe(false);
    expect(isEmailUnverifiedResponse(403, null)).toBe(false);
  });

  it('does not match the code on another status', () => {
    expect(isEmailUnverifiedResponse(401, { error: { code: 'email_unverified' } })).toBe(false);
  });
});

describe('routeGate', () => {
  it('shows the page only to a signed-in user with a verified email', () => {
    expect(routeGate({ authenticated: true, renewing: false, emailVerified: true })).toBe('page');
    expect(routeGate({ authenticated: true, renewing: false, emailVerified: false })).toBe('verify-email');
  });

  it('waits on a renewal and otherwise sends the user to log in', () => {
    expect(routeGate({ authenticated: false, renewing: true, emailVerified: false })).toBe('renewing');
    expect(routeGate({ authenticated: false, renewing: false, emailVerified: true })).toBe('login');
  });
});
