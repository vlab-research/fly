'use strict';

const { expect } = require('chai');
const {
  REFRESH_MARGIN_MS, withObtainedAt, expiresAt, needsRefresh, refreshedDetails,
} = require('./typeform.core');

const ISSUED = new Date('2026-12-01T00:00:00Z');
const WEEK = 7 * 24 * 3600;
const at = ms => new Date(ISSUED.getTime() + ms);

const token = extra => ({
  access_token: 'a', refresh_token: 'r', expires_in: WEEK, obtained_at: ISSUED.toISOString(), ...extra,
});

describe('typeform.core', () => {
  it('stamps a token response with the time it was obtained', () => {
    expect(withObtainedAt({ access_token: 'a' }, ISSUED))
      .to.eql({ access_token: 'a', obtained_at: ISSUED.toISOString() });
  });

  it('computes expiry from obtained_at, falling back to the row timestamp', () => {
    expect(expiresAt(token(), null).getTime()).to.equal(ISSUED.getTime() + WEEK * 1000);
    expect(expiresAt(token({ obtained_at: undefined }), ISSUED).getTime())
      .to.equal(ISSUED.getTime() + WEEK * 1000);
  });

  it('has no expiry when expires_in is missing or nonsense', () => {
    expect(expiresAt(token({ expires_in: undefined }), ISSUED)).to.equal(null);
    expect(expiresAt(token({ expires_in: 'soon' }), ISSUED)).to.equal(null);
  });

  it('is due for refresh only inside the margin before expiry', () => {
    const expiry = WEEK * 1000;
    expect(needsRefresh(token(), null, at(expiry - REFRESH_MARGIN_MS - 1))).to.equal(false);
    expect(needsRefresh(token(), null, at(expiry - REFRESH_MARGIN_MS))).to.equal(true);
    expect(needsRefresh(token(), null, at(expiry + 1))).to.equal(true);
  });

  it('never refreshes a token that has no refresh token', () => {
    expect(needsRefresh(token({ refresh_token: undefined }), null, at(WEEK * 2000))).to.equal(false);
  });

  it('takes the rotated refresh token, and keeps the old one only if none came back', () => {
    const now = at(1000);
    expect(refreshedDetails(token(), { access_token: 'b', refresh_token: 'r2', expires_in: WEEK }, now))
      .to.eql({ access_token: 'b', refresh_token: 'r2', expires_in: WEEK, obtained_at: now.toISOString() });
    expect(refreshedDetails(token(), { access_token: 'b', expires_in: WEEK }, now).refresh_token)
      .to.equal('r');
  });
});
