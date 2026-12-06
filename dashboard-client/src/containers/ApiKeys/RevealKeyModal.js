import React from 'react';
import PropTypes from 'prop-types';
import {
  Modal, Alert, Button, Typography, message,
} from 'antd';
import { expiryText } from './format';

const { Text } = Typography;

/*
 * The one-time secret view (design §1.5 — the L2 fix). Dismissal is only via
 * Done: no close X, no mask click, no Esc, so an accidental click cannot lose
 * the key. There is no acknowledgement checkbox — a lost key is cheap to
 * recover (rotate or recreate), so gating Done adds friction, not safety.
 */
const RevealKeyModal = ({ reveal, onDone }) => {
  const visible = !!reveal;
  const token = reveal && reveal.token;
  const keyRow = reveal && reveal.key;

  const copy = () => {
    if (!token) return;
    const { clipboard } = navigator;
    if (clipboard && clipboard.writeText) {
      clipboard.writeText(token)
        .then(() => message.success('Key copied — paste it into your agent config'))
        .catch(() => message.error('Copy failed — select the key text and copy it manually'));
    } else {
      message.error('Copy failed — select the key text and copy it manually');
    }
  };

  return (
    <Modal
      title="Your new API key"
      visible={visible}
      closable={false}
      maskClosable={false}
      keyboard={false}
      footer={[
        <Button key="done" type="primary" onClick={onDone}>Done</Button>,
      ]}
    >
      <Alert
        type="warning"
        showIcon
        message="This is the only time you'll see this key. If you lose it, you'll have to rotate it or create a new one."
        style={{ marginBottom: 16 }}
      />

      <div
        onClick={copy}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') copy();
        }}
        role="button"
        tabIndex={0}
        style={{
          border: '1px solid #d9d9d9',
          borderRadius: 2,
          padding: '8px 12px',
          marginBottom: 16,
          cursor: 'pointer',
          wordBreak: 'break-all',
        }}
      >
        <Text code copyable={{ text: token, tooltips: ['Copy key', 'Copied'] }}>
          {token}
        </Text>
      </div>

      {keyRow && (
        <>
          <div>
            <Text type="secondary">Scope: </Text>
            {keyRow.scopes && keyRow.scopes.join(', ')}
          </div>
          <div>
            <Text type="secondary">Expires: </Text>
            {new Date(keyRow.expires_at).toLocaleDateString()}
            {' '}
            (
            {expiryText(keyRow, Date.now())}
)
          </div>
        </>
      )}
    </Modal>
  );
};

RevealKeyModal.propTypes = {
  // { token, key, source: 'create' | 'rotate' } — set by the card when a
  // secret has just been minted and must be shown exactly once.
  reveal: PropTypes.shape({
    token: PropTypes.string,
    source: PropTypes.string,
    key: PropTypes.shape({
      scopes: PropTypes.arrayOf(PropTypes.string),
      expires_at: PropTypes.string,
    }),
  }),
  onDone: PropTypes.func.isRequired,
};

RevealKeyModal.defaultProps = { reveal: null };

export default RevealKeyModal;
