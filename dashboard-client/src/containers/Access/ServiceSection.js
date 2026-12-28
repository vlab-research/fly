import React, { useEffect, useRef } from 'react';
import PropTypes from 'prop-types';
import {
  Alert, Button, Card, Dropdown, Menu, Space, Table, Typography,
} from 'antd';
import { DownOutlined, PlusOutlined } from '@ant-design/icons';
import { canAdd } from './services';

const { Text } = Typography;

const AddButton = ({ section, disabled, onAdd }) => {
  const { label, options } = section.add;
  if (!options) {
    return (
      <Button type="primary" icon={<PlusOutlined />} disabled={disabled} onClick={() => onAdd(section.add)}>
        {label}
      </Button>
    );
  }

  const menu = (
    <Menu>
      {options.map(o => <Menu.Item key={o.to} onClick={() => onAdd(o)}>{o.label}</Menu.Item>)}
    </Menu>
  );
  return (
    <Dropdown overlay={menu} trigger={['click']} disabled={disabled}>
      <Button type="primary" icon={<PlusOutlined />}>
        {label}
        <DownOutlined />
      </Button>
    </Dropdown>
  );
};

AddButton.propTypes = {
  section: PropTypes.shape({ add: PropTypes.object.isRequired }).isRequired,
  disabled: PropTypes.bool.isRequired,
  onAdd: PropTypes.func.isRequired,
};

const renderCell = (value, code) => (
  code && value !== '—' ? <Text code copyable>{value}</Text> : value
);

const ServiceSection = ({
  section, rows, loading, notice, onAdd, onAction,
}) => {
  const noticeRef = useRef(null);
  useEffect(() => {
    if (notice && noticeRef.current) noticeRef.current.scrollIntoView({ block: 'center' });
  }, [notice]);

  const renderActions = (text, row) => {
    if (!row.actions.length) return <Text type="secondary">Managed by Virtual Lab</Text>;
    return (
      <Space>
        {row.actions.map(action => (
          <Button
            key={action.id}
            type="link"
            size="small"
            danger={action.id === 'delete'}
            aria-label={`${action.label} ${section.noun} ${row.name === '—' ? row.key : row.name}`}
            onClick={() => onAction(action, row)}
          >
            {action.label}
          </Button>
        ))}
      </Space>
    );
  };

  const columns = [
    ...section.columns.map(({ title, code }, i) => ({
      title, key: title, render: (text, row) => renderCell(row.cells[i], code),
    })),
    { title: 'Last saved', key: 'saved', dataIndex: 'saved' },
    {
      title: '', key: 'actions', align: 'right', render: renderActions,
    },
  ];

  return (
    <Card
      title={<h4 style={{ margin: 0 }}>{section.title}</h4>}
      extra={canAdd(section, rows) && (
        <AddButton section={section} disabled={loading} onAdd={onAdd} />
      )}
      loading={loading}
      style={{ marginTop: 16 }}
      bodyStyle={{ padding: '12px 24px' }}
    >
      {notice && (
        <div ref={noticeRef}>
          <Alert type="warning" showIcon message={notice} style={{ marginBottom: 12 }} />
        </div>
      )}
      <Text type="secondary">{section.description}</Text>
      {rows.length > 0 ? (
        <Table
          rowKey="key"
          size="middle"
          style={{ marginTop: 8 }}
          columns={columns}
          dataSource={rows}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          scroll={{ x: 'max-content' }}
        />
      ) : (
        <div style={{ marginTop: 4 }}>{section.empty}</div>
      )}
    </Card>
  );
};

ServiceSection.propTypes = {
  section: PropTypes.shape({
    title: PropTypes.string.isRequired,
    noun: PropTypes.string.isRequired,
    description: PropTypes.string.isRequired,
    empty: PropTypes.string.isRequired,
    columns: PropTypes.array.isRequired,
  }).isRequired,
  rows: PropTypes.arrayOf(PropTypes.object).isRequired,
  loading: PropTypes.bool.isRequired,
  notice: PropTypes.string,
  onAdd: PropTypes.func.isRequired,
  onAction: PropTypes.func.isRequired,
};

ServiceSection.defaultProps = { notice: null };

export default ServiceSection;
