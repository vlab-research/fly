import React, { useState } from 'react';
import PropTypes from 'prop-types';
import { Alert, Button, Card } from 'antd';

const VerifyEmail = ({ auth }) => {
  const [checking, setChecking] = useState(false);
  const [stillUnverified, setStillUnverified] = useState(false);
  const email = auth.getUserEmail();

  const recheck = async () => {
    setChecking(true);
    const verified = await auth.recheckEmail();
    setChecking(false);
    setStillUnverified(!verified);
  };

  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '15vh 16px' }}>
      <Card title="Verify your email address" style={{ maxWidth: 480 }}>
        <p>
          We sent a verification link to
          {' '}
          <strong>{email || 'your email address'}</strong>
          . Open it, then come back and press Continue.
        </p>
        <p>Didn&apos;t get the email? Ask the Virtual Lab team to resend it.</p>
        {stillUnverified && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 16 }}
            message="Your email is still not verified. Check your inbox and spam folder for the link."
          />
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button type="primary" loading={checking} onClick={recheck}>
            I&apos;ve verified, continue
          </Button>
          <Button onClick={auth.logout}>Sign out</Button>
        </div>
      </Card>
    </div>
  );
};

VerifyEmail.propTypes = {
  auth: PropTypes.objectOf(PropTypes.any).isRequired,
};

export default VerifyEmail;
