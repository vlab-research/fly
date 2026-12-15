'use strict';

/*
 * Tool-handler tests.
 *
 * The IO layer (`mcp.service`) is stubbed with proxyquire and `@noCallThru`, so
 * the real module — and with it `queries/`, which opens a pg Pool at require
 * time — is never loaded. These tests touch no database.
 */

const { expect } = require('chai');
const proxyquire = require('proxyquire');

const { NO_TYPEFORM_CREDENTIAL, BAIL_EVENT_USER_SAMPLE } = require('./mcp.core');

// A full-access API key: /mcp serves API keys only, and every key has a scope list.
const CONTEXT = { email: 'researcher@example.org', scopes: ['*'] };

const SURVEYS = [
  { id: 'v2', survey_name: 'HPV', shortcode: 'main', title: 'Main', formid: 'f1', created: '2026-02-01', metadata: { wave: 1 }, translation_conf: {} },
  { id: 'v1', survey_name: 'HPV', shortcode: 'main', title: 'Main', formid: 'f0', created: '2026-01-01' },
  { id: 'b1', survey_name: 'HPV', shortcode: 'branch', title: 'Branch', formid: 'f2', created: '2026-01-15' },
  { id: 's1', survey_name: 'Solo', shortcode: 'only', title: 'Solo', formid: 'f3', created: '2026-01-20', timeouts: [{ name: 'w', type: 'relative', value: '2 days' }], off_time: null },
];

function makeService(overrides = {}) {
  const calls = [];
  // `args2` is the second positional argument, for the service functions that
  // take (resolvedSurvey, ...) rather than one options object.
  const record = name => async (args, args2, args3, args4) => {
    const call = { name, args, args2 };
    // Only the bail update takes three positional arguments; recording it
    // conditionally keeps every existing `eql` on a two-argument call valid.
    if (args3 !== undefined) call.args3 = args3;
    calls.push(call);
    const impl = overrides[name];
    return typeof impl === 'function' ? impl(args, args2, args3, args4) : impl;
  };

  const service = {
    listSurveys: record('listSurveys'),
    getSurveyForm: record('getSurveyForm'),
    createTypeformForm: record('createTypeformForm'),
    registerSurveyVersion: record('registerSurveyVersion'),
    updateSettings: record('updateSettings'),
    // monitoring
    resolveSurvey: record('resolveSurvey'),
    statesSummary: record('statesSummary'),
    listStates: record('listStates'),
    stateDetail: record('stateDetail'),
    healthFindings: record('healthFindings'),
    platformNotices: record('platformNotices'),
    // data
    startExport: record('startExport'),
    listExports: record('listExports'),
    getResponses: record('getResponses'),
    // templates and media
    listTemplates: record('listTemplates'),
    getTemplate: record('getTemplate'),
    createTemplate: record('createTemplate'),
    deleteTemplate: record('deleteTemplate'),
    listAssets: record('listAssets'),
    uploadAsset: record('uploadAsset'),
    fetchSource: record('fetchSource'),
    // bails
    resolveVlabUser: record('resolveVlabUser'),
    listBails: record('listBails'),
    getBail: record('getBail'),
    createBail: record('createBail'),
    updateBail: record('updateBail'),
    deleteBail: record('deleteBail'),
    previewBail: record('previewBail'),
    bailEvents: record('bailEvents'),
    bailAttempts: record('bailAttempts'),
    userBailEvents: record('userBailEvents'),
    // accounts
    listMessagingAccounts: record('listMessagingAccounts'),
    numberHealth: record('numberHealth'),
    registerNumber: record('registerNumber'),
    listTypeformForms: record('listTypeformForms'),
    '@noCallThru': true,
  };

  // What the real resolveVlabUser answers: the row for this email, created if
  // it was not there. No tool ever sees the id it returns.
  if (!overrides.resolveVlabUser) {
    service.resolveVlabUser = async args => {
      calls.push({ name: 'resolveVlabUser', args });
      return { id: 'vlab-user-1', email: args.email };
    };
  }

  if (!overrides.listSurveys) {
    service.listSurveys = async args => {
      calls.push({ name: 'listSurveys', args });
      return SURVEYS;
    };
  }

  // The same ownership answer the real resolveSurvey gives over SURVEYS.
  if (!overrides.resolveSurvey) {
    service.resolveSurvey = async args => {
      calls.push({ name: 'resolveSurvey', args });
      const mine = SURVEYS.filter(r => r.survey_name === args.survey_name);
      if (!mine.length) {
        return { ok: false, notFound: true, known: [...new Set(SURVEYS.map(r => r.survey_name))] };
      }
      return {
        ok: true,
        email: args.email,
        surveyName: args.survey_name,
        shortcodes: [...new Set(mine.map(r => r.shortcode))],
      };
    };
  }

  return { service, calls };
}

function loadTools(overrides) {
  const { service, calls } = makeService(overrides);
  const tools = proxyquire('./mcp.tools', { './mcp.service': service });
  return { runTool: tools.runTool, tools, calls };
}

const payloadOf = result => JSON.parse(result.content[0].text);
const textOf = result => result.content[0].text;

describe('mcp.tools: argument validation', () => {
  it('rejects an unknown tool without calling anything', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('delete_survey', {}, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Unknown tool "delete_survey"/);
    expect(calls).to.have.lengthOf(0);
  });

  it('rejects bad arguments before any IO happens', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_survey', { formid: 'f1' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Invalid arguments/);
    expect(textOf(out)).to.match(/missing required property "survey_name"/);
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: list_surveys', () => {
  it('returns the study -> form -> version summary for the caller', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('list_surveys', {}, CONTEXT);

    expect(calls[0]).to.eql({ name: 'listSurveys', args: { email: CONTEXT.email } });
    const body = payloadOf(out);
    expect(body.survey_count).to.equal(2);
    expect(body.surveys.map(s => s.survey_name)).to.eql(['HPV', 'Solo']);
  });

  it('names the surveys that do exist when a filter matches nothing', async () => {
    const { runTool } = loadTools();
    const out = await runTool('list_surveys', { survey_name: 'HPB' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/"HPV", "Solo"/);
  });
});

describe('mcp.tools: create_typeform_form', () => {
  it('sends the built payload and reports the formid and the next step', async () => {
    const { runTool, calls } = loadTools({
      createTypeformForm: async () => ({
        ok: true,
        form: { id: 'abc123', url: 'https://form.typeform.com/to/abc123', title: 'Survey' },
      }),
    });

    const out = await runTool(
      'create_typeform_form',
      {
        title: 'Survey',
        fields: [
          { type: 'mc', ref: 'q1', title: 'Agree?', choices: ['Yes', 'No'] },
          { type: 'statement', ref: 'vid', title: 'Watch', description: 'type: moviehouse' },
        ],
        hidden: ['userid'],
      },
      CONTEXT,
    );

    const sent = calls[0].args.payload;
    expect(sent.fields[0].title).to.equal('Agree?\n- A. Yes\n- B. No');
    expect(sent.fields[1].properties.description).to.equal('type: moviehouse');
    expect(sent.hidden).to.eql(['userid']);

    const body = payloadOf(out);
    expect(body.formid).to.equal('abc123');
    expect(body.field_count).to.equal(2);
    expect(body.next_step).to.match(/create_survey/);
  });

  it('refuses a form spec the Typeform API would reject, without calling it', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool(
      'create_typeform_form',
      { title: 'S', fields: [{ type: 'mc', ref: 'q1', title: 'Pick' }] },
      CONTEXT,
    );

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/multiple_choice needs "choices"/);
    expect(calls).to.have.lengthOf(0);
  });

  it('explains how to connect Typeform when no credential exists', async () => {
    const { runTool } = loadTools({
      createTypeformForm: async () => ({ ok: false, missingCredential: true }),
    });

    const out = await runTool(
      'create_typeform_form',
      { title: 'S', fields: [{ type: 'text', ref: 'q', title: 'Q' }] },
      CONTEXT,
    );

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.equal(NO_TYPEFORM_CREDENTIAL);
  });
});

describe('mcp.tools: create_survey', () => {
  const args = {
    formid: 'f9',
    survey_name: 'New Study',
    shortcode: 'ns1',
    title: 'Screener',
  };

  it('registers the version and explains the immutability model', async () => {
    const { runTool, calls } = loadTools({
      registerSurveyVersion: async a => ({
        ok: true,
        survey: { id: 'new', ...a, created: '2026-03-01' },
      }),
    });

    const out = await runTool('create_survey', args, CONTEXT);

    expect(calls[1].name).to.equal('registerSurveyVersion');
    expect(calls[1].args).to.include({ email: CONTEXT.email, formid: 'f9', shortcode: 'ns1' });

    const body = payloadOf(out);
    expect(body.created).to.include({ survey_name: 'New Study', version: 1 });
    expect(body.note).to.match(/create_survey_version/);
  });

  // Reusing an existing survey_name is how you publish a revision, not how you
  // start a study, and getting that wrong silently forks a live study in two.
  it('refuses an existing survey_name and points at create_survey_version', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_survey', { ...args, survey_name: 'HPV' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/already exists/);
    expect(textOf(out)).to.match(/create_survey_version/);
    expect(calls.map(c => c.name)).to.eql(['listSurveys']);
  });

  it('surfaces an expected service failure as a readable tool error', async () => {
    // `expected` is the flag mcp.service.ToolFailure sets; asserting on the
    // flag rather than the class keeps this test off the real service module,
    // which pulls in the pg pool.
    const { runTool } = loadTools({
      registerSurveyVersion: async () => {
        const err = new Error('Typeform has no form with id "f9" for this account.');
        err.expected = true;
        throw err;
      },
    });

    const out = await runTool('create_survey', args, CONTEXT);
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Typeform has no form with id "f9"/);
  });

  it('never leaks an unexpected failure as a thrown exception', async () => {
    const { runTool } = loadTools({
      registerSurveyVersion: async () => {
        throw new Error('connection terminated unexpectedly');
      },
    });

    const out = await runTool('create_survey', args, CONTEXT);
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/failed unexpectedly/);
  });
});

describe('mcp.tools: create_survey_version', () => {
  it('inherits everything from the current version when given only survey_name', async () => {
    const { runTool, calls } = loadTools({
      registerSurveyVersion: async a => ({
        ok: true,
        survey: { id: 'v3', ...a, created: '2026-03-01' },
      }),
    });

    const out = await runTool('create_survey_version', { survey_name: 'Solo' }, CONTEXT);

    expect(calls[1].args).to.include({
      email: CONTEXT.email,
      survey_name: 'Solo',
      shortcode: 'only',
      formid: 'f3',
      title: 'Solo',
    });

    const body = payloadOf(out);
    expect(body.replaces.id).to.equal('s1');
    expect(body.created.version).to.equal(2);
    // Settings do not follow a version; saying so is the whole point.
    expect(body.note).to.match(/were NOT carried over/);
  });

  it('refuses an ambiguous study before writing anything', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_survey_version', { survey_name: 'HPV' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/contains 2 forms/);
    expect(calls.map(c => c.name)).to.eql(['listSurveys']);
  });

  it('versions the named form when the study has several', async () => {
    const { runTool, calls } = loadTools({
      registerSurveyVersion: async a => ({ ok: true, survey: { id: 'v3', ...a } }),
    });

    await runTool(
      'create_survey_version',
      { survey_name: 'HPV', shortcode: 'main', formid: 'f5' },
      CONTEXT,
    );

    expect(calls[1].args).to.include({ shortcode: 'main', formid: 'f5' });
    expect(calls[1].args.metadata).to.eql({ wave: 1 });
  });
});

describe('mcp.tools: get_survey_form', () => {
  const STORED = { form: '{"fields":[{"ref":"q1"}]}', messages: '{"k":"v"}' };

  it('reads the latest version of the named form', async () => {
    const { runTool, calls } = loadTools({ getSurveyForm: STORED });
    const out = await runTool('get_survey_form', { survey_name: 'HPV', shortcode: 'main' }, CONTEXT);

    expect(calls[1]).to.eql({ name: 'getSurveyForm', args: { email: CONTEXT.email, id: 'v2' }, args2: undefined });
    expect(payloadOf(out)).to.include({ id: 'v2', version: 2, is_latest: true });
    expect(payloadOf(out).form).to.eql({ fields: [{ ref: 'q1' }] });
  });

  it('reads an older version by id', async () => {
    const { runTool } = loadTools({ getSurveyForm: STORED });
    const out = await runTool('get_survey_form', { id: 'v1' }, CONTEXT);

    expect(payloadOf(out)).to.include({ id: 'v1', version: 1, is_latest: false });
  });

  it('never queries for an id the caller does not own', async () => {
    const { runTool, calls } = loadTools({ getSurveyForm: STORED });
    const out = await runTool('get_survey_form', { id: 'someone-elses' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(calls.map(c => c.name)).to.eql(['listSurveys']);
  });

  it('reports a version that vanished between the list and the read', async () => {
    const { runTool } = loadTools({ getSurveyForm: undefined });
    const out = await runTool('get_survey_form', { survey_name: 'Solo' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/no longer exists/);
  });
});

describe('mcp.tools: update_survey_settings', () => {
  it('refuses a call that would change nothing', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('update_survey_settings', { surveyid: 's1' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Nothing to change/);
    expect(calls).to.have.lengthOf(0);
  });

  it('passes only the settings through and reports the retired flag', async () => {
    const { runTool, calls } = loadTools({
      updateSettings: async () => ({
        ok: true,
        survey: { survey_name: 'Solo', shortcode: 'only' },
        settings: { timeouts: null, off_time: '2026-05-01' },
      }),
    });

    const out = await runTool(
      'update_survey_settings',
      { surveyid: 's1', off_time: '2026-05-01' },
      CONTEXT,
    );

    expect(calls[0].args).to.eql({
      email: CONTEXT.email,
      surveyid: 's1',
      args: { off_time: '2026-05-01' },
    });
    expect(payloadOf(out)).to.include({ retired: true, shortcode: 'only' });
  });

  it('explains that settings key off a version id when the id is not the caller’s', async () => {
    const { runTool } = loadTools({
      updateSettings: async () => ({ ok: false, notFound: true }),
    });

    const out = await runTool(
      'update_survey_settings',
      { surveyid: 'someone-elses', timeouts: [] },
      CONTEXT,
    );

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/belongs to you/);
    expect(textOf(out)).to.match(/not a survey_name or a shortcode/);
  });

  /*
   * Per-tool scoping. The auth middleware marks /mcp delegated and cannot gate
   * it, so this table is the only scope enforcement a tool call gets.
   */
  describe('scope enforcement', () => {
    const scoped = scopes => ({ ...CONTEXT, scopes });

    it('lets a survey-read key list surveys', async () => {
      const { runTool } = loadTools({ listSurveys: async () => SURVEYS });
      const out = await runTool('list_surveys', {}, scoped(['surveys:read']));
      expect(out.isError).to.not.equal(true);
    });

    it('refuses a write tool to a survey-read key, and says what it needs', async () => {
      const { runTool, calls } = loadTools({ listSurveys: async () => SURVEYS });

      const out = await runTool(
        'create_survey',
        { formid: 'f9', survey_name: 'New', shortcode: 'new', title: 'New' },
        scoped(['surveys:read']),
      );

      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/not permitted to use "create_survey"/);
      expect(textOf(out)).to.match(/surveys:write/);
      // and nothing was attempted
      expect(calls).to.have.length(0);
    });

    it('allows a write tool to a survey-write key', async () => {
      const { runTool } = loadTools({
        listSurveys: async () => [],
        registerSurveyVersion: async () => ({
          ok: true,
          survey: { id: 'n1', survey_name: 'New', shortcode: 'new', title: 'New', formid: 'f9', created: '2026-03-01' },
        }),
      });

      const out = await runTool(
        'create_survey',
        { formid: 'f9', survey_name: 'New', shortcode: 'new', title: 'New' },
        scoped(['surveys:write']),
      );

      expect(out.isError).to.not.equal(true);
    });

    it('denies every tool to a caller with no scope list, and says an API key is needed', async () => {
      const { runTool, calls } = loadTools({ listSurveys: async () => SURVEYS });
      for (const scopes of [undefined, null]) {
        const out = await runTool('list_surveys', {}, { email: CONTEXT.email, scopes });
        expect(out.isError).to.equal(true);
        expect(textOf(out)).to.match(/accepts API keys only/);
        expect(textOf(out)).to.match(/Access page/);
      }
      expect(calls).to.have.length(0);
    });

    it('answers toolAllowed false for absent scopes, whatever the tool', () => {
      const { toolAllowed, TOOL_SCOPES } = loadTools().tools;
      Object.keys(TOOL_SCOPES).forEach(name => {
        expect(toolAllowed(undefined, name), name).to.equal(false);
        expect(toolAllowed(null, name), name).to.equal(false);
        expect(toolAllowed(['*'], name), name).to.equal(true);
      });
    });

    it('denies every tool to a key with an empty scope list', async () => {
      const { runTool, calls } = loadTools({ listSurveys: async () => SURVEYS });
      const out = await runTool('list_surveys', {}, scoped([]));
      expect(out.isError).to.equal(true);
      expect(calls).to.have.length(0);
    });

    it('has a scope for every tool it dispatches', () => {
      const { TOOL_HANDLERS, TOOL_SCOPES } = loadTools().tools;
      Object.keys(TOOL_HANDLERS).forEach(name => {
        expect(TOOL_SCOPES[name], `${name} has no entry in TOOL_SCOPES`).to.be.a('string');
      });
    });
  });
});

/*
 * Monitoring. Every survey-scoped tool goes through resolveSurvey — the same
 * lookup the REST middleware uses — and hands the resolved survey (with its
 * shortcodes, the query pre-filter) to the service. A miss is a tool error
 * naming the caller's real surveys, and nothing else is called.
 */
describe('mcp.tools: monitoring', () => {
  const RESOLVED = { email: CONTEXT.email, surveyName: 'HPV', shortcodes: ['main', 'branch'] };

  describe('get_states_summary', () => {
    it('resolves the survey and returns the summary rows', async () => {
      const summary = { summary: [{ current_state: 'ERROR', current_form: 'main', count: 3 }] };
      const { runTool, calls } = loadTools({ statesSummary: async () => summary });

      const out = await runTool('get_states_summary', { survey_name: 'HPV' }, CONTEXT);

      expect(calls.map(c => c.name)).to.eql(['resolveSurvey', 'statesSummary']);
      expect(calls[1].args).to.eql(RESOLVED);
      expect(payloadOf(out)).to.eql(summary);
    });

    it('answers a survey that is not yours with the ones that are, and stops', async () => {
      const { runTool, calls } = loadTools();
      const out = await runTool('get_states_summary', { survey_name: 'Nope' }, CONTEXT);

      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/No survey named "Nope"/);
      expect(textOf(out)).to.match(/"HPV", "Solo"/);
      expect(calls.map(c => c.name)).to.eql(['resolveSurvey']);
    });
  });

  describe('list_states', () => {
    it('maps the arguments onto the query filters and shapes the page', async () => {
      const { runTool, calls } = loadTools({
        listStates: async () => ({ states: [{ userid: 'u1', current_state: 'ERROR' }], total: 7 }),
      });

      const out = await runTool(
        'list_states',
        { survey_name: 'HPV', state: 'ERROR', error_tag: 'FB', limit: 5, offset: 5 },
        CONTEXT,
      );

      const [survey, filters] = [calls[1].args, calls[1].args2];
      expect(survey).to.eql(RESOLVED);
      expect(filters).to.eql({
        state: 'ERROR',
        errorTag: 'FB',
        form: undefined,
        search: undefined,
        limit: 5,
        offset: 5,
      });
      expect(payloadOf(out)).to.eql({
        total: 7,
        limit: 5,
        offset: 5,
        items: [{ userid: 'u1', current_state: 'ERROR' }],
      });
    });

    it('caps the limit at 200 no matter what is asked', async () => {
      const { runTool, calls } = loadTools({ listStates: async () => ({ states: [], total: 0 }) });
      await runTool('list_states', { survey_name: 'HPV', limit: 100000 }, CONTEXT);
      expect(calls[1].args2.limit).to.equal(200);
    });
  });

  describe('get_participant_state', () => {
    it('returns the full row for one participant', async () => {
      const row = { userid: 'u1', current_state: 'ERROR', state_json: { qa: [] } };
      const { runTool, calls } = loadTools({ stateDetail: async () => row });

      const out = await runTool('get_participant_state', { survey_name: 'HPV', userid: 'u1' }, CONTEXT);

      expect(calls[1].args).to.eql(RESOLVED);
      expect(calls[1].args2).to.equal('u1');
      expect(payloadOf(out)).to.eql(row);
    });

    it('names the missing participant rather than returning nothing', async () => {
      const { runTool } = loadTools({ stateDetail: async () => null });
      const out = await runTool('get_participant_state', { survey_name: 'HPV', userid: 'ghost' }, CONTEXT);

      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/No participant "ghost" in survey "HPV"/);
    });
  });

  describe('get_survey_health', () => {
    it('returns the findings and aggregates for the resolved survey', async () => {
      const health = { window_hours: 24, findings: [{ level: 'action' }], aggregates: {} };
      const { runTool, calls } = loadTools({ healthFindings: async () => health });

      const out = await runTool('get_survey_health', { survey_name: 'Solo' }, CONTEXT);

      expect(calls[1].args).to.eql({ email: CONTEXT.email, surveyName: 'Solo', shortcodes: ['only'] });
      expect(payloadOf(out)).to.eql(health);
    });
  });

  describe('get_platform_notices', () => {
    it('returns the notices without touching any survey', async () => {
      const { runTool, calls } = loadTools({ platformNotices: async () => ({ notices: [] }) });
      const out = await runTool('get_platform_notices', {}, CONTEXT);

      expect(calls.map(c => c.name)).to.eql(['platformNotices']);
      expect(payloadOf(out)).to.eql({ notices: [] });
    });

    it('needs platform:read, not surveys:read', async () => {
      const { runTool } = loadTools({ platformNotices: async () => ({ notices: [] }) });
      const refused = await runTool('get_platform_notices', {}, { ...CONTEXT, scopes: ['surveys:read'] });
      expect(refused.isError).to.equal(true);
      expect(textOf(refused)).to.match(/platform:read/);

      const ok = await runTool('get_platform_notices', {}, { ...CONTEXT, scopes: ['platform:read'] });
      expect(ok.isError).to.not.equal(true);
    });
  });

  it('lets a surveys:read key read participant state, as REST does', async () => {
    const { runTool } = loadTools({ statesSummary: async () => ({ summary: [] }) });
    const out = await runTool('get_states_summary', { survey_name: 'HPV' }, { ...CONTEXT, scopes: ['surveys:read'] });
    expect(out.isError).to.not.equal(true);
  });
});

describe('mcp.tools: data', () => {
  describe('start_export', () => {
    it('resolves the survey, inserts the request and explains how to follow it', async () => {
      const { runTool, calls } = loadTools({
        startExport: async () => ({ export_id: 'e1', source: 'chat_log', status: 'Requested' }),
      });

      const out = await runTool(
        'start_export',
        { survey_name: 'HPV', export_type: 'chat_log', options: { include_metadata: true } },
        CONTEXT,
      );

      expect(calls.map(c => c.name)).to.eql(['resolveSurvey', 'startExport']);
      expect(calls[1].args).to.eql({
        email: CONTEXT.email,
        survey_name: 'HPV',
        export_type: 'chat_log',
        options: { include_metadata: true },
      });
      expect(payloadOf(out)).to.include({ export_id: 'e1', export_type: 'chat_log', status: 'Requested' });
      expect(payloadOf(out).note).to.match(/list_exports/);
    });

    it('refuses an option from another export type before any IO', async () => {
      const { runTool, calls } = loadTools();
      const out = await runTool(
        'start_export',
        { survey_name: 'HPV', export_type: 'full_messages', options: { pivot: true } },
        CONTEXT,
      );

      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/unknown property "pivot"/);
      expect(calls).to.have.lengthOf(0);
    });

    it('refuses a survey that is not yours before inserting anything', async () => {
      const { runTool, calls } = loadTools();
      const out = await runTool('start_export', { survey_name: 'Nope', export_type: 'responses' }, CONTEXT);

      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/No survey named "Nope"/);
      expect(calls.map(c => c.name)).to.eql(['resolveSurvey']);
    });

    it('needs exports:write', async () => {
      const { runTool, calls } = loadTools();
      const out = await runTool(
        'start_export',
        { survey_name: 'HPV', export_type: 'responses' },
        { ...CONTEXT, scopes: ['exports:read', 'surveys:write'] },
      );
      expect(out.isError).to.equal(true);
      expect(textOf(out)).to.match(/exports:write/);
      expect(calls).to.have.lengthOf(0);
    });
  });

  describe('list_exports', () => {
    const ROWS = [
      { id: 'e2', user_id: CONTEXT.email, survey_id: 'HPV', source: 'responses', status: 'Finished', export_link: 'https://x/e2', updated: '2026-09-02', retry_count: 0, options: {} },
      { id: 'e1', user_id: CONTEXT.email, survey_id: 'HPV', source: 'chat_log', status: 'Requested', export_link: 'Not Found', updated: '2026-09-01', retry_count: 0, options: {} },
    ];

    it('lists everything without a survey filter and projects the rows', async () => {
      const { runTool, calls } = loadTools({ listExports: async () => ROWS });
      const out = await runTool('list_exports', {}, CONTEXT);

      expect(calls.map(c => c.name)).to.eql(['listExports']);
      expect(calls[0].args).to.eql({ email: CONTEXT.email, survey_name: undefined });
      const body = payloadOf(out);
      expect(body.count).to.equal(2);
      expect(body.items[0]).to.include({ id: 'e2', status: 'Finished', export_link: 'https://x/e2' });
      expect(body.items[1].export_link).to.equal(null);
      expect(body.items[0]).to.not.have.property('user_id');
    });

    it('resolves the survey when one is named', async () => {
      const { runTool, calls } = loadTools({ listExports: async () => [] });
      await runTool('list_exports', { survey_name: 'HPV' }, CONTEXT);
      expect(calls.map(c => c.name)).to.eql(['resolveSurvey', 'listExports']);
      expect(calls[1].args).to.eql({ email: CONTEXT.email, survey_name: 'HPV' });

      const out = await runTool('list_exports', { survey_name: 'Nope' }, CONTEXT);
      expect(out.isError).to.equal(true);
    });
  });

  describe('get_responses', () => {
    const rows = n => Array.from({ length: n }, (_, i) => ({ userid: `u${i}`, token: `t${i}` }));

    it('passes the cursor and a clamped page size, and returns the next cursor', async () => {
      const { runTool, calls } = loadTools({ getResponses: async () => ({ responses: rows(500) }) });

      const out = await runTool(
        'get_responses',
        { survey_name: 'HPV', after: 'abc', page_size: 100000 },
        CONTEXT,
      );

      expect(calls[1].args).to.eql({ email: CONTEXT.email, survey_name: 'HPV', after: 'abc', pageSize: 500 });
      const body = payloadOf(out);
      expect(body.page_size).to.equal(500);
      expect(body.next_cursor).to.equal('t499');
      expect(body.items).to.have.lengthOf(500);
    });

    it('defaults to 25 rows and ends paging on a short page', async () => {
      const { runTool, calls } = loadTools({ getResponses: async () => ({ responses: rows(3) }) });
      const out = await runTool('get_responses', { survey_name: 'HPV' }, CONTEXT);

      expect(calls[1].args).to.include({ after: null, pageSize: 25 });
      expect(payloadOf(out).next_cursor).to.equal(null);
    });

    // The whole reason `responses` is its own resource.
    it('refuses a surveys:read key and needs responses:read', async () => {
      const { runTool } = loadTools({ getResponses: async () => ({ responses: [] }) });
      const refused = await runTool('get_responses', { survey_name: 'HPV' }, { ...CONTEXT, scopes: ['surveys:write'] });
      expect(refused.isError).to.equal(true);
      expect(textOf(refused)).to.match(/responses:read/);

      const ok = await runTool('get_responses', { survey_name: 'HPV' }, { ...CONTEXT, scopes: ['responses:read'] });
      expect(ok.isError).to.not.equal(true);
    });
  });
});

describe('mcp.tools: templates', () => {
  const RECORD = { id: 't1', account_id: 'page1', name: 'prize_ready', language: 'en_US', body: 'Hi {{1}}', status: 'PENDING', rejection_reason: null, buttons: [] };

  it('lists templates, optionally by account', async () => {
    const { runTool, calls } = loadTools({ listTemplates: async () => [RECORD] });
    const out = await runTool('list_message_templates', { account_id: 'page1' }, CONTEXT);
    expect(calls[0].args).to.eql({ email: CONTEXT.email, accountId: 'page1' });
    expect(payloadOf(out)).to.eql({ count: 1, items: [RECORD] });
  });

  it('gets one template', async () => {
    const { runTool, calls } = loadTools({ getTemplate: async () => RECORD });
    const out = await runTool('get_message_template', { id: 't1' }, CONTEXT);
    expect(calls[0].args).to.eql({ email: CONTEXT.email, id: 't1' });
    expect(payloadOf(out).name).to.equal('prize_ready');
  });

  it('creates a template and explains that approval is asynchronous', async () => {
    const { runTool, calls } = loadTools({ createTemplate: async () => RECORD });
    const out = await runTool(
      'create_message_template',
      { account_id: 'page1', name: 'prize_ready', language: 'en_US', body: 'Hi {{1}}', examples: ['Ada'], buttons: [{ label: 'Yes' }] },
      CONTEXT,
    );
    expect(calls[0].args).to.eql({
      email: CONTEXT.email,
      accountId: 'page1',
      name: 'prize_ready',
      language: 'en_US',
      body: 'Hi {{1}}',
      buttons: [{ label: 'Yes' }],
      examples: ['Ada'],
    });
    const body = payloadOf(out);
    expect(body.status).to.equal('PENDING');
    expect(body.note).to.match(/Approval is asynchronous/);
  });

  it('says so when Meta approved immediately', async () => {
    const { runTool } = loadTools({ createTemplate: async () => ({ ...RECORD, status: 'APPROVED' }) });
    const out = await runTool('create_message_template', { account_id: 'p', name: 'n', language: 'en', body: 'x' }, CONTEXT);
    expect(payloadOf(out).note).to.match(/can be sent now/);
  });

  // The service's TemplateFailure is `expected`; the message is Meta's own.
  it('relays a Meta rejection or a validation failure as a tool error', async () => {
    const { runTool } = loadTools({
      createTemplate: async () => {
        const err = new Error('name must be lowercase letters, digits, and underscores only (snake_case)');
        err.expected = true;
        err.status = 400;
        throw err;
      },
    });
    const out = await runTool('create_message_template', { account_id: 'p', name: 'Bad Name', language: 'en', body: 'x' }, CONTEXT);
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/snake_case/);
  });

  it('deletes a template and warns about surveys that name it', async () => {
    const { runTool, calls } = loadTools({ deleteTemplate: async () => ({ id: 't1', name: 'prize_ready', language: 'en_US' }) });
    const out = await runTool('delete_message_template', { id: 't1' }, CONTEXT);
    expect(calls[0].args).to.eql({ email: CONTEXT.email, id: 't1' });
    expect(payloadOf(out).deleted.name).to.equal('prize_ready');
    expect(payloadOf(out).note).to.match(/Removed at Meta/);
  });

  it('needs templates:write to create or delete, templates:read to list', async () => {
    const { runTool, calls } = loadTools({ listTemplates: async () => [] });
    const denied = await runTool('delete_message_template', { id: 't1' }, { ...CONTEXT, scopes: ['templates:read'] });
    expect(denied.isError).to.equal(true);
    expect(textOf(denied)).to.match(/templates:write/);
    expect(calls).to.have.lengthOf(0);

    const ok = await runTool('list_message_templates', {}, { ...CONTEXT, scopes: ['templates:read'] });
    expect(ok.isError).to.not.equal(true);
  });
});

describe('mcp.tools: media', () => {
  const ASSET = { id: 'a1', filename: 'welcome.png', mediaType: 'image', mimeType: 'image/png', byteSize: 70, created: '2026-09-01', url: 'https://media.vlab.digital/a/a1/welcome.png' };
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('lists the library', async () => {
    const { runTool } = loadTools({ listAssets: async () => [ASSET] });
    const out = await runTool('list_media', {}, CONTEXT);
    expect(payloadOf(out)).to.eql({ count: 1, items: [ASSET] });
  });

  it('uploads from base64 without any fetch, and fires the fan-out without waiting', async () => {
    let fannedOut = false;
    const { runTool, calls } = loadTools({
      uploadAsset: async () => ({ ok: true, deduplicated: false, asset: ASSET, fanOut: async () => { fannedOut = true; } }),
    });

    const out = await runTool('upload_media', { filename: 'welcome.png', content_base64: PNG_B64 }, CONTEXT);

    expect(calls.map(c => c.name)).to.eql(['uploadAsset']);
    const { file } = calls[0].args;
    expect(file.originalname).to.equal('welcome.png');
    expect(file.mimetype).to.equal(undefined);
    expect(file.buffer.slice(1, 4).toString()).to.equal('PNG');
    expect(payloadOf(out)).to.include({ id: 'a1', url: ASSET.url, deduplicated: false });
    expect(fannedOut).to.equal(true);
  });

  it('uploads from a URL, passing the fetched content type as the claim', async () => {
    const { runTool, calls } = loadTools({
      fetchSource: async () => ({ buffer: Buffer.from('bytes'), contentType: 'audio/mp4', url: 'https://cdn.example.org/a.m4a' }),
      uploadAsset: async () => ({ ok: true, deduplicated: true, asset: ASSET, fanOut: async () => {} }),
    });

    const out = await runTool('upload_media', { filename: 'a.m4a', source_url: 'https://cdn.example.org/a.m4a' }, CONTEXT);

    expect(calls.map(c => c.name)).to.eql(['fetchSource', 'uploadAsset']);
    expect(calls[0].args).to.equal('https://cdn.example.org/a.m4a');
    expect(calls[1].args.file.mimetype).to.equal('audio/mp4');
    expect(payloadOf(out).deduplicated).to.equal(true);
  });

  it('refuses both sources, neither source, and a private URL before any IO', async () => {
    const { runTool, calls } = loadTools();
    for (const args of [
      { filename: 'a.png' },
      { filename: 'a.png', source_url: 'https://x.org/a', content_base64: PNG_B64 },
      { filename: 'a.png', source_url: 'http://169.254.169.254/x' },
    ]) {
      const out = await runTool('upload_media', args, CONTEXT);
      expect(out.isError, JSON.stringify(args)).to.equal(true);
    }
    expect(calls).to.have.lengthOf(0);
  });

  it('relays a refusal from validation with nothing stored', async () => {
    const { runTool } = loadTools({ uploadAsset: async () => ({ ok: false, error: 'GIF is not supported; use JPEG or PNG' }) });
    const out = await runTool('upload_media', { filename: 'a.gif', content_base64: 'R0lGODlh' }, CONTEXT);
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/GIF is not supported; use JPEG or PNG\. Nothing was stored/);
  });

  it('relays a fetch failure as a tool error', async () => {
    const { runTool } = loadTools({
      fetchSource: async () => { const e = new Error('source_url answered HTTP 404; nothing was uploaded.'); e.expected = true; throw e; },
    });
    const out = await runTool('upload_media', { filename: 'a.png', source_url: 'https://cdn.example.org/gone.png' }, CONTEXT);
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/HTTP 404/);
  });

  it('needs media:write to upload', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('upload_media', { filename: 'a.png', content_base64: PNG_B64 }, { ...CONTEXT, scopes: ['media:read'] });
    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/media:write/);
    expect(calls).to.have.lengthOf(0);
  });
});

// ---------------------------------------------------------------------------
// Bails. Every operation goes through resolveVlabUser first, and no tool
// takes or returns a user id.
// ---------------------------------------------------------------------------

const BAIL = {
  id: 'b1',
  name: 'Stuck 4 weeks',
  description: 'Move people who stalled',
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

const DEFINITION = {
  conditions: { type: 'state', value: 'BLOCKED' },
  execution: { timing: 'immediate' },
};

const bailFailure = (message, status = 404) => {
  const err = new Error(message);
  err.expected = true;
  err.status = status;
  return err;
};

const USER_LIST_DEFINITION = {
  type: 'user_list',
  user_list: { users: [{ userid: 'u1', pageid: 'p1', shortcode: 'dest' }] },
  execution: { timing: 'immediate' },
};

const INVALID_PAGEIDS =
  'no messaging account owned by this user for pageids: p1, p2 ' +
  '(connect them in the dashboard, or use one of your own)';

describe('mcp.tools: list_bails', () => {
  it('resolves the caller to a user and lists their bails without the tree', async () => {
    const { runTool, calls } = loadTools({ listBails: async () => ({ bails: [{ bail: BAIL, last_event: null }] }) });
    const out = await runTool('list_bails', {}, CONTEXT);

    expect(calls[0]).to.eql({ name: 'resolveVlabUser', args: { email: CONTEXT.email } });
    expect(calls[1].args).to.eql({ id: 'vlab-user-1', email: CONTEXT.email });

    const body = payloadOf(out);
    expect(body.count).to.equal(1);
    expect(body.items[0].name).to.equal('Stuck 4 weeks');
    expect(body.items[0]).to.not.have.property('definition');
  });

  it('answers an empty account with an empty list, not an error', async () => {
    const { runTool } = loadTools({ listBails: async () => ({ bails: [] }) });
    expect(payloadOf(await runTool('list_bails', {}, CONTEXT))).to.eql({ count: 0, items: [] });
  });
});

describe('mcp.tools: get_bail', () => {
  it('returns the full definition', async () => {
    const { runTool, calls } = loadTools({ getBail: async () => ({ bail: BAIL, last_event: null }) });
    const out = await runTool('get_bail', { bail_id: 'b1' }, CONTEXT);

    expect(calls[1].args2).to.equal('b1');
    expect(payloadOf(out).definition).to.eql(BAIL.definition);
  });

  // Exodus answers 4xx with a message worth relaying; bails.service marks it
  // expected, and an expected error is a tool error, never a dead turn.
  it('relays a bail that is not there as a tool error', async () => {
    const { runTool } = loadTools({ getBail: async () => { throw bailFailure('bail not found'); } });
    const out = await runTool('get_bail', { bail_id: 'nope' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/bail not found/);
  });
});

describe('mcp.tools: create_bail', () => {
  it('sends the definition with both destinations agreeing', async () => {
    const { runTool, calls } = loadTools({ createBail: async () => ({ bail: BAIL, last_event: null }) });
    await runTool('create_bail', { name: 'b', definition: DEFINITION, destination_form: 'exit' }, CONTEXT);

    const sent = calls[1].args2;
    expect(sent.definition.action.destination_form).to.equal('exit');
    expect(sent.destination_form).to.equal('exit');
  });

  it('says nothing has moved when it was created disabled', async () => {
    const { runTool } = loadTools({ createBail: async () => ({ bail: BAIL, last_event: null }) });
    const out = await runTool('create_bail', { name: 'b', definition: DEFINITION, destination_form: 'exit' }, CONTEXT);
    expect(payloadOf(out).note).to.match(/nothing has moved/);
  });

  it('warns that it is live when created enabled', async () => {
    const { runTool } = loadTools({ createBail: async () => ({ bail: { ...BAIL, enabled: true }, last_event: null }) });
    const out = await runTool('create_bail', { name: 'b', definition: DEFINITION, destination_form: 'exit', enabled: true }, CONTEXT);
    expect(payloadOf(out).note).to.match(/ENABLED/);
  });

  it('refuses a silently-broken schedule before any IO', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_bail', {
      name: 'b',
      definition: { ...DEFINITION, execution: { timing: 'scheduled', time_of_day: '9am', timezone: 'UTC' } },
      destination_form: 'exit',
    }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/time_of_day/);
    expect(calls).to.have.lengthOf(0);
  });

  it('refuses an unknown condition type against the schema', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_bail', {
      name: 'b',
      definition: { ...DEFINITION, conditions: { type: 'mood', value: 'sad' } },
    }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/definition.conditions.type/);
    expect(calls).to.have.lengthOf(0);
  });

  // Exodus owns the pageid check: a user_list entry must name a messaging
  // account of the caller's, and its refusal is the only useful answer here.
  it('relays a pageid the caller does not own, message intact', async () => {
    const { runTool } = loadTools({
      createBail: async () => { throw bailFailure(INVALID_PAGEIDS, 400); },
    });
    const out = await runTool('create_bail', { name: 'b', definition: USER_LIST_DEFINITION }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.equal(INVALID_PAGEIDS);
  });

  it('needs users:write', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('create_bail', { name: 'b', definition: DEFINITION }, { ...CONTEXT, scopes: ['users:read'] });

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/users:write/);
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: update_bail', () => {
  it('sends only the fields that were passed', async () => {
    const { runTool, calls } = loadTools({ updateBail: async () => ({ bail: { ...BAIL, enabled: true }, last_event: null }) });
    await runTool('update_bail', { bail_id: 'b1', enabled: true }, CONTEXT);

    expect(calls[1].args2).to.equal('b1');
    expect(calls[1].args3).to.eql({ enabled: true });
  });

  it('says what enabling it means', async () => {
    const { runTool } = loadTools({ updateBail: async () => ({ bail: { ...BAIL, enabled: true }, last_event: null }) });
    const out = await runTool('update_bail', { bail_id: 'b1', enabled: true }, CONTEXT);
    expect(payloadOf(out).note).to.match(/Now enabled/);
  });

  it('says what disabling it does not undo', async () => {
    const { runTool } = loadTools({ updateBail: async () => ({ bail: BAIL, last_event: null }) });
    const out = await runTool('update_bail', { bail_id: 'b1', enabled: false }, CONTEXT);
    expect(payloadOf(out).note).to.match(/stay where it put them/);
  });

  it('refuses an update with nothing in it', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('update_bail', { bail_id: 'b1' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Nothing to change/);
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: delete_bail', () => {
  it('reports what it deleted and what it did not undo', async () => {
    const { runTool, calls } = loadTools({ deleteBail: async () => null });
    const out = await runTool('delete_bail', { bail_id: 'b1' }, CONTEXT);

    expect(calls[1].args2).to.equal('b1');
    expect(payloadOf(out).deleted).to.equal('b1');
    expect(payloadOf(out).note).to.match(/stay where it put them/);
  });
});

describe('mcp.tools: preview_bail', () => {
  it('returns the count with a bounded sample', async () => {
    const users = Array.from({ length: 200 }, (_, i) => ({ userid: `u${i}`, pageid: 'p' }));
    const { runTool } = loadTools({ previewBail: async () => ({ count: 200, users, sql: 'SELECT 1', params: [] }) });
    const out = await runTool('preview_bail', { definition: { ...DEFINITION, action: { destination_form: 'exit' } } }, CONTEXT);

    const body = payloadOf(out);
    expect(body.count).to.equal(200);
    expect(body.users).to.have.length(25);
    expect(body.sql).to.equal('SELECT 1');
  });

  it('validates the definition the same way create_bail does', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('preview_bail', {
      definition: { execution: { timing: 'scheduled', time_of_day: '09:00', timezone: 'Mars/Olympus' } },
    }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/timezone/);
    expect(calls).to.have.lengthOf(0);
  });

  it('relays a pageid the caller does not own, message intact', async () => {
    const { runTool } = loadTools({
      previewBail: async () => { throw bailFailure(INVALID_PAGEIDS, 400); },
    });
    const out = await runTool('preview_bail', { definition: USER_LIST_DEFINITION }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.equal(INVALID_PAGEIDS);
  });
});

describe('mcp.tools: list_bail_events', () => {
  const events = n => Array.from({ length: n }, (_, i) => ({
    id: `e${i}`, bail_id: 'b1', event_type: 'execution', timestamp: '2026-01-01T00:00:00Z',
    users_matched: 1, users_bailed: 1, execution_results: { user_ids: ['u1'] },
    definition_snapshot: { huge: true },
  }));

  it('asks the user-wide feed for the clamped limit when no bail is named', async () => {
    const { runTool, calls } = loadTools({ userBailEvents: async () => ({ events: events(3) }) });
    await runTool('list_bail_events', { limit: 9000 }, CONTEXT);

    expect(calls[1].name).to.equal('userBailEvents');
    expect(calls[1].args2).to.equal(500);
  });

  it('cuts the per-bail history client-side, since that endpoint takes no limit', async () => {
    const { runTool, calls } = loadTools({ bailEvents: async () => ({ events: events(10) }) });
    const out = await runTool('list_bail_events', { bail_id: 'b1', limit: 4 }, CONTEXT);

    expect(calls[1].name).to.equal('bailEvents');
    expect(calls[1].args2).to.equal('b1');

    const body = payloadOf(out);
    expect(body.count).to.equal(4);
    expect(body.truncated).to.equal(true);
    expect(body.items[0]).to.not.have.property('definition_snapshot');
  });

  describe('for events that record attempts', () => {
    const run = (id, extra) => ({ ...events(1)[0], id, execution_results: null, ...extra });
    // The call recorder keeps three positional arguments; the query is fourth.
    const asked = [];
    const reply = (user, bailId, eventId, query) => {
      asked.push([eventId, query.status, query.limit]);
      return query.status === 'sent'
        ? [{ userid: 'u1', pageid: 'p', attempted_at: null, error: null }]
        : [{ userid: 'u2', pageid: 'p', attempted_at: 't', error: 'refused' }];
    };

    it('takes the sent and failed samples from the attempts endpoint', async () => {
      const { runTool } = loadTools({
        bailEvents: async () => ({
          events: [run('e9', { status: 'finished', users_sent: 1, users_failed: 1, users_not_reached: 0 })],
        }),
        bailAttempts: reply,
      });
      const body = payloadOf(await runTool('list_bail_events', { bail_id: 'b1' }, CONTEXT));

      expect(asked).to.eql([
        ['e9', 'sent', BAIL_EVENT_USER_SAMPLE], ['e9', 'failed', BAIL_EVENT_USER_SAMPLE],
      ]);
      expect(body.items[0].bailed_user_ids).to.eql(['u1']);
      expect(body.items[0].failed).to.eql([{ userid: 'u2', pageid: 'p', error: 'refused' }]);
    });

    it('skips lookups that would be empty', async () => {
      const { runTool, calls } = loadTools({
        bailEvents: async () => ({
          events: [run('e9', { status: 'finished', users_sent: 0, users_failed: 0, users_not_reached: 0 })],
        }),
      });
      await runTool('list_bail_events', { bail_id: 'b1' }, CONTEXT);
      expect(calls.filter(c => c.name === 'bailAttempts')).to.have.lengthOf(0);
    });

    it('leaves events without a status on execution_results, with no lookup', async () => {
      const { runTool, calls } = loadTools({ bailEvents: async () => ({ events: events(2) }) });
      const body = payloadOf(await runTool('list_bail_events', { bail_id: 'b1' }, CONTEXT));

      expect(calls.filter(c => c.name === 'bailAttempts')).to.have.lengthOf(0);
      expect(body.items[0].bailed_user_ids).to.eql(['u1']);
    });

    it('degrades one event, not the list, when its lookup fails with a 5xx', async () => {
      const { runTool } = loadTools({
        bailEvents: async () => ({
          events: [
            run('e8', { status: 'finished', users_sent: 7, users_failed: 0 }),
            run('e9', { status: 'finished', users_sent: 1, users_failed: 0 }),
          ],
        }),
        bailAttempts: async (user, bailId, eventId) => {
          if (eventId === 'e8') throw Object.assign(new Error('exodus 503'), { status: 503 });
          return [{ userid: 'u1', pageid: 'p', attempted_at: null, error: null }];
        },
      });
      const out = await runTool('list_bail_events', { bail_id: 'b1' }, CONTEXT);
      const [bad, good] = payloadOf(out).items;

      expect(bad.attempts_error).to.equal('exodus 503');
      expect(bad.bailed_user_id_count).to.equal(7);
      expect(good.attempts_error).to.equal(null);
      expect(good.bailed_user_ids).to.eql(['u1']);
    });

    it('falls back to the event when the lookup is refused', async () => {
      const failure = Object.assign(new Error('nope'), { expected: true });
      const { runTool } = loadTools({
        bailEvents: async () => ({
          events: [run('e9', { status: 'finished', users_sent: 1, users_failed: 0, execution_results: { user_ids: ['old'] } })],
        }),
        bailAttempts: async () => { throw failure; },
      });
      const body = payloadOf(await runTool('list_bail_events', { bail_id: 'b1' }, CONTEXT));
      expect(body.items[0].bailed_user_ids).to.eql(['old']);
    });
  });

  it('defaults the limit when none is given', async () => {
    const { runTool, calls } = loadTools({ userBailEvents: async () => ({ events: [] }) });
    await runTool('list_bail_events', {}, CONTEXT);
    expect(calls[1].args2).to.equal(100);
  });
});

// ---------------------------------------------------------------------------
// Accounts.
// ---------------------------------------------------------------------------

describe('mcp.tools: list_messaging_accounts', () => {
  const ROWS = [
    { entity: 'facebook_page', key: '1234', details: { access_token: 'SECRET', name: 'HPV Page' } },
    { entity: 'whatsapp_business', key: '5678', details: { token: 'ALSO_SECRET', verified_name: 'HPV WhatsApp', waba_id: 'w1' } },
  ];

  it('reports the account_id and display name only', async () => {
    const { runTool } = loadTools({ listMessagingAccounts: async () => ROWS });
    const body = payloadOf(await runTool('list_messaging_accounts', {}, CONTEXT));

    expect(body.count).to.equal(2);
    expect(body.items[0]).to.eql({ entity: 'facebook_page', account_id: '1234', name: 'HPV Page', created: null });
  });

  // The contract that matters: no token, anywhere, at any depth.
  it('leaks nothing from the credential details blob', async () => {
    const { runTool } = loadTools({ listMessagingAccounts: async () => ROWS });
    const text = textOf(await runTool('list_messaging_accounts', {}, CONTEXT));

    ['SECRET', 'ALSO_SECRET', 'waba_id', 'details'].forEach(word => {
      expect(text).to.not.include(word);
    });
  });

  it('needs credentials:read', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('list_messaging_accounts', {}, { ...CONTEXT, scopes: ['surveys:read'] });

    expect(out.isError).to.equal(true);
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: get_whatsapp_health', () => {
  const NUMBER = { phone_number_id: 'w1', quality_rating: 'RED', error: null };

  it('passes the requested ids and returns the numbers as items', async () => {
    const { runTool, calls } = loadTools({ numberHealth: async () => ({ ok: true, numbers: [NUMBER] }) });
    const body = payloadOf(await runTool('get_whatsapp_health', { phone_number_ids: ['w1'] }, CONTEXT));

    expect(calls[0].args).to.eql({ email: CONTEXT.email, phoneNumberIds: ['w1'] });
    expect(body).to.eql({ count: 1, items: [NUMBER] });
  });

  it('reads all numbers when none is named', async () => {
    const { runTool, calls } = loadTools({ numberHealth: async () => ({ ok: true, numbers: [] }) });
    await runTool('get_whatsapp_health', {}, CONTEXT);

    expect(calls[0].args.phoneNumberIds).to.eql([]);
  });

  it('answers an id that is not the caller\'s with the ones that are', async () => {
    const { runTool } = loadTools({
      numberHealth: async () => ({ ok: false, error: 'No WhatsApp number connected to your account with phone_number_id w9', known: ['w1'] }),
    });
    const out = await runTool('get_whatsapp_health', { phone_number_ids: ['w9'] }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.include('w9').and.include('Your WhatsApp numbers: w1');
  });

  it('needs credentials:read', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('get_whatsapp_health', {}, { ...CONTEXT, scopes: ['surveys:read'] });

    expect(out.isError).to.equal(true);
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: register_whatsapp_number', () => {
  const NUMBER = { phone_number_id: 'w1', status: 'CONNECTED', error: null };

  it('registers the named number for the caller and returns the new health', async () => {
    const { runTool, calls } = loadTools({
      registerNumber: async () => ({ ok: true, registration: 'registered', registration_error: null, number: NUMBER }),
    });
    const out = await runTool('register_whatsapp_number', { phone_number_id: 'w1' }, CONTEXT);

    expect(out.isError).to.not.equal(true);
    expect(calls[0].args).to.eql({ email: CONTEXT.email, phoneNumberId: 'w1' });
    expect(payloadOf(out)).to.eql({ registration: 'registered', number: NUMBER });
  });

  it('reports an already registered number as a success', async () => {
    const { runTool } = loadTools({
      registerNumber: async () => ({ ok: true, registration: 'already_registered', registration_error: null, number: NUMBER }),
    });
    const out = await runTool('register_whatsapp_number', { phone_number_id: 'w1' }, CONTEXT);

    expect(out.isError).to.not.equal(true);
    expect(payloadOf(out).registration).to.equal('already_registered');
  });

  it('is a tool error carrying Meta\'s reason and the health when registration fails', async () => {
    const { runTool } = loadTools({
      registerNumber: async () => ({
        ok: true,
        registration: 'failed',
        registration_error: { code: 133005, message: 'Two step verification PIN Mismatch' },
        number: { ...NUMBER, status: 'PENDING' },
      }),
    });
    const out = await runTool('register_whatsapp_number', { phone_number_id: 'w1' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.include('PIN Mismatch').and.include('133005').and.include('PENDING');
  });

  it('answers an id that is not the caller\'s with the ones that are', async () => {
    const { runTool } = loadTools({
      registerNumber: async () => ({ ok: false, error: 'No WhatsApp number connected to your account with phone_number_id w9', known: ['w1'] }),
    });
    const out = await runTool('register_whatsapp_number', { phone_number_id: 'w9' }, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.include('Your WhatsApp numbers: w1');
  });

  it('requires phone_number_id', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('register_whatsapp_number', {}, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(calls).to.have.lengthOf(0);
  });

  it('needs credentials:write; credentials:read is not enough', async () => {
    const { runTool, calls } = loadTools();
    const out = await runTool('register_whatsapp_number', { phone_number_id: 'w1' }, { ...CONTEXT, scopes: ['credentials:read'] });

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.include('credentials:write');
    expect(calls).to.have.lengthOf(0);
  });
});

describe('mcp.tools: list_typeform_forms', () => {
  it('reports each form as the id create_survey takes', async () => {
    const { runTool } = loadTools({
      listTypeformForms: async () => ({
        ok: true,
        forms: { total_items: 1, items: [{ id: 'f9', title: 'Intake', last_updated_at: '2026-01-01T00:00:00Z' }] },
      }),
    });
    const body = payloadOf(await runTool('list_typeform_forms', {}, CONTEXT));

    expect(body.items).to.eql([{ formid: 'f9', title: 'Intake', last_updated_at: '2026-01-01T00:00:00Z' }]);
  });

  it('says how to connect Typeform when no token is stored', async () => {
    const { runTool } = loadTools({ listTypeformForms: async () => ({ ok: false, missingCredential: true }) });
    const out = await runTool('list_typeform_forms', {}, CONTEXT);

    expect(out.isError).to.equal(true);
    expect(textOf(out)).to.match(/Connect one in the dashboard/);
  });
});
