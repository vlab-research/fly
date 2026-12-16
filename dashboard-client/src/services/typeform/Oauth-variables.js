export default {
  clientID: process.env.REACT_APP_TYPEFORM_CLIENT_ID,
  typeformUrl: process.env.REACT_APP_TYPEFORM_AUTH_URL,
  redirect_uri: process.env.REACT_APP_TYPEFORM_REDIRECT_URL,
  // forms:write lets the MCP author forms. No `offline`: this Typeform app
  // issues long-lived tokens, and Typeform refuses the code exchange outright
  // when a long-lived token is asked for a refresh token.
  scope: ['accounts:read', 'forms:read', 'forms:write'],
};
