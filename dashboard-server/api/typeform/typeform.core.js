'use strict';

/*
 * Pure decisions about a stored Typeform OAuth token. No IO, no clock: `now`
 * is always passed in.
 *
 * Typeform access tokens expire (a week by default) and can only be renewed
 * with the refresh token that the `offline` scope grants. The stored
 * credential is the token response plus `obtained_at`, the moment it was
 * issued, so the expiry can be computed without trusting the row's timestamp.
 */

// Refresh this long before the stated expiry, so a token is never handed to a
// Typeform call that outlives it.
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

const withObtainedAt = (tokenResponse, now) => ({
  ...tokenResponse,
  obtained_at: now.toISOString(),
});

// Rows written before `obtained_at` existed fall back to the credential's own
// timestamp, which every write of the row resets.
function expiresAt(details, created) {
  const seconds = Number(details && details.expires_in);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;

  const issued = new Date((details && details.obtained_at) || created);
  if (Number.isNaN(issued.getTime())) return null;

  return new Date(issued.getTime() + seconds * 1000);
}

// A token with no refresh token cannot be renewed, so it is never "due": it is
// used as it is, and Typeform's 401 is what asks the researcher to reconnect.
function needsRefresh(details, created, now) {
  if (!details || !details.access_token || !details.refresh_token) return false;

  const expiry = expiresAt(details, created);
  if (!expiry) return false;

  return now.getTime() >= expiry.getTime() - REFRESH_MARGIN_MS;
}

/*
 * The new token response replaces the old one wholesale. Typeform rotates the
 * refresh token on every refresh and invalidates the old one, so keeping the
 * old one is only a fallback for a response that omits it.
 */
const refreshedDetails = (previous, tokenResponse, now) =>
  withObtainedAt(
    {
      ...tokenResponse,
      refresh_token: tokenResponse.refresh_token || previous.refresh_token,
    },
    now,
  );

module.exports = {
  REFRESH_MARGIN_MS,
  withObtainedAt,
  expiresAt,
  needsRefresh,
  refreshedDetails,
};
