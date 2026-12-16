export default {
  clientID: process.env.REACT_APP_TYPEFORM_CLIENT_ID,
  typeformUrl: process.env.REACT_APP_TYPEFORM_AUTH_URL,
  redirect_uri: process.env.REACT_APP_TYPEFORM_REDIRECT_URL,
  // forms:write lets the MCP author forms; offline grants the refresh token
  // without which the access token dies after a week.
  scope: ['accounts:read', 'forms:read', 'forms:write', 'offline'],
};
