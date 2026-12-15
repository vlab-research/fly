'use strict';

/*
 * Transport-level tests: a real express app on a real port, driven by the real
 * MCP client from the SDK, so the initialize / tools/list / tools/call handshake
 * is exercised end to end over HTTP.
 *
 * The IO layer is stubbed with proxyquire in noCallThru mode, so nothing here
 * touches a database. The express app is assembled to match server.js — the
 * same global `express.json()`, and an auth middleware in front of the router —
 * because the two things most likely to break this endpoint are the pre-parsed
 * body and the identity on `req.user`.
 */

/*
 * `r2` is loaded on purpose, first, because that is production: r2 is pulled in
 * by utils/ and does `global.fetch = require('node-fetch')` plus
 * `global.Headers = node-fetch.Headers` at import time. Every request the real
 * dashboard-server serves is served under those replaced globals, so the MCP
 * endpoint is tested under them too. (This is also why the client below cannot
 * use `fetch`: node-fetch v2 puts a Node PassThrough on Response.body where the
 * MCP client expects a web ReadableStream with .cancel().)
 */
require('r2');

const http = require('http');
const express = require('express');
const { expect } = require('chai');

// noCallThru: the stub must REPLACE mcp.service, not be merged over it. Merging
// loads the real module, which opens a pg Pool at require time.
const proxyquire = require('proxyquire').noCallThru();

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { TOOLS, MCP_BODY_LIMIT_BYTES } = require('./mcp.core');
const {
  StreamableHTTPClientTransport,
} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const EMAIL = 'researcher@example.org';

const SURVEYS = [
  {
    id: 'aaaa-1111',
    survey_name: 'Solo Study',
    shortcode: 'solo',
    title: 'Solo',
    formid: 'f3',
    created: '2026-01-20T00:00:00Z',
  },
];

const BAIL = {
  id: 'b1',
  name: 'Stuck 4 weeks',
  description: null,
  enabled: false,
  destination_form: 'exit',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  definition: {
    type: 'conditions',
    conditions: { type: 'state', value: 'BLOCKED' },
    execution: { timing: 'immediate' },
    action: { destination_form: 'exit' },
  },
};

const BAIL_EVENT = {
  id: 'e1',
  bail_id: 'b1',
  bail_name: 'Stuck 4 weeks',
  event_type: 'execution',
  timestamp: '2026-01-02T00:00:00Z',
  users_matched: 3,
  users_bailed: 3,
  definition_snapshot: { huge: true },
  execution_results: { user_ids: ['p1', 'p2', 'p3'] },
};

const BAIL_EVENT_RUN = {
  id: 'e2',
  bail_id: 'b1',
  bail_name: 'Stuck 4 weeks',
  event_type: 'execution',
  timestamp: '2026-01-03T00:00:00Z',
  finished_at: null,
  status: 'interrupted',
  users_matched: 3,
  users_targeted: 3,
  users_sent: 1,
  users_failed: 1,
  users_not_reached: 1,
  users_bailed: 1,
};

const seen = [];

const fakeService = {
  async listSurveys(args) {
    seen.push({ name: 'listSurveys', args });
    return SURVEYS;
  },
  async createTypeformForm(args) {
    seen.push({ name: 'createTypeformForm', args });
    return {
      ok: true,
      form: { id: 'newform', url: 'https://form.typeform.com/to/newform', title: 'New' },
    };
  },
  async registerSurveyVersion(args) {
    seen.push({ name: 'registerSurveyVersion', args });
    return { ok: true, survey: { id: 'bbbb-2222', ...args, created: '2026-03-01T00:00:00Z' } };
  },
  async updateSettings(args) {
    seen.push({ name: 'updateSettings', args });
    return {
      ok: true,
      survey: { survey_name: 'Solo Study', shortcode: 'solo' },
      settings: { timeouts: null, off_time: '2026-05-01' },
    };
  },

  // monitoring
  async resolveSurvey(args) {
    seen.push({ name: 'resolveSurvey', args });
    if (args.survey_name !== 'Solo Study') return { ok: false, notFound: true, known: ['Solo Study'] };
    return { ok: true, email: args.email, surveyName: 'Solo Study', shortcodes: ['solo'] };
  },
  async statesSummary(survey) {
    seen.push({ name: 'statesSummary', args: survey });
    return { summary: [{ current_state: 'RESPONDING', current_form: 'solo', count: 12 }] };
  },
  async listStates(survey, filters) {
    seen.push({ name: 'listStates', args: survey, filters });
    return { states: [{ userid: 'p1', current_state: 'ERROR', current_form: 'solo' }], total: 1 };
  },
  async stateDetail(survey, userid) {
    seen.push({ name: 'stateDetail', args: survey, userid });
    return { userid, current_state: 'ERROR', state_json: {} };
  },
  async healthFindings(survey) {
    seen.push({ name: 'healthFindings', args: survey });
    return { window_hours: 24, findings: [], aggregates: {} };
  },
  async platformNotices() {
    seen.push({ name: 'platformNotices' });
    return { notices: [] };
  },

  // data
  async startExport(args) {
    seen.push({ name: 'startExport', args });
    return { export_id: 'exp-1', source: 'responses', status: 'Requested' };
  },
  async listExports(args) {
    seen.push({ name: 'listExports', args });
    return [
      { id: 'exp-1', user_id: EMAIL, survey_id: 'Solo Study', source: 'responses', status: 'Finished', export_link: 'https://minio/x', updated: '2026-09-01', retry_count: 0, options: {} },
    ];
  },
  async getResponses(args) {
    seen.push({ name: 'getResponses', args });
    return { responses: [{ userid: 'p1', question_ref: 'q1', response: 'A', token: 'tok-1' }] };
  },

  // templates and media
  async listTemplates(args) {
    seen.push({ name: 'listTemplates', args });
    return [{ id: 't1', name: 'prize_ready', language: 'en_US', status: 'APPROVED' }];
  },
  async getTemplate(args) {
    seen.push({ name: 'getTemplate', args });
    return { id: args.id, name: 'prize_ready', language: 'en_US', status: 'APPROVED' };
  },
  async createTemplate(args) {
    seen.push({ name: 'createTemplate', args });
    return { id: 't2', name: args.name, language: args.language, status: 'PENDING' };
  },
  async deleteTemplate(args) {
    seen.push({ name: 'deleteTemplate', args });
    return { id: args.id, name: 'prize_ready', language: 'en_US' };
  },
  async listAssets(args) {
    seen.push({ name: 'listAssets', args });
    return [{ id: 'a1', filename: 'welcome.png', url: 'https://media/a/a1/welcome.png' }];
  },
  async uploadAsset(args) {
    seen.push({ name: 'uploadAsset', args: { email: args.email, filename: args.file.originalname, bytes: args.file.buffer.length } });
    return {
      ok: true,
      deduplicated: false,
      asset: { id: 'a2', filename: args.file.originalname, url: `https://media/a/a2/${args.file.originalname}` },
      fanOut: async () => ({ attempted: 0, succeeded: 0, failed: 0 }),
    };
  },
  async fetchSource(url) {
    seen.push({ name: 'fetchSource', url });
    return { buffer: Buffer.from('png-bytes'), contentType: 'image/png', url };
  },

  // bails
  async resolveVlabUser(args) {
    seen.push({ name: 'resolveVlabUser', args });
    return { id: 'vlab-user-1', email: args.email };
  },
  async listBails(user) {
    seen.push({ name: 'listBails', args: user });
    return { bails: [{ bail: BAIL, last_event: null }] };
  },
  async getBail(user, bailId) {
    seen.push({ name: 'getBail', args: user, bailId });
    return { bail: { ...BAIL, id: bailId }, last_event: null };
  },
  async createBail(user, bail) {
    seen.push({ name: 'createBail', args: user, bail });
    return { bail: { ...BAIL, ...bail, id: 'b2' }, last_event: null };
  },
  async updateBail(user, bailId, bail) {
    seen.push({ name: 'updateBail', args: user, bailId, bail });
    return { bail: { ...BAIL, ...bail, id: bailId }, last_event: null };
  },
  async deleteBail(user, bailId) {
    seen.push({ name: 'deleteBail', args: user, bailId });
    return null;
  },
  async previewBail(user, definition) {
    seen.push({ name: 'previewBail', args: user, definition });
    return { count: 3, users: [{ userid: 'p1', pageid: 'pg1' }], sql: 'SELECT 1', params: ['BLOCKED'] };
  },
  async bailEvents(user, bailId) {
    seen.push({ name: 'bailEvents', args: user, bailId });
    return { events: [BAIL_EVENT, BAIL_EVENT_RUN] };
  },
  async bailAttempts(user, bailId, eventId, query) {
    seen.push({ name: 'bailAttempts', args: user, bailId, eventId, query });
    return query.status === 'sent'
      ? [{ userid: 'p1', pageid: 'pg1', attempted_at: null, error: null }]
      : [{ userid: 'p9', pageid: 'pg1', attempted_at: '2026-01-02T00:00:00Z', error: 'refused' }];
  },
  async userBailEvents(user, limit) {
    seen.push({ name: 'userBailEvents', args: user, limit });
    return { events: [BAIL_EVENT, BAIL_EVENT_RUN] };
  },

  // accounts
  async listMessagingAccounts(args) {
    seen.push({ name: 'listMessagingAccounts', args });
    return [{ entity: 'facebook_page', key: '1234', details: { access_token: 'SECRET', name: 'HPV Page' } }];
  },
  async listTypeformForms(args) {
    seen.push({ name: 'listTypeformForms', args });
    return { ok: true, forms: { total_items: 1, items: [{ id: 'f3', title: 'Solo', last_updated_at: '2026-01-20T00:00:00Z' }] } };
  },
};

const tools = proxyquire('./mcp.tools', { './mcp.service': fakeService });
const mcpServer = proxyquire('./mcp.server', { './mcp.tools': tools });
const routes = proxyquire('./mcp.routes', { './mcp.server': mcpServer });

/*
 * Mirrors server.js: express.json() globally, auth in front of the router. The
 * fake auth stands in for middleware/auth.js and does the two things that
 * matter downstream: put an email on req.user when a Bearer token is present,
 * and leave a scope list on req.apiScopes for an API key. DASHBOARD_TOKEN gets
 * what an Auth0 login gets from the real middleware: a user and no scopes.
 */
const DASHBOARD_TOKEN = 'dashboard-login';

function makeApp() {
  return express()
    .use('/api/v1/mcp', express.json({ limit: MCP_BODY_LIMIT_BYTES }))
    .use(express.json())
    .use('/api/v1', (req, res, next) => {
      const header = req.get('authorization') || '';
      if (header.startsWith('Bearer ')) req.user = { email: EMAIL };
      if (header.startsWith('Bearer ') && header !== `Bearer ${DASHBOARD_TOKEN}`) {
        req.apiScopes = ['*'];
      }
      next();
    })
    .use('/api/v1/mcp', routes);
}

let server;
let baseUrl;

before(done => {
  server = http.createServer(makeApp()).listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/mcp`;
    done();
  });
});

after(done => server.close(done));

beforeEach(() => {
  seen.length = 0;
});

/*
 * A web-standard `fetch` built on node:http, so the client half of these tests
 * is unaffected by whatever the process has done to global.fetch. It returns a
 * real global Response — r2 replaces fetch and Headers but not Response — which
 * is exactly the surface the MCP client transport relies on.
 */
function httpFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url.toString());
    const headers = {};
    const given = init.headers;
    if (given) {
      if (typeof given.forEach === 'function') given.forEach((v, k) => { headers[k] = v; });
      else Object.entries(given).forEach(([k, v]) => { headers[k] = v; });
    }

    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: init.method || 'GET',
        headers,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const out = {};
          Object.entries(res.headers).forEach(([k, v]) => {
            out[k] = Array.isArray(v) ? v.join(', ') : v;
          });
          resolve(
            new global.Response(body.length ? body : null, {
              status: res.statusCode,
              statusText: res.statusMessage,
              headers: out,
            }),
          );
        });
      },
    );

    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

async function connect(headers = { Authorization: 'Bearer fake-api-key' }) {
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers },
    fetch: httpFetch,
  });
  await client.connect(transport);
  return client;
}

// Raw JSON-RPC, for the cases a well-behaved client will not produce.
function post(body, headers = {}) {
  return httpFetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer fake-api-key',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  },
};

describe('mcp transport: handshake', () => {
  it('initializes and advertises the tools capability and instructions', async () => {
    const client = await connect();

    expect(client.getServerCapabilities()).to.have.property('tools');
    expect(client.getServerVersion()).to.include({ name: 'vlab-fly-surveys' });
    expect(client.getInstructions()).to.match(/APPEND-ONLY VERSIONING/);

    await client.close();
  });

  // Stateless mode: nothing may pin a client to the pod that answered, or the
  // next request lands on a different replica and fails.
  it('issues no session id, so any replica can serve the next request', async () => {
    const res = await post(INITIALIZE);
    expect(res.status).to.equal(200);
    expect(res.headers.get('mcp-session-id')).to.equal(null);
  });

  it('answers as one application/json response rather than an event stream', async () => {
    const res = await post(INITIALIZE);
    expect(res.headers.get('content-type')).to.match(/application\/json/);
  });

  it('lists every tool with its description and schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.map(t => t.name)).to.eql(TOOLS.map(t => t.name));
    tools.forEach(t => {
      expect(t.description, t.name).to.be.a('string');
      expect(t.inputSchema, t.name).to.include({ type: 'object' });
    });

    await client.close();
  });
});

describe('mcp transport: tool calls', () => {
  it('scopes a call to the identity the auth middleware put on the request', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_surveys', arguments: {} });

    expect(seen[0]).to.eql({ name: 'listSurveys', args: { email: EMAIL } });
    expect(JSON.parse(out.content[0].text).surveys[0].survey_name).to.equal('Solo Study');

    await client.close();
  });

  it('round-trips a write through the transport', async () => {
    const client = await connect();
    const out = await client.callTool({
      name: 'create_survey',
      arguments: {
        formid: 'newform',
        survey_name: 'Brand New',
        shortcode: 'bn1',
        title: 'Screener',
      },
    });

    const write = seen.find(c => c.name === 'registerSurveyVersion');
    expect(write.args).to.include({ email: EMAIL, formid: 'newform', shortcode: 'bn1' });
    expect(JSON.parse(out.content[0].text).created.survey_name).to.equal('Brand New');

    await client.close();
  });

  // A tool error must come back as a result the model can read and correct,
  // not as a JSON-RPC protocol error that ends the turn.
  it('returns a bad-argument failure as an isError result, not a protocol error', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'create_survey', arguments: { formid: 'x' } });

    expect(out.isError).to.equal(true);
    expect(out.content[0].text).to.match(/missing required property "survey_name"/);
    expect(seen).to.have.lengthOf(0);

    await client.close();
  });

  // Monitoring: one read per tool through the real client, and the ownership
  // gate is what carries the email from the auth middleware to the query.
  it('serves a states summary scoped to the caller', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'get_states_summary', arguments: { survey_name: 'Solo Study' } });

    expect(seen.map(c => c.name)).to.eql(['resolveSurvey', 'statesSummary']);
    expect(seen[0].args).to.eql({ email: EMAIL, survey_name: 'Solo Study' });
    expect(JSON.parse(out.content[0].text).summary[0].count).to.equal(12);

    await client.close();
  });

  it('serves a bounded, filtered participant list', async () => {
    const client = await connect();
    const out = await client.callTool({
      name: 'list_states',
      arguments: { survey_name: 'Solo Study', state: 'ERROR', limit: 999 },
    });

    expect(seen[1].filters).to.include({ state: 'ERROR', limit: 200, offset: 0 });
    const body = JSON.parse(out.content[0].text);
    expect(body).to.include({ total: 1, limit: 200 });
    expect(body.items[0].userid).to.equal('p1');

    await client.close();
  });

  it('serves one participant, survey health, and the platform notices', async () => {
    const client = await connect();

    const one = await client.callTool({
      name: 'get_participant_state',
      arguments: { survey_name: 'Solo Study', userid: 'p1' },
    });
    expect(JSON.parse(one.content[0].text).current_state).to.equal('ERROR');

    const health = await client.callTool({ name: 'get_survey_health', arguments: { survey_name: 'Solo Study' } });
    expect(JSON.parse(health.content[0].text).window_hours).to.equal(24);

    const notices = await client.callTool({ name: 'get_platform_notices', arguments: {} });
    expect(JSON.parse(notices.content[0].text)).to.eql({ notices: [] });

    await client.close();
  });

  it('starts an export, lists it, and pages responses', async () => {
    const client = await connect();

    const started = await client.callTool({
      name: 'start_export',
      arguments: { survey_name: 'Solo Study', export_type: 'responses', options: { pivot: true, response_value: 'response' } },
    });
    expect(seen.find(c => c.name === 'startExport').args).to.eql({
      email: EMAIL,
      survey_name: 'Solo Study',
      export_type: 'responses',
      options: { pivot: true, response_value: 'response' },
    });
    expect(JSON.parse(started.content[0].text).export_id).to.equal('exp-1');

    const listed = await client.callTool({ name: 'list_exports', arguments: {} });
    const rows = JSON.parse(listed.content[0].text).items;
    expect(rows[0]).to.include({ id: 'exp-1', status: 'Finished', export_link: 'https://minio/x' });
    expect(rows[0]).to.not.have.property('user_id');

    const page = await client.callTool({ name: 'get_responses', arguments: { survey_name: 'Solo Study', page_size: 1 } });
    const body = JSON.parse(page.content[0].text);
    expect(body.next_cursor).to.equal('tok-1');
    expect(body.items[0].response).to.equal('A');

    await client.close();
  });

  it('round-trips every template tool', async () => {
    const client = await connect();

    const listed = await client.callTool({ name: 'list_message_templates', arguments: {} });
    expect(JSON.parse(listed.content[0].text).items[0].name).to.equal('prize_ready');

    const one = await client.callTool({ name: 'get_message_template', arguments: { id: 't1' } });
    expect(JSON.parse(one.content[0].text).id).to.equal('t1');

    const created = await client.callTool({
      name: 'create_message_template',
      arguments: { account_id: 'page1', name: 'reminder', language: 'en_US', body: 'Hello' },
    });
    expect(seen.find(c => c.name === 'createTemplate').args).to.include({ email: EMAIL, accountId: 'page1', name: 'reminder' });
    expect(JSON.parse(created.content[0].text).status).to.equal('PENDING');

    const deleted = await client.callTool({ name: 'delete_message_template', arguments: { id: 't1' } });
    expect(JSON.parse(deleted.content[0].text).deleted.id).to.equal('t1');

    await client.close();
  });

  it('lists media and uploads from base64 and from a URL', async () => {
    const client = await connect();

    const listed = await client.callTool({ name: 'list_media', arguments: {} });
    expect(JSON.parse(listed.content[0].text).items[0].url).to.match(/welcome\.png$/);

    const inline = await client.callTool({
      name: 'upload_media',
      arguments: { filename: 'hello.txt', content_base64: Buffer.from('hello').toString('base64') },
    });
    expect(seen.find(c => c.name === 'uploadAsset').args).to.eql({ email: EMAIL, filename: 'hello.txt', bytes: 5 });
    expect(JSON.parse(inline.content[0].text).url).to.equal('https://media/a/a2/hello.txt');

    // A body the global 100 KB parser would refuse.
    seen.length = 0;
    const big = await client.callTool({
      name: 'upload_media',
      arguments: { filename: 'big.bin', content_base64: Buffer.alloc(2 * 1024 * 1024, 1).toString('base64') },
    });
    expect(big.isError).to.not.equal(true);
    expect(seen[0].args.bytes).to.equal(2 * 1024 * 1024);

    seen.length = 0;
    const fetched = await client.callTool({
      name: 'upload_media',
      arguments: { filename: 'logo.png', source_url: 'https://cdn.example.org/logo.png' },
    });
    expect(seen.map(c => c.name)).to.eql(['fetchSource', 'uploadAsset']);
    expect(JSON.parse(fetched.content[0].text).deduplicated).to.equal(false);

    await client.close();
  });

  it('reports an unknown tool as a readable error', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'drop_survey', arguments: {} });

    expect(out.isError).to.equal(true);
    expect(out.content[0].text).to.match(/Unknown tool "drop_survey"/);

    await client.close();
  });
});

describe('mcp transport: HTTP contract', () => {
  it('rejects a request with no authenticated user', async () => {
    const res = await post(INITIALIZE, { Authorization: '' });
    expect(res.status).to.equal(401);
    expect((await res.json()).error.message).to.match(/Unauthorized/);
  });

  it('refuses a caller with no scope list with a 403 that says to use an API key', async () => {
    const res = await post(INITIALIZE, { Authorization: `Bearer ${DASHBOARD_TOKEN}` });
    expect(res.status).to.equal(403);
    const { error } = await res.json();
    expect(error.data).to.eql({ reason: 'api_key_required' });
    expect(error.message).to.match(/accepts API keys only/);
    expect(error.message).to.match(/Access page/);
  });

  it('refuses a scopeless caller before any tool runs', async () => {
    const res = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_surveys', arguments: {} } },
      { Authorization: `Bearer ${DASHBOARD_TOKEN}` },
    );
    expect(res.status).to.equal(403);
    expect(seen).to.have.length(0);
  });

  it('refuses GET and DELETE, naming POST as the only method', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await httpFetch(baseUrl, {
        method,
        headers: { Authorization: 'Bearer fake-api-key' },
      });
      expect(res.status, method).to.equal(405);
      expect(res.headers.get('allow'), method).to.equal('POST');
      expect((await res.json()).error.message, method).to.match(/stateless/);
    }
  });

  it('refuses a client that does not accept both JSON and event-stream', async () => {
    const res = await post(INITIALIZE, { Accept: 'application/json' });
    expect(res.status).to.equal(406);
  });

  // express.json() has already drained the body by the time the transport runs;
  // if it were not handed over explicitly the request would hang forever.
  it('reads the body express.json() already consumed', async () => {
    const res = await post(INITIALIZE);
    const body = await res.json();
    expect(body.result.serverInfo.name).to.equal('vlab-fly-surveys');
  });
});

/*
 * One call per Phase D tool through the real client, which is the only place
 * the whole path is exercised: schema advertised over the wire, arguments
 * validated against it, handler, service, and the shaped result back.
 */
describe('mcp transport: bails and accounts', () => {
  const payload = out => JSON.parse(out.content[0].text);

  it('lists bails for the resolved user, without ever taking a user id', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_bails', arguments: {} });

    expect(seen.map(c => c.name)).to.eql(['resolveVlabUser', 'listBails']);
    expect(seen[1].args).to.eql({ id: 'vlab-user-1', email: EMAIL });
    expect(payload(out).items[0].name).to.equal('Stuck 4 weeks');

    await client.close();
  });

  it('returns one bail with its condition tree', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'get_bail', arguments: { bail_id: 'b1' } });

    expect(payload(out).definition.conditions).to.eql({ type: 'state', value: 'BLOCKED' });

    await client.close();
  });

  it('creates a bail with both destinations in step', async () => {
    const client = await connect();
    const out = await client.callTool({
      name: 'create_bail',
      arguments: {
        name: 'Four weeks stalled',
        definition: {
          conditions: {
            op: 'and',
            vars: [
              { type: 'form', value: 'solo' },
              { type: 'elapsed_time', since: { event: 'response', details: { form: 'solo', question_ref: 'q1' } }, duration: '4 weeks' },
            ],
          },
          execution: { timing: 'immediate' },
        },
        destination_form: 'exit',
      },
    });

    const write = seen.find(c => c.name === 'createBail');
    expect(write.bail.definition.action.destination_form).to.equal('exit');
    expect(write.bail.destination_form).to.equal('exit');
    expect(payload(out).note).to.match(/nothing has moved/);

    await client.close();
  });

  it('enables a bail with a partial update', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'update_bail', arguments: { bail_id: 'b1', enabled: true } });

    const write = seen.find(c => c.name === 'updateBail');
    expect(write.bailId).to.equal('b1');
    expect(write.bail).to.eql({ enabled: true });
    expect(payload(out).note).to.match(/Now enabled/);

    await client.close();
  });

  it('deletes a bail', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'delete_bail', arguments: { bail_id: 'b1' } });

    expect(seen.find(c => c.name === 'deleteBail').bailId).to.equal('b1');
    expect(payload(out).deleted).to.equal('b1');

    await client.close();
  });

  it('previews a definition and shows the SQL it generated', async () => {
    const client = await connect();
    const out = await client.callTool({
      name: 'preview_bail',
      arguments: {
        definition: {
          conditions: { type: 'state', value: 'BLOCKED' },
          execution: { timing: 'immediate' },
          action: { destination_form: 'exit' },
        },
      },
    });

    const body = payload(out);
    expect(body.count).to.equal(3);
    expect(body.sql).to.equal('SELECT 1');
    expect(seen.find(c => c.name === 'createBail')).to.equal(undefined);

    await client.close();
  });

  it('reads the bail audit trail without the definition snapshots', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_bail_events', arguments: { limit: 10 } });

    expect(seen.find(c => c.name === 'userBailEvents').limit).to.equal(10);
    const [event] = payload(out).items;
    expect(event).to.not.have.property('definition_snapshot');
    expect(event.bailed_user_ids).to.eql(['p1', 'p2', 'p3']);

    await client.close();
  });

  it('reads sent and failed samples from the attempts of a run with a status', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_bail_events', arguments: { limit: 10 } });

    const event = payload(out).items[1];
    expect(event.status).to.equal('interrupted');
    expect(event.users_not_reached).to.equal(1);
    expect(event.bailed_user_ids).to.eql(['p1']);
    expect(event.failed).to.eql([{ userid: 'p9', pageid: 'pg1', error: 'refused' }]);

    await client.close();
  });

  it('reads one bail\'s events when a bail_id is given', async () => {
    const client = await connect();
    await client.callTool({ name: 'list_bail_events', arguments: { bail_id: 'b1' } });

    expect(seen.find(c => c.name === 'bailEvents').bailId).to.equal('b1');
    expect(seen.find(c => c.name === 'userBailEvents')).to.equal(undefined);

    await client.close();
  });

  it('refuses a schedule Exodus would accept and then never run', async () => {
    const client = await connect();
    const out = await client.callTool({
      name: 'create_bail',
      arguments: {
        name: 'Nightly',
        definition: {
          conditions: { type: 'state', value: 'BLOCKED' },
          execution: { timing: 'scheduled', time_of_day: '9pm', timezone: 'America/New_York' },
          action: { destination_form: 'exit' },
        },
      },
    });

    expect(out.isError).to.equal(true);
    expect(out.content[0].text).to.match(/time_of_day/);
    expect(seen).to.have.lengthOf(0);

    await client.close();
  });

  it('lists messaging accounts with no token anywhere in the response', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_messaging_accounts', arguments: {} });

    expect(out.content[0].text).to.not.include('SECRET');
    expect(payload(out).items[0]).to.eql({
      entity: 'facebook_page', account_id: '1234', name: 'HPV Page', created: null,
    });

    await client.close();
  });

  it('lists typeform forms as the formid create_survey takes', async () => {
    const client = await connect();
    const out = await client.callTool({ name: 'list_typeform_forms', arguments: {} });

    expect(payload(out).items).to.eql([
      { formid: 'f3', title: 'Solo', last_updated_at: '2026-01-20T00:00:00Z' },
    ]);

    await client.close();
  });
});
