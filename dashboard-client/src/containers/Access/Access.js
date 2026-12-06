import React, { useEffect } from 'react';
import { Layout } from 'antd';
import ApiKeys from '../ApiKeys';
import ServicesCard from './ServicesCard';

const { Content } = Layout;

/*
 * The Access page (planning/credentials-and-api-keys.md §1.5, Option C):
 * one page for everything that grants access. The API-keys card is Phase 1's
 * security lift, fully built; the connected-services card renders today's
 * data at today's fidelity and grows per provider in Phase 2.
 */
const Access = () => {
  // Deep links from the retired /connect/api-keys land on /#api-keys. Read
  // the hash off the window rather than useLocation: the redirect remounts
  // this page, and the page has no other reason to hold router context.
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
        <ServicesCard />
      </Content>
    </Layout>
  );
};

Access.propTypes = {};

export default Access;
