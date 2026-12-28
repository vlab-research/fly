import React, { useEffect } from 'react';
import { Layout } from 'antd';
import ApiKeys from '../ApiKeys';
import ConnectedServices from './ConnectedServices';

const { Content } = Layout;

/*
 * One page for everything that grants access: API keys let scripts into Fly,
 * connected services let Fly into other systems
 * (planning/credentials-and-api-keys.md §1.5).
 */
const Access = () => {
  // Deep links from the retired /connect/api-keys land on /#api-keys. Read
  // the hash off the window rather than useLocation: the redirect remounts
  // this page.
  useEffect(() => {
    if (window.location.hash === '#api-keys') {
      const el = document.getElementById('api-keys');
      if (el) el.scrollIntoView();
    }
  }, []);

  return (
    <Layout>
      <Content style={{ padding: '30px' }}>
        <h2>Access</h2>
        <div id="api-keys">
          <ApiKeys />
        </div>
        <ConnectedServices />
      </Content>
    </Layout>
  );
};

Access.propTypes = {};

export default Access;
