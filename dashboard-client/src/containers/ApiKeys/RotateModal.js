import React, { useState } from 'react';
import PropTypes from 'prop-types';
import {
  Modal, Alert, Button, Typography,
} from 'antd';
import api from '../../services/api';
import { parseApiError } from './format';

const { Text } = Typography;

/*
 * Rotate confirm (design §1.6). No grace period on the old secret — it dies
 * the moment this replica evicts it — so the copy says what to do if a script
 * cannot be updated right away: mint a second key instead.
 */
const RotateModal = ({ keyRow, onClose, onRotated }) => {
  const visible = !!keyRow;
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState(null);

  const close = () => {
    setRotating(false);
    setError(null);
    onClose();
  };

  const rotate = async () => {
    setRotating(true);
    setError(null);
    try {
      const res = await api.fetcher({
        path: `/auth/api-keys/${keyRow.public_id}/rotate`,
        method: 'POST',
      });
      const rotated = await res.json();
      setRotating(false);
      setError(null);
      onRotated(rotated);
    } catch (err) {
      setError(parseApiError(err, 'Could not rotate the API key'));
      setRotating(false);
    }
  };

  return (
    <Modal
      title={keyRow ? `Rotate "${keyRow.name}"` : 'Rotate'}
      visible={visible}
      onCancel={close}
      footer={[
        <Button key="cancel" onClick={close}>Cancel</Button>,
        <Button key="rotate" type="primary" loading={rotating} onClick={rotate}>
          Rotate key
        </Button>,
      ]}
    >
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}

      <p style={{ marginBottom: 8 }}>
        Rotating gives this key a brand-new secret. The name, scopes and id stay the same,
        and the key is good for another 365 days.
      </p>
      <Text type="secondary">
        The old secret stops working immediately. If a script uses this key and you cannot
        update it right away, create a second key instead and revoke this one later.
      </Text>
    </Modal>
  );
};

RotateModal.propTypes = {
  keyRow: PropTypes.shape({
    public_id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
  }),
  onClose: PropTypes.func.isRequired,
  onRotated: PropTypes.func.isRequired,
};

RotateModal.defaultProps = { keyRow: null };

export default RotateModal;
