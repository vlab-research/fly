/** When a session ends, in epoch ms. Auth0's `expiresIn` is in seconds. */
export const sessionExpiresAt = (expiresIn, now) => now + expiresIn * 1000;
