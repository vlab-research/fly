import React from 'react';
import PropTypes from 'prop-types';
import {
  Table, Tag, Tooltip, Typography, Button, Space, Popconfirm, Empty,
} from 'antd';
import {
  relativeTime, expiryText, isExpiringSoon, isExpired, scopesSummary,
} from './format';

const { Text } = Typography;

const absoluteDate = d => new Date(d).toLocaleDateString();

// The public id handle — `fly_` + the id the management routes address. It is
// not the secret; the list response never carries the secret.
const KeyCell = ({ public_id: id }) => (
  <Tooltip title="This id identifies the key; it is not the secret.">
    <Text code copyable={{ text: `fly_${id}`, tooltips: ['Copy id', 'Copied'] }}>
      {`fly_${id}`}
    </Text>
  </Tooltip>
);

KeyCell.propTypes = { public_id: PropTypes.string.isRequired };

const ScopesCell = ({ scopes }) => {
  const summary = scopesSummary(scopes);
  if (summary.kind === 'full') {
    return <Tag color="red">Full access</Tag>;
  }
  if (summary.kind === 'study') {
    return (
      <Tooltip title={`Everything except API key management: ${scopes.join(', ')}`}>
        <Tag color="geekblue">Full study management</Tag>
      </Tooltip>
    );
  }
  const shown = summary.scopes.slice(0, 3).map(s => <Tag key={s}>{s}</Tag>);
  const rest = summary.scopes.slice(3);
  return (
    <Space size={4}>
      {shown}
      {rest.length > 0 && (
        <Tooltip title={rest.join(', ')}>
          <Tag>
+
            {rest.length}
            {' '}
more
          </Tag>
        </Tooltip>
      )}
    </Space>
  );
};

ScopesCell.propTypes = { scopes: PropTypes.arrayOf(PropTypes.string).isRequired };

const LastUsedCell = ({ last_used_at: used, now }) => {
  if (!used) return <Tag>Never used</Tag>;
  const days = (now - new Date(used).getTime()) / (24 * 60 * 60 * 1000);
  if (days > 30) return <Tag>Unused 30d+</Tag>;
  return <Text type="secondary">{relativeTime(used, now)}</Text>;
};

LastUsedCell.propTypes = {
  last_used_at: PropTypes.string,
  now: PropTypes.number.isRequired,
};

LastUsedCell.defaultProps = { last_used_at: null };

const ExpiresCell = ({ row, now }) => {
  if (isExpired(row, now)) {
    return (
      <Tooltip title={absoluteDate(row.expires_at)}>
        <Tag color="volcano">{expiryText(row, now)}</Tag>
      </Tooltip>
    );
  }
  if (isExpiringSoon(row, now)) {
    return (
      <Tooltip title={absoluteDate(row.expires_at)}>
        <Tag color="orange">
Expires
          {expiryText(row, now)}
        </Tag>
      </Tooltip>
    );
  }
  return (
    <Tooltip title={absoluteDate(row.expires_at)}>
      <span>{expiryText(row, now)}</span>
    </Tooltip>
  );
};

ExpiresCell.propTypes = {
  row: PropTypes.shape({ expires_at: PropTypes.string }).isRequired,
  now: PropTypes.number.isRequired,
};

const ActionsCell = ({ row, onRotate, onRevoke }) => {
  if (row.revoked_at) return null; // history, not a key to act on
  return (
    <Space>
      <Button size="small" type="link" onClick={() => onRotate(row)}>Rotate</Button>
      <Popconfirm
        title={`Revoke "${row.name}"?`}
        description="It stops working within a minute — any script or agent using it will get 401s."
        okText="Revoke"
        okButtonProps={{ danger: true }}
        onConfirm={() => onRevoke(row)}
      >
        <Button danger size="small" type="link">Revoke</Button>
      </Popconfirm>
    </Space>
  );
};

ActionsCell.propTypes = {
  row: PropTypes.shape({
    name: PropTypes.string.isRequired,
    revoked_at: PropTypes.string,
  }).isRequired,
  onRotate: PropTypes.func.isRequired,
  onRevoke: PropTypes.func.isRequired,
};

const byName = (a, b) => String(a.name).localeCompare(String(b.name));
const byCreated = (a, b) => new Date(a.created_at) - new Date(b.created_at);
const byExpires = (a, b) => new Date(a.expires_at) - new Date(b.expires_at);
const byLastUsed = (a, b) => new Date(a.last_used_at || 0) - new Date(b.last_used_at || 0);
const asDate = d => new Date(d).toLocaleDateString();

/*
 * The key table (design §1.2). Sorting is problem-first (format.js sortKeys,
 * applied by the parent); each column keeps its own sorter so the user can
 * escape it. Revoked rows render dimmed with no actions (§1.8).
 */
const KeyTable = ({
  keys, now, onRotate, onRevoke, onCreateFirst, loading,
}) => {
  const renderKey = id => <KeyCell public_id={id} />;
  const renderScopes = scopes => <ScopesCell scopes={scopes} />;
  const renderLastUsed = used => <LastUsedCell last_used_at={used} now={now} />;
  const renderExpires = (text, row) => <ExpiresCell row={row} now={now} />;
  const renderActions = (text, row) => (
    <ActionsCell row={row} onRotate={onRotate} onRevoke={onRevoke} />
  );

  const columns = [
    {
      title: 'Name', dataIndex: 'name', key: 'name', sorter: byName,
    },
    {
      title: 'Key', dataIndex: 'public_id', key: 'public_id', render: renderKey,
    },
    {
      title: 'Scopes', dataIndex: 'scopes', key: 'scopes', render: renderScopes,
    },
    {
      title: 'Created', dataIndex: 'created_at', key: 'created_at', render: asDate, sorter: byCreated,
    },
    {
      title: 'Last used', dataIndex: 'last_used_at', key: 'last_used_at', render: renderLastUsed, sorter: byLastUsed,
    },
    {
      title: 'Expires', key: 'expires', render: renderExpires, sorter: byExpires,
    },
    {
      title: '',
      key: 'actions',
      width: 200,
      fixed: 'right',
      render: renderActions,
    },
  ];

  return (
    <Table
      rowKey="public_id"
      columns={columns}
      dataSource={keys}
      loading={loading}
      pagination={{ pageSize: 20 }}
      scroll={{ x: 960 }}
      rowClassName={row => (row.revoked_at ? 'key-row-revoked' : '')}
      locale={{
        emptyText: (
          <Empty
            description={(
              <>
                No API keys yet. Create one to connect a script or AI agent — see
                {' '}
                <a href="https://vlab.digital/docs/agents/" target="_blank" rel="noopener noreferrer">
                  Connecting an Agent
                </a>
.
              </>
            )}
          >
            <Button type="link" onClick={onCreateFirst}>Create your first key</Button>
          </Empty>
        ),
      }}
    />
  );
};

KeyTable.propTypes = {
  keys: PropTypes.arrayOf(PropTypes.shape({
    public_id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    revoked_at: PropTypes.string,
  })).isRequired,
  now: PropTypes.number.isRequired,
  onRotate: PropTypes.func.isRequired,
  onRevoke: PropTypes.func.isRequired,
  onCreateFirst: PropTypes.func.isRequired,
  loading: PropTypes.bool,
};

KeyTable.defaultProps = { loading: false };

export default KeyTable;
