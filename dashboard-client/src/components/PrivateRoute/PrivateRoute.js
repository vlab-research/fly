import React, { useState, useEffect } from 'react';
import PropTypes from 'prop-types';
import { Route, Redirect } from 'react-router-dom';
import { Navbar } from '..';
import { Layout, Spin } from 'antd';
import VerifyEmail from '../VerifyEmail';
import { routeGate } from '../../services/auth/emailVerification';

const { Header, Content } = Layout;

const PrivateRoute = ({ component: Component, auth, ...rest }) => {
  const [, forceUpdate] = useState(0);

  useEffect(() => auth.subscribe(() => forceUpdate(n => n + 1)), [auth]);

  const gate = () => routeGate({
    authenticated: auth.isAuthenticated(),
    renewing: Boolean(auth.renewing),
    emailVerified: auth.hasVerifiedEmail(),
  });

  return (
    <Route
      {...rest}
      render={(props) => {
        switch (gate()) {
          case 'page':
            return (
              <>
                <Header style={{ background: '#fff' }}>
                  <Navbar auth={auth} />
                </Header>
                <Content style={{ display: 'flex', flexDirection: 'column' }}>
                  <Component {...props} />
                </Content>
              </>
            );
          case 'verify-email':
            return <VerifyEmail auth={auth} />;
          case 'renewing':
            return <Spin size="large" style={{ margin: '45vh auto' }} />;
          default:
            return <Redirect to={{ pathname: '/login' }} />;
        }
      }}
    />
  );
};

PrivateRoute.propTypes = {
  component: PropTypes.func.isRequired,
  auth: PropTypes.objectOf(PropTypes.any).isRequired,
};

export default PrivateRoute;
