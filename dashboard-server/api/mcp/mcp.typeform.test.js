'use strict';

const { expect } = require('chai');
const proxyquire = require('proxyquire');

function load(status, body) {
  const fetch = async () => ({ status, ok: status < 400, text: async () => body });
  return proxyquire('./mcp.typeform', { 'node-fetch': fetch });
}

describe('mcp.typeform: createForm', () => {
  it('returns the created form', async () => {
    const { createForm } = load(201, JSON.stringify({ id: 'abc', title: 'T' }));
    expect(await createForm('tok', {})).to.eql({
      id: 'abc', url: 'https://form.typeform.com/to/abc', title: 'T',
    });
  });

  [401, 403].forEach((status) => {
    it(`turns a ${status} into an expected error that says to reconnect`, async () => {
      const { createForm } = load(status, '{"code":"AUTHENTICATION_FAILED"}');
      const err = await createForm('tok', {}).then(() => null, e => e);
      expect(err.expected).to.equal(true);
      expect(err.typeformAuth).to.equal(true);
      expect(err.message).to.match(/Reconnect Typeform on the Access page/);
    });
  });

  it('keeps a validation 400 as Typeform rejecting the form', async () => {
    const { createForm } = load(400, '{"details":[{"field":"fields[2]"}]}');
    const err = await createForm('tok', {}).then(() => null, e => e);
    expect(err.expected).to.equal(undefined);
    expect(err.message).to.match(/rejected the form \(HTTP 400\).*fields\[2\]/);
  });
});
