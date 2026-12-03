import React, { useState } from 'react';
import { useHistory } from 'react-router-dom';
import {
  Button, Input, Spin, message,
} from 'antd';
import api from '../../services/api';
import { validateApiKey, describeConnectResult } from './d360Connect';

const readJSON = async (res) => {
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
};

const WhatsApp360dialog = () => {
  const history = useHistory();
  const [apiKey, setApiKey] = useState('');
  const [status, setStatus] = useState('idle'); // 'idle' | 'connecting' | 'done'
  const [error, setError] = useState(null);

  const back = () => history.go(-1);

  const connect = async () => {
    const invalid = validateApiKey(apiKey);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError(null);
    setStatus('connecting');
    try {
      const res = await api.fetcher({
        path: '/whatsapp/360dialog/connect',
        method: 'POST',
        body: { api_key: apiKey.trim() },
        raw: true,
      });
      const result = describeConnectResult(res.status, await readJSON(res));
      if (!result.ok) {
        setError(result.message);
        setStatus('idle');
        return;
      }
      setApiKey('');
      setStatus('done');
      message.success(result.message);
      setTimeout(back, 1500);
    } catch (e) {
      setError(e.message || 'An unexpected error occurred');
      setStatus('idle');
    }
  };

  return (
    <div style={{ width: 600, margin: '2em auto' }}>
      <h1>Connect a WhatsApp number through 360dialog</h1>
      <p>
        In the 360dialog Hub, generate an API key for the number and paste it here. Fly reads which
        number the key belongs to, stores the key on your account, and points the number&apos;s
        webhook at Fly. Generating a new key in 360dialog revokes the old one and removes the
        webhook, so paste the new key here whenever you do.
      </p>
      <Input.Password
        placeholder="360dialog API key"
        value={apiKey}
        onChange={e => setApiKey(e.target.value)}
        onPressEnter={connect}
        disabled={status !== 'idle'}
        autoComplete="off"
      />
      <div style={{ marginTop: 16 }}>
        <Button type="primary" onClick={connect} disabled={status !== 'idle'} style={{ marginRight: 8 }}>
          Connect
        </Button>
        <Button onClick={back}>Go Back</Button>
      </div>
      {status === 'connecting' && <Spin tip="Connecting to 360dialog..." style={{ marginTop: 16 }} />}
      {status === 'done' && <p style={{ marginTop: 16 }}>Connected. Redirecting...</p>}
      {error && <p style={{ color: 'red', marginTop: 16 }}>{error}</p>}
    </div>
  );
};

export default WhatsApp360dialog;
