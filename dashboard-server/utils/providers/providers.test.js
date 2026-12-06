'use strict';

require('chai').should();
const { PROVIDERS, CAPABILITIES, providerCapabilities, providerLabel } = require('./providers.core');

describe('providerCapabilities', () => {
  it('has an entry for every known provider', () => {
    Object.values(PROVIDERS).forEach(p => CAPABILITIES.should.have.property(p));
  });

  it('gives an unknown provider no reader, no template API and no registration', () => {
    const c = providerCapabilities('acme');
    (c.health === null).should.equal(true);
    (c.templates === null).should.equal(true);
    c.flyRegistersNumbers.should.equal(false);
    c.label.should.equal(providerLabel('acme'));
  });

  it('lets Fly register only Meta-direct numbers', () => {
    Object.values(PROVIDERS).filter(p => providerCapabilities(p).flyRegistersNumbers)
      .should.deep.equal([PROVIDERS.META]);
  });
});
