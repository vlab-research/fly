import React, { useEffect, useState } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import {
  Alert, Button, Typography, message,
} from 'antd';
import api from '../../services/api';
import Typeform from '../../services/typeform';
import { parseApiError } from '../ApiKeys/format';
import CredentialFormModal from './CredentialFormModal';
import DeleteModal from './DeleteModal';
import ServiceSection from './ServiceSection';
import {
  FORM_PATHS, SECTIONS, formTarget, missingText, sectionRows, updatePath,
} from './services';

const { Text } = Typography;

/*
 * Everything Fly signs in to on the researcher's behalf, one section per type.
 * Which form is open is held in the URL, so /connect/reloadly?key=default can
 * be sent to someone and opens over this page.
 */
const ConnectedServices = () => {
  const history = useHistory();
  const location = useLocation();
  const [credentials, setCredentials] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [deleting, setDeleting] = useState(null);

  const fetchCredentials = async () => {
    const res = await api.fetcher({ path: '/credentials' });
    setCredentials(await res.json());
  };

  const load = async () => {
    setLoadError(null);
    try {
      await fetchCredentials();
    } catch (err) {
      setLoadError(parseApiError(err, 'Please try again.'));
    }
  };

  useEffect(() => { load(); }, []);

  // The rows stay on screen if this fails: the change itself went through.
  const refresh = async () => {
    try {
      await fetchCredentials();
    } catch (err) {
      message.warning('The list could not be refreshed. Reload the page to see your change.');
    }
  };

  const go = ({ to, oauth }) => {
    if (oauth) Typeform.typeformAuthorization('/');
    // A form opens over this page, so it is not a step to go Back through.
    else if (FORM_PATHS.includes(to.split('?')[0])) history.replace(to);
    else history.push(to);
  };

  const closeForm = () => history.replace('/');

  const heading = (
    <>
      <h3 style={{ marginTop: 32, marginBottom: 0 }}>Connected services</h3>
      <Text type="secondary">Accounts and keys Fly uses to run your surveys.</Text>
    </>
  );

  if (loadError) {
    return (
      <>
        {heading}
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 16 }}
          message="Could not load your connected services"
          description={(
            <>
              <div>{loadError}</div>
              <Button size="small" danger onClick={load} style={{ marginTop: 8 }}>Retry</Button>
            </>
          )}
        />
      </>
    );
  }

  const loading = credentials === null;
  const target = loading ? null : formTarget(location, credentials);
  const missing = target && target.mode === 'missing' ? target : null;

  return (
    <>
      {heading}
      {SECTIONS.map((section) => {
        const rows = sectionRows(section, credentials);
        return (
          <ServiceSection
            key={section.id}
            section={section}
            rows={rows}
            loading={loading}
            notice={missing && missing.section === section
              ? missingText(missing, rows.length > 0) : null}
            onAdd={go}
            onAction={(action, row) => (action.id === 'delete'
              ? setDeleting({ section, row, hasOthers: rows.length > 1 })
              : go(action))}
          />
        );
      })}

      {target && !missing && (
        <CredentialFormModal
          target={target}
          existing={sectionRows(target.section, credentials).map(row => row.credential)}
          onClose={closeForm}
          onSwitchToUpdate={key => history.replace(updatePath(target.section, key))}
          onSaved={(text) => { closeForm(); message.success(text, 6); refresh(); }}
        />
      )}

      {deleting && (
        <DeleteModal
          {...deleting}
          onClose={() => setDeleting(null)}
          onDeleted={(text) => { setDeleting(null); message.success(text); refresh(); }}
        />
      )}
    </>
  );
};

export default ConnectedServices;
