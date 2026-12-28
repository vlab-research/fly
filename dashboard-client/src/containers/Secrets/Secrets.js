import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Input } from 'antd';
import api from '../../services/api';
import KVLinkModal from '../../components/KVLinkModal'

const Secrets = () => {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const key = query.get('key');

  const [editing] = useState(!!key);
  const [items, setItems] = useState([])

  // A secret's value is never returned by the server, so the form can only
  // ever replace it, never read it back.
  useEffect(() => {
    const items = [
      {name: 'variable', label: 'Variable Name', initialValue: key, input: <Input disabled={editing}/>},
      {
        name: 'value',
        label: 'Value',
        initialValue: '',
        input: <Input.Password placeholder={editing ? 'Leave blank to keep the current value' : ''} />,
        required: !editing,
      },
    ]

    setItems(items)
  }, []);

  const handleCreate = async ({variable, value}) => {
    if (!variable || (!editing && !value)) {
      alert('You must provide both a variable and a value to create a secret.');
      return false;
    }

    const details = value ? { value } : {};

    const res = await api.fetcher({
      path: '/credentials', method: editing ? 'PUT' : 'POST',
      body: { entity: 'secrets', key: variable, details }, raw: true,
    });

    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      alert((e.error && e.error.message) || 'Saving the secret failed.');
      return false;
    }

    return true;
  }

  const description = editing
    ? 'Enter the new value for this secret.'
    : 'To add generic secrets provide the variable name and value here.';

  return (
    <KVLinkModal
      items={items}
      title={editing ? 'Update Generic Secret' : 'Add Generic Secrets'}
      description={description}
      successText={ !editing ? "Create" : "Update" }
      handleCreate={ handleCreate }
      loading={ items.length === 0 }
    />
  );
};

Secrets.propTypes = {};

export default Secrets;
