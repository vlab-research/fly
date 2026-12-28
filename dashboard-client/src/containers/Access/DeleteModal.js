import React, { useState } from 'react';
import PropTypes from 'prop-types';
import {
  Alert, Button, Modal, Typography,
} from 'antd';
import api from '../../services/api';
import { parseApiError } from '../ApiKeys/format';
import { deleteCopy, errorCode } from './services';
import useReturnFocus from './useReturnFocus';

const { Paragraph, Text } = Typography;

const DeleteModal = ({
  section, row, hasOthers, onClose, onDeleted,
}) => {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);
  useReturnFocus();

  const copy = deleteCopy(section, row, hasOthers);

  const remove = async () => {
    setDeleting(true);
    setError(null);
    try {
      await api.fetcher({
        path: '/credentials', method: 'DELETE', body: { entity: section.entity, key: row.key },
      });
      onDeleted(`"${row.name === '—' ? row.key : row.name}" deleted.`);
    } catch (err) {
      if (errorCode(err) === 'not_found') {
        onDeleted(`"${row.name}" was already deleted.`);
        return;
      }
      setError(parseApiError(err, 'Please try again.'));
      setDeleting(false);
    }
  };

  return (
    <Modal
      visible
      title={copy.title}
      onCancel={onClose}
      closable={!deleting}
      keyboard={!deleting}
      maskClosable={!deleting}
      footer={[
        <Button key="cancel" autoFocus disabled={deleting} onClick={onClose}>Cancel</Button>,
        <Button key="delete" type="primary" danger loading={deleting} onClick={remove}>{copy.button}</Button>,
      ]}
    >
      {error && (
        <Alert type="error" showIcon message={`Could not delete. ${error}`} style={{ marginBottom: 16 }} />
      )}
      <Paragraph strong>{copy.detail}</Paragraph>
      <Paragraph>{copy.body}</Paragraph>
      {copy.hint && <Text type="secondary">{copy.hint}</Text>}
    </Modal>
  );
};

DeleteModal.propTypes = {
  section: PropTypes.shape({ entity: PropTypes.string.isRequired }).isRequired,
  row: PropTypes.shape({
    key: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
  }).isRequired,
  hasOthers: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onDeleted: PropTypes.func.isRequired,
};

export default DeleteModal;
