'use strict';

require('chai').should();
const { withoutSecrets } = require('./credentials.core');

describe('withoutSecrets', () => {
  it('drops the credential of a messaging account and keeps everything else', () => {
    const row = {
      entity: 'whatsapp_business',
      key: '123',
      details: { provider: '360dialog', access_token: 'k', token: 't', display_phone_number: '+1 555' },
    };
    withoutSecrets(row).should.deep.equal({
      entity: 'whatsapp_business',
      key: '123',
      details: { provider: '360dialog', display_phone_number: '+1 555' },
    });
    row.details.access_token.should.equal('k');
  });

  it('drops a page access token', () => {
    withoutSecrets({ entity: 'facebook_page', key: '9', details: { name: 'P', id: '9', access_token: 'x' } })
      .details.should.deep.equal({ name: 'P', id: '9' });
  });

  it('leaves entities whose forms read their values back', () => {
    const reloadly = { entity: 'reloadly', key: 'r', details: { id: 'i', secret: 's' } };
    const secret = { entity: 'secrets', key: 'V', details: { value: 'v' } };
    withoutSecrets(reloadly).should.equal(reloadly);
    withoutSecrets(secret).should.equal(secret);
  });
});
