import React, { useEffect, useState } from 'react';
import PropTypes from 'prop-types';
import {
  Alert, Button, Form, Input, Modal, Typography,
} from 'antd';
import api from '../../services/api';
import { parseApiError } from '../ApiKeys/format';
import {
  errorCode, findDuplicate, initialValues, savedText, saveRequest,
} from './services';
import useReturnFocus from './useReturnFocus';

const { Paragraph, Text } = Typography;

const FIXED_NAME = 'Surveys use this name, so it can\'t be changed.';

const reloadlyCopy = (updating, name) => ({
  title: updating ? `Update "${name}"` : 'Add Reloadly connection',
  intro: updating
    ? `Paste the new client ID and secret from Reloadly, under Developers. Surveys that use "${name}" will use them.`
    : 'Find both values in Reloadly under Developers.',
  nameHelp: 'Must match the "key" in your survey\'s payment question, usually "default".',
  secretLabel: 'Client secret',
  secretHelp: updating ? 'Enter it even if only the client ID changed.' : null,
  secretError: 'Enter the client secret.',
  note: 'Fly saves these without checking them with Reloadly.',
  submit: updating ? 'Save changes' : 'Add connection',
});

const secretCopy = (updating, name) => ({
  title: updating ? `Update "${name}"` : 'Add secret',
  intro: updating ? null : 'Replacing a saved value? Use Update on that secret instead.',
  nameHelp: 'Use this exact name in your survey, for example << NAME >>. Capital letters matter.',
  secretLabel: updating ? 'New value' : 'Value',
  secretHelp: updating ? 'This replaces the saved value, which Fly can\'t show you.' : null,
  secretError: 'Enter a value.',
  submit: updating ? 'Save changes' : 'Add secret',
});

/*
 * Adds or updates a Reloadly connection or a secret. Moving from add to update
 * keeps what was typed: by then the new key has usually been pasted.
 */
const CredentialFormModal = ({
  target, existing, onClose, onSwitchToUpdate, onSaved,
}) => {
  const [form] = Form.useForm();
  const [initial] = useState(() => initialValues(target, existing));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [duplicate, setDuplicate] = useState(null);
  useReturnFocus();

  const { section, mode, credential } = target;
  const updating = mode === 'update';
  const isReloadly = section.id === 'reloadly';
  const copy = (isReloadly ? reloadlyCopy : secretCopy)(updating, credential && credential.key);

  useEffect(() => {
    if (!updating) return;
    const stored = initialValues(target, existing);
    form.setFieldsValue({ name: stored.name, id: form.getFieldValue('id') || stored.id });
    setDuplicate(null);
    setError(null);
  }, [updating, credential && credential.key]);

  const save = async (values) => {
    if (!updating && findDuplicate(values.name, existing)) {
      setDuplicate(values.name.trim());
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await api.fetcher(saveRequest(target, values));
      onSaved(savedText(target, values));
    } catch (err) {
      const code = errorCode(err);
      if (code === 'duplicate') setDuplicate(values.name.trim());
      else if (code === 'not_found') setError('This no longer exists. Close this and add it again.');
      else setError(`Could not save. ${parseApiError(err, 'Please try again.')}`);
      setSaving(false);
    }
  };

  const updateButton = (key, label) => (
    <Button key={key} type="link" size="small" style={{ paddingLeft: 0 }} onClick={() => onSwitchToUpdate(key)}>{label}</Button>
  );

  // Only names in the loaded list can be opened for updating.
  const duplicateHelp = duplicate && (
    <>
      {`You already have a ${section.noun} named "${duplicate}".`}
      {findDuplicate(duplicate, existing) && updateButton(duplicate, 'Update it instead')}
    </>
  );

  return (
    <Modal
      visible
      title={copy.title}
      onCancel={onClose}
      closable={!saving}
      keyboard={!saving}
      maskClosable={false}
      footer={[
        <Button key="cancel" disabled={saving} onClick={onClose}>Cancel</Button>,
        <Button key="save" type="primary" htmlType="submit" form="credential-form" loading={saving}>
          {copy.submit}
        </Button>,
      ]}
    >
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {isReloadly && !updating && existing.length > 0 && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="Replacing an expired or changed key?"
          description={(
            <>
              Update the existing connection, or your surveys will keep using the old one.
              <div>{existing.map(c => updateButton(c.key, `Update "${c.key}"`))}</div>
            </>
          )}
        />
      )}
      {copy.intro && <Paragraph>{copy.intro}</Paragraph>}
      <Form
        id="credential-form"
        form={form}
        layout="vertical"
        initialValues={initial}
        onFinish={save}
        onValuesChange={(changed) => { if ('name' in changed) setDuplicate(null); }}
      >
        <Form.Item
          name="name"
          label="Name"
          rules={[{ required: true, whitespace: true, message: 'Enter a name.' }]}
          extra={updating ? FIXED_NAME : copy.nameHelp}
          {...(duplicate ? { validateStatus: 'error', help: duplicateHelp } : {})}
        >
          <Input disabled={updating || saving} autoFocus={!updating} autoComplete="off" />
        </Form.Item>
        {isReloadly && (
          <Form.Item
            name="id"
            label="Client ID"
            rules={[{ required: true, whitespace: true, message: 'Enter the client ID.' }]}
          >
            <Input disabled={saving} autoFocus={updating} autoComplete="off" />
          </Form.Item>
        )}
        <Form.Item
          name="secret"
          label={copy.secretLabel}
          rules={[{ required: true, whitespace: true, message: copy.secretError }]}
          extra={copy.secretHelp}
        >
          <Input.Password
            disabled={saving}
            autoFocus={updating && !isReloadly}
            autoComplete="new-password"
          />
        </Form.Item>
      </Form>
      {copy.note && <Text type="secondary">{copy.note}</Text>}
    </Modal>
  );
};

CredentialFormModal.propTypes = {
  target: PropTypes.shape({
    section: PropTypes.object.isRequired,
    mode: PropTypes.oneOf(['add', 'update']).isRequired,
    credential: PropTypes.object,
  }).isRequired,
  existing: PropTypes.arrayOf(PropTypes.object).isRequired,
  onClose: PropTypes.func.isRequired,
  onSwitchToUpdate: PropTypes.func.isRequired,
  onSaved: PropTypes.func.isRequired,
};

export default CredentialFormModal;
