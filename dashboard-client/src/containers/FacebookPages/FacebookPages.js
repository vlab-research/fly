import React, { useEffect, useState } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import api from '../../services/api';
import LinkModal from '../../components/LinkModal';

const initFB = (cb) => {
  const appId = process.env.REACT_APP_FACEBOOK_APP_ID;
  const version = process.env.REACT_APP_FACEBOOK_GRAPH_VERSION;

  // quick hack to check for weird facebook sdk global
  // function that should only be set once
  if (window.FB) {
    cb();
    return;
  }

  window.fbAsyncInit = () => {
    window.FB.init({
      version: `v${version}`,
      appId,
      xfbml: true,
    });

    cb();
  };
};

const loadSDK = () => {
  // code from example: https://developers.facebook.com/docs/facebook-login/web

  function load(d, s, id) {
    const fjs = d.getElementsByTagName(s)[0];
    if (d.getElementById(id)) return;
    const js = d.createElement(s);
    js.id = id;
    js.src = 'https://connect.facebook.net/en_US/sdk.js';
    fjs.parentNode.insertBefore(js, fjs);
  }

  load(document, 'script', 'facebook-jssdk');
};


const getPages = (access_token, cursor) => new Promise((resolve, reject) => {
  const params = { access_token, cursor, limit: 100 };

  window.FB.api('/me/accounts', params, (res) => {
    if (res.error) return reject(new Error(JSON.stringify(res.error)));
    return resolve(res);
  });
});

const fb = () => new Promise((resolve, reject) => {
  const cnf = {
    scope: 'pages_show_list,pages_messaging,pages_manage_metadata,pages_read_engagement,business_management,pages_utility_messaging',
    return_scopes: true,
  };

  window.FB.login((res) => {
    if (res.error) {
      reject(new Error(JSON.stringify(res.error)));
      return;
    }

    if (!res.authResponse) {
      reject(new Error(`No authResponse in response: ${JSON.stringify(res)}`));
      return;
    }

    const token = res.authResponse.accessToken;
    const body = { token };

    api.fetcher({ path: '/facebook/exchange-token', method: 'POST', body })
      .then(res => res.json())
      .then((res) => {
        if (res.error) throw new Error(res.error);
        const { access_token } = res;
        return getPages(access_token).then(result => ({ result, access_token }));
      })
      .then(resolve)
      .catch(err => reject(err));
  }, cnf);
});


const FacebookPages = () => {
  // modify to work for create and update igual

  const history = useHistory();
  const location = useLocation();
  const query = new URLSearchParams(location.search);

  const back = () => history.go(-1);
  const [pages, setPages] = useState(null);

  const key = query.get('key');


  const handle = async (res) => {
    const e = await res.json();

    if (e.error && e.error.code === 'duplicate') {
      alert('This page is already connected. If it\'s in your list, use Reconnect there. If not, another Fly account has it.');
      return;
    }

    throw new Error(JSON.stringify(e));
  };

  const formatPage = (res) => {
    const { name, id, access_token } = res;

    if (id.trim() === '') {
      throw new Error("You did not select a page to connect! Please try again and select a page.")
    }

    return { entity: 'facebook_page', key: id, details: { name, id, access_token } };
  };

  const addWebhook = async cred => api.fetcher({
    path: '/facebook/webhooks',
    method: 'POST',
    body: {
      pageid: cred.details.id,
      token: cred.details.access_token,
    },
  });

  const addGetStarted = async cred => api.fetcher({
    path: '/facebook/get-started',
    method: 'POST',
    body: {
      pageid: cred.details.id,
      token: cred.details.access_token,
    },
  });

  const callback = async (res) => {
    try {
      const body = formatPage(res);
      const response = await api.fetcher({
        path: '/credentials', method: 'POST', body, raw: true,
      });
      
      if (!response.ok) {
        await handle(response);
        return;
      }
      // From here on the page token comes from Facebook's answer: the saved
      // credential comes back without it.
      await addWebhook(body);
      await addGetStarted(body);
    } catch (e) {
      console.error(e); //eslint-disable-line
      alert(e);
    }
    back();
  };

  const update = async (page) => {
    try {
      const cred = formatPage(page);
      await api.fetcher({ path: '/credentials', method: 'PUT', body: cred });
      await addWebhook(cred);
      await addGetStarted(cred);
      alert(`Page ID ${cred.key} credentials have been updated succesfully.`);
    } catch (e) {
      console.error(e); //eslint-disable-line
      alert(e);
    }

    back();
  };

  useEffect(() => {
    loadSDK();
    initFB(() => {
      fb()
        .then((res) => {
          const found = res.result.data;
          if (key && !found.some(p => p.id === key)) {
            alert('Facebook didn\'t offer this page. Sign in with an account that manages it, and allow access to it.');
            back();
            return;
          }
          setPages(found);
          // TODO: build UI to page though pages.

        })
        .catch((err) => {
          alert(`There was an error in the FB login attempt: ${err}`);
        });
    });
  }, []);

  if (pages && key) {
    const p = pages.find(p => p.id === key);
    if (p) {
      update(p);
      return null;
    }
  }


  return (
    <LinkModal
      title="Connect a Facebook Page"
      initialSelection={{ id: '', name: '' }}
      fallbackText="You don't have any pages! Please first make a Facebook Page to connect it to the bot."
      success={callback}
      loading={pages === null}
      back={back}
      dataSource={pages}
      footer={selected => (
        <LinkModal.s.Selected>
          <LinkModal.s.SelectedInfo>{`selected: ${selected.id}`}</LinkModal.s.SelectedInfo>
          <LinkModal.s.SelectedInfo>{`name: ${selected.name}`}</LinkModal.s.SelectedInfo>
        </LinkModal.s.Selected>
      )}
      renderItem={item => (
        <>
          <LinkModal.s.ListItemTitle>
            {item.name}
          </LinkModal.s.ListItemTitle>
          <LinkModal.s.ListItemId>{item.id}</LinkModal.s.ListItemId>
        </>
      )}

    />
  );
};

FacebookPages.propTypes = {};

export default FacebookPages;
