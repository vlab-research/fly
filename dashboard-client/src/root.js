import React from 'react';

import {
  Router, Route, Switch, Redirect,
} from 'react-router-dom';
import { Layout } from 'antd';
import {
  App, LoginScreen, Surveys, CreateExport, CreateChatLogExport, CreateFullMessagesExport,
} from './containers';
import {
  BailSystems, BailForm, BailEvents, BailEventDetail,
} from './containers/BailSystems';
import { PrivateRoute, Spinner } from './components';
import { TypeformCreateAuth } from './components/TypeformCreate/TypeformCreate';
import { Auth, History } from './services';
import FacebookPages from './containers/FacebookPages';
import WhatsAppEmbedded from './containers/WhatsAppEmbedded';
import WhatsApp360dialog from './containers/WhatsApp360dialog';
import Reloadly from './containers/Reloadly';
import Secrets from './containers/Secrets';
import Media from './containers/Media';
import MessageTemplates, { NewMessageTemplate, TemplateDetail } from './containers/MessageTemplates';
import Tickets, { NewTicket } from './containers/Tickets';

const handleAuthentication = ({ location }) => {
  if (/access_token|id_token|error/.test(location.hash)) {
    Auth.handleAuthentication();
  }
};

const NotFound = () => (
  <div style={{ width: 800, margin: '5em auto' }}> Page Not Found (maybe not yet built??) </div>
);

const Root = () => (
  <Layout style={{ minHeight: '100vh' }}>
    <Router history={History}>
      <Switch>
        <PrivateRoute exact path="/" component={App} auth={Auth} />
        <PrivateRoute exact path="/surveys/auth" component={TypeformCreateAuth} auth={Auth} />
        <PrivateRoute exact path="/connect/facebook-messenger" component={FacebookPages} auth={Auth} />
        <PrivateRoute exact path="/connect/facebook-ads" component={NotFound} auth={Auth} />
        <PrivateRoute exact path="/connect/whatsapp" component={WhatsAppEmbedded} auth={Auth} />
        <PrivateRoute exact path="/connect/whatsapp-360dialog" component={WhatsApp360dialog} auth={Auth} />
        <PrivateRoute exact path="/connect/reloadly" component={Reloadly} auth={Auth} />
        <PrivateRoute exact path="/connect/secrets" component={Secrets} auth={Auth} />
        <Route exact path="/connect/api-keys" render={() => <Redirect to={{ pathname: '/', hash: '#api-keys' }} />} />
        <PrivateRoute path="/surveys/:survey?" component={Surveys} auth={Auth} />
        <PrivateRoute exact path="/bails/:bailId/events/:eventId" component={BailEventDetail} auth={Auth} />
        <PrivateRoute exact path="/bails/:bailId/events" component={BailEvents} auth={Auth} />
        <PrivateRoute exact path="/bails/:bailId/edit" component={BailForm} auth={Auth} />
        <PrivateRoute exact path="/bails/create" component={BailForm} auth={Auth} />
        <PrivateRoute exact path="/bails" component={BailSystems} auth={Auth} />
        <PrivateRoute exact path="/media" component={Media} auth={Auth} />
        <PrivateRoute exact path="/message-templates" component={MessageTemplates} auth={Auth} />
        <PrivateRoute exact path="/message-templates/new" component={NewMessageTemplate} auth={Auth} />
        <PrivateRoute exact path="/message-templates/:id" component={TemplateDetail} auth={Auth} />
        <PrivateRoute exact path="/exports/create-full-messages" component={CreateFullMessagesExport} auth={Auth} />
        <PrivateRoute exact path="/exports/create-chat-log" component={CreateChatLogExport} auth={Auth} />
        <PrivateRoute exact path="/exports/create" component={CreateExport} auth={Auth} />
        <PrivateRoute exact path="/tickets" component={Tickets} auth={Auth} />
        <PrivateRoute exact path="/tickets/new" component={NewTicket} auth={Auth} />
        <PrivateRoute exact path="/tickets/:id" component={Tickets} auth={Auth} />
        <Route exact path="/login" render={props => <LoginScreen {...props} auth={Auth} />} />
        <Route
          path="/auth"
          render={(props) => {
            handleAuthentication(props);
            return <Spinner {...props} />;
          }}
        />
      </Switch>
    </Router>
  </Layout>
);

export default Root;
