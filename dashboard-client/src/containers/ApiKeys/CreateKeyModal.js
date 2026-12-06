import React, { useState } from 'react';
import PropTypes from 'prop-types';
import {
  Modal, Input, Radio, Select, Alert, Button, Typography,
} from 'antd';
import api from '../../services/api';
import {
  PRESETS, KEY_RESOURCES, normalizeCustomScopes, parseApiError,
} from './format';

const { Option, OptGroup } = Select;
const { Text: AntText } = Typography;

const FULL_ACCESS_WARNING = (
  'A full-access key can do everything you can, including mint and revoke '
  + 'other keys. Prefer a scoped key.'
);

/*
 * The create flow (design §1.4). Scope is a ROLE choice, not a free-form
 * list: Full study management is the default, and key management is
 * reachable only through the badged Full access option — there is no quieter
 * path to a mint-capable key.
 *
 * Failures the user is about to fix (name taken, bad scopes) show as a
 * persistent Alert inside the modal, not a toast that vanishes mid-edit.
 */
const CreateKeyModal = ({ visible, onClose, onCreated }) => {
  const [name, setName] = useState('');
  const [presetId, setPresetId] = useState('study');
  const [customScopes, setCustomScopes] = useState([]);
  const [error, setError] = useState(null);
  const [creating, setCreating] = useState(false);

  const preset = PRESETS.find(p => p.id === presetId);

  const reset = () => {
    setName('');
    setPresetId('study');
    setCustomScopes([]);
    setError(null);
    setCreating(false);
  };

  const close = () => {
    reset();
    onClose();
  };

  const create = async () => {
    if (!name.trim()) {
      setError('You must provide a name for the API key');
      return;
    }

    const scopes = presetId === 'custom'
      ? normalizeCustomScopes(customScopes)
      : preset.scopes;
    if (!scopes || !scopes.length) {
      setError('Pick at least one scope — or choose a role preset');
      return;
    }

    setCreating(true);
    setError(null);
    try {
      const res = await api.fetcher({
        path: '/auth/api-keys',
        method: 'POST',
        body: { name: name.trim(), scopes },
      });
      const created = await res.json();
      reset();
      onCreated(created);
    } catch (err) {
      setError(parseApiError(err, 'Could not create the API key'));
      setCreating(false);
    }
  };

  return (
    <Modal
      title="Create a new API key"
      visible={visible}
      onCancel={close}
      footer={[
        <Button key="cancel" onClick={close}>Cancel</Button>,
        <Button key="create" type="primary" loading={creating} onClick={create}>
          Create key
        </Button>,
      ]}
    >
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}

      <AntText type="secondary">Name</AntText>
      <Input
        value={name}
        onChange={e => setName(e.target.value)}
        placeholder="hpv-agent"
        style={{ marginBottom: 4 }}
      />
      <AntText type="secondary" style={{ fontSize: 12 }}>
        Names are unique among your active keys
      </AntText>

      <div style={{ marginTop: 16, marginBottom: 8 }}>
        <AntText type="secondary">Scope</AntText>
        <Radio.Group value={presetId} onChange={e => setPresetId(e.target.value)} style={{ display: 'block' }}>
          {PRESETS.map(p => (
            <Radio key={p.id} value={p.id} style={{ display: 'block', marginBottom: 4 }}>
              {p.label}
            </Radio>
          ))}
        </Radio.Group>
      </div>

      {preset && preset.blurb && (
        <AntText type="secondary" style={{ fontSize: 12 }}>{preset.blurb}</AntText>
      )}

      {presetId === 'custom' && (
        <div style={{ marginTop: 12 }}>
          <Select
            mode="multiple"
            value={customScopes}
            onChange={setCustomScopes}
            placeholder="Pick what this key may do"
            style={{ width: '100%' }}
          >
            {KEY_RESOURCES.map(resource => (
              <OptGroup key={resource} label={resource}>
                <Option value={`${resource}:read`}>{`${resource}:read`}</Option>
                <Option value={`${resource}:write`}>{`${resource}:write`}</Option>
              </OptGroup>
            ))}
          </Select>
          <AntText type="secondary" style={{ fontSize: 12 }}>
            Write implies read on the same resource. Key management is not
            offered — only Full access grants it.
          </AntText>
        </div>
      )}

      {presetId === 'full' && (
        <Alert type="warning" showIcon message={FULL_ACCESS_WARNING} style={{ marginTop: 12 }} />
      )}

      <div style={{ marginTop: 16 }}>
        <AntText>Expires in 365 days</AntText>
        <AntText type="secondary" style={{ display: 'block', fontSize: 12 }}>
          Every key lives one year — there is nothing to choose here
        </AntText>
      </div>
    </Modal>
  );
};

CreateKeyModal.propTypes = {
  visible: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onCreated: PropTypes.func.isRequired,
};

export default CreateKeyModal;
