export const EMAIL_UNVERIFIED = 'email_unverified';

// Strictly the boolean true, matching dashboard-server: a missing claim is not
// a verified email.
export const isEmailVerified = payload => Boolean(payload) && payload.email_verified === true;

/** The claims of a JWT, unverified; null for anything that does not decode. */
export const decodeJwtPayload = (token) => {
  try {
    const part = String(token).split('.')[1];
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return payload && typeof payload === 'object' ? payload : null;
  } catch (e) {
    return null;
  }
};

/** Whether an API response is dashboard-server's refusal for an unverified email. */
export const isEmailUnverifiedResponse = (status, body) => status === 403
  && Boolean(body) && Boolean(body.error) && body.error.code === EMAIL_UNVERIFIED;

/** What a private route shows: the page, the verify-email screen, a spinner or the login. */
export const routeGate = ({ authenticated, renewing, emailVerified }) => {
  if (authenticated) return emailVerified ? 'page' : 'verify-email';
  return renewing ? 'renewing' : 'login';
};
