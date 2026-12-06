import React from 'react';
import PropTypes from 'prop-types';
import { Link } from 'react-router-dom';
import { Button, Menu } from 'antd';

const Navbar = ({ auth }) => {
  const isAuth = auth.isAuthenticated();

  return (
    <Menu mode="horizontal" selectedKeys={[]} style={{ lineHeight: '64px' }}>
      <Menu.Item>
        <Link to="/">Access</Link>
      </Menu.Item>
      <Menu.Item>
        <Link to="/surveys">Surveys</Link>
      </Menu.Item>
      <Menu.Item>
        <Link to="/bails">Bails</Link>
      </Menu.Item>
      <Menu.Item>
        <Link to="/media">Media</Link>
      </Menu.Item>
      <Menu.Item>
        <Link to="/message-templates">Message Templates</Link>
      </Menu.Item>
      <Menu.Item>
        <Link to="/tickets">Support</Link>
      </Menu.Item>
      <Menu.Item style={{ marginLeft: 'auto' }}>
        <Button onClick={isAuth ? auth.logout : auth.login} type="normal" size="large">
          {isAuth ? 'Logout' : 'Login'}
        </Button>
      </Menu.Item>
    </Menu>
  );
};

Navbar.propTypes = {
  auth: PropTypes.objectOf(PropTypes.any).isRequired,
};

export default Navbar;
