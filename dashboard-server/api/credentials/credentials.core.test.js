'use strict';

require('chai').should();
const {
  CREDENTIAL_REGISTRY,
  withoutSecrets,
  mergeSecrets,
  validateCredentialWrite,
} = require('./credentials.core');

describe('withoutSecrets', () => {
  it('keeps only the public fields of a messaging account', () => {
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

  it('keeps only the public fields of a page', () => {
    withoutSecrets({ entity: 'facebook_page', key: '9', details: { name: 'P', id: '9', access_token: 'x' } })
      .details.should.deep.equal({ name: 'P', id: '9' });
  });

  it('returns only the public id of a reloadly credential', () => {
    withoutSecrets({ entity: 'reloadly', key: 'r', details: { id: 'i', secret: 's' } })
      .details.should.deep.equal({ id: 'i' });
  });

  it('returns no details at all for a typeform token', () => {
    withoutSecrets({ entity: 'typeform_token', key: 'e:typeform', details: { access_token: 'a', refresh_token: 'r' } })
      .details.should.deep.equal({});
  });

  it('returns no details at all for the secrets entity', () => {
    const row = { entity: 'secrets', key: 'V', details: { value: 'v' } };
    const redacted = withoutSecrets(row);
    redacted.should.not.have.property('details');
    redacted.should.deep.equal({ entity: 'secrets', key: 'V' });
  });

  it('returns no details at all for an entity that is not registered', () => {
    const row = { entity: 'some_future_entity', key: 'x', details: { anything: 'at all' } };
    const redacted = withoutSecrets(row);
    redacted.should.not.have.property('details');
    redacted.should.deep.equal({ entity: 'some_future_entity', key: 'x' });
  });

  it('returns no details for an api_token row: the key is the handle, not the metadata', () => {
    const row = {
      entity: 'api_token',
      key: 'hpv-agent',
      details: { name: 'hpv-agent', jti: 'j', scopes: ['surveys:read'] },
    };
    const redacted = withoutSecrets(row);
    redacted.should.not.have.property('details');
    redacted.key.should.equal('hpv-agent');
  });

  it('returns a row that already has no details unchanged in content', () => {
    const row = { entity: 'secrets', key: 'V' };
    withoutSecrets(row).should.deep.equal({ entity: 'secrets', key: 'V' });
  });
});

describe('mergeSecrets', () => {
  it('keeps a stored secret when the update leaves it blank', () => {
    mergeSecrets('reloadly', { id: 'i', secret: 'stored' }, { id: 'i2', secret: '' })
      .should.deep.equal({ id: 'i2', secret: 'stored' });
    mergeSecrets('secrets', { value: 'stored' }, {})
      .should.deep.equal({ value: 'stored' });
  });

  it('keeps a stored messaging token when the update omits it', () => {
    mergeSecrets('facebook_page', { name: 'P', id: '9', access_token: 'old' }, { name: 'P2', id: '9' })
      .should.deep.equal({ name: 'P2', id: '9', access_token: 'old' });
  });

  it('overwrites the stored secret when the update provides one', () => {
    mergeSecrets('reloadly', { id: 'i', secret: 'stored' }, { id: 'i', secret: 'fresh' })
      .should.deep.equal({ id: 'i', secret: 'fresh' });
  });

  it('replaces a typeform token wholesale rather than field-merging it', () => {
    mergeSecrets('typeform_token', { access_token: 'old', refresh_token: 'r' }, { access_token: 'new' })
      .should.deep.equal({ access_token: 'new' });
  });

  it('overwrites an unknown entity wholesale: there is nothing safe to keep', () => {
    mergeSecrets('mystery', { a: 'old' }, { b: 'new' })
      .should.deep.equal({ b: 'new' });
  });
});

describe('validateCredentialWrite', () => {
  it('accepts a loose secrets write', () => {
    validateCredentialWrite({ entity: 'secrets', key: 'V', details: { value: 'v' } })
      .should.deep.equal({ ok: true });
  });

  it('rejects the api_token entity', () => {
    const result = validateCredentialWrite({
      entity: 'api_token', key: 'self', details: { scopes: ['*'] },
    });
    result.ok.should.equal(false);
    result.code.should.equal('forbidden_entity');
  });

  it('rejects the whatsapp_registration_pin entity', () => {
    const result = validateCredentialWrite({
      entity: 'whatsapp_registration_pin', key: '123', details: { pin: '123456' },
    });
    result.ok.should.equal(false);
    result.code.should.equal('forbidden_entity');
  });

  it('rejects a missing entity, key or details', () => {
    validateCredentialWrite({ key: 'k', details: {} }).code.should.equal('invalid_request');
    validateCredentialWrite({ entity: 'reloadly', details: {} }).code.should.equal('invalid_request');
    validateCredentialWrite({ entity: 'reloadly', key: 'k' }).code.should.equal('invalid_request');
    validateCredentialWrite({ entity: 'reloadly', key: 'k', details: 'nope' }).code.should.equal('invalid_request');
    validateCredentialWrite().code.should.equal('invalid_request');
  });
});

describe('CREDENTIAL_REGISTRY', () => {
  it('declares no public field that is also a secret field', () => {
    for (const entry of Object.values(CREDENTIAL_REGISTRY)) {
      entry.secret.filter(f => entry.public.includes(f)).should.deep.equal([]);
    }
  });
});
