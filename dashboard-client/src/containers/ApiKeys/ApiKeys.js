import React, { useState, useEffect, useCallback } from 'react';
import {
  Card, Button, Typography, Alert, message,
} from 'antd';
import api from '../../services/api';
import KeyTable from './KeyTable';
import CreateKeyModal from './CreateKeyModal';
import RevealKeyModal from './RevealKeyModal';
import RotateModal from './RotateModal';
import { parseApiError, sortKeys, visibleKeys } from './format';
import './ApiKeys.css';

const { Text } = Typography;

/*
 * The API-keys card of the Access page (planning/api-key-ui-designs.md,
 * Option C). All decisions live in format.js (pure) and the modals; this is
 * the imperative shell: it fetches, holds the list, and wires the actions.
 *
 * Page-load failure is a persistent Alert with Retry (the Tickets pattern),
 * not a toast — the researcher is about to act on this card.
 */
const ApiKeys = () => {
  const [keys, setKeys] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [showRevoked, setShowRevoked] = useState(false);
  const [createVisible, setCreateVisible] = useState(false);
  const [rotateRow, setRotateRow] = useState(null);
  const [reveal, setReveal] = useState(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await api.fetcher({ path: '/auth/api-keys' });
      const data = await res.json();
      setKeys(data.keys || []);
    } catch (err) {
      setLoadError(parseApiError(err, 'Could not load your API keys'));
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const revoke = async (row) => {
    try {
      await api.fetcher({ path: `/auth/api-keys/${row.public_id}`, method: 'DELETE' });
      message.success(`${row.name} revoked`);
      await load();
    } catch (err) {
      message.error(parseApiError(err, 'Could not revoke the key'));
    }
  };

  // A mint or a rotate hands back the row plus the secret's one appearance.
  const showReveal = (body, source) => {
    const { token, ...key } = body;
    setReveal({ token, key, source });
  };

  const onRevealDone = () => {
    if (reveal && reveal.source === 'create') {
      message.success(`API key ${reveal.key.name} created`);
    }
    setReveal(null);
    load();
  };

  const now = Date.now();
  const rows = keys ? sortKeys(visibleKeys(keys, showRevoked), now) : [];

  return (
    <Card
      title="API keys"
      loading={keys === null && !loadError}
      extra={(
        <Button type="primary" onClick={() => setCreateVisible(true)}>+ New key</Button>
      )}
    >
      {loadError ? (
        <Alert
          type="error"
          showIcon
          message="Could not load your API keys"
          description={loadError}
          action={(
            <Button size="small" danger onClick={load}>Retry</Button>
          )}
        />
      ) : (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            <Text type="secondary">
              Keys that need attention are listed first: full-access, expiring, unused.
            </Text>
            {keys && keys.some(k => k.revoked_at) && (
              <Button type="link" size="small" onClick={() => setShowRevoked(!showRevoked)}>
                {showRevoked ? 'Hide revoked' : 'Show revoked'}
              </Button>
            )}
          </div>
          <KeyTable
            keys={rows}
            now={now}
            loading={keys === null}
            onRotate={setRotateRow}
            onRevoke={revoke}
            onCreateFirst={() => setCreateVisible(true)}
          />
        </>
      )}

      <CreateKeyModal
        visible={createVisible}
        onClose={() => setCreateVisible(false)}
        onCreated={(body) => { setCreateVisible(false); showReveal(body, 'create'); }}
      />

      <RotateModal
        keyRow={rotateRow}
        onClose={() => setRotateRow(null)}
        onRotated={(body) => { setRotateRow(null); showReveal(body, 'rotate'); }}
      />

      <RevealKeyModal reveal={reveal} onDone={onRevealDone} />
    </Card>
  );
};

ApiKeys.propTypes = {};

export default ApiKeys;
