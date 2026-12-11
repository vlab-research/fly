'use strict';

/*
 * Unit tests for the MCP functional core. No database, no network, no stubs —
 * every function here is pure, which is the whole reason the decision layer was
 * split out of the tool handlers.
 */

const { expect } = require('chai');

const core = require('./mcp.core');

const {
  TOOLS,
  SURVEY_TOOLS,
  MONITORING_TOOLS,
  DATA_TOOLS,
  TEMPLATE_TOOLS,
  MEDIA_TOOLS,
  BAIL_TOOLS,
  TICKET_TOOLS,
  ACCOUNT_TOOLS,
  SERVER_INSTRUCTIONS,
  MAX_CHOICES,
  clampLimit,
  redactCredential,
  BAIL_EVENT_USER_SAMPLE,
  PREVIEW_USER_SAMPLE,
  MAX_USER_LIST,
  validateBailDefinition,
  buildBailRequest,
  shapeBail,
  shapeBailSummary,
  shapeBailEvents,
  shapeBailPreview,
  shapeTypeformForms,
  STATE_NAMES,
  LIST_STATES_LIMIT,
  unknownSurveyError,
  buildStatesFilters,
  shapeStatesList,
  noParticipantError,
  EXPORT_TYPES,
  EXPORT_OPTION_SCHEMAS,
  GET_RESPONSES_PAGE,
  validateExportOptions,
  shapeExportRow,
  shapeExportStarted,
  shapeResponsesPage,
  MAX_UPLOAD_BYTES,
  MCP_BODY_LIMIT_BYTES,
  base64DecodedBytes,
  validateUploadSource,
  decodeBase64,
  shapeUploadResult,
  validateAgainstSchema,
  validateToolArgs,
  toolByName,
  resolveFieldType,
  expandChoices,
  applyFieldDefaults,
  validateFormSpec,
  buildTypeformCreatePayload,
  buildSurveyRecord,
  summariseSurveys,
  findById,
  surveyNameExists,
  resolvePreviousVersion,
  resolveFormVersion,
  shapeSurveyForm,
  buildVersionRequest,
  mergeSettings,
  toolResult,
  toolError,
  invalidArgsError,
} = core;

/*
 * Every tool the server advertises, by area, in order. Adding a tool means
 * adding its name here — which is the point: the advertised surface is a
 * contract, and this table is where a reviewer sees it change.
 */
const TOOL_NAMES = {
  SURVEY_TOOLS: [
    'list_surveys',
    'get_survey_form',
    'create_typeform_form',
    'create_survey',
    'create_survey_version',
    'update_survey_settings',
  ],
  MONITORING_TOOLS: [
    'get_states_summary',
    'list_states',
    'get_participant_state',
    'get_survey_health',
    'get_platform_notices',
  ],
  DATA_TOOLS: ['start_export', 'list_exports', 'get_responses'],
  TEMPLATE_TOOLS: [
    'list_message_templates',
    'get_message_template',
    'create_message_template',
    'delete_message_template',
  ],
  MEDIA_TOOLS: ['list_media', 'upload_media'],
  BAIL_TOOLS: [
    'list_bails',
    'get_bail',
    'create_bail',
    'update_bail',
    'delete_bail',
    'preview_bail',
    'list_bail_events',
  ],
  TICKET_TOOLS: [],
  ACCOUNT_TOOLS: [
    'list_messaging_accounts',
    'get_whatsapp_health',
    'register_whatsapp_number',
    'list_typeform_forms',
  ],
};

const AREAS = {
  SURVEY_TOOLS,
  MONITORING_TOOLS,
  DATA_TOOLS,
  TEMPLATE_TOOLS,
  MEDIA_TOOLS,
  BAIL_TOOLS,
  TICKET_TOOLS,
  ACCOUNT_TOOLS,
};

describe('mcp.core: tool definitions', () => {
  it('exposes exactly the expected tools, per area and in order', () => {
    Object.entries(TOOL_NAMES).forEach(([area, names]) => {
      expect(AREAS[area].map(t => t.name), area).to.eql(names);
    });
    expect(TOOLS.map(t => t.name)).to.eql([].concat(...Object.values(TOOL_NAMES)));
  });

  it('gives every tool a unique name, a description and an object schema', () => {
    expect(new Set(TOOLS.map(t => t.name)).size).to.equal(TOOLS.length);

    TOOLS.forEach(tool => {
      expect(tool.description, tool.name).to.be.a('string');
      expect(tool.inputSchema, tool.name).to.include({ type: 'object' });
      expect(tool.inputSchema.properties, tool.name).to.be.an('object');
    });
  });

  // The append-only model is the single most surprising thing about this API.
  // An agent that misses it creates duplicate studies trying to edit one, so
  // the explanation being present is a contract, not a nicety.
  it('explains append-only versioning in every tool that writes a version', () => {
    ['create_survey', 'create_survey_version'].forEach(name => {
      expect(toolByName(name).description, name).to.match(/APPEND-ONLY VERSIONING/);
    });
    expect(SERVER_INSTRUCTIONS).to.match(/APPEND-ONLY VERSIONING/);
  });

  it('documents that every schema property carries a description', () => {
    TOOLS.forEach(tool => {
      Object.entries(tool.inputSchema.properties).forEach(([key, schema]) => {
        expect(schema.description, `${tool.name}.${key}`).to.be.a('string');
      });
    });
  });

  it('points authors at the Description box for rich question types', () => {
    const desc = toolByName('create_typeform_form').inputSchema.properties.fields.items
      .properties.description.description;

    ['webview', 'link_tracking', 'moviehouse', 'stitch', 'YAML'].forEach(word => {
      expect(desc).to.include(word);
    });
    // The silent-failure trap from documentation/questions.md.
    expect(desc).to.match(/SILENTLY/);
  });
});

describe('mcp.core: validateAgainstSchema', () => {
  const schema = {
    type: 'object',
    required: ['a'],
    additionalProperties: false,
    properties: {
      a: { type: 'string', minLength: 1 },
      n: { type: 'number' },
      e: { type: 'string', enum: ['x', 'y'] },
      list: { type: 'array', minItems: 1, items: { type: 'string' } },
      nullable: { type: ['string', 'null'] },
    },
  };

  it('accepts a valid object', () => {
    expect(validateAgainstSchema(schema, { a: 'hi', n: 2, e: 'x', list: ['q'] })).to.eql([]);
  });

  it('reports a missing required property', () => {
    expect(validateAgainstSchema(schema, {})).to.eql(['arguments: missing required property "a"']);
  });

  it('reports an unknown property and names the accepted ones', () => {
    const [err] = validateAgainstSchema(schema, { a: 'x', shortcod: 'y' });
    expect(err).to.match(/unknown property "shortcod"/);
    expect(err).to.match(/accepted: a, n, e, list, nullable/);
  });

  it('reports a wrong type with the type it actually got', () => {
    expect(validateAgainstSchema(schema, { a: 5 })).to.eql([
      'a: expected string, got integer',
    ]);
  });

  it('accepts an integer where a number is wanted', () => {
    expect(validateAgainstSchema(schema, { a: 'x', n: 3 })).to.eql([]);
  });

  it('enforces enums, minLength and minItems', () => {
    expect(validateAgainstSchema(schema, { a: '', e: 'z', list: [] })).to.eql([
      'a: must be at least 1 character(s)',
      'e: must be one of "x", "y"',
      'list: must contain at least 1 item(s)',
    ]);
  });

  it('validates array items and names the index', () => {
    expect(validateAgainstSchema(schema, { a: 'x', list: ['ok', 3] })).to.eql([
      'list.[1]: expected string, got integer',
    ]);
  });

  it('accepts null only where the type union allows it', () => {
    expect(validateAgainstSchema(schema, { a: 'x', nullable: null })).to.eql([]);
    expect(validateAgainstSchema(schema, { a: 'x', n: null })).to.eql([
      'n: expected number, got null',
    ]);
  });
});

describe('mcp.core: validateToolArgs', () => {
  it('rejects an unknown tool by listing the real ones', () => {
    const { ok, errors } = validateToolArgs('update_survey', {});
    expect(ok).to.equal(false);
    expect(errors[0]).to.match(/Unknown tool "update_survey"/);
    expect(errors[0]).to.match(/create_survey_version/);
  });

  it('accepts a fully specified create_survey call', () => {
    expect(
      validateToolArgs('create_survey', {
        formid: 'abc123',
        survey_name: 'HPV Study',
        shortcode: 'hpv1',
        title: 'Screener',
      }),
    ).to.eql({ ok: true });
  });

  it('lists every missing required argument at once', () => {
    const { errors } = validateToolArgs('create_survey', { formid: 'abc' });
    expect(errors).to.have.length(3);
  });

  it('treats missing arguments as an empty object', () => {
    expect(validateToolArgs('list_surveys', undefined)).to.eql({ ok: true });
  });

  it('validates timeout entries structurally', () => {
    const { errors } = validateToolArgs('update_survey_settings', {
      surveyid: 'id',
      timeouts: [{ name: 'wait1', type: 'eventually', value: '2 days' }],
    });
    expect(errors[0]).to.match(/timeouts\.\[0\]\.type: must be one of "relative", "absolute"/);
  });
});

describe('mcp.core: Typeform form construction', () => {
  it('maps the typeform-create.py type shortcuts', () => {
    expect(resolveFieldType('mc')).to.equal('multiple_choice');
    expect(resolveFieldType('text')).to.equal('short_text');
    expect(resolveFieldType('phone')).to.equal('phone_number');
    expect(resolveFieldType('number')).to.equal('number');
    expect(resolveFieldType('statement')).to.equal('statement');
  });

  it('passes a full Typeform type through untouched', () => {
    expect(resolveFieldType('opinion_scale')).to.equal('opinion_scale');
  });

  // Byte-for-byte the shape scripts/typeform-create.py produces: the letters
  // go in the title, and the answers are the letters.
  it('expands choices into lettered title lines with A/B/C answers', () => {
    const field = expandChoices({
      type: 'mc',
      ref: 'colour',
      title: 'Pick a color',
      choices: ['Red', 'Blue', 'Green'],
    });

    expect(field.title).to.equal('Pick a color\n- A. Red\n- B. Blue\n- C. Green');
    expect(field.properties.choices).to.eql([{ label: 'A' }, { label: 'B' }, { label: 'C' }]);
    expect(field.type).to.equal('multiple_choice');
    expect(field.choices).to.equal(undefined);
  });

  it('leaves a field without choices alone', () => {
    const field = expandChoices({ type: 'text', ref: 'q', title: 'Why?' });
    expect(field).to.eql({ type: 'short_text', ref: 'q', title: 'Why?' });
  });

  // The Description box is where every rich Fly type is authored, so it has to
  // land at properties.description and nowhere else.
  it('moves a field description into properties.description', () => {
    const field = applyFieldDefaults({
      type: 'statement',
      ref: 'vid',
      title: 'Watch',
      description: 'type: moviehouse\nvideoId: "164118668"',
    });

    expect(field.properties.description).to.equal('type: moviehouse\nvideoId: "164118668"');
    expect(field.description).to.equal(undefined);
  });

  it('applies the same defaults as typeform-create.py', () => {
    const payload = buildTypeformCreatePayload({
      title: 'Survey',
      fields: [
        { type: 'mc', ref: 'q1', title: 'Yes?', choices: ['Yes', 'No'] },
        { type: 'text', ref: 'q2', title: 'Why?' },
      ],
      hidden: ['userid', 'surveyid'],
    });

    expect(payload.fields[0].validations).to.eql({ required: false });
    expect(payload.fields[0].properties.allow_multiple_selection).to.equal(false);
    expect(payload.fields[0].properties.vertical_alignment).to.equal(true);
    expect(payload.fields[1].validations).to.eql({ required: false });
    expect(payload.hidden).to.eql(['userid', 'surveyid']);
    expect(payload.thankyou_screens[0].ref).to.equal('default_ending');
  });

  it('lets the caller override any applied default', () => {
    const payload = buildTypeformCreatePayload({
      title: 'Survey',
      fields: [
        {
          type: 'mc',
          ref: 'q1',
          title: 'Yes?',
          choices: ['Yes', 'No'],
          validations: { required: true },
          properties: { allow_multiple_selection: true },
        },
      ],
    });

    expect(payload.fields[0].validations.required).to.equal(true);
    expect(payload.fields[0].properties.allow_multiple_selection).to.equal(true);
  });

  // typeform-create.py hardcodes the internal WA44hg test workspace. Doing that
  // here would drop a real researcher's form into someone else's workspace.
  it('omits workspace unless one is given', () => {
    expect(buildTypeformCreatePayload({ title: 't', fields: [] }).workspace).to.equal(undefined);
    expect(
      buildTypeformCreatePayload({ title: 't', fields: [], workspace_id: 'WA44hg' }).workspace,
    ).to.eql({ href: 'https://api.typeform.com/workspaces/WA44hg' });
  });

  it('rejects duplicate refs, over-long choice lists and choiceless multiple choice', () => {
    const errors = validateFormSpec({
      fields: [
        { type: 'text', ref: 'q1', title: 'a' },
        { type: 'text', ref: 'q1', title: 'b' },
        {
          type: 'mc',
          ref: 'q2',
          title: 'c',
          choices: Array.from({ length: MAX_CHOICES + 1 }, (_, i) => `c${i}`),
        },
        { type: 'multiple_choice', ref: 'q3', title: 'd' },
      ],
    });

    expect(errors).to.have.length(3);
    expect(errors[0]).to.match(/duplicate ref "q1"/);
    expect(errors[1]).to.match(/maximum is 13/);
    expect(errors[2]).to.match(/multiple_choice needs "choices"/);
  });
});

describe('mcp.core: survey shaping', () => {
  const created = new Date('2026-01-01T00:00:00Z');

  it('builds the survey row, defaulting the two JSON columns', () => {
    expect(
      buildSurveyRecord({
        formid: 'f1',
        form: '{}',
        messages: '{}',
        title: 'T',
        userid: 'u1',
        shortcode: 'sc',
        survey_name: 'S',
        created,
      }),
    ).to.eql({
      formid: 'f1',
      form: '{}',
      messages: '{}',
      title: 'T',
      userid: 'u1',
      shortcode: 'sc',
      survey_name: 'S',
      metadata: {},
      translation_conf: {},
      created,
    });
  });
});

describe('mcp.core: summariseSurveys', () => {
  const rows = [
    { id: 'v3', survey_name: 'HPV', shortcode: 'main', title: 'Main v3', formid: 'f1', created: '2026-03-01' },
    { id: 'v2', survey_name: 'HPV', shortcode: 'main', title: 'Main v2', formid: 'f1', created: '2026-02-01' },
    { id: 'v1', survey_name: 'HPV', shortcode: 'main', title: 'Main v1', formid: 'f1', created: '2026-01-01', off_time: '2026-02-01' },
    { id: 'b1', survey_name: 'HPV', shortcode: 'branch', title: 'Branch', formid: 'f2', created: '2026-01-15' },
    { id: 'o1', survey_name: 'Other', shortcode: 'other', title: 'Other', formid: 'f3', created: '2026-01-20' },
  ];

  it('groups study -> form -> versions and numbers versions oldest-first', () => {
    const out = summariseSurveys(rows);

    expect(out.survey_count).to.equal(2);
    const hpv = out.surveys.find(s => s.survey_name === 'HPV');
    expect(hpv.form_count).to.equal(2);

    const main = hpv.forms.find(f => f.shortcode === 'main');
    expect(main.version_count).to.equal(3);
    expect(main.versions.map(v => [v.version, v.id])).to.eql([[3, 'v3'], [2, 'v2'], [1, 'v1']]);
    expect(main.current.id).to.equal('v3');
  });

  it('normalises absent settings to null rather than dropping them', () => {
    const main = summariseSurveys(rows).surveys[0].forms[0];
    expect(main.current.off_time).to.equal(null);
    expect(main.current.timeouts).to.equal(null);
    expect(main.versions[2].off_time).to.equal('2026-02-01');
  });

  it('filters to one study', () => {
    const out = summariseSurveys(rows, { survey_name: 'Other' });
    expect(out.survey_count).to.equal(1);
    expect(out.surveys[0].forms[0].shortcode).to.equal('other');
  });

  it('handles an empty list', () => {
    expect(summariseSurveys([])).to.eql({ survey_count: 0, surveys: [] });
  });

  it('orders by created, not by input order', () => {
    const shuffled = [rows[1], rows[2], rows[0]];
    expect(summariseSurveys(shuffled).surveys[0].forms[0].current.id).to.equal('v3');
  });
});

describe('mcp.core: resolvePreviousVersion', () => {
  const rows = [
    { id: 'a2', survey_name: 'HPV', shortcode: 'main', formid: 'f1', title: 'M2', created: '2026-02-01' },
    { id: 'a1', survey_name: 'HPV', shortcode: 'main', formid: 'f0', title: 'M1', created: '2026-01-01' },
    { id: 'b1', survey_name: 'HPV', shortcode: 'branch', formid: 'f2', title: 'B', created: '2026-01-15' },
    { id: 'c1', survey_name: 'Solo', shortcode: 'only', formid: 'f3', title: 'S', created: '2026-01-20' },
  ];

  it('picks the newest version when the study has one form', () => {
    const out = resolvePreviousVersion(rows, { survey_name: 'Solo' });
    expect(out.ok).to.equal(true);
    expect(out.previous.id).to.equal('c1');
  });

  it('refuses an ambiguous study and names the forms', () => {
    const out = resolvePreviousVersion(rows, { survey_name: 'HPV' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/contains 2 forms \("main", "branch"\)/);
    expect(out.error).to.match(/Pass `shortcode`/);
  });

  it('disambiguates by shortcode and takes that form’s newest row', () => {
    const out = resolvePreviousVersion(rows, { survey_name: 'HPV', shortcode: 'main' });
    expect(out.previous.id).to.equal('a2');
  });

  // A shortcode that does not exist is a new form, and a new form is an orphan
  // no participant link points at. Guessing here is the damaging option.
  it('refuses an unknown shortcode instead of creating one', () => {
    const out = resolvePreviousVersion(rows, { survey_name: 'HPV', shortcode: 'maim' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/no form with shortcode "maim"/);
    expect(out.error).to.match(/"main", "branch"/);
  });

  it('refuses an unknown survey_name and lists the real ones', () => {
    const out = resolvePreviousVersion(rows, { survey_name: 'HPB' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/No survey named "HPB"/);
    expect(out.error).to.match(/"HPV", "Solo"/);
  });

  it('says so when the researcher has nothing at all', () => {
    expect(resolvePreviousVersion([], { survey_name: 'x' }).error).to.match(/no surveys yet/);
  });
});

describe('mcp.core: resolveFormVersion', () => {
  const rows = [
    { id: 'a2', survey_name: 'HPV', shortcode: 'main', created: '2026-02-01' },
    { id: 'a1', survey_name: 'HPV', shortcode: 'main', created: '2026-01-01' },
    { id: 'b1', survey_name: 'HPV', shortcode: 'branch', created: '2026-01-15' },
    { id: 'c1', survey_name: 'Solo', shortcode: 'only', created: '2026-01-20' },
  ];

  it('takes the newest version of a single-form study', () => {
    expect(resolveFormVersion(rows, { survey_name: 'Solo' }).row.id).to.equal('c1');
  });

  it('takes the newest version of the named form', () => {
    expect(resolveFormVersion(rows, { survey_name: 'HPV', shortcode: 'main' }).row.id).to.equal('a2');
  });

  it('reads an older version by id', () => {
    expect(resolveFormVersion(rows, { id: 'a1' }).row.id).to.equal('a1');
  });

  it('refuses an id that is not in the caller\'s list', () => {
    const out = resolveFormVersion(rows, { id: 'someone-elses' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/No survey version with id "someone-elses" belongs to you/);
  });

  it('refuses an id combined with a name', () => {
    const out = resolveFormVersion(rows, { id: 'a1', survey_name: 'HPV' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/not both/);
  });

  it('refuses a call that names nothing', () => {
    expect(resolveFormVersion(rows, {}).error).to.match(/Pass `survey_name`/);
  });

  it('refuses an ambiguous study and names the forms', () => {
    const out = resolveFormVersion(rows, { survey_name: 'HPV' });
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/contains 2 forms \("main", "branch"\)/);
  });

  it('refuses an unknown shortcode and lists the real ones', () => {
    const out = resolveFormVersion(rows, { survey_name: 'HPV', shortcode: 'maim' });
    expect(out.error).to.match(/no form with shortcode "maim".*"main", "branch"/);
  });

  it('refuses an unknown survey_name and lists the real ones', () => {
    const out = resolveFormVersion(rows, { survey_name: 'HPB' });
    expect(out.error).to.match(/No survey named "HPB"\. Your surveys are: "HPV", "Solo"/);
  });
});

describe('mcp.core: shapeSurveyForm', () => {
  const rows = [
    { id: 'a2', survey_name: 'HPV', shortcode: 'main', title: 'M', formid: 'f1', created: '2026-02-01' },
    { id: 'a1', survey_name: 'HPV', shortcode: 'main', title: 'M', formid: 'f0', created: '2026-01-01', off_time: '2026-02-01' },
    { id: 'b1', survey_name: 'HPV', shortcode: 'branch', title: 'B', formid: 'f2', created: '2026-03-01' },
  ];
  const stored = { form: '{"fields":[{"ref":"q1"}]}', messages: '{"k":"v"}' };

  it('parses the stored JSON and numbers the version within its form', () => {
    const out = shapeSurveyForm(rows[1], rows, stored);
    expect(out).to.include({ id: 'a1', version: 1, version_count: 2, is_latest: false, off_time: '2026-02-01' });
    expect(out.form).to.eql({ fields: [{ ref: 'q1' }] });
    expect(out.messages).to.eql({ k: 'v' });
  });

  it('marks the newest row of the form as latest, ignoring other forms', () => {
    expect(shapeSurveyForm(rows[0], rows, stored)).to.include({ version: 2, is_latest: true });
  });

  it('returns null messages when none were stored', () => {
    expect(shapeSurveyForm(rows[0], rows, { form: '{}', messages: null }).messages).to.equal(null);
  });
});

describe('mcp.core: buildVersionRequest', () => {
  const previous = {
    id: 'a2',
    survey_name: 'HPV',
    shortcode: 'main',
    formid: 'f1',
    title: 'Main',
    metadata: { wave: 1 },
    translation_conf: { self: true },
  };

  // The common case: edit the questions in Typeform, re-import the same form.
  it('inherits everything when only survey_name is given', () => {
    expect(buildVersionRequest(previous, { survey_name: 'HPV' })).to.eql({
      survey_name: 'HPV',
      shortcode: 'main',
      formid: 'f1',
      title: 'Main',
      metadata: { wave: 1 },
      translation_conf: { self: true },
    });
  });

  it('applies overrides', () => {
    const out = buildVersionRequest(previous, {
      survey_name: 'HPV',
      formid: 'f9',
      title: 'Main v2',
      metadata: {},
    });
    expect(out.formid).to.equal('f9');
    expect(out.title).to.equal('Main v2');
    expect(out.metadata).to.eql({});
  });

  // The shortcode is the participant-link identity; a caller cannot move it.
  it('never lets the caller change the shortcode', () => {
    expect(buildVersionRequest(previous, { survey_name: 'HPV', shortcode: 'other' }).shortcode)
      .to.equal('main');
  });
});

describe('mcp.core: mergeSettings', () => {
  const current = { timeouts: [{ name: 'w', type: 'relative', value: '2 days' }], off_time: '2026-05-01' };

  // The write is an upsert over both columns, so a partial update would
  // otherwise silently un-retire a survey.
  it('keeps the field the caller did not mention', () => {
    expect(mergeSettings(current, { timeouts: [] })).to.eql({
      timeouts: null,
      off_time: '2026-05-01',
    });
    expect(mergeSettings(current, { off_time: null }).timeouts).to.eql(current.timeouts);
  });

  it('clears a field on an explicit null', () => {
    expect(mergeSettings(current, { off_time: null }).off_time).to.equal(null);
  });

  it('handles a version with no settings row yet', () => {
    expect(mergeSettings({}, { off_time: '2026-06-01' })).to.eql({
      timeouts: null,
      off_time: '2026-06-01',
    });
  });
});

describe('mcp.core: lookups and results', () => {
  const rows = [{ id: 'a' }, { id: 'b' }];

  it('finds a survey by id and returns null otherwise', () => {
    expect(findById(rows, 'b')).to.eql({ id: 'b' });
    expect(findById(rows, 'z')).to.equal(null);
  });

  it('detects an existing survey_name', () => {
    expect(surveyNameExists([{ survey_name: 'X' }], 'X')).to.equal(true);
    expect(surveyNameExists([{ survey_name: 'X' }], 'Y')).to.equal(false);
  });

  it('shapes a successful result as pretty JSON text', () => {
    const out = toolResult({ a: 1 });
    expect(out.content[0]).to.eql({ type: 'text', text: '{\n  "a": 1\n}' });
    expect(out.isError).to.equal(undefined);
  });

  it('shapes an error as an isError result the model can read', () => {
    expect(toolError('nope')).to.eql({ content: [{ type: 'text', text: 'nope' }], isError: true });
  });

  it('bullets every validation error into one message', () => {
    expect(invalidArgsError(['a', 'b']).content[0].text).to.equal(
      'Invalid arguments:\n  - a\n  - b',
    );
  });
});

describe('mcp.core: clampLimit', () => {
  const bounds = { default: 50, max: 200 };

  it('passes a sane value through', () => {
    expect(clampLimit(10, bounds)).to.equal(10);
    expect(clampLimit('25', bounds)).to.equal(25);
  });

  it('caps at the maximum rather than refusing', () => {
    expect(clampLimit(5000, bounds)).to.equal(200);
    expect(clampLimit(200, bounds)).to.equal(200);
  });

  it('falls back to the default on absent or junk input', () => {
    [undefined, null, 0, -3, 'lots', 2.5, NaN].forEach(v => {
      expect(clampLimit(v, bounds), String(v)).to.equal(50);
    });
  });
});

describe('mcp.core: redactCredential', () => {
  const SECRET_KEYS = [
    'access_token',
    'token',
    'secret',
    'value',
    'password',
    'id_token',
    'refresh_token',
    'details',
  ];

  // Walks every nesting level: a secret two objects deep is still a leak.
  const keysAtAnyDepth = value => {
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([k, v]) => [k].concat(keysAtAnyDepth(v)));
  };

  const row = {
    entity: 'facebook_page',
    key: '1234567890',
    created: '2026-01-01T00:00:00Z',
    details: {
      id: '1234567890',
      name: 'Health Study Page',
      access_token: 'EAAB-super-secret',
      nested: { token: 'also-secret', deeper: { secret: 'x' } },
    },
  };

  it('keeps only the identity and a display name', () => {
    expect(redactCredential(row)).to.eql({
      entity: 'facebook_page',
      account_id: '1234567890',
      name: 'Health Study Page',
      created: '2026-01-01T00:00:00Z',
    });
  });

  // The whole reason this is a pure function with its own test.
  it('leaks no secret-shaped key at any depth', () => {
    const keys = keysAtAnyDepth(redactCredential(row));
    SECRET_KEYS.forEach(k => expect(keys, k).to.not.include(k));
  });

  it('finds a WhatsApp display name and tolerates an empty blob', () => {
    expect(
      redactCredential({
        entity: 'whatsapp_business',
        key: '9876',
        details: { verified_name: 'Clinic', display_phone_number: '+1 555 0100' },
      }).name,
    ).to.equal('Clinic');
    expect(redactCredential({ entity: 'whatsapp_business', key: '9876' })).to.eql({
      entity: 'whatsapp_business',
      account_id: '9876',
      name: null,
      created: null,
    });
  });
});

describe('mcp.core: monitoring', () => {
  it('teaches the summary -> list -> detail flow in the server instructions', () => {
    expect(SERVER_INSTRUCTIONS).to.match(/MONITORING\./);
    expect(SERVER_INSTRUCTIONS).to.match(/get_states_summary first/);
  });

  it('only accepts a state the state machine can produce', () => {
    expect(validateToolArgs('list_states', { survey_name: 'S', state: 'ERROR' })).to.eql({ ok: true });
    const { errors } = validateToolArgs('list_states', { survey_name: 'S', state: 'error' });
    expect(errors[0]).to.match(/state: must be one of/);
    // Every documented state is filterable.
    ['START', 'RESPONDING', 'QOUT', 'END', 'BLOCKED', 'ERROR', 'WAIT_EXTERNAL_EVENT', 'USER_BLOCKED']
      .forEach(st => expect(STATE_NAMES).to.include(st));
  });

  it('requires survey_name on every survey-scoped monitoring tool', () => {
    ['get_states_summary', 'list_states', 'get_survey_health'].forEach(name => {
      expect(validateToolArgs(name, {}).errors[0], name).to.match(/missing required property "survey_name"/);
    });
    expect(validateToolArgs('get_participant_state', { survey_name: 'S' }).errors[0])
      .to.match(/missing required property "userid"/);
    expect(validateToolArgs('get_platform_notices', {})).to.eql({ ok: true });
  });

  // The REST endpoint has no maximum; the tool must, or "show me everyone"
  // fills the context window.
  it('clamps the list limit and normalises the offset', () => {
    expect(buildStatesFilters({ survey_name: 'S' })).to.eql({
      state: undefined,
      errorTag: undefined,
      form: undefined,
      search: undefined,
      limit: LIST_STATES_LIMIT.default,
      offset: 0,
    });
    const f = buildStatesFilters({
      survey_name: 'S',
      state: 'ERROR',
      error_tag: 'FB',
      form: 'main',
      search: 'abc',
      limit: 9999,
      offset: -4,
    });
    expect(f).to.include({ state: 'ERROR', errorTag: 'FB', form: 'main', search: 'abc' });
    expect(f.limit).to.equal(LIST_STATES_LIMIT.max);
    expect(f.offset).to.equal(0);
    expect(buildStatesFilters({ survey_name: 'S', offset: 100 }).offset).to.equal(100);
  });

  it('shapes a page as { total, limit, offset, items }', () => {
    const rows = [{ userid: 'u1' }];
    expect(shapeStatesList({ states: rows, total: 41 }, { limit: 50, offset: 0 })).to.eql({
      total: 41,
      limit: 50,
      offset: 0,
      items: rows,
    });
  });

  it('answers an unknown survey with the names that exist', () => {
    expect(unknownSurveyError('X', ['A', 'B'])).to.match(/No survey named "X"\. Your surveys are: "A", "B"\./);
    expect(unknownSurveyError('X', [])).to.match(/no surveys yet/);
    expect(noParticipantError('u9', 'S')).to.match(/No participant "u9" in survey "S"/);
  });
});

describe('mcp.core: data', () => {
  it('explains that exports are asynchronous and answers are a separate scope', () => {
    expect(SERVER_INSTRUCTIONS).to.match(/DATA\. Exports are asynchronous/);
    expect(SERVER_INSTRUCTIONS).to.match(/responses:read/);
    expect(toolByName('start_export').description).to.match(/24 hours/);
  });

  it('has an option schema for every export type, and every option is described', () => {
    expect(Object.keys(EXPORT_OPTION_SCHEMAS)).to.eql(EXPORT_TYPES);
    EXPORT_TYPES.forEach(type => {
      Object.entries(EXPORT_OPTION_SCHEMAS[type].properties).forEach(([key, schema]) => {
        expect(schema.description, `${type}.${key}`).to.be.a('string');
      });
    });
  });

  it('accepts the options that belong to the type', () => {
    expect(
      validateExportOptions('responses', {
        pivot: true,
        response_value: 'translated_response',
        metadata: ['wave'],
      }),
    ).to.eql([]);
    expect(validateExportOptions('chat_log', { include_metadata: true })).to.eql([]);
    expect(
      validateExportOptions('full_messages', {
        event_groups: ['conversation', 'bails'],
        start_time: '2026-08-01T00:00:00Z',
      }),
    ).to.eql([]);
    expect(validateExportOptions('responses', undefined)).to.eql([]);
  });

  // A key from a different type is a typo the exporter would silently drop.
  it('rejects an option key that belongs to a different export type', () => {
    const [err] = validateExportOptions('chat_log', { pivot: true });
    expect(err).to.match(/options: unknown property "pivot"/);
    expect(err).to.match(/accepted: include_metadata, include_raw_payload/);

    expect(validateExportOptions('responses', { event_groups: [] })[0]).to.match(/unknown property "event_groups"/);
    expect(validateExportOptions('full_messages', { event_groups: ['nope'] })[0]).to.match(/must be one of/);
    expect(validateExportOptions('responses', { response_value: 'answer' })[0]).to.match(/must be one of "response"/);
  });

  it('projects an export row and hides the link until the export is finished', () => {
    const row = {
      id: 'e1',
      user_id: 'me@example.org',
      survey_id: 'HPV',
      source: 'responses',
      status: 'Requested',
      export_link: 'Not Found',
      updated: '2026-09-01T00:00:00Z',
      retry_count: 0,
      locked_at: null,
      options: { pivot: true },
    };
    const shaped = shapeExportRow(row);
    expect(shaped).to.eql({
      id: 'e1',
      survey_name: 'HPV',
      export_type: 'responses',
      status: 'Requested',
      export_link: null,
      updated: '2026-09-01T00:00:00Z',
      retry_count: 0,
      options: { pivot: true },
    });
    expect(shaped).to.not.have.any.keys('user_id', 'locked_at');
    expect(shapeExportRow({ ...row, status: 'Finished', export_link: 'https://x/y' }).export_link)
      .to.equal('https://x/y');
    expect(shapeExportRow({ ...row, status: 'Finished', export_link: 'Not Found' }).export_link)
      .to.equal(null);
  });

  it('tells the caller how to follow a started export', () => {
    const out = shapeExportStarted({ export_id: 'e9', source: 'chat_log' }, 'HPV');
    expect(out).to.include({ export_id: 'e9', survey_name: 'HPV', export_type: 'chat_log', status: 'Requested' });
    expect(out.note).to.match(/list_exports/);
    expect(out.note).to.match(/Finished/);
  });

  it('pages responses with the last row’s token, and ends on a short page', () => {
    const rows = [{ userid: 'a', token: 't1' }, { userid: 'b', token: 't2' }];
    expect(shapeResponsesPage(rows, 2)).to.eql({ page_size: 2, next_cursor: 't2', items: rows });
    expect(shapeResponsesPage(rows, 3).next_cursor).to.equal(null);
    expect(shapeResponsesPage([], 25).next_cursor).to.equal(null);
    expect(GET_RESPONSES_PAGE).to.eql({ default: 25, max: 500 });
  });

  it('validates the data tool arguments', () => {
    expect(validateToolArgs('start_export', { survey_name: 'S' }).errors[0]).to.match(/missing required property "export_type"/);
    expect(validateToolArgs('start_export', { survey_name: 'S', export_type: 'csv' }).errors[0]).to.match(/export_type: must be one of/);
    expect(validateToolArgs('list_exports', {})).to.eql({ ok: true });
    expect(validateToolArgs('get_responses', { survey_name: 'S', page_size: 'ten' }).errors[0]).to.match(/page_size: expected integer/);
  });
});

describe('mcp.core: templates and media', () => {
  it('teaches the approval model and the media URL in the instructions', () => {
    expect(SERVER_INSTRUCTIONS).to.match(/MESSAGING ASSETS\./);
    expect(SERVER_INSTRUCTIONS).to.match(/must be approved/);
  });

  // Destructive, and external: the first sentence has to say so.
  it('opens the delete description with the warning', () => {
    expect(toolByName('delete_message_template').description).to.match(
      /^Deletes the template at Meta as well as in Fly; this cannot be undone\./,
    );
  });

  it('steers uploads to source_url and names the limits', () => {
    const desc = toolByName('upload_media').description;
    expect(desc).to.match(/source_url.*preferred/);
    expect(desc).to.match(/image \(JPEG\/PNG\) up to 5 MB/);
    expect(desc).to.match(/video \(MP4\/3GPP\) up to 16 MB/);
    expect(desc).to.match(/document \(PDF\/DOCX\/XLSX\/PPTX\) up to 100 MB/);
  });

  it('validates template arguments structurally', () => {
    expect(validateToolArgs('create_message_template', { account_id: 'p', name: 'n', language: 'en_US', body: 'Hi' })).to.eql({ ok: true });
    expect(validateToolArgs('create_message_template', { account_id: 'p', name: 'n', language: 'en_US' }).errors[0]).to.match(/missing required property "body"/);
    expect(validateToolArgs('create_message_template', { account_id: 'p', name: 'n', language: 'en_US', body: 'Hi', buttons: [{ text: 'x' }] }).errors[0]).to.match(/buttons\.\[0\]: missing required property "label"/);
    expect(validateToolArgs('get_message_template', {}).errors[0]).to.match(/missing required property "id"/);
    expect(validateToolArgs('list_media', {})).to.eql({ ok: true });
  });

  describe('validateUploadSource', () => {
    it('requires exactly one source', () => {
      expect(validateUploadSource({ filename: 'a.png' }).errors[0]).to.match(/either source_url \(preferred\) or content_base64/);
      expect(validateUploadSource({ filename: 'a.png', source_url: 'https://x.org/a', content_base64: 'AA==' }).errors[0]).to.match(/not both/);
    });

    it('checks a URL with the media core before any fetch', () => {
      expect(validateUploadSource({ source_url: 'https://cdn.example.org/a.png' })).to.eql({
        ok: true,
        source: 'url',
        url: 'https://cdn.example.org/a.png',
      });
      expect(validateUploadSource({ source_url: 'http://10.0.0.1/a.png' }).errors[0]).to.match(/not a public address/);
      expect(validateUploadSource({ source_url: 'ftp://x.org/a' }).errors[0]).to.match(/must be http or https/);
    });

    it('sizes base64 without decoding it and refuses over the cap', () => {
      expect(base64DecodedBytes('aGVsbG8=')).to.equal(5);
      expect(base64DecodedBytes('aGVs\nbG8g\nd29ybGQ=')).to.equal(11);
      expect(validateUploadSource({ content_base64: 'aGVsbG8=' })).to.eql({ ok: true, source: 'base64', bytes: 5 });

      // 4 chars per 3 bytes: just over the cap, without allocating it.
      const overCap = 'A'.repeat(Math.ceil((MAX_UPLOAD_BYTES + 3) / 3) * 4);
      expect(validateUploadSource({ content_base64: overCap }).errors[0]).to.match(/the maximum is 100 MB/);
    });

    it('refuses something that is not base64', () => {
      expect(validateUploadSource({ content_base64: '' }).errors[0]).to.match(/not valid base64/);
      expect(validateUploadSource({ content_base64: 'hello world!' }).errors[0]).to.match(/not valid base64/);
    });
  });

  it('sizes the MCP JSON body to carry the largest upload as base64', () => {
    expect(MCP_BODY_LIMIT_BYTES).to.be.above((MAX_UPLOAD_BYTES * 4) / 3);
    expect(MCP_BODY_LIMIT_BYTES).to.be.below(MAX_UPLOAD_BYTES * 2);
  });

  it('decodes base64 and shapes the upload answer', () => {
    expect(decodeBase64('aGVs\nbG8=').toString()).to.equal('hello');
    const asset = { id: 'a1', url: 'https://media/a/a1/x.png' };
    expect(shapeUploadResult({ asset, deduplicated: false })).to.include({ id: 'a1', deduplicated: false });
    expect(shapeUploadResult({ asset, deduplicated: true }).note).to.match(/already in the library/);
  });
});

// ---------------------------------------------------------------------------
// Bails.
// ---------------------------------------------------------------------------

describe('mcp.core: validateBailDefinition', () => {
  const scheduled = (time_of_day, timezone) => ({
    type: 'conditions',
    conditions: { type: 'state', value: 'BLOCKED' },
    execution: { timing: 'scheduled', time_of_day, timezone },
    action: { destination_form: 'exit' },
  });

  it('accepts a well-formed scheduled definition', () => {
    expect(validateBailDefinition(scheduled('09:00', 'America/New_York'))).to.eql([]);
  });

  it('accepts an immediate definition with no timing fields', () => {
    expect(
      validateBailDefinition({
        conditions: { type: 'form', value: 'abc' },
        execution: { timing: 'immediate' },
        action: { destination_form: 'exit' },
      }),
    ).to.eql([]);
  });

  // The whole reason this function exists: Exodus stores these and then never
  // runs the bail, with no error event anywhere.
  it('rejects a time_of_day that is not HH:MM, saying what would happen', () => {
    const [err] = validateBailDefinition(scheduled('09:00:00', 'America/New_York'));
    expect(err).to.match(/time_of_day/);
    expect(err).to.match(/never run/);
  });

  it('rejects an hour outside 00-23', () => {
    expect(validateBailDefinition(scheduled('24:00', 'America/New_York'))).to.have.length(1);
  });

  it('rejects a timezone name IANA does not know', () => {
    const [err] = validateBailDefinition(scheduled('09:00', 'US/Eastern-ish'));
    expect(err).to.match(/timezone/);
    expect(err).to.match(/never run/);
  });

  it('accepts other real IANA zones', () => {
    expect(validateBailDefinition(scheduled('09:00', 'Africa/Lagos'))).to.eql([]);
  });

  it('rejects an absolute datetime that is not parseable', () => {
    const errors = validateBailDefinition({
      execution: { timing: 'absolute', datetime: 'next tuesday' },
    });
    expect(errors).to.have.length(1);
    expect(errors[0]).to.match(/YYYY-MM-DDTHH:MM:SS/);
  });

  it('accepts a wall-clock datetime with no zone suffix', () => {
    expect(
      validateBailDefinition({
        execution: { timing: 'absolute', datetime: '2026-06-01T09:00:00', timezone: 'Africa/Lagos' },
      }),
    ).to.eql([]);
  });

  // Go's "2006-01-02T15:04:05" layout rejects every one of these.
  ['2026-06-01T09:00:00Z', '2026-06-01T09:00:00+01:00', '2026-06-01T09:00', '2026-06-01', '2026-13-01T09:00:00']
    .forEach((datetime) => {
      it(`rejects an absolute datetime of ${datetime}`, () => {
        const [err] = validateBailDefinition({
          execution: { timing: 'absolute', datetime, timezone: 'UTC' },
        });
        expect(err).to.match(/datetime/);
        expect(err).to.match(/never run/);
      });
    });

  it('rejects a timezone name IANA does not know on an absolute bail', () => {
    const [err] = validateBailDefinition({
      execution: { timing: 'absolute', datetime: '2026-06-01T09:00:00', timezone: 'US/Eastern-ish' },
    });
    expect(err).to.match(/timezone/);
  });

  it('ignores timing fields that belong to another timing', () => {
    // A leftover time_of_day on an immediate bail is not what stops it running.
    expect(
      validateBailDefinition({ execution: { timing: 'immediate', time_of_day: 'nonsense' } }),
    ).to.eql([]);
  });

  it('rejects a user_list longer than the cap, naming the cap', () => {
    const users = Array.from({ length: MAX_USER_LIST + 1 }, (_, i) => ({
      userid: `u${i}`, pageid: 'p', shortcode: 's',
    }));
    const [err] = validateBailDefinition({ type: 'user_list', user_list: { users } });
    expect(err).to.match(new RegExp(`${MAX_USER_LIST}`));
  });

  it('accepts a user_list at the cap', () => {
    const users = Array.from({ length: MAX_USER_LIST }, (_, i) => ({
      userid: `u${i}`, pageid: 'p', shortcode: 's',
    }));
    expect(validateBailDefinition({ type: 'user_list', user_list: { users } })).to.eql([]);
  });

  it('rejects a definition that is not an object', () => {
    expect(validateBailDefinition(null)).to.have.length(1);
  });
});

describe('mcp.core: the user_list schema', () => {
  const definition = users => ({
    type: 'user_list',
    user_list: { users },
    execution: { timing: 'immediate' },
  });

  const entry = { userid: 'u1', pageid: 'p1', shortcode: 'dest' };

  it('accepts an entry of userid, pageid and shortcode', () => {
    expect(validateToolArgs('create_bail', { name: 'b', definition: definition([entry]) }))
      .to.eql({ ok: true });
  });

  // The platform belongs to the account the pageid names, so an entry carrying
  // one is a disagreement waiting to happen rather than a preference.
  it('rejects an entry carrying a platform, on every tool that takes a definition', () => {
    const users = [{ ...entry, platform: 'whatsapp' }];

    [
      ['create_bail', { name: 'b', definition: definition(users) }],
      ['update_bail', { bail_id: 'b1', definition: definition(users) }],
      ['preview_bail', { definition: definition(users) }],
    ].forEach(([tool, args]) => {
      const { ok, errors } = validateToolArgs(tool, args);
      expect(ok, tool).to.equal(false);
      expect(errors[0], tool).to.match(/unknown property "platform"/);
      expect(errors[0], tool).to.match(/accepted: userid, pageid, shortcode/);
    });
  });

  it('tells the agent where the platform comes from and that the account must be theirs', () => {
    const userList = toolByName('create_bail').inputSchema.properties.definition
      .properties.user_list;

    expect(userList.description).to.match(/list_messaging_accounts/);
    expect(userList.description).to.match(/no platform field/i);
    expect(userList.properties.users.items.properties.pageid.description).to.match(/credential/);
  });
});

describe('mcp.core: buildBailRequest', () => {
  const definition = {
    conditions: { type: 'state', value: 'BLOCKED' },
    execution: { timing: 'immediate' },
  };

  it('fills action.destination_form in from the top-level argument', () => {
    const { request } = buildBailRequest({ name: 'b', definition, destination_form: 'exit' });
    expect(request.definition.action.destination_form).to.equal('exit');
    expect(request.destination_form).to.equal('exit');
  });

  it('fills the top-level column in from action.destination_form', () => {
    const { request } = buildBailRequest({
      name: 'b',
      definition: { ...definition, action: { destination_form: 'exit' } },
    });
    expect(request.destination_form).to.equal('exit');
  });

  it('keeps action.destination_form when both are given and they disagree', () => {
    const { request } = buildBailRequest({
      definition: { ...definition, action: { destination_form: 'from_action' } },
      destination_form: 'from_column',
    });
    expect(request.definition.action.destination_form).to.equal('from_action');
    expect(request.destination_form).to.equal('from_action');
  });

  it('preserves other action fields', () => {
    const { request } = buildBailRequest({
      definition: { ...definition, action: { destination_form: 'exit', metadata: { why: 'x' } } },
    });
    expect(request.definition.action.metadata).to.eql({ why: 'x' });
  });

  it('passes a user_list bail\'s conditions through to Exodus untouched', () => {
    const conditions = { op: 'and', vars: [{ type: 'form', value: 'src' }] };
    const { request } = buildBailRequest({
      definition: {
        type: 'user_list',
        user_list: { users: [{ userid: 'u', pageid: 'p', shortcode: 's' }] },
        conditions,
        execution: { timing: 'scheduled', time_of_day: '09:00', timezone: 'America/Los_Angeles' },
      },
    });
    expect(request.definition.conditions).to.eql(conditions);
  });

  it('does not invent a destination for a user_list bail', () => {
    const { request } = buildBailRequest({
      definition: {
        type: 'user_list',
        user_list: { users: [{ userid: 'u', pageid: 'p', shortcode: 's' }] },
        execution: { timing: 'immediate' },
      },
      destination_form: 'exit',
    });
    expect(request.definition.action).to.eql({});
  });

  it('omits keys that were not passed, so an update stays partial', () => {
    const { request } = buildBailRequest({ enabled: false });
    expect(Object.keys(request)).to.eql(['enabled']);
  });

  it('does not validate when no definition is passed', () => {
    expect(buildBailRequest({ name: 'renamed' }).ok).to.equal(true);
  });

  it('reports definition errors instead of a request', () => {
    const result = buildBailRequest({
      definition: { ...definition, execution: { timing: 'scheduled', time_of_day: '9am', timezone: 'UTC' } },
    });
    expect(result.ok).to.equal(false);
    expect(result.errors[0]).to.match(/time_of_day/);
  });

  it('leaves the caller\'s definition untouched', () => {
    const original = { ...definition };
    buildBailRequest({ definition: original, destination_form: 'exit' });
    expect(original.action).to.equal(undefined);
  });
});

describe('mcp.core: bail shaping', () => {
  const row = {
    bail: {
      id: 'b1',
      name: 'Stuck 4 weeks',
      description: null,
      enabled: true,
      destination_form: 'exit',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      definition: {
        type: 'conditions',
        conditions: { type: 'state', value: 'BLOCKED' },
        execution: { timing: 'scheduled', time_of_day: '09:00', timezone: 'UTC' },
        action: { destination_form: 'exit' },
      },
    },
    last_event: {
      id: 'e1',
      event_type: 'execution',
      timestamp: '2026-01-03T00:00:00Z',
      users_matched: 10,
      users_bailed: 9,
      definition_snapshot: { huge: true },
    },
  };

  it('leaves the condition tree out of the list view', () => {
    const summary = shapeBailSummary(row);
    expect(summary).to.not.have.property('definition');
    expect(summary.type).to.equal('conditions');
    expect(summary.timing).to.equal('scheduled');
    expect(summary.destination_form).to.equal('exit');
  });

  it('includes the condition tree in the single-bail view', () => {
    expect(shapeBail(row).definition).to.eql(row.bail.definition);
  });

  it('never carries a definition snapshot into a last_event summary', () => {
    expect(shapeBailSummary(row).last_event).to.eql({
      event_type: 'execution',
      timestamp: '2026-01-03T00:00:00Z',
      users_matched: 10,
      users_bailed: 9,
      status: null,
      finished_at: null,
      users_sent: null,
      users_failed: null,
      users_not_reached: null,
      error: null,
    });
  });

  it('carries run progress into a last_event summary when Exodus sends it', () => {
    const last = {
      ...row.last_event, status: 'interrupted', finished_at: null,
      users_sent: 7, users_failed: 1, users_not_reached: 2,
    };
    const { last_event: shaped } = shapeBailSummary({ bail: row.bail, last_event: last });
    expect(shaped.status).to.equal('interrupted');
    expect(shaped.users_sent).to.equal(7);
    expect(shaped.users_failed).to.equal(1);
    expect(shaped.users_not_reached).to.equal(2);
  });

  it('reports last_run from the bail, so an error event does not hide an interrupted run', () => {
    const lastRun = { ...row.last_event, status: 'interrupted', users_sent: 3 };
    const error = { event_type: 'error', timestamp: '2026-01-04T00:00:00Z', error: 'boom' };
    const shaped = shapeBailSummary({ bail: row.bail, last_event: error, last_run: lastRun });
    expect(shaped.last_event.event_type).to.equal('error');
    expect(shaped.last_run.status).to.equal('interrupted');
    expect(shaped.last_run.users_sent).to.equal(3);
  });

  it('falls back to last_event for last_run when exodus sends no last_run', () => {
    expect(shapeBailSummary(row).last_run.users_matched).to.equal(10);
  });

  it('reports last_run null when exodus says there is none', () => {
    expect(shapeBailSummary({ ...row, last_run: null }).last_run).to.equal(null);
  });

  it('reports a bail that has never run as last_event null', () => {
    expect(shapeBailSummary({ bail: row.bail, last_event: null }).last_event).to.equal(null);
  });

  it('falls back to the definition action when the column is blank', () => {
    const bail = { ...row.bail, destination_form: null };
    expect(shapeBailSummary({ bail, last_event: null }).destination_form).to.equal('exit');
  });

  it('defaults a definition with no type to conditions', () => {
    const bail = { ...row.bail, definition: { execution: {} } };
    expect(shapeBailSummary({ bail, last_event: null }).type).to.equal('conditions');
    expect(shapeBailSummary({ bail, last_event: null }).timing).to.equal(null);
  });
});

describe('mcp.core: shapeBailEvents', () => {
  const event = (i, ids) => ({
    id: `e${i}`,
    bail_id: 'b1',
    bail_name: 'Stuck',
    event_type: 'execution',
    timestamp: `2026-01-0${i}T00:00:00Z`,
    users_matched: ids.length,
    users_bailed: ids.length,
    definition_snapshot: { huge: true },
    execution_results: { user_ids: ids },
  });

  it('drops the definition snapshot from every event', () => {
    const { items } = shapeBailEvents([event(1, ['u1'])], 10);
    expect(items[0]).to.not.have.property('definition_snapshot');
  });

  it('samples the moved participants and keeps the true count', () => {
    const ids = Array.from({ length: BAIL_EVENT_USER_SAMPLE + 25 }, (_, i) => `u${i}`);
    const [item] = shapeBailEvents([event(1, ids)], 10).items;
    expect(item.bailed_user_ids).to.have.length(BAIL_EVENT_USER_SAMPLE);
    expect(item.bailed_user_id_count).to.equal(ids.length);
  });

  it('cuts the page at the limit and says it did', () => {
    const rows = [event(1, []), event(2, []), event(3, [])];
    const page = shapeBailEvents(rows, 2);
    expect(page.count).to.equal(2);
    expect(page.truncated).to.equal(true);
  });

  it('does not claim truncation when everything fits', () => {
    expect(shapeBailEvents([event(1, [])], 100).truncated).to.equal(false);
  });

  it('reports run progress from the event', () => {
    const [item] = shapeBailEvents([{
      ...event(1, []), status: 'interrupted', finished_at: null,
      users_matched: 10, users_sent: 6, users_failed: 1, users_not_reached: 3,
    }], 10).items;
    expect(item.status).to.equal('interrupted');
    expect(item.finished_at).to.equal(null);
    expect([item.users_sent, item.users_failed, item.users_not_reached]).to.eql([6, 1, 3]);
  });

  it('reports null progress for an event from an older Exodus', () => {
    const [item] = shapeBailEvents([event(1, ['u1'])], 10).items;
    expect(item.status).to.equal(null);
    expect(item.users_sent).to.equal(null);
    expect(item.failed).to.eql([]);
  });

  it('takes the sent sample from the attempts and keeps the sent count', () => {
    const sent = Array.from({ length: BAIL_EVENT_USER_SAMPLE + 5 }, (_, i) => ({ userid: `s${i}`, pageid: 'p' }));
    const e = { ...event(1, []), status: 'finished', users_sent: 400, users_failed: 1 };
    const failed = [{ userid: 'f1', pageid: 'p', attempted_at: 't', error: 'refused' }];
    const [item] = shapeBailEvents([e], 10, { e1: { sent: { attempts: sent }, failed } }).items;

    expect(item.bailed_user_ids).to.have.length(BAIL_EVENT_USER_SAMPLE);
    expect(item.bailed_user_ids[0]).to.equal('s0');
    expect(item.bailed_user_id_count).to.equal(400);
    expect(item.failed).to.eql([{ userid: 'f1', pageid: 'p', error: 'refused' }]);
  });

  it('notes a failed attempts lookup and uses the event\'s own count', () => {
    const e = { ...event(1, ['old']), status: 'finished', users_sent: 400 };
    const [item] = shapeBailEvents([e], 10, { e1: { error: 'exodus down' } }).items;
    expect(item.attempts_error).to.equal('exodus down');
    expect(item.bailed_user_ids).to.eql(['old']);
    expect(item.bailed_user_id_count).to.equal(400);
  });

  it('survives an error event with no execution results', () => {
    const [item] = shapeBailEvents(
      [{ id: 'e', event_type: 'error', error: 'exodus exploded' }], 10,
    ).items;
    expect(item.error).to.equal('exodus exploded');
    expect(item.bailed_user_ids).to.eql([]);
  });

  it('treats a missing events array as empty', () => {
    expect(shapeBailEvents(undefined, 10)).to.eql({ count: 0, truncated: false, items: [] });
  });
});

describe('mcp.core: shapeBailPreview', () => {
  it('samples the matched users and keeps the count Exodus reported', () => {
    const users = Array.from({ length: PREVIEW_USER_SAMPLE + 10 }, (_, i) => ({
      userid: `u${i}`, pageid: 'p',
    }));
    const shaped = shapeBailPreview({ count: 999, users, sql: 'SELECT 1', params: ['x'] });
    expect(shaped.count).to.equal(999);
    expect(shaped.users).to.have.length(PREVIEW_USER_SAMPLE);
    expect(shaped.users_shown).to.equal(PREVIEW_USER_SAMPLE);
  });

  // The generated SQL is the fastest way to see a condition means something
  // other than intended, so it is deliberately not dropped.
  it('keeps the generated SQL', () => {
    expect(shapeBailPreview({ count: 0, users: [], sql: 'SELECT 1' }).sql).to.equal('SELECT 1');
  });

  it('carries the SQL of a user_list preview with conditions', () => {
    const shaped = shapeBailPreview({
      count: 1, users: [{ userid: 'u', pageid: 'p' }], sql: 'SELECT … unnest($3, $4)', params: ['f', 'o', ['u'], ['p']],
    });
    expect(shaped.count).to.equal(1);
    expect(shaped.sql).to.contain('unnest');
    expect(shaped.params).to.have.length(4);
  });

  it('handles a user_list preview without conditions, which generates no SQL', () => {
    const shaped = shapeBailPreview({ count: 2, users: [{ userid: 'u' }], sql: '', params: null });
    expect(shaped.sql).to.equal(null);
    expect(shaped.count).to.equal(2);
  });
});

describe('mcp.core: shapeTypeformForms', () => {
  const response = {
    total_items: 2,
    page_count: 1,
    items: [
      { id: 'f1', title: 'Intake', last_updated_at: '2026-01-01T00:00:00Z', self: { href: 'x' }, _links: {} },
      { id: 'f2', title: 'Endline', last_updated_at: '2026-01-02T00:00:00Z' },
    ],
  };

  it('reports each form as the three fields create_survey needs', () => {
    expect(shapeTypeformForms(response).items).to.eql([
      { formid: 'f1', title: 'Intake', last_updated_at: '2026-01-01T00:00:00Z' },
      { formid: 'f2', title: 'Endline', last_updated_at: '2026-01-02T00:00:00Z' },
    ]);
  });

  it('reports the total separately from what it returned', () => {
    const shaped = shapeTypeformForms(response);
    expect(shaped.count).to.equal(2);
    expect(shaped.total).to.equal(2);
  });

  it('survives an empty or missing response', () => {
    expect(shapeTypeformForms(undefined)).to.eql({ count: 0, total: 0, items: [] });
  });
});
