/* eslint-disable no-console */
import AUTH_CONFIG from './Oauth-variables';
import ApiClient from '../api';

// Typeform redirects to one fixed callback, so where to go after it is kept
// here for the callback page to read.
const RETURN_TO_KEY = 'typeformReturnTo';

class Typeform {
  createOrAuthorize = () => ApiClient.fetcher({ path: '/typeform/form', raw: true }).then((res) => {
    if (res.status === 401) return this.typeformAuthorization();
    return res.json();
  });

  typeformAuthorization = (returnTo) => {
    if (returnTo) sessionStorage.setItem(RETURN_TO_KEY, returnTo);
    else sessionStorage.removeItem(RETURN_TO_KEY);
    window.location = `${AUTH_CONFIG.typeformUrl}/oauth/authorize?client_id=${
      AUTH_CONFIG.clientID
    }&scope=${AUTH_CONFIG.scope.join(' ')}&redirect_uri=${encodeURIComponent(
      AUTH_CONFIG.redirect_uri,
    )}`;
  };

  takeReturnTo = () => {
    const returnTo = sessionStorage.getItem(RETURN_TO_KEY);
    sessionStorage.removeItem(RETURN_TO_KEY);
    return returnTo;
  };

  handleAuthorization = code => ApiClient.fetcher({ method: 'POST', path: '/typeform/auth', body: { code } })
    .catch((err) => {
      alert(err);
    })

  createSurvey = body => ApiClient.fetcher({ method: 'POST', path: '/surveys', body })
    .then(async (res) => {
      if (res.status === 201) {
        return res.json();
      }
      const t = await res.text();
      throw new Error(t);
    })
    .then(survey => survey);
}

export default new Typeform();
