import React, { useState, useEffect } from 'react';
import {
  Card, Table, Alert, Button, Typography,
} from 'antd';
import { Link } from 'react-router-dom';
import api from '../../services/api';
import Typeform from '../../services/typeform';
import { accountProvider, isD360Account } from '../WhatsApp360dialog/d360Connect';
import { parseApiError } from '../ApiKeys/format';
import { serviceRows } from './serviceRows';

const { Text } = Typography;

/*
 * The connected-services card of the Access page (plan §1.5 / Option C), at
 * TODAY's fidelity by design: type, label, account id, connected date, and
 * the existing connect flows, which for Reloadly and Secrets also update an
 * entry in place. The •••• hint, last-updated and Disconnect wait for Phase
 * 2's management API — this card states that rather than implying it.
 *
 * Which rows there are, and what each one's button does: serviceRows.js.
 */
const SERVICE_CONFS = [
  {
    type: 'Messenger',
    to: '/connect/facebook-messenger',
    entity: 'facebook_page',
    label: c => (c.details && c.details.name) || c.key,
    account: c => c.key,
  },
  {
    type: 'WhatsApp',
    to: '/connect/whatsapp',
    entity: 'whatsapp_business',
    label: c => (c.details && c.details.display_phone_number) || c.key,
    account: c => c.key,
    includes: c => accountProvider(c) === 'meta',
  },
  {
    type: 'WhatsApp (360dialog)',
    to: '/connect/whatsapp-360dialog',
    entity: 'whatsapp_business',
    label: c => (c.details && c.details.display_phone_number) || c.key,
    account: c => c.key,
    includes: isD360Account,
  },
  {
    type: 'Reloadly',
    to: '/connect/reloadly',
    entity: 'reloadly',
    editable: true,
    label: c => c.key,
    account: () => '—',
  },
  {
    type: 'Secrets',
    to: '/connect/secrets',
    entity: 'secrets',
    editable: true,
    label: c => c.key,
    account: () => '—',
  },
];

// Typeform's connect action is the OAuth redirect, not a route. It always goes
// through Typeform's consent screen, so reconnecting replaces a token that has
// expired or predates a scope Fly now asks for.
const TYPEFORM_CONF = {
  type: 'Typeform',
  entity: 'typeform_token',
  label: () => 'Typeform account',
  account: () => '—',
  connect: () => Typeform.typeformAuthorization('/'),
};

const ServicesCard = () => {
  const [credentials, setCredentials] = useState(null);
  const [loadError, setLoadError] = useState(null);

  const load = async () => {
    setLoadError(null);
    try {
      const res = await api.fetcher({ path: '/credentials' });
      setCredentials(await res.json());
    } catch (err) {
      setLoadError(parseApiError(err, 'Could not load your connected services'));
    }
  };

  useEffect(() => { load(); }, []);

  if (loadError) {
    return (
      <Card title="Connected services" style={{ marginTop: 24 }}>
        <Alert
          type="error"
          showIcon
          message="Could not load your connected services"
          description={loadError}
          action={<Button size="small" danger onClick={load}>Retry</Button>}
        />
      </Card>
    );
  }

  const rows = serviceRows([...SERVICE_CONFS, TYPEFORM_CONF], credentials);

  const renderConnect = (text, row) => (
    row.connect
      ? (
        <Button type="link" size="small" onClick={row.connect}>
          {row.action}
        </Button>
      )
      : (
        <Link to={row.to}>
          <Button type="link" size="small">{row.action}</Button>
        </Link>
      )
  );

  const columns = [
    { title: 'Type', dataIndex: 'type', key: 'type' },
    { title: 'Label', dataIndex: 'label', key: 'label' },
    { title: 'Account', dataIndex: 'account', key: 'account' },
    { title: 'Connected', dataIndex: 'connected', key: 'connected' },
    {
      title: '',
      key: 'actions',
      width: 120,
      render: renderConnect,
    },
  ];

  return (
    <Card
      title="Connected services"
      style={{ marginTop: 24 }}
      loading={credentials === null}
    >
      <Table
        rowKey="key"
        columns={columns}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: ' ' }}
      />
      <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
        API keys grant access into Fly; these services grant access out of it — to
        Messenger, WhatsApp, Reloadly and more.
      </Text>
      <Alert
        type="info"
        showIcon
        style={{ marginTop: 12 }}
        message="Disconnecting accounts and seeing last-updated arrive provider by provider."
      />
    </Card>
  );
};

ServicesCard.propTypes = {};

export default ServicesCard;
