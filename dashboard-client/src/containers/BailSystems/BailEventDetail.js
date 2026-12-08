import React, { useState, useEffect } from 'react';
import { useParams, useHistory } from 'react-router-dom';
import {
  Layout, Card, Descriptions, Tag, Table, Typography, Button, message, Alert,
} from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import api from '../../services/api';
import { Loading } from '../../components/UI';
import {
  STATUS_COLORS, countOrDash, attemptRows,
} from './bailRun';

const { Content } = Layout;
const { Text } = Typography;

// eslint-disable-next-line react/display-name
const renderUserID = id => <Text code copyable>{id}</Text>;

const userColumns = [
  {
    title: '#',
    key: 'index',
    render: (_, __, index) => index + 1,
    width: 60,
  },
  {
    title: 'User ID',
    dataIndex: 'id',
    key: 'id',
    render: renderUserID,
  },
];

const failedColumns = [
  ...userColumns.map(col => (col.key === 'id' ? { ...col, dataIndex: 'userid', key: 'userid' } : col)),
  { title: 'Page ID', dataIndex: 'pageid', key: 'pageid' },
  {
    title: 'Attempted',
    dataIndex: 'attempted_at',
    key: 'attempted_at',
    render: ts => (ts ? new Date(ts).toLocaleString() : '-'),
  },
  { title: 'Error', dataIndex: 'error', key: 'error' },
];

const ATTEMPTS_PAGE = 1000;

const legacyIDs = event => (
  event.execution_results && event.execution_results.user_ids
    ? event.execution_results.user_ids
    : []
);

// Pages through the attempts endpoint until a short page comes back.
const fetchAttempts = async (userId, bailId, eventId, status) => {
  const rows = [];
  for (let offset = 0; ; offset += ATTEMPTS_PAGE) {
    const path = `/users/${userId}/bails/${bailId}/events/${eventId}/attempts`
      + `?status=${status}&limit=${ATTEMPTS_PAGE}&offset=${offset}`;
    // eslint-disable-next-line no-await-in-loop
    const res = await api.fetcher({ path });
    // eslint-disable-next-line no-await-in-loop
    const page = attemptRows(await res.json());
    rows.push(...page);
    if (page.length < ATTEMPTS_PAGE) return rows;
  }
};

const BailEventDetail = () => {
  const { bailId, eventId } = useParams();
  const history = useHistory();
  const [event, setEvent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sent, setSent] = useState(null);
  const [failed, setFailed] = useState([]);

  // A run without a status predates attempt rows; its ids live in the event.
  // The same fallback covers an attempts endpoint that is not deployed.
  const loadAttempts = async (userId, found) => {
    if (!found.status) {
      setSent(legacyIDs(found));
      return;
    }
    try {
      const [sentRows, failedRows] = await Promise.all([
        fetchAttempts(userId, bailId, eventId, 'sent'),
        fetchAttempts(userId, bailId, eventId, 'failed'),
      ]);
      setSent(sentRows.map(row => row.userid));
      setFailed(failedRows);
    } catch (err) {
      console.error(err); // eslint-disable-line no-console
      message.error('Failed to load the per-user results');
      setSent(legacyIDs(found));
    }
  };

  const loadData = async (userId) => {
    try {
      const eventsRes = await api.fetcher({ path: `/users/${userId}/bails/${bailId}/events` });
      const eventsData = await eventsRes.json();
      const found = (eventsData.events || []).find(e => e.id === eventId);
      if (!found) {
        message.error('Event not found');
      }
      setEvent(found || null);
      if (found) await loadAttempts(userId, found);
    } catch (err) {
      message.error('Failed to load event');
      console.error(err); // eslint-disable-line no-console
    } finally {
      setLoading(false);
    }
  };

  const loadUser = async () => {
    try {
      const res = await api.fetcher({ path: '/users', method: 'POST', body: {} });
      const user = await res.json();
      await loadData(user.id);
    } catch (err) {
      message.error('Failed to load user');
      console.error(err); // eslint-disable-line no-console
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUser();
  }, []);

  if (loading) return <Loading>Loading event...</Loading>;

  if (!event) {
    return (
      <Layout>
        <Content style={{ padding: '30px' }}>
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => history.push(`/bails/${bailId}/events`)}
            style={{ marginBottom: 16 }}
          >
            Back to Events
          </Button>
          <Alert type="error" message="Event not found" />
        </Content>
      </Layout>
    );
  }

  const bailedUserIDs = sent || [];

  const userRows = bailedUserIDs.map(id => ({ id, key: id }));

  return (
    <Layout>
      <Content style={{ padding: '30px' }}>
        <Button
          icon={<ArrowLeftOutlined />}
          onClick={() => history.push(`/bails/${bailId}/events`)}
          style={{ marginBottom: 16 }}
        >
          Back to Events
        </Button>

        <Card title="Event Details" style={{ marginBottom: 24 }}>
          <Descriptions bordered column={2}>
            <Descriptions.Item label="Event ID" span={2}>
              <Text code>{event.id}</Text>
            </Descriptions.Item>
            <Descriptions.Item label="Timestamp">
              {new Date(event.timestamp).toLocaleString()}
            </Descriptions.Item>
            <Descriptions.Item label="Event Type">
              <Tag color={event.event_type === 'execution' ? 'green' : 'red'}>
                {event.event_type}
              </Tag>
            </Descriptions.Item>
            <Descriptions.Item label="Users Matched">
              {event.users_matched}
            </Descriptions.Item>
            <Descriptions.Item label="Users Bailed">
              {event.users_bailed}
            </Descriptions.Item>
            {event.status && (
              <>
                <Descriptions.Item label="Status">
                  <Tag color={STATUS_COLORS[event.status] || 'default'}>{event.status}</Tag>
                </Descriptions.Item>
                <Descriptions.Item label="Finished">
                  {event.finished_at ? new Date(event.finished_at).toLocaleString() : '-'}
                </Descriptions.Item>
                <Descriptions.Item label="Targeted">
                  {countOrDash(event.users_targeted)}
                </Descriptions.Item>
                <Descriptions.Item label="Sent">
                  {countOrDash(event.users_sent)}
                </Descriptions.Item>
                <Descriptions.Item label="Failed">
                  {countOrDash(event.users_failed)}
                </Descriptions.Item>
                <Descriptions.Item label="Not Reached">
                  {countOrDash(event.users_not_reached)}
                </Descriptions.Item>
              </>
            )}
            {event.error && (
              <Descriptions.Item label="Error" span={2}>
                <Text type="danger">{event.error.message || JSON.stringify(event.error)}</Text>
              </Descriptions.Item>
            )}
          </Descriptions>
        </Card>

        {event.event_type === 'execution' && failed.length > 0 && (
          <Card title={`Failed (${failed.length})`} style={{ marginBottom: 24 }}>
            <Table
              columns={failedColumns}
              dataSource={failed}
              rowKey={row => `${row.userid}:${row.pageid}`}
              pagination={{ pageSize: 100 }}
              size="small"
            />
          </Card>
        )}

        {event.event_type === 'execution' && (
          <Card title={`${event.status ? 'Sent' : 'Bailed'} User IDs (${bailedUserIDs.length})`}>
            {bailedUserIDs.length === 0
              ? <Text type="secondary">No users were bailed in this execution.</Text>
              : (
                <Table
                  columns={userColumns}
                  dataSource={userRows}
                  rowKey="id"
                  pagination={{ pageSize: 100 }}
                  size="small"
                />
              )}
          </Card>
        )}
      </Content>
    </Layout>
  );
};

export default BailEventDetail;
