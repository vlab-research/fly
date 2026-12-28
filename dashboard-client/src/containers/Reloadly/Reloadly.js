import React, { useEffect, useState } from 'react';
import { Input } from 'antd';
import { useLocation } from 'react-router-dom';
import api from '../../services/api';
import './Reloadly.css';
import KVLinkModal from '../../components/KVLinkModal';

const Reloadly = () => {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const key = query.get('key');

  const [editing] = useState(!!key);
  const [items, setItems] = useState([]);

  const getCredentials = async () => {
    // The client id is public and prefilled; the secret is never returned by
    // the server, so it can only ever be replaced, never read back.
    let id = '';

    if (key) {
      const res = await api.fetcher({
        path: '/credentials', method: 'GET',
      });
      const allCreds = await res.json();
      const rCred = allCreds.filter(e => e.entity === 'reloadly' && e.key === key)[0];
      id = rCred && rCred.details && rCred.details.id ? rCred.details.id : '';
    }

    const items = [
      { name: 'key', label: 'Name', initialValue: key, input: <Input disabled={!!key} /> },
      { name: 'api_client_id', label: 'API Client ID', initialValue: id, input: <Input /> },
      {
        name: 'api_client_secret',
        label: 'API Client Secret',
        initialValue: '',
        input: <Input.Password placeholder={editing ? 'Leave blank to keep the current secret' : ''} />,
        required: !editing,
      },
    ]

    setItems(items);
  }

  useEffect(() => {
    getCredentials();
  }, []);

  const handleCreate = async ({ key: name, api_client_id: id, api_client_secret: secret }) => {
    if (!id || (!editing && !secret)) {
      alert('You must provide an API Client ID, and a secret for a new connection.');
      return false;
    }

    const details = { id };
    if (secret) details.secret = secret;

    const res = await api.fetcher({
      path: '/credentials', method: editing ? 'PUT' : 'POST',
      body: { entity: 'reloadly', key: name, details }, raw: true,
    });

    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      alert((e.error && e.error.message) || 'Saving the Reloadly credentials failed.');
      return false;
    }

    return true;
  };

  const whereToFind = 'You can find these values in the developers section once you have logged into Reloadly.';
  const description = editing
    ? `Enter the new "API Client ID" and "API Client Secret" for this connection. ${whereToFind}`
    : `To connect to Reloadly provide your "API Client ID" and "API Client Secret". ${whereToFind} Surveys use a connection by its name, so to replace the keys of an existing one, update it instead of adding another.`;

  return (
    <KVLinkModal
      items={items}
      title={editing ? 'Update Reloadly' : 'Connect Reloadly'}
      description={description}
      successText={!editing ? "Create" : "Update"}
      handleCreate={handleCreate}
      loading={items.length === 0}
    />
  );
};

Reloadly.propTypes = {};

export default Reloadly;
