import React, { useState, useEffect } from 'react';
import PropTypes from 'prop-types';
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

const indexColumn = {
  title: '#',
  key: 'index',
  render: (_, __, index) => index + 1,
  width: 60,
};

const userColumns = [
  indexColumn,
  {
    title: 'User ID',
    dataIndex: 'id',
    key: 'id',
    render: renderUserID,
  },
];

const sentColumns = [
  indexColumn,
  {
    title: 'User ID',
    dataIndex: 'userid',
    key: 'userid',
    render: renderUserID,
  },
  { title: 'Page ID', dataIndex: 'pageid', key: 'pageid' },
];

const failedColumns = [
  ...sentColumns,
  {
    title: 'Attempted',
    dataIndex: 'attempted_at',
    key: 'attempted_at',
    render: ts => (ts ? new Date(ts).toLocaleString() : '-'),
  },
  { title: 'Error', dataIndex: 'error', key: 'error' },
];

const PAGE_SIZE = 100;

const attemptKey = row => `${row.userid}:${row.pageid}`;

// One server-paged list of a run's attempts. `total` is the event's own count,
// which is what the pager needs; the rows are fetched a page at a time.
const AttemptsCard = ({
  userId, bailId, eventId, status, total, title, columns, emptyText, style,
}) => {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(null);
    const path = `/users/${userId}/bails/${bailId}/events/${eventId}/attempts`
      + `?status=${status}&limit=${PAGE_SIZE}&offset=${(page - 1) * PAGE_SIZE}`;
    api.fetcher({ path })
      .then(res => res.json())
      .then((body) => { if (current) setRows(attemptRows(body)); })
      .catch((err) => {
        console.error(err); // eslint-disable-line no-console
        if (current) setError('Failed to load the per-user results');
      })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [userId, bailId, eventId, status, page]);

  const count = typeof total === 'number' ? total : rows.length;

  return (
    <Card title={`${title} (${countOrDash(total)})`} style={style}>
      {error && <Alert type="error" message={error} style={{ marginBottom: 16 }} />}
      {!error && !loading && count === 0
        ? <Text type="secondary">{emptyText}</Text>
        : (
          <Table
            columns={columns}
            dataSource={rows}
            rowKey={attemptKey}
            loading={loading}
            size="small"
            pagination={{
              current: page,
              pageSize: PAGE_SIZE,
              total: count,
              showSizeChanger: false,
              onChange: setPage,
            }}
          />
        )}
    </Card>
  );
};

AttemptsCard.propTypes = {
  userId: PropTypes.string.isRequired,
  bailId: PropTypes.string.isRequired,
  eventId: PropTypes.string.isRequired,
  status: PropTypes.oneOf(['sent', 'failed']).isRequired,
  total: PropTypes.number,
  title: PropTypes.string.isRequired,
  columns: PropTypes.arrayOf(PropTypes.object).isRequired,
  emptyText: PropTypes.string.isRequired,
  style: PropTypes.object,
};

AttemptsCard.defaultProps = {
  total: null,
  style: undefined,
};

const legacyIDs = event => (
  event.execution_results && event.execution_results.user_ids
    ? event.execution_results.user_ids
    : []
);

const BailEventDetail = () => {
  const { bailId, eventId } = useParams();
  const history = useHistory();
  const [event, setEvent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [userId, setUserId] = useState(null);

  const loadData = async (uid) => {
    try {
      setUserId(uid);
      const eventsRes = await api.fetcher({ path: `/users/${uid}/bails/${bailId}/events` });
      const eventsData = await eventsRes.json();
      const found = (eventsData.events || []).find(e => e.id === eventId);
      if (!found) {
        message.error('Event not found');
      }
      setEvent(found || null);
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

  const bailedUserIDs = legacyIDs(event);
  const userRows = bailedUserIDs.map(id => ({ id, key: id }));
  const attemptProps = {
    userId, bailId, eventId, style: { marginBottom: 24 },
  };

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

        {event.event_type === 'execution' && event.status && event.users_failed > 0 && (
          <AttemptsCard
            {...attemptProps}
            status="failed"
            total={event.users_failed}
            title="Failed"
            columns={failedColumns}
            emptyText="No sends failed in this execution."
          />
        )}

        {event.event_type === 'execution' && event.status && (
          <AttemptsCard
            {...attemptProps}
            status="sent"
            total={event.users_sent}
            title="Sent"
            columns={sentColumns}
            emptyText="No users were sent to in this execution."
          />
        )}

        {event.event_type === 'execution' && !event.status && (
          <Card title={`Bailed User IDs (${bailedUserIDs.length})`}>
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
