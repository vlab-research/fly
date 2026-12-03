'use strict';

const chai = require('chai');
chai.should();

const { makeService } = require('./message-templates.service');

// A whatsapp_business number on a provider: 360dialog templates go through
// 360dialog with the number's key; Turn and unknown providers are refused.
// Graph is never called with a provider's key.
describe('message-templates.service: WhatsApp numbers on providers', () => {
  const email = 'me@x.org';
  const ACCOUNT = '1555000';

  function make({ details, rows = [], d360 = {} }) {
    const calls = { graph: [], d360: [], updated: [], removed: [] };
    const graph = name => async (...args) => { calls.graph.push([name, ...args]); return { data: [] }; };
    const service = makeService({
      credentialQuery: {
        getOne: async ({ entity, key }) =>
          (entity === 'whatsapp_business' && key === ACCOUNT ? { entity, key, details } : undefined),
      },
      templateQuery: {
        create: async r => ({ id: 'row1', account_id: r.accountId, fb_template_id: r.fbTemplateId, name: r.name,
          language: r.language, body: r.body, status: r.status }),
        list: async () => rows,
        listAll: async () => rows,
        get: async ({ id }) => rows.find(r => r.id === id),
        updateStatus: async ({ id, status, fbTemplateId }) => {
          calls.updated.push([id, status]);
          return { id, status, fb_template_id: fbTemplateId };
        },
        remove: async ({ id }) => { calls.removed.push(id); return { id }; },
      },
      facebookClient: {
        createTemplate: graph('fb.create'), getTemplatesByName: graph('fb.get'), deleteTemplateByHsmId: graph('fb.delete'),
      },
      whatsappClient: {
        createTemplate: graph('wa.create'), getTemplatesByName: graph('wa.get'), deleteTemplateByHsmId: graph('wa.delete'),
      },
      d360Client: {
        createTemplate: async (key, payload) => {
          calls.d360.push(['create', key, payload]);
          return d360.create || { id: 'hsm1', status: 'PENDING' };
        },
        getTemplate: async (key, id) => {
          calls.d360.push(['get', key, id]);
          return d360.get || { id, name: 'prize_ready', language: 'en_US', status: 'APPROVED' };
        },
        deleteTemplate: async (key, id, name) => {
          calls.d360.push(['delete', key, id, name]);
          return d360.delete || { success: true };
        },
      },
    });
    return { service, calls };
  }

  const D360 = { provider: '360dialog', access_token: 'D360KEY' };
  const PENDING_ROW = {
    id: 'row1', account_id: ACCOUNT, fb_template_id: 'hsm1', name: 'prize_ready', language: 'en_US', status: 'PENDING',
  };

  it('creates a 360dialog template through 360dialog with the WhatsApp payload and no waba_id', async () => {
    const { service, calls } = make({ details: D360 });
    const record = await service.createTemplate({
      email, accountId: ACCOUNT, name: 'prize_ready', language: 'en_US', body: 'Hi {{1}}', examples: ['A'],
    });

    record.fb_template_id.should.equal('hsm1');
    record.status.should.equal('PENDING');
    calls.graph.should.deep.equal([]);
    calls.d360[0][0].should.equal('create');
    calls.d360[0][1].should.equal('D360KEY');
    calls.d360[0][2].category.should.equal('UTILITY');
  });

  it('passes 360dialog\'s refusal on as a 502 with its message', async () => {
    const { service } = make({ details: D360, d360: { create: { error: { code: 400, message: 'Invalid name' } } } });
    let thrown;
    try {
      await service.createTemplate({ email, accountId: ACCOUNT, name: 'x', language: 'en_US', body: 'Hi' });
    } catch (e) { thrown = e; }
    thrown.status.should.equal(502);
    thrown.message.should.equal('Invalid name');
  });

  it('refreshes a PENDING 360dialog template by its id', async () => {
    const { service, calls } = make({ details: D360, rows: [{ ...PENDING_ROW }] });
    const [listed] = await service.listTemplates({ email, accountId: ACCOUNT });

    calls.d360.should.deep.equal([['get', 'D360KEY', 'hsm1']]);
    calls.updated.should.deep.equal([['row1', 'APPROVED']]);
    listed.status.should.equal('APPROVED');
    calls.graph.should.deep.equal([]);
  });

  it('deletes through 360dialog with hsm_id and name, and cleans up a template 360dialog no longer has', async () => {
    const ok = make({ details: D360, rows: [{ ...PENDING_ROW }] });
    await ok.service.deleteTemplate({ email, id: 'row1' });
    ok.calls.d360.should.deep.equal([['delete', 'D360KEY', 'hsm1', 'prize_ready']]);
    ok.calls.removed.should.deep.equal(['row1']);

    const gone = make({ details: D360, rows: [{ ...PENDING_ROW }], d360: { delete: { error: { code: 404, message: 'nf' } } } });
    await gone.service.deleteTemplate({ email, id: 'row1' });
    gone.calls.removed.should.deep.equal(['row1']);

    const refused = make({ details: D360, rows: [{ ...PENDING_ROW }], d360: { delete: { error: { code: 401, message: 'bad key' } } } });
    let thrown;
    try { await refused.service.deleteTemplate({ email, id: 'row1' }); } catch (e) { thrown = e; }
    thrown.status.should.equal(502);
    refused.calls.removed.should.deep.equal([]);
  });

  ['turn', 'acme'].forEach(provider => {
    it(`refuses template CRUD for a ${provider} number with a clear 400 and calls nothing`, async () => {
      const { service, calls } = make({ details: { provider, access_token: 'K', waba_id: 'W' }, rows: [{ ...PENDING_ROW }] });
      let thrown;
      try {
        await service.createTemplate({ email, accountId: ACCOUNT, name: 'x', language: 'en_US', body: 'Hi' });
      } catch (e) { thrown = e; }
      thrown.status.should.equal(400);
      thrown.message.should.include('cannot manage');

      await service.listTemplates({ email, accountId: ACCOUNT });
      calls.graph.should.deep.equal([]);
      calls.d360.should.deep.equal([]);
    });
  });
});
