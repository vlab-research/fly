import React, { useEffect } from 'react';
import { message } from 'antd';
import api from '../../services/api';
import Access from '../Access';
import { parseApiError } from '../ApiKeys/format';

const App = () => {
  // Create user if not exists after successful login
  useEffect(() => {
    api.fetcher({ path: '/users', method: 'POST', body: {} })
      .catch(e => message.error(parseApiError(e, 'Could not set up your Fly account')));
  }, []);

  return <Access />;
};

export default App;
