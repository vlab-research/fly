'use strict';

/*
 * The MCP server's functional core.
 *
 * Everything in this file is a pure function or a data literal: no database, no
 * network, no clock, no `process.env`. Anything time-dependent takes `now` as a
 * parameter. The tool *descriptions* live here too, because for an MCP server
 * the descriptions are not documentation about the product — they ARE the
 * product surface, and they deserve to be tested and diffed like code.
 *
 * The imperative shell is `mcp.service.js` (database + Typeform IO),
 * `mcp.typeform.js` (the one Typeform call that has no home in utils/ yet) and
 * `mcp.routes.js` (transport).
 */

// ---------------------------------------------------------------------------
// The one genuinely surprising thing about this API, written once and reused in
// every description that needs it. An agent that has not read this will create
// duplicate studies trying to "edit" a survey.
// ---------------------------------------------------------------------------

const VERSIONING_NOTE = [
  'APPEND-ONLY VERSIONING. Fly surveys are immutable. There is no update',
  'endpoint and nothing is ever edited in place. "Updating a survey" means',
  'inserting a NEW row with the same survey_name and the same shortcode and a',
  'newer `created` timestamp — that is what create_survey_version does.',
  'Which version a participant sees is resolved at runtime by timestamp: the',
  'newest row whose `created` is at or before the moment that participant',
  'started the form. So participants already mid-conversation keep the version',
  'they started on, and only new participants get the new one. Publishing a fix',
  'is therefore safe, and it is also why a live conversation can never be',
  'retroactively fixed.',
].join(' ');

const IDENTIFIER_NOTE = [
  'IDENTIFIERS. `survey_name` names a study and groups one or more forms.',
  '`shortcode` names ONE form inside that study; it is what participant links',
  'and `stitch` targets reference, and it is the key versions are grouped under,',
  'so it must stay stable across versions. `id` is the UUID of one immutable',
  'version row — survey settings attach to that id, not to the survey_name.',
  '`formid` is the Typeform form whose content was imported into that row.',
].join(' ');

const MONITORING_NOTE = [
  'MONITORING. Participants are always in exactly one state (START, RESPONDING,',
  'QOUT, END, BLOCKED, ERROR, WAIT_EXTERNAL_EVENT, USER_BLOCKED). Call',
  'get_states_summary first for counts, then list_states with a `state` or',
  '`error_tag` filter to find who, then get_participant_state for one person\'s',
  'full context. get_survey_health is the same 24-hour findings the dashboard\'s',
  'Monitor tab shows. Lists are capped at 200 rows; page with offset.',
].join(' ');

const DATA_NOTE = [
  'DATA. Exports are asynchronous: start_export returns an id, the exporter',
  'picks it up within seconds, and list_exports shows the status and, once',
  'Finished, a download URL valid for 24 hours. Fetch that URL yourself; no tool',
  'returns file contents. The file is a gzip-compressed CSV (.csv.gz), kept 2 days;',
  'save it as-is and gunzip it to read it. get_responses is for looking at',
  'answers in pages, not',
  'for bulk — use an export for that. Reading answers needs the responses:read',
  'scope, which is separate from surveys:read on purpose.',
].join(' ');

const MESSAGING_ASSETS_NOTE = [
  'MESSAGING ASSETS. Media uploaded with upload_media gets a permanent public URL',
  'to reference from questions (see the `description` YAML of',
  'create_typeform_form). Utility message templates are submitted to Meta and',
  'must be approved before they can be sent; check status with',
  'list_message_templates.',
].join(' ');

const BAILS_NOTE = [
  'BAIL SYSTEMS route live participants out of the form they are in and into',
  'another one; the condition grammar is written out in create_bail\'s',
  '`definition` schema. They belong to you, not to a survey, and one can span',
  'several studies. preview_bail counts who would be moved before anything is',
  'created — always run it first, and remember that an enabled bail with timing',
  '"immediate" keeps firing about once a minute, on everyone who matches later',
  'too. list_bail_events is the audit trail of what actually moved.',
].join(' ');

const ACCOUNTS_NOTE = [
  'ACCOUNTS. list_messaging_accounts gives the account_id the message-template',
  'tools take; list_typeform_forms gives the formid create_survey takes;',
  'get_whatsapp_health reads a WhatsApp number\'s quality rating and sending',
  'status live from Meta (or 360dialog, for numbers connected through it);',
  'register_whatsapp_number registers a verified Meta-direct number with the',
  'Cloud API so it can send.',
  'Connecting either account is a browser login and cannot be done from here.',
  'Nothing in this server returns an access token, and nothing writes a',
  'credential or an API key — do those in the dashboard.',
].join(' ');

const SERVER_INSTRUCTIONS = [
  'This server creates, versions and monitors surveys on the Fly platform (vlab),',
  'exports and reads their response data, and manages the media and message',
  'templates surveys send.',
  '',
  IDENTIFIER_NOTE,
  '',
  VERSIONING_NOTE,
  '',
  'AUTHORING MODEL. Survey content is authored in Typeform and imported into',
  'Fly; Fly stores the form JSON verbatim. Simple question types are just',
  'Typeform question types (Short Text, Multiple Choice, Number, Statement).',
  'Everything richer — webviews, tracked links, videos, waits, timeouts,',
  'stitches to another form, payments, images — is written as YAML in the',
  "field's Description box, and Fly promotes a `type:` key found there into the",
  "field's actual type. See the `description` argument of create_typeform_form.",
  '',
  'TYPICAL FLOW. create_typeform_form (author the questions) ->',
  'create_survey (register the form under a survey_name and shortcode) ->',
  'update_survey_settings (timeouts / retire a version) ->',
  'create_survey_version (publish a revision after editing in Typeform).',
  'Call list_surveys first if you are working on something that already exists.',
  '',
  MONITORING_NOTE,
  '',
  DATA_NOTE,
  '',
  MESSAGING_ASSETS_NOTE,
  '',
  BAILS_NOTE,
  '',
  ACCOUNTS_NOTE,
].join('\n');

// ---------------------------------------------------------------------------
// A small, honest JSON Schema validator.
//
// The tool schemas are advertised to clients as JSON Schema, so validating
// against that same object keeps the contract and the enforcement from
// drifting. This covers exactly the keywords the tool schemas use; it is
// deliberately not a general-purpose validator.
// ---------------------------------------------------------------------------

const typeOf = value => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
};

const typeMatches = (expected, actual) =>
  expected === actual || (expected === 'number' && actual === 'integer');

const describePath = path => (path.length ? path.join('.') : 'arguments');

function validateAgainstSchema(schema, value, path = []) {
  const errors = [];
  if (!schema) return errors;

  const at = describePath(path);

  if (schema.type) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    if (!expected.some(t => typeMatches(t, actual))) {
      errors.push(`${at}: expected ${expected.join(' or ')}, got ${actual}`);
      return errors;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${at}: must be one of ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${at}: must be at least ${schema.minLength} character(s)`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${at}: must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.items) {
      value.forEach((item, i) => {
        errors.push(...validateAgainstSchema(schema.items, item, path.concat(`[${i}]`)));
      });
    }
  }

  if (value !== null && typeOf(value) === 'object') {
    const properties = schema.properties || {};
    (schema.required || []).forEach(key => {
      if (value[key] === undefined) errors.push(`${at}: missing required property "${key}"`);
    });
    Object.keys(value).forEach(key => {
      if (properties[key]) {
        errors.push(...validateAgainstSchema(properties[key], value[key], path.concat(key)));
      } else if (schema.additionalProperties === false) {
        const known = Object.keys(properties).join(', ');
        errors.push(`${at}: unknown property "${key}" (accepted: ${known})`);
      }
    });
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Tool definitions.
// ---------------------------------------------------------------------------

const TIMEOUT_ITEM_SCHEMA = {
  type: 'object',
  required: ['name', 'type', 'value'],
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      description:
        'The timeout variable name. Must match the `wait.value.variable` used by a ' +
        'wait field in the form — that is how a timeout row is bound to a question.',
    },
    type: {
      type: 'string',
      enum: ['relative', 'absolute'],
      description:
        '"relative" fires a fixed duration after the participant started waiting; ' +
        '"absolute" fires at a wall-clock moment for everyone at once.',
    },
    value: {
      type: 'string',
      description:
        'For "relative", a Postgres interval such as "2 days", "36 hours", "30 minutes". ' +
        'For "absolute", a timestamp such as "2026-09-30 12:00".',
    },
  },
};

const TYPEFORM_FIELD_SCHEMA = {
  type: 'object',
  required: ['type', 'ref', 'title'],
  additionalProperties: true,
  properties: {
    type: {
      type: 'string',
      description:
        'Question type. Typeform names — "multiple_choice", "short_text", "statement", ' +
        '"phone_number", "number" — or the short aliases "mc", "text", "statement", ' +
        '"phone", "number". NOTE: for any rich Fly type (webview, link_tracking, ' +
        'moviehouse, stitch, wait, notify, attachment, payment) the Typeform type barely ' +
        'matters — use "statement" and put the real type in `description`.',
    },
    ref: {
      type: 'string',
      minLength: 1,
      description:
        'Stable short identifier for the field, used to reference its answer later ' +
        '(e.g. "q1", "gender", "consent", "age_range"). Must be unique within the form.',
    },
    title: {
      type: 'string',
      minLength: 1,
      description:
        'The question text the participant sees in the chat. For a multiple choice ' +
        'question with answers longer than ~15 characters, write the options into the ' +
        'title as lettered lines and use A/B/C as the actual choices — passing `choices` ' +
        'below does this for you.',
    },
    description: {
      type: 'string',
      description:
        "The Typeform field Description box, and the most important argument here. Fly " +
        'parses it as YAML (JSON is valid YAML, so either form works) and if the result ' +
        'has a `type:` key it REPLACES the field type with that value and merges the whole ' +
        'blob into the field metadata. This is how every rich question type is authored:\n' +
        '  webview        — "type: webview" plus `url`, `buttonText`, `keepMoving`\n' +
        '  link_tracking  — a tracked link/tel/mailto button; Fly builds the whole URL\n' +
        '  moviehouse     — a Vimeo video with play/pause/finish events; give `videoId`\n' +
        '  attachment     — an image or video; `attachment: {type, url}`. On a Turn number ' +
        'do not add `keepMoving: true`: an image Turn has not received yet is skipped, not retried\n' +
        '  stitch         — jump to another form: `stitch: {form: SHORTCODE}`\n' +
        '  wait / notify  — hold the conversation on a timeout or external event\n' +
        '  payment        — reloadly or generic HTTP payout\n' +
        'Two traps: (1) if the YAML does not parse, Fly SILENTLY keeps the original ' +
        'Typeform type and your config is ignored with no error — the usual cause is an ' +
        'unquoted value containing ":", "[", "]" or "#", so QUOTE any value holding a URL; ' +
        '(2) a `wait` with no timeout hangs the conversation forever if the event never ' +
        'arrives, so pair it with a timeout branch.',
    },
    choices: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Convenience for multiple choice. Given ["Yes","No","Maybe"] this appends ' +
        '"\\n- A. Yes\\n- B. No\\n- C. Maybe" to the title and sets the real Typeform ' +
        'choices to A/B/C — the project convention, because a participant replying in ' +
        'a chat window types a letter, not a sentence. Maximum 13 choices. Pass ' +
        '`properties.choices` yourself if you want the raw labels to be the answers.',
    },
    properties: {
      type: 'object',
      additionalProperties: true,
      description:
        'Raw Typeform field properties, passed through untouched (button_text, ' +
        'choices, allow_multiple_selection, vertical_alignment, ...). Anything you set ' +
        'here wins over the defaults this tool applies.',
    },
    validations: {
      type: 'object',
      additionalProperties: true,
      description: 'Raw Typeform validations. Defaults to {"required": false}.',
    },
  },
};

const SURVEY_TOOLS = [
  {
    name: 'list_surveys',
    description: [
      'List the surveys owned by the authenticated researcher, grouped as they actually',
      'exist: study -> form -> versions.',
      '',
      IDENTIFIER_NOTE,
      '',
      'Call this before create_survey_version or update_survey_settings — you need the',
      'exact survey_name and shortcode for the first, and a version `id` for the second.',
      'A form whose current version has `off_time` set has been retired and no longer',
      'accepts new participants.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        survey_name: {
          type: 'string',
          description: 'Optional exact survey_name to filter to. Omit to list everything.',
        },
      },
    },
  },

  {
    name: 'get_survey_form',
    description: [
      'Return the form content Fly stored for one survey version: the full form JSON',
      '(fields, logic, hidden fields, the Description YAML of every rich question) and',
      'the bot messages, exactly as participants who started that version are served.',
      '',
      IDENTIFIER_NOTE,
      '',
      'Address it in one of two ways. Pass `survey_name` (plus `shortcode` when the',
      'study has more than one form) to get the latest version of that form. Pass `id`,',
      'a version id from list_surveys, to get one specific, possibly older, version:',
      'that is the one to read when debugging a participant who started before the',
      'latest version was published.',
      '',
      'This is Fly\'s stored snapshot, not the live Typeform form. Edits made in',
      'Typeform since the version was created are not in it.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          description:
            'The UUID `id` of one survey version, from list_surveys. Do not combine ' +
            'with survey_name or shortcode.',
        },
        survey_name: {
          type: 'string',
          minLength: 1,
          description: 'Exact survey_name of the study. Returns its latest version.',
        },
        shortcode: {
          type: 'string',
          minLength: 1,
          description:
            'Which form inside the study. Required only when the study contains more ' +
            'than one form.',
        },
      },
    },
  },

  {
    name: 'create_typeform_form',
    description: [
      'Author a new Typeform form from a field spec and return its formid. This is the',
      'first half of creating a survey: it writes the questions into the Typeform account',
      'the researcher has connected to Fly, and does NOT register anything with Fly.',
      'Follow it with create_survey to make it a live survey.',
      '',
      'Fly stores whatever Typeform reports, so this is where the questions really live.',
      'Simple types are plain Typeform types. Everything richer — webviews, tracked links,',
      'videos, stitches, waits, payments, images — is authored as YAML in a field\'s',
      '`description`; read that argument\'s description before writing one.',
      '',
      'Requires a connected Typeform account (the researcher connects it once in the Fly',
      'dashboard). Creating a form is not free of consequence: it appears in the',
      "researcher's real Typeform workspace.",
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['title', 'fields'],
      additionalProperties: false,
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          description: 'Form title, as it appears in the Typeform workspace.',
        },
        fields: {
          type: 'array',
          minItems: 1,
          items: TYPEFORM_FIELD_SCHEMA,
          description: 'The questions, in the order participants will see them.',
        },
        hidden: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Typeform hidden fields — values passed in rather than answered, readable in ' +
            'question text as {{hidden:name}} and usable in logic jumps. Common ones here: ' +
            '"userid", "surveyid", "pageid", "startTime". A hidden field named "seed_N" ' +
            '(e.g. "seed_3") is special: Fly assigns each participant an integer 1..N in it, ' +
            'which is how surveys randomise participants into arms.',
        },
        thankyou_screens: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description:
            'Raw Typeform thank-you screens. Omit for a generic one.',
        },
        workspace_id: {
          type: 'string',
          description:
            "Typeform workspace to create the form in. Omit to use the account's default " +
            'workspace, which is almost always what you want.',
        },
      },
    },
  },

  {
    name: 'create_survey',
    description: [
      'Register an existing Typeform form with Fly as a NEW survey, making it live.',
      'Fly fetches the form JSON and its messages from Typeform and stores them verbatim,',
      'so the survey is a snapshot: later edits in Typeform do not reach participants',
      'until you call create_survey_version.',
      '',
      VERSIONING_NOTE,
      '',
      'This tool refuses if survey_name already exists for you, because a second row under',
      'an existing name is how you publish a revision, not how you start a new study —',
      'use create_survey_version for that. Requires a connected Typeform account.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['formid', 'survey_name', 'shortcode', 'title'],
      additionalProperties: false,
      properties: {
        formid: {
          type: 'string',
          minLength: 1,
          description:
            'The Typeform form id to import (the "abc123" in ' +
            'https://form.typeform.com/to/abc123). create_typeform_form returns one.',
        },
        survey_name: {
          type: 'string',
          minLength: 1,
          description:
            'Name of the study this form belongs to. Groups forms together across the ' +
            'dashboard. Must not already exist for this researcher.',
        },
        shortcode: {
          type: 'string',
          minLength: 1,
          description:
            'Short stable identifier for THIS form. It appears in participant links and ' +
            'is what a `stitch` in another form targets, so pick something short and ' +
            'permanent: it must never change once participants have a link to it.',
        },
        title: {
          type: 'string',
          minLength: 1,
          description: 'Human-readable title for this form, shown in the dashboard.',
        },
        metadata: {
          type: 'object',
          additionalProperties: true,
          description:
            'Arbitrary JSON stamped onto every response collected by this version. Use it ' +
            'for study attributes you want to analyse by (wave, arm, district).',
        },
        translation_conf: {
          type: 'object',
          additionalProperties: true,
          description:
            'Translation configuration, validated against formcentral before the survey is ' +
            'created. Either {"self": true} for a form that is its own translation source, ' +
            'or {"destination": "<survey version id>"} to translate into another form. The ' +
            'destination is the UUID `id` of a survey version (what list_surveys returns ' +
            'as `id`), NOT a shortcode and NOT a survey_name — formcentral casts it to ' +
            'UUID and rejects anything else. Never pass both keys. ' +
            'Omit entirely for a monolingual survey.',
        },
      },
    },
  },

  {
    name: 'create_survey_version',
    description: [
      'Publish a new version of a form that already exists — the closest thing this API',
      'has to an update.',
      '',
      VERSIONING_NOTE,
      '',
      'The common case is: edit the questions in Typeform, then call this with just',
      '`survey_name`. Everything else — shortcode, title, formid, metadata,',
      'translation_conf — is inherited from the current version unless you override it,',
      'so re-importing the same Typeform form is a one-argument call. Pass `shortcode` if',
      'the study contains more than one form; the tool will tell you which ones exist.',
      '',
      'Settings (timeouts, off_time) attach to a version id, so a new version starts with',
      "the settings of a fresh row — re-apply them with update_survey_settings if the",
      'previous version had any. Requires a connected Typeform account.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name'],
      additionalProperties: false,
      properties: {
        survey_name: {
          type: 'string',
          minLength: 1,
          description: 'The existing study to publish into. Must already exist.',
        },
        shortcode: {
          type: 'string',
          description:
            'Which form inside the study to version. Optional when the study contains ' +
            'exactly one form. Never invent a new value here — a new shortcode is a new ' +
            'form, not a new version, and participant links point at the old one.',
        },
        formid: {
          type: 'string',
          description:
            "Typeform form to import. Defaults to the current version's formid, which is " +
            'what you want after editing that form in Typeform. Pass a different id only ' +
            'to repoint this shortcode at a different Typeform form.',
        },
        title: {
          type: 'string',
          description: 'Override the title. Defaults to the current version\'s title.',
        },
        metadata: {
          type: 'object',
          additionalProperties: true,
          description:
            "Override the metadata. Defaults to the current version's metadata. Pass {} to " +
            'clear it.',
        },
        translation_conf: {
          type: 'object',
          additionalProperties: true,
          description:
            "Override the translation config. Defaults to the current version's.",
        },
      },
    },
  },

  {
    name: 'update_survey_settings',
    description: [
      'Set the timeouts on a survey version, or retire it.',
      '',
      'Settings hang off ONE immutable version row, addressed by its `id` from',
      'list_surveys — not off the survey_name and not off the shortcode. A new version',
      'created later does not inherit them.',
      '',
      'Omitted arguments are preserved: this tool reads the current settings and merges,',
      'so passing only `timeouts` will not wipe an existing `off_time`. Pass an explicit',
      'null to clear a field.',
      '',
      'RETIRING: setting `off_time` marks the version dead from that moment. Historical',
      'attribution is kept, so retiring is the correct way to take a survey out of',
      'circulation. It is not a delete and there is no delete.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['surveyid'],
      additionalProperties: false,
      properties: {
        surveyid: {
          type: 'string',
          minLength: 1,
          description:
            'The UUID `id` of one survey version, from list_surveys. Must belong to you.',
        },
        timeouts: {
          type: ['array', 'null'],
          items: TIMEOUT_ITEM_SCHEMA,
          description:
            'The full list of named timeouts for this version. This REPLACES the existing ' +
            'list rather than appending to it, so include the ones you want to keep. Each ' +
            'entry binds by `name` to a wait in the form. Pass null or [] to remove all.',
        },
        off_time: {
          type: ['string', 'null'],
          description:
            'ISO-8601 timestamp at which this version stops accepting participants. Set it ' +
            'to retire the version; pass null to bring it back.',
        },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// The other areas. Each is its own array so tests and docs can assert per
// area; the phases of planning/mcp-full-coverage-plan.md fill them in.
// ---------------------------------------------------------------------------

// KEEP IN SYNC with STATE_MACHINE_STATES in queries/states/states.queries.js.
// The first eight are the documented state machine (documentation/
// states-debugging.md); RESET and OFF are rare administrative states that can
// still appear in a summary, and a value the summary can show must be one the
// list can filter on.
const STATE_NAMES = [
  'START',
  'RESPONDING',
  'QOUT',
  'END',
  'BLOCKED',
  'ERROR',
  'WAIT_EXTERNAL_EVENT',
  'USER_BLOCKED',
  'RESET',
  'OFF',
];

const LIST_STATES_LIMIT = { default: 50, max: 200 };

const SURVEY_NAME_ARG = {
  type: 'string',
  minLength: 1,
  description:
    'Exact survey_name of one of your studies, as list_surveys reports it. A name ' +
    'that is not yours is answered with the names that are.',
};

const MONITORING_TOOLS = [
  {
    name: 'get_states_summary',
    description: [
      'Count the participants of a survey by state and by form — the cheapest way to',
      'see how a study is doing, and the first monitoring call to make.',
      '',
      'Returns one row per (state, form) with a count. A form is a shortcode. Every',
      'participant who has started any form of the survey is in exactly one row.',
      'Follow up with list_states to see who is in a state, and get_survey_health for',
      'the 24-hour findings the dashboard shows.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name'],
      additionalProperties: false,
      properties: { survey_name: SURVEY_NAME_ARG },
    },
  },

  {
    name: 'list_states',
    description: [
      'List participants of a survey with their current state, newest activity first,',
      'filtered by state, error tag, form or a userid substring.',
      '',
      'Bounded: at most 200 rows per call (default 50). The result carries `total`,',
      'the number of matching participants, so page with `offset` until',
      'offset + items.length reaches total. Use get_participant_state on one userid',
      'for the full state including the conversation context.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name'],
      additionalProperties: false,
      properties: {
        survey_name: SURVEY_NAME_ARG,
        state: {
          type: 'string',
          enum: STATE_NAMES,
          description:
            'Only participants currently in this state. ERROR and BLOCKED are the ones ' +
            'worth investigating; WAIT_EXTERNAL_EVENT is a participant parked on a ' +
            'timeout or an external event.',
        },
        error_tag: {
          type: 'string',
          description:
            'Only participants whose error tag contains this text (case-insensitive). ' +
            'Tags come from get_states_summary rows and from get_survey_health findings.',
        },
        form: {
          type: 'string',
          description: 'Only participants currently on this form (a shortcode).',
        },
        search: {
          type: 'string',
          description: 'Only participants whose userid contains this substring.',
        },
        limit: {
          type: 'integer',
          description: `Rows per page, 1..${LIST_STATES_LIMIT.max}; default ${LIST_STATES_LIMIT.default}.`,
        },
        offset: {
          type: 'integer',
          description: 'Rows to skip, for paging. Default 0.',
        },
      },
    },
  },

  {
    name: 'get_participant_state',
    description: [
      'Everything Fly knows about one participant in a survey: their current state,',
      'error tag and code, the question they are stuck on, any pending timeout, and the',
      'full `state_json` — the conversation context, including the question/answer',
      'history in `qa`.',
      '',
      'Use it after list_states has told you who to look at. `state_json` can be',
      'large; ask for one participant at a time.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name', 'userid'],
      additionalProperties: false,
      properties: {
        survey_name: SURVEY_NAME_ARG,
        userid: {
          type: 'string',
          minLength: 1,
          description: 'The participant id exactly as list_states reports it.',
        },
      },
    },
  },

  {
    name: 'get_survey_health',
    description: [
      'The health findings for a survey over the last 24 hours — the same ones the',
      'dashboard Monitor tab shows, already resolved into sentences.',
      '',
      'Returns `findings` (each with a level: "action" means something is broken and',
      'needs a change, "note" is worth knowing) and the `aggregates` they were computed',
      'from: active users, error counts by category, blocked participants by cause,',
      'stuck and expired counts, per form. No findings means nothing is wrong in the',
      'window. Call once; the numbers only move as participants act.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name'],
      additionalProperties: false,
      properties: { survey_name: SURVEY_NAME_ARG },
    },
  },

  {
    name: 'get_platform_notices',
    description: [
      'Platform-wide notices from Fly operations: messaging channels down, provider',
      'errors, and similar problems that affect every survey and are not caused by',
      'your configuration.',
      '',
      'Not survey-scoped. Always succeeds — when monitoring is unreachable the list is',
      'empty, so an empty list means "nothing known", not "all clear". Check this',
      'before blaming a survey for a sudden run of errors.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
];
// ---------------------------------------------------------------------------
// Data: exports and paged responses.
// ---------------------------------------------------------------------------

// The exporter's status machine (exporter/exporter/main.py): a row is
// Requested until a worker claims it, Processing while it runs, then Finished
// with a presigned link or Failed. There is no "Completed".
const EXPORT_STATUSES = ['Requested', 'Processing', 'Finished', 'Failed'];
const EXPORT_DONE_STATUS = 'Finished';
const EXPORT_LINK_TTL_HOURS = 24;
const { EXPORT_LINK_PLACEHOLDER } = require('../exports/exports.keys');

const EXPORT_TYPES = ['responses', 'chat_log', 'full_messages'];

const EVENT_GROUPS = [
  'conversation',
  'referrals',
  'bails',
  'payments',
  'external_tracking',
  'retries',
  'system',
  'other',
];

/*
 * The allowed `options` per export type, exactly the fields the exporter's
 * pydantic models accept (ExportOptions, ChatLogExportOptions,
 * FullMessagesExportOptions). additionalProperties is false on purpose: a key
 * from the wrong type is a typo the exporter would otherwise silently drop.
 */
const EXPORT_OPTION_SCHEMAS = {
  responses: {
    type: 'object',
    additionalProperties: false,
    properties: {
      pivot: {
        type: 'boolean',
        description:
          'Wide format: one row per participant, one column per question. Needs ' +
          '`response_value`. Default false (long format, one row per answer).',
      },
      keep_final_answer: {
        type: 'boolean',
        description: 'When a participant answered a question more than once, keep only the last answer.',
      },
      drop_duplicated_users: {
        type: 'boolean',
        description: 'Drop participants who appear more than once.',
      },
      add_duration: {
        type: 'boolean',
        description: 'Add a per-participant duration column (last answer minus first).',
      },
      drop_users_without: {
        type: 'string',
        description: 'A question_ref; drop participants who never answered it.',
      },
      response_value: {
        type: 'string',
        enum: ['response', 'translated_response'],
        description: 'Which column becomes the cell value when pivoting.',
      },
      metadata: {
        type: 'array',
        items: { type: 'string' },
        description: 'Metadata keys to project into their own columns (e.g. ["wave", "arm"]).',
      },
    },
  },
  chat_log: {
    type: 'object',
    additionalProperties: false,
    properties: {
      include_metadata: {
        type: 'boolean',
        description: 'Include the message metadata column. Default false.',
      },
      include_raw_payload: {
        type: 'boolean',
        description: 'Include the raw platform payload of each message. Default false.',
      },
    },
  },
  full_messages: {
    type: 'object',
    additionalProperties: false,
    properties: {
      event_groups: {
        type: 'array',
        items: { type: 'string', enum: EVENT_GROUPS },
        description:
          `Which event groups to include; default all of ${EVENT_GROUPS.join(', ')}.`,
      },
      include_raw_json: {
        type: 'boolean',
        description: 'Include the raw event JSON alongside the classified columns. Default false.',
      },
      start_time: {
        type: 'string',
        description: 'ISO-8601 lower bound on event time (inclusive). Omit for unbounded.',
      },
      end_time: {
        type: 'string',
        description: 'ISO-8601 upper bound on event time (exclusive). Omit for unbounded.',
      },
    },
  },
};

const describeOptionKeys = type =>
  Object.entries(EXPORT_OPTION_SCHEMAS[type].properties)
    .map(([k, v]) => `${k} (${v.type})`)
    .join(', ');

const GET_RESPONSES_PAGE = { default: 25, max: 500 };

const DATA_TOOLS = [
  {
    name: 'start_export',
    description: [
      'Start an asynchronous export of a survey and return its id. Nothing is',
      'downloaded here: the exporter picks the request up within seconds, and',
      `list_exports reports its status and, once ${EXPORT_DONE_STATUS}, a download URL`,
      `valid for ${EXPORT_LINK_TTL_HOURS} hours. Fetch that URL yourself: it is a`,
      'gzip-compressed CSV (.csv.gz) that is deleted after 2 days.',
      '',
      'Three export types, each with its own `options` keys (anything else is refused):',
      `  responses     — one row per answer (or one per participant with pivot): ${describeOptionKeys('responses')}`,
      `  chat_log      — the user-visible message exchanges: ${describeOptionKeys('chat_log')}`,
      `  full_messages — every classified event, raw: ${describeOptionKeys('full_messages')}`,
      '',
      'Use this for bulk data; use get_responses to look at a few answers.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name', 'export_type'],
      additionalProperties: false,
      properties: {
        survey_name: SURVEY_NAME_ARG,
        export_type: {
          type: 'string',
          enum: EXPORT_TYPES,
          description: 'Which export to produce; decides which `options` keys are accepted.',
        },
        options: {
          type: 'object',
          additionalProperties: true,
          description:
            'Export options for the chosen type — see the tool description for the ' +
            'keys. Omit for the defaults.',
        },
      },
    },
  },

  {
    name: 'list_exports',
    description: [
      'List your exports, newest first, with their status and download link.',
      '',
      `Status is one of ${EXPORT_STATUSES.join(', ')}. \`export_link\` is null until the`,
      `export is ${EXPORT_DONE_STATUS}, then a presigned URL valid for ${EXPORT_LINK_TTL_HOURS} hours`,
      'after completion. Pass survey_name to see one survey; omit it for everything you',
      'have ever requested. Poll every few seconds after start_export; a small survey',
      'finishes in well under a minute.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        survey_name: {
          ...SURVEY_NAME_ARG,
          description: 'Optional: only exports of this survey. Omit for all of yours.',
        },
      },
    },
  },

  {
    name: 'get_responses',
    description: [
      'Read the answers collected by a survey, one row per answer, in pages ordered',
      'by submission time.',
      '',
      `A page holds at most ${GET_RESPONSES_PAGE.max} rows (default ${GET_RESPONSES_PAGE.default}).`,
      'The result carries `next_cursor`: pass it back as `after` to get the next page;',
      'null means there is no more. Cursors stay valid indefinitely, so you can stop',
      'and resume. For a whole dataset use start_export instead — paging through',
      'thousands of answers is slow for you and for the database.',
      '',
      'Each row: userid, question_ref, question_text, response, translated_response,',
      'timestamp, surveyid, shortcode, flowid, metadata, ad_id, pageid.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['survey_name'],
      additionalProperties: false,
      properties: {
        survey_name: SURVEY_NAME_ARG,
        after: {
          type: 'string',
          description: 'The `next_cursor` of the previous page. Omit to start from the beginning.',
        },
        page_size: {
          type: 'integer',
          description: `Rows per page, 1..${GET_RESPONSES_PAGE.max}; default ${GET_RESPONSES_PAGE.default}.`,
        },
      },
    },
  },
];
// ---------------------------------------------------------------------------
// Templates and media.
// ---------------------------------------------------------------------------

// The pure half of media validation is the media core's; these are its limits
// and its source-URL check, imported so the two tools cannot disagree with
// the REST endpoint about what is accepted.
const {
  MEDIA_TYPE_LIMITS,
  MAX_UPLOAD_BYTES,
  checkSourceUrl,
} = require('../media/media.core');

const {
  MAX_BODY_LENGTH: TEMPLATE_BODY_MAX,
  MAX_BUTTONS: TEMPLATE_MAX_BUTTONS,
  BUTTON_LABEL_MAX: TEMPLATE_BUTTON_LABEL_MAX,
  VALID_STATUSES: TEMPLATE_STATUSES,
} = require('../message-templates/message-templates.core');

const TEMPLATE_ID_ARG = {
  type: 'string',
  minLength: 1,
  description: 'The template `id` as list_message_templates reports it (a UUID, not the Meta id).',
};

const TEMPLATE_TOOLS = [
  {
    name: 'list_message_templates',
    description: [
      'List your utility message templates across every connected Messenger page and',
      "WhatsApp number, with each one's approval status.",
      '',
      `Status is one of ${TEMPLATE_STATUSES.join(', ')}. PENDING rows are refreshed from`,
      'Meta as part of this call, so calling it again is how you watch an approval',
      'land. A REJECTED row carries `rejection_reason`. Only APPROVED templates can be',
      'sent.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account_id: {
          type: 'string',
          description:
            'Optional: only templates of this messaging account (a page id or WhatsApp ' +
            'phone_number_id, as list_messaging_accounts reports it). Omit for all.',
        },
      },
    },
  },

  {
    name: 'get_message_template',
    description: [
      'One utility message template by id, with its body, buttons, status and, if',
      'rejected, the reason. A PENDING template is refreshed from Meta first.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: { id: TEMPLATE_ID_ARG },
    },
  },

  {
    name: 'create_message_template',
    description: [
      'Submit a utility message template to Meta for approval on one of your',
      'messaging accounts, and record it in Fly. Approval is asynchronous: the result',
      'usually has status PENDING (custom utility templates often auto-approve within',
      'seconds), and list_message_templates shows when it becomes APPROVED or REJECTED.',
      '',
      'Templates cannot be edited once approved — to change wording or buttons, delete',
      'and create again. `name` must be snake_case and is unique per (account,',
      `language). \`body\` is at most ${TEMPLATE_BODY_MAX} characters and may carry positional`,
      'placeholders {{1}}, {{2}}, … which must be sequential from {{1}}; Meta requires one',
      `sample value per placeholder in \`examples\`. Up to ${TEMPLATE_MAX_BUTTONS} quick-reply`,
      `buttons, labels at most ${TEMPLATE_BUTTON_LABEL_MAX} characters and unique.`,
      '',
      "This creates something real in the researcher's Meta account. For a WhatsApp number",
      'connected through 360dialog the template is submitted through 360dialog to the',
      "number's Messaging account; numbers connected through Turn cannot manage templates",
      'from Fly.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['account_id', 'name', 'language', 'body'],
      additionalProperties: false,
      properties: {
        account_id: {
          type: 'string',
          minLength: 1,
          description:
            'The messaging account to create the template on: a Messenger page id or a ' +
            'WhatsApp phone_number_id, as list_messaging_accounts reports it.',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'snake_case identifier: lowercase letters, digits and underscores only.',
        },
        language: {
          type: 'string',
          minLength: 1,
          description: 'A Meta locale code such as "en_US", "es", "pt_BR", "hi".',
        },
        body: {
          type: 'string',
          minLength: 1,
          description:
            `The message text, at most ${TEMPLATE_BODY_MAX} characters, with optional ` +
            'sequential {{1}}, {{2}} placeholders.',
        },
        buttons: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label'],
            additionalProperties: false,
            properties: {
              label: {
                type: 'string',
                minLength: 1,
                description: `Button text, at most ${TEMPLATE_BUTTON_LABEL_MAX} characters.`,
              },
            },
          },
          description:
            `Up to ${TEMPLATE_MAX_BUTTONS} quick-reply buttons. Omit for a text-only template.`,
        },
        examples: {
          type: 'array',
          items: { type: 'string' },
          description:
            'One sample value per {{N}} placeholder in `body`, in order. Required when ' +
            'the body has placeholders, must be empty otherwise.',
        },
      },
    },
  },

  {
    name: 'delete_message_template',
    description: [
      'Deletes the template at Meta as well as in Fly; this cannot be undone.',
      '',
      'Any survey question that references the template by name will fail to send',
      'after this. Deleting one row removes exactly one (account, name, language)',
      'variant; sibling languages are untouched.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['id'],
      additionalProperties: false,
      properties: { id: TEMPLATE_ID_ARG },
    },
  },
];

const describeMediaLimits = () =>
  Object.values(MEDIA_TYPE_LIMITS)
    .map(l => `${l.humanName} (${l.acceptedFormats.join('/')}) up to ${l.maxBytes / (1024 * 1024)} MB`)
    .join('; ');

const MEDIA_TOOLS = [
  {
    name: 'list_media',
    description: [
      "List the researcher's media library: every uploaded asset with its permanent",
      'public `url`, newest first.',
      '',
      'The url is what a survey question references (an `attachment` in the field',
      'description YAML, or a webview/image URL). There is no delete: assets are',
      'permanent because live surveys may reference them.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },

  {
    name: 'upload_media',
    description: [
      'Add a file to the media library and get back its permanent public URL. Pass',
      'EXACTLY ONE of `source_url` (preferred: Fly fetches it) or `content_base64`',
      '(the bytes inline, which makes the call a third larger than the file).',
      '',
      `Accepted: ${describeMediaLimits()}. The type is determined from the bytes, never`,
      'from the filename or a declared MIME type, and PNGs must be 8-bit. Anything else',
      'is refused with a message naming the format and what to convert to. Identical',
      'bytes already in the library return the existing asset (`deduplicated: true`).',
      '',
      'source_url must be publicly reachable over http(s); redirects are followed',
      'but nothing inside a private network is fetched.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['filename'],
      additionalProperties: false,
      properties: {
        filename: {
          type: 'string',
          minLength: 1,
          description:
            'The name to store and serve the file under, e.g. "welcome.png". It appears ' +
            'in the URL and is shown to WhatsApp recipients of documents.',
        },
        source_url: {
          type: 'string',
          description: 'A public http(s) URL to fetch the file from.',
        },
        content_base64: {
          type: 'string',
          description: 'The file bytes, base64-encoded (standard alphabet, padding optional).',
        },
        mime_type: {
          type: 'string',
          description:
            'Optional declared type, only used to tell audio from video inside an MP4 ' +
            'container (e.g. "audio/mp4"). The real type is sniffed from the bytes.',
        },
      },
    },
  },
];
// ---------------------------------------------------------------------------
// Bails.
//
// A bail moves live participants out of the form they are in and into another
// one. It is the only tool area that acts on people rather than on
// configuration, so every write says so, and the condition grammar is written
// out here because an agent cannot guess it.
//
// Scoping note: bails belong to the researcher, not to a survey. There is no
// survey_name argument anywhere in this area — a bail's conditions name forms
// by shortcode, and one bail can span several studies.
// ---------------------------------------------------------------------------

const BAIL_TYPES = ['conditions', 'user_list'];
const BAIL_TIMINGS = ['immediate', 'scheduled', 'absolute'];
const BAIL_CONDITION_TYPES = [
  'form',
  'state',
  'error_code',
  'current_question',
  'elapsed_time',
  'question_response',
  'surveyid',
];

const MAX_USER_LIST = 1000;
const BAIL_EVENTS_LIMIT = { default: 100, max: 500 };
// A bail that matched thousands of people lists thousands of ids. Events are a
// debugging aid, not an export, so each one carries a sample plus the count.
const BAIL_EVENT_USER_SAMPLE = 50;
const PREVIEW_USER_SAMPLE = 25;

const BAIL_ID_ARG = {
  type: 'string',
  minLength: 1,
  description: 'The bail `id` (a UUID) as list_bails reports it.',
};

/*
 * One level of the condition tree, described rather than fully validated.
 *
 * The tree is recursive and this validator has no $ref, so `vars` accepts
 * bare objects and Exodus validates the depth below — its rejections are
 * relayed verbatim as tool errors, naming the offending node. Writing the
 * grammar into the description is what makes that a rare event rather than
 * the normal one.
 */
const BAIL_CONDITION_SCHEMA = {
  type: 'object',
  description: [
    'A condition tree. A node is EITHER a group — `op` ("and", "or", "not") with',
    '`vars` (its children; "not" takes exactly one) — OR a leaf with a `type`:',
    '',
    '- {"type": "form", "value": "<shortcode>"} — currently in this form',
    '- {"type": "state", "value": "BLOCKED"} — currently in this state',
    '- {"type": "error_code", "value": "10"} — last error had this code',
    '- {"type": "current_question", "value": "<ref>"} — sitting on this question',
    '- {"type": "surveyid", "value": "<uuid>"} — in any form of this survey version',
    '- {"type": "question_response", "form": "<shortcode>", "question_ref": "<ref>",',
    '  "response": "Yes"} — answered that; omit `response` to mean "answered at all"',
    '- {"type": "elapsed_time", "since": {"event": "response", "details":',
    '  {"form": "<shortcode>", "question_ref": "<ref>"}}, "duration": "4 weeks"} —',
    '  that long since they gave that answer. `duration` is "<number> <unit>"',
    '  (seconds/minutes/hours/days/weeks/months/years); "4w" is rejected.',
    '',
    'elapsed_time and question_response cannot sit under a "not", at any depth.',
    'surveyid can.',
  ].join('\n'),
  properties: {
    op: {
      type: 'string',
      enum: ['and', 'or', 'not'],
      description: 'Group operator. Present on group nodes, absent on leaves.',
    },
    vars: {
      type: 'array',
      minItems: 1,
      items: { type: 'object' },
      description: 'The children of a group node. "not" takes exactly one.',
    },
    type: {
      type: 'string',
      enum: BAIL_CONDITION_TYPES,
      description: 'Leaf condition type. Present on leaves, absent on group nodes.',
    },
    value: {
      type: 'string',
      description: 'The value matched by form, state, error_code, current_question and surveyid.',
    },
    form: {
      type: 'string',
      description: 'question_response only: the form shortcode the answer was given in.',
    },
    question_ref: {
      type: 'string',
      description: 'question_response only: the question ref that was answered.',
    },
    response: {
      type: 'string',
      description:
        'question_response only: the exact answer to match. Omit the key entirely to ' +
        'match anyone who answered at all.',
    },
    since: {
      type: 'object',
      description:
        'elapsed_time only: {"event": "response", "details": {"form": "<shortcode>", ' +
        '"question_ref": "<ref>"}}. "response" is the only supported event.',
    },
    duration: {
      type: 'string',
      description: 'elapsed_time only: how long since that response, e.g. "4 weeks", "2 days".',
    },
  },
};

const BAIL_DEFINITION_SCHEMA = {
  type: 'object',
  description:
    'Who to move, when, and where to. `type` defaults to "conditions"; use ' +
    '"user_list" to name the participants explicitly instead. A user_list may also ' +
    'carry `conditions`, and then each run moves only the listed participants who ' +
    'match them at that moment.',
  properties: {
    type: {
      type: 'string',
      enum: BAIL_TYPES,
      description:
        '"conditions" (default) selects participants with a condition tree; ' +
        '"user_list" takes an explicit list, each with their own destination, ' +
        'optionally narrowed by `conditions`.',
    },
    conditions: {
      ...BAIL_CONDITION_SCHEMA,
      description: [
        BAIL_CONDITION_SCHEMA.description,
        '',
        'Required for type "conditions". Optional for type "user_list", where it is a',
        'filter on the list: the list decides who CAN be moved, the conditions decide',
        'WHEN. Someone already moved has left the form, stops matching, and is not moved',
        'again. A user_list with "scheduled" or "immediate" timing is refused without',
        'conditions, since every run would move the whole list again.',
      ].join('\n'),
    },
    user_list: {
      type: 'object',
      description:
        `type "user_list" only: {"users": [...]}, 1..${MAX_USER_LIST} entries, each ` +
        '{"userid", "pageid", "shortcode"} and nothing else, where shortcode is THAT ' +
        'participant\'s destination form. Every pageid must be a messaging account ' +
        'connected to you (list_messaging_accounts); one that is not is rejected by ' +
        'create_bail, update_bail and preview_bail alike. There is no platform field: ' +
        'the platform is read from that account\'s credential and cannot be set here.',
      properties: {
        users: {
          type: 'array',
          minItems: 1,
          description: 'The participants to move, each with their own destination shortcode.',
          items: {
            type: 'object',
            required: ['userid', 'pageid', 'shortcode'],
            additionalProperties: false,
            properties: {
              userid: { type: 'string', minLength: 1, description: 'Participant id.' },
              pageid: {
                type: 'string',
                minLength: 1,
                description:
                  'The messaging account they are on, as list_messaging_accounts reports ' +
                  'its account_id. It must be one of yours, and its credential is what ' +
                  'decides which platform the message is sent on.',
              },
              shortcode: { type: 'string', minLength: 1, description: 'The form to move them to.' },
            },
          },
        },
      },
    },
    execution: {
      type: 'object',
      required: ['timing'],
      additionalProperties: false,
      description: 'When the bail fires.',
      properties: {
        timing: {
          type: 'string',
          enum: BAIL_TIMINGS,
          description:
            '"immediate" runs on every tick (about once a minute) for as long as it is ' +
            'enabled; "scheduled" runs once a day at time_of_day in timezone; ' +
            '"absolute" runs once, at datetime, and never again.',
        },
        time_of_day: {
          type: 'string',
          description:
            'timing "scheduled": 24-hour "HH:MM", e.g. "09:00". "09:00:00" is stored and ' +
            'then silently never runs.',
        },
        timezone: {
          type: 'string',
          description:
            'timing "scheduled" and "absolute": IANA name, e.g. "America/New_York" or ' +
            '"Africa/Lagos". An unrecognised name is stored and then silently never runs.',
        },
        datetime: {
          type: 'string',
          description:
            'timing "absolute": "YYYY-MM-DDTHH:MM:SS", e.g. "2026-06-01T09:00:00", read as ' +
            'wall-clock time in timezone. No "Z" and no offset: those are stored and then ' +
            'silently never run.',
        },
      },
    },
    action: {
      type: 'object',
      additionalProperties: false,
      description: 'What happens to whoever matched. Ignored for type "user_list".',
      properties: {
        destination_form: {
          type: 'string',
          description:
            'The shortcode everyone matched is moved into. Required for type ' +
            '"conditions"; filled in from the top-level `destination_form` if you pass ' +
            'that instead.',
        },
        metadata: {
          type: 'object',
          description: 'Optional free-form object passed through to the bot with each move.',
        },
      },
    },
  },
};

const BAIL_TOOLS = [
  {
    name: 'list_bails',
    description: [
      'List your bail systems: the rules that move live participants out of one form',
      'and into another, with whether each is enabled and how its last run went.',
      '',
      'Bails belong to you, not to a survey — one can span several studies, so there is',
      'no survey_name filter. The full condition tree is omitted here; call get_bail for',
      'it. An `enabled` bail with timing "immediate" is firing about once a minute.',
    ].join('\n'),
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },

  {
    name: 'get_bail',
    description: [
      'One bail in full: its condition tree, execution timing, destination and the',
      'summary of its last run.',
      '',
      'Use it before update_bail — an update replaces the whole `definition`, so start',
      'from this one rather than writing a new tree from memory.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['bail_id'],
      additionalProperties: false,
      properties: { bail_id: BAIL_ID_ARG },
    },
  },

  {
    name: 'create_bail',
    description: [
      'Create a bail system. It MOVES LIVE PARTICIPANTS: everyone matching the',
      'condition is pulled out of the conversation they are in and started on another',
      'form. Run preview_bail on the same definition first and look at the count.',
      '',
      'Created disabled unless you pass enabled: true. Once enabled, timing decides',
      'when it fires — "immediate" means every tick, repeatedly, for as long as it stays',
      'enabled, so it will also catch participants who match tomorrow.',
      '',
      'A user_list bail is refused unless every pageid is a messaging account connected',
      'to you (list_messaging_accounts); each entry\'s platform is read from that',
      'account\'s credential and is not something you pass. A user_list with "scheduled"',
      'or "immediate" timing must carry `conditions`: on each run it moves only the',
      'listed people who match them then. Without conditions use "absolute", which',
      'moves the whole list once.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['name', 'definition'],
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          description: 'A name for the bail, unique among yours. Shown in the dashboard and in events.',
        },
        description: {
          type: 'string',
          description: 'Optional note on why this bail exists. Worth writing: bails outlive their reason.',
        },
        definition: BAIL_DEFINITION_SCHEMA,
        destination_form: {
          type: 'string',
          description:
            'The shortcode matched participants are moved into. The same thing as ' +
            'definition.action.destination_form — pass either and the other is filled in.',
        },
        enabled: {
          type: 'boolean',
          description:
            'Whether it starts firing straight away. Defaults to false, which creates it ' +
            'dormant so you can preview and then enable it with update_bail.',
        },
      },
    },
  },

  {
    name: 'update_bail',
    description: [
      'Change a bail, or turn one on or off. Only the fields you pass are changed, but',
      '`definition` is replaced whole — get_bail first and send back the full tree.',
      '',
      'Passing enabled: true starts it firing; with timing "immediate" that is within',
      'about a minute, on everyone who matches then.',
      '',
      'A replacement user_list definition is checked the same way create_bail checks',
      'one: every pageid must be a messaging account connected to you, and no entry',
      'carries a platform.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['bail_id'],
      additionalProperties: false,
      properties: {
        bail_id: BAIL_ID_ARG,
        name: { type: 'string', minLength: 1, description: 'New name.' },
        description: { type: 'string', description: 'New note.' },
        definition: BAIL_DEFINITION_SCHEMA,
        destination_form: {
          type: 'string',
          description: 'New destination shortcode; kept in step with definition.action.destination_form.',
        },
        enabled: {
          type: 'boolean',
          description: 'true starts it firing, false stops it. Pass it alone to toggle without touching the rest.',
        },
      },
    },
  },

  {
    name: 'delete_bail',
    description: [
      'Delete a bail permanently. Participants it already moved stay where it put them —',
      'this stops it firing again and removes the rule and its history.',
      '',
      'If you only want it to stop, update_bail with enabled: false keeps the rule and',
      'its event history and is reversible. Deleting is not.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['bail_id'],
      additionalProperties: false,
      properties: { bail_id: BAIL_ID_ARG },
    },
  },

  {
    name: 'preview_bail',
    description: [
      'Count who a definition would move, without creating or running anything. Always',
      'do this before create_bail or before enabling one.',
      '',
      `Returns the match \`count\`, a sample of up to ${PREVIEW_USER_SAMPLE} matched participants, and the`,
      'SQL that was generated, which is the fastest way to see that a condition means',
      'something other than you intended. A count of 0 usually means a shortcode or a',
      'question_ref is wrong, not that nobody qualifies.',
      '',
      'It is also how a user_list is checked before anything is created: a pageid that',
      'is not a messaging account of yours is refused here exactly as create_bail would',
      'refuse it. A user_list without conditions previews as the list itself, with no',
      'SQL; with conditions, it returns the listed participants who match right now,',
      'with the SQL.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      required: ['definition'],
      additionalProperties: false,
      properties: { definition: BAIL_DEFINITION_SCHEMA },
    },
  },

  {
    name: 'list_bail_events',
    description: [
      'The audit trail: every run of your bails, newest first, with who was',
      'targeted and what happened to each.',
      '',
      'With `bail_id`, one bail\'s history; without it, all of them. An `error` event',
      'carries the failure. users_matched is who the bail selected; users_targeted',
      'is who it set out to send to (a cap can make it smaller). Of those,',
      'users_sent were sent, users_failed errored (see `failed` for the reasons),',
      'and users_not_reached were never attempted. `status` is finished, running',
      'or interrupted; an interrupted run stopped partway and a run-once list bail',
      'is not rerun automatically, so the rest must be handled by hand. A sent',
      'participant can still have been refused by the bot: check',
      'get_survey_health for the destination form. Older runs are finished with',
      'users_failed null (failures were not recorded). Participant ids are',
      `sampled at ${BAIL_EVENT_USER_SAMPLE} per event; \`attempts_error\` is set if`,
      'that sample could not be fetched.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        bail_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional: only this bail\'s events. Omit for every bail you own.',
        },
        limit: {
          type: 'integer',
          description: `Events to return, 1..${BAIL_EVENTS_LIMIT.max}; default ${BAIL_EVENTS_LIMIT.default}.`,
        },
      },
    },
  },
];

/*
 * The two things Exodus accepts and then silently never runs.
 *
 * Its own validation covers structure — timing present, destination_form
 * non-empty, the condition grammar — and its messages are relayed verbatim, so
 * this function deliberately does not restate them. What it does check is
 * FORMAT: documentation/bail-systems.md "Common Issues" records that a
 * time_of_day of "09:00:00" or a timezone of "US/Eastern" is stored happily and
 * then skips execution forever, with no error event. That failure is invisible
 * from the outside, so it is caught here instead.
 */
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
// The executor parses with Go's "2006-01-02T15:04:05" layout in the bail's
// timezone, which rejects any zone suffix or offset.
const LOCAL_DATETIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

function validTimezone(name) {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: name });
    return true;
  } catch (e) {
    return false;
  }
}

function validateBailDefinition(definition) {
  const errors = [];
  if (!definition || typeof definition !== 'object') return ['definition: must be an object'];

  const execution = definition.execution || {};

  if (execution.timing === 'scheduled') {
    if (execution.time_of_day && !HH_MM.test(execution.time_of_day)) {
      errors.push(
        `definition.execution.time_of_day: "${execution.time_of_day}" is not "HH:MM" ` +
          '(24-hour, e.g. "09:00"). Exodus would store it and then never run the bail.',
      );
    }
  }

  if (execution.timing === 'scheduled' || execution.timing === 'absolute') {
    if (execution.timezone && !validTimezone(execution.timezone)) {
      errors.push(
        `definition.execution.timezone: "${execution.timezone}" is not a known IANA zone ` +
          '(e.g. "America/New_York", "Africa/Lagos"). Exodus would store it and then ' +
          'never run the bail.',
      );
    }
  }

  if (execution.timing === 'absolute' && execution.datetime) {
    if (!LOCAL_DATETIME.test(execution.datetime)) {
      errors.push(
        `definition.execution.datetime: "${execution.datetime}" is not "YYYY-MM-DDTHH:MM:SS" ` +
          '(e.g. "2026-06-01T09:00:00", wall-clock time in timezone, with no "Z" or offset). ' +
          'Exodus would store it and then never run the bail.',
      );
    }
  }

  // Expressible in JSON Schema only as maxItems, which this validator does not
  // implement; Exodus rejects it, but naming the real cap is more useful than
  // relaying "invalid user list".
  const users = (definition.user_list || {}).users;
  if (Array.isArray(users) && users.length > MAX_USER_LIST) {
    errors.push(
      `definition.user_list.users: ${users.length} entries, but a user_list bail takes at ` +
        `most ${MAX_USER_LIST}. Split it into several bails.`,
    );
  }

  return errors;
}

/*
 * `destination_form` exists twice: a column on the bail row and a field inside
 * definition.action. The dashboard writes both, Exodus validates the one in
 * the action, and an agent that sets only one gets a bail that either fails
 * validation or displays blank. Here they are made to agree, with whichever
 * one was given winning.
 */
function buildBailRequest(args) {
  const { name, description, definition, destination_form, enabled } = args;

  const request = {};
  if (name !== undefined) request.name = name;
  if (description !== undefined) request.description = description;
  if (enabled !== undefined) request.enabled = enabled;

  let column = destination_form;

  if (definition !== undefined) {
    const action = { ...(definition.action || {}) };
    const merged = action.destination_form || destination_form;

    if ((definition.type || 'conditions') === 'conditions' && merged) {
      action.destination_form = merged;
      column = merged;
    }

    request.definition = { ...definition, action };
  }

  if (column !== undefined) request.destination_form = column;

  const errors = definition === undefined ? [] : validateBailDefinition(request.definition);
  return errors.length ? { ok: false, errors } : { ok: true, request };
}

// Run-progress fields exist only on an Exodus that records attempts.
const orNull = value => (value === undefined ? null : value);

const shapeRunProgress = event => ({
  status: orNull(event.status),
  finished_at: orNull(event.finished_at),
  users_sent: orNull(event.users_sent),
  users_failed: orNull(event.users_failed),
  users_not_reached: orNull(event.users_not_reached),
});

const shapeLastEvent = event =>
  (event
    ? {
      event_type: event.event_type,
      timestamp: event.timestamp,
      users_matched: event.users_matched,
      users_bailed: event.users_bailed,
      ...shapeRunProgress(event),
      error: event.error || null,
    }
    : null);

// The list view: everything except the condition tree, which get_bail returns.
function shapeBailSummary({ bail, last_event: lastEvent, last_run: lastRun }) {
  const definition = bail.definition || {};

  return {
    id: bail.id,
    name: bail.name,
    description: bail.description || null,
    enabled: !!bail.enabled,
    type: definition.type || 'conditions',
    timing: (definition.execution || {}).timing || null,
    destination_form: bail.destination_form || (definition.action || {}).destination_form || null,
    created_at: bail.created_at,
    updated_at: bail.updated_at,
    last_event: shapeLastEvent(lastEvent),
    // An exodus without last_run only has last_event.
    last_run: shapeLastEvent(lastRun === undefined ? lastEvent : lastRun),
  };
}

const shapeBail = row => ({ ...shapeBailSummary(row), definition: row.bail.definition || null });

/*
 * An event's `definition_snapshot` is the whole tree as it was at run time and
 * is dropped: it is the largest field by far, and get_bail answers "what does
 * this bail say" better than a copy inside every event does.
 */
const attemptRows = reply => {
  if (Array.isArray(reply)) return reply;
  return reply && Array.isArray(reply.attempts) ? reply.attempts : [];
};

// Exodus serves the per-person results of every event that has a status from
// its attempts endpoint, including old runs, whose user_ids come back as sent
// rows. An event without a status is from an exodus that predates the endpoint
// and keeps its ids in execution_results.
const hasAttempts = event => !!event && !!event.status;

/*
 * `attempts` is `{ sent, failed }`, each an attempts-endpoint reply, present
 * only when they were fetched, or `{ error }` when the lookup failed; the
 * event's own ids and counts are used then.
 */
function shapeBailEvent(event, attempts) {
  const results = event.execution_results || {};
  let ids = Array.isArray(results.user_ids) ? results.user_ids : [];
  let idCount = typeof event.users_sent === 'number' ? event.users_sent : ids.length;
  const failed = attemptRows(attempts && attempts.failed).slice(0, BAIL_EVENT_USER_SAMPLE);

  if (attempts && attempts.sent !== undefined) {
    ids = attemptRows(attempts.sent).map(row => row.userid);
  }

  return {
    id: event.id,
    bail_id: event.bail_id,
    bail_name: event.bail_name || null,
    event_type: event.event_type,
    timestamp: event.timestamp,
    users_matched: event.users_matched,
    users_bailed: event.users_bailed,
    ...shapeRunProgress(event),
    error: event.error || null,
    bailed_user_ids: ids.slice(0, BAIL_EVENT_USER_SAMPLE),
    bailed_user_id_count: idCount,
    attempts_error: orNull(attempts && attempts.error),
    failed: failed.map(row => ({
      userid: row.userid,
      pageid: orNull(row.pageid),
      error: orNull(row.error),
    })),
  };
}

// `attemptsById` maps an event id to its fetched `{ sent, failed }`.
function shapeBailEvents(events, limit, attemptsById = {}) {
  const rows = Array.isArray(events) ? events : [];
  const page = rows.slice(0, limit);

  return {
    count: page.length,
    truncated: rows.length > page.length,
    items: page.map(event => shapeBailEvent(event, attemptsById[event.id])),
  };
}

function shapeBailPreview(result) {
  const users = Array.isArray(result.users) ? result.users : [];

  return {
    count: result.count,
    users: users.slice(0, PREVIEW_USER_SAMPLE),
    users_shown: Math.min(users.length, PREVIEW_USER_SAMPLE),
    sql: result.sql || null,
    params: result.params || null,
  };
}

// ---------------------------------------------------------------------------
// Accounts: the messaging channels a survey can send from, and the Typeform
// forms available to register. Both are lists of identifiers other tools take.
// ---------------------------------------------------------------------------

const ACCOUNT_TOOLS = [
  {
    name: 'list_messaging_accounts',
    description: [
      'List the connected messaging accounts you can send from: Messenger pages and',
      'WhatsApp business numbers.',
      '',
      '`account_id` is what the message-template tools take. Connecting an account is a',
      'browser flow (Meta login) and cannot be done from here. Access tokens are never',
      'returned by this or any other tool.',
    ].join('\n'),
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },

  {
    name: 'get_whatsapp_health',
    description: [
      'Read your WhatsApp business numbers\' sending health live from Meta, or from 360dialog for',
      'numbers connected through it (`provider` says which): quality_rating',
      '(GREEN, YELLOW, RED, UNKNOWN), health_status (can_send_message AVAILABLE, LIMITED',
      'or BLOCKED, overall and per entity, with Meta\'s errors and notes verbatim),',
      'messaging_limit_tier, throughput, name_status, status and display_phone_number.',
      '',
      'Each read calls Meta, so a single read can flicker (UNKNOWN for a moment); confirm',
      'a change with a second read before acting on it. A number whose read fails has',
      '`error` set and its other fields null. Access tokens are never returned.',
      '',
      '`unreported_fields` lists fields the provider does not report (360dialog has no',
      'throughput); they are null for that reason, not because the value is empty. Turn',
      'has no health API, so a Turn number comes back with `error` saying so.',
      '',
      'Error 141000 in health_status means the number is not registered with the Cloud',
      'API; `hint` then says so, and register_whatsapp_number fixes it for a Meta-direct',
      'number.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        phone_number_ids: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional: only these numbers (account_id of a whatsapp_business row in ' +
            'list_messaging_accounts). Omit for all your WhatsApp numbers.',
        },
      },
    },
  },

  {
    name: 'register_whatsapp_number',
    description: [
      'Register one of your Meta-direct WhatsApp numbers with the WhatsApp Cloud API, then read its',
      'health again and return it. Use it when get_whatsapp_health shows error 141000, or',
      'status PENDING after the number passed OTP verification: until a number is',
      'registered, every send and media upload fails with "(#133010) Account not',
      'registered".',
      '',
      'A number connected through 360dialog or Turn is refused with an error: the',
      'provider registers it, and Fly never calls Meta with a provider\'s credential.',
      '',
      'Safe to repeat. A number that is already CONNECTED is not registered again',
      '(`registration: already_registered`). Fly creates the number\'s two-step',
      'verification PIN on the first registration and reuses it on every later one; the',
      'PIN is never returned. If the number already has a two-step PIN set outside Fly,',
      'Meta refuses with a PIN mismatch: turn two-step verification off in WhatsApp',
      'Manager and run this again.',
      '',
      '`registration` is registered, already_registered, failed (Meta\'s reason in',
      '`registration_error`) or health_unreadable (the health read itself failed, so',
      'nothing was attempted). The new status can take a moment to show; confirm with',
      'get_whatsapp_health.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['phone_number_id'],
      properties: {
        phone_number_id: {
          type: 'string',
          minLength: 1,
          description:
            'The number to register: account_id of a whatsapp_business row in ' +
            'list_messaging_accounts.',
        },
      },
    },
  },

  {
    name: 'list_typeform_forms',
    description: [
      'List the forms in your connected Typeform account, with the id create_survey',
      'takes as `formid`.',
      '',
      'Use it to find a form somebody authored by hand, or to confirm a formid before',
      'registering it — a wrong id becomes a survey that serves the wrong questions.',
      'Only forms in the Typeform account connected to Fly are visible.',
    ].join('\n'),
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

const NO_TYPEFORM_CREDENTIAL_LIST = [
  'No Typeform account is connected to your Fly account, so there are no forms to',
  'list. Connect one in the dashboard (Settings -> Typeform); it is a browser',
  'login and cannot be done from here.',
].join(' ');

// The Typeform list endpoint answers { total_items, page_count, items: [...] }
// and each item carries far more than an agent needs to pick one.
function shapeTypeformForms(response) {
  const items = (response && response.items) || [];

  return {
    count: items.length,
    total: (response && response.total_items) !== undefined ? response.total_items : items.length,
    items: items.map(form => ({
      formid: form.id,
      title: form.title,
      last_updated_at: form.last_updated_at || null,
    })),
  };
}

// Support tickets stay a dashboard feature for now: /tickets is a thin proxy
// over Linear and the audience is a person asking the Fly team for help, not
// an agent. planning/mcp-full-coverage-plan.md section 6 has the four tools
// written out if that changes.
const TICKET_TOOLS = [];

const TOOLS = [].concat(
  SURVEY_TOOLS,
  MONITORING_TOOLS,
  DATA_TOOLS,
  TEMPLATE_TOOLS,
  MEDIA_TOOLS,
  BAIL_TOOLS,
  TICKET_TOOLS,
  ACCOUNT_TOOLS,
);

const toolByName = name => TOOLS.find(t => t.name === name) || null;

function validateToolArgs(name, args) {
  const tool = toolByName(name);
  if (!tool) {
    return {
      ok: false,
      errors: [`Unknown tool "${name}". Available: ${TOOLS.map(t => t.name).join(', ')}`],
    };
  }
  const errors = validateAgainstSchema(tool.inputSchema, args === undefined ? {} : args);
  return errors.length ? { ok: false, errors } : { ok: true };
}

// ---------------------------------------------------------------------------
// Typeform form construction — the pure half of create_typeform_form.
//
// Mirrors scripts/typeform-create.py (`parse_field_spec` + `apply_defaults`) so
// a form authored through MCP is byte-for-byte the shape that script produces.
// Deliberately no default workspace: the script hardcodes an internal test
// workspace, which would be the wrong home for a real researcher's form.
// ---------------------------------------------------------------------------

const TYPE_ALIASES = {
  mc: 'multiple_choice',
  text: 'short_text',
  phone: 'phone_number',
  number: 'number',
  statement: 'statement',
};

const MAX_CHOICES = 13;

const resolveFieldType = type => TYPE_ALIASES[type] || type;

const letterLabels = n => Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i));

const DEFAULT_THANKYOU_SCREENS = [
  {
    ref: 'default_ending',
    title: 'Thank you for completing this survey!',
    properties: { show_button: false, share_icons: false },
  },
];

/*
 * `choices: ['Yes','No']` -> lettered options in the title and A/B as the real
 * answers. documentation/questions.md rule 2: a participant answering in a chat
 * window replies with a letter, so anything longer than ~15 characters has to
 * be lettered or the answer will not match.
 */
function expandChoices(field) {
  const type = resolveFieldType(field.type);
  const { choices, ...rest } = field;
  const out = { ...rest, type };

  if (!choices || !choices.length) return out;

  const labels = letterLabels(choices.length);
  out.title = [field.title].concat(choices.map((c, i) => `- ${labels[i]}. ${c}`)).join('\n');
  out.properties = { ...(field.properties || {}), choices: labels.map(label => ({ label })) };
  return out;
}

function applyFieldDefaults(field) {
  const out = { ...field };

  if (out.description !== undefined) {
    out.properties = { ...(out.properties || {}), description: out.description };
    delete out.description;
  }

  out.validations = { required: false, ...(out.validations || {}) };

  if (out.type === 'multiple_choice') {
    out.properties = {
      allow_multiple_selection: false,
      vertical_alignment: true,
      ...(out.properties || {}),
    };
  }

  return out;
}

function validateFormSpec({ fields }) {
  const errors = [];
  const seen = new Set();

  (fields || []).forEach((field, i) => {
    if (seen.has(field.ref)) errors.push(`fields[${i}]: duplicate ref "${field.ref}"`);
    seen.add(field.ref);

    if (field.choices && field.choices.length > MAX_CHOICES) {
      errors.push(
        `fields[${i}] ("${field.ref}"): ${field.choices.length} choices, maximum is ` +
          `${MAX_CHOICES} — a chat message cannot present more than that legibly`,
      );
    }

    const type = resolveFieldType(field.type);
    const hasChoices =
      (field.choices && field.choices.length) ||
      (field.properties && field.properties.choices && field.properties.choices.length);
    if (type === 'multiple_choice' && !hasChoices) {
      errors.push(
        `fields[${i}] ("${field.ref}"): multiple_choice needs "choices" ` +
          '(or "properties.choices")',
      );
    }
  });

  return errors;
}

function buildTypeformCreatePayload({ title, fields, hidden, thankyou_screens, workspace_id }) {
  const payload = {
    title,
    fields: (fields || []).map(expandChoices).map(applyFieldDefaults),
    thankyou_screens: thankyou_screens || DEFAULT_THANKYOU_SCREENS,
  };

  if (hidden && hidden.length) payload.hidden = hidden;
  if (workspace_id) {
    payload.workspace = { href: `https://api.typeform.com/workspaces/${workspace_id}` };
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Survey shaping.
// ---------------------------------------------------------------------------

// Shared with POST /surveys; re-exported so MCP callers have one import.
const { buildSurveyRecord } = require('../surveys/survey.core');

const byCreatedDesc = (a, b) => new Date(b.created) - new Date(a.created);

const distinct = xs => Array.from(new Set(xs));

/*
 * study -> form -> versions, which is the shape the data actually has and the
 * shape an agent needs in order to pick a shortcode or a version id. The flat
 * list the REST endpoint returns hides the version relationship entirely.
 */
function summariseSurveys(rows, { survey_name } = {}) {
  const filtered = survey_name ? rows.filter(r => r.survey_name === survey_name) : rows;

  const names = distinct(filtered.map(r => r.survey_name));

  const surveys = names.map(name => {
    const inStudy = filtered.filter(r => r.survey_name === name);
    const codes = distinct(inStudy.map(r => r.shortcode));

    const forms = codes.map(shortcode => {
      const versions = inStudy.filter(r => r.shortcode === shortcode).slice().sort(byCreatedDesc);
      const total = versions.length;
      const numbered = versions.map((v, i) => ({
        version: total - i,
        id: v.id,
        formid: v.formid,
        created: v.created,
        title: v.title,
        off_time: v.off_time || null,
        timeouts: v.timeouts || null,
      }));

      return {
        shortcode,
        title: numbered[0].title,
        version_count: total,
        current: numbered[0],
        versions: numbered,
      };
    });

    return { survey_name: name, form_count: forms.length, forms };
  });

  return { survey_count: surveys.length, surveys };
}

const findById = (rows, surveyid) => rows.find(r => r.id === surveyid) || null;

const surveyNameExists = (rows, survey_name) => rows.some(r => r.survey_name === survey_name);

/*
 * Which version get_survey_form reads: an explicit version id, or the newest
 * row of one form. Resolved against the caller's own list, so a version that
 * is not theirs is "not found" before any query takes the id.
 */
function resolveFormVersion(rows, { id, survey_name, shortcode }) {
  if (id && (survey_name || shortcode)) {
    return {
      ok: false,
      error:
        'Pass either `id` or `survey_name` (with an optional `shortcode`), not both: ' +
        'an id already names exactly one version.',
    };
  }

  if (id) {
    const row = findById(rows, id);
    if (!row) {
      return {
        ok: false,
        error:
          `No survey version with id "${id}" belongs to you. Use an \`id\` from ` +
          'list_surveys, or pass survey_name to get the latest version.',
      };
    }
    return { ok: true, row };
  }

  if (!survey_name) {
    return {
      ok: false,
      error: 'Pass `survey_name` (and `shortcode` if needed) or a version `id`.',
    };
  }

  const inStudy = rows.filter(r => r.survey_name === survey_name);
  if (!inStudy.length) {
    const known = distinct(rows.map(r => r.survey_name));
    return {
      ok: false,
      error:
        `No survey named "${survey_name}". ` +
        (known.length
          ? `Your surveys are: ${known.map(n => `"${n}"`).join(', ')}.`
          : 'You have no surveys yet.'),
    };
  }

  const codes = distinct(inStudy.map(r => r.shortcode));

  if (shortcode && !codes.includes(shortcode)) {
    return {
      ok: false,
      error:
        `Survey "${survey_name}" has no form with shortcode "${shortcode}". ` +
        `Its forms are: ${codes.map(c => `"${c}"`).join(', ')}.`,
    };
  }

  if (!shortcode && codes.length > 1) {
    return {
      ok: false,
      error:
        `Survey "${survey_name}" contains ${codes.length} forms ` +
        `(${codes.map(c => `"${c}"`).join(', ')}). Pass \`shortcode\` to say which one.`,
    };
  }

  const pool = shortcode ? inStudy.filter(r => r.shortcode === shortcode) : inStudy;
  return { ok: true, row: pool.slice().sort(byCreatedDesc)[0] };
}

// `form` and `messages` are stored as the JSON text Typeform returned.
const parseStoredJson = text => (text === null || text === undefined ? null : JSON.parse(text));

function shapeSurveyForm(row, allRows, stored) {
  const versions = allRows
    .filter(r => r.survey_name === row.survey_name && r.shortcode === row.shortcode)
    .sort(byCreatedDesc);
  const total = versions.length;
  const index = versions.findIndex(r => r.id === row.id);

  return {
    id: row.id,
    survey_name: row.survey_name,
    shortcode: row.shortcode,
    title: row.title,
    formid: row.formid,
    created: row.created,
    version: total - index,
    version_count: total,
    is_latest: index === 0,
    off_time: row.off_time || null,
    form: parseStoredJson(stored.form),
    messages: parseStoredJson(stored.messages),
  };
}

/*
 * Which row is create_survey_version revising? Ambiguity here is the one place
 * an agent can quietly do damage — writing a new shortcode creates an orphan
 * form that no participant link points at — so an ambiguous call is refused
 * with the actual options listed rather than guessed at.
 */
function resolvePreviousVersion(rows, { survey_name, shortcode }) {
  const inStudy = rows.filter(r => r.survey_name === survey_name);

  if (!inStudy.length) {
    const known = distinct(rows.map(r => r.survey_name));
    return {
      ok: false,
      error:
        `No survey named "${survey_name}". ` +
        (known.length
          ? `Your surveys are: ${known.map(n => `"${n}"`).join(', ')}. `
          : 'You have no surveys yet. ') +
        'Use create_survey to start a new study, or list_surveys to see what exists.',
    };
  }

  const codes = distinct(inStudy.map(r => r.shortcode));

  if (shortcode && !codes.includes(shortcode)) {
    return {
      ok: false,
      error:
        `Survey "${survey_name}" has no form with shortcode "${shortcode}". ` +
        `Its forms are: ${codes.map(c => `"${c}"`).join(', ')}. ` +
        'A new shortcode would be a new form, not a new version, so this is refused.',
    };
  }

  if (!shortcode && codes.length > 1) {
    return {
      ok: false,
      error:
        `Survey "${survey_name}" contains ${codes.length} forms ` +
        `(${codes.map(c => `"${c}"`).join(', ')}). ` +
        'Pass `shortcode` to say which one you are publishing a new version of.',
    };
  }

  const pool = shortcode ? inStudy.filter(r => r.shortcode === shortcode) : inStudy;
  return { ok: true, previous: pool.slice().sort(byCreatedDesc)[0] };
}

/*
 * Merge the caller's overrides onto the previous version. Everything defaults
 * to the previous value, which makes "re-import the form I just edited" a
 * one-argument call.
 */
function buildVersionRequest(previous, args) {
  const pick = (key, fallback) => (args[key] !== undefined ? args[key] : fallback);

  return {
    survey_name: previous.survey_name,
    shortcode: previous.shortcode,
    formid: pick('formid', previous.formid),
    title: pick('title', previous.title),
    metadata: pick('metadata', previous.metadata),
    translation_conf: pick('translation_conf', previous.translation_conf),
  };
}

/*
 * The settings write is an upsert that replaces both columns, so a partial
 * update through it silently nulls the other one. Merging first is what makes
 * "set a timeout" not also un-retire a dead survey.
 */
function mergeSettings(current, args) {
  const pick = key => (args[key] !== undefined ? args[key] : current ? current[key] : undefined);

  const timeouts = pick('timeouts');

  return {
    // An empty list and no list mean the same thing — "no timeouts on this
    // version" — so they are stored the same way rather than as two states.
    timeouts: timeouts && timeouts.length ? timeouts : null,
    off_time: pick('off_time') || null,
  };
}

// ---------------------------------------------------------------------------
// Survey-scoped tools: the one error message and the monitoring shapes.
// ---------------------------------------------------------------------------

/*
 * Every survey-scoped tool answers a name that is not the caller's the same
 * way list_surveys does: with the names that are. Not-yours and
 * does-not-exist are deliberately the same message.
 */
function unknownSurveyError(survey_name, known = []) {
  return (
    `No survey named "${survey_name}". ` +
    (known.length
      ? `Your surveys are: ${known.map(n => `"${n}"`).join(', ')}.`
      : 'You have no surveys yet.')
  );
}

// The filter object queries/states#list takes, from the tool's arguments.
function buildStatesFilters(args) {
  const offset = Number(args.offset);
  return {
    state: args.state,
    errorTag: args.error_tag,
    form: args.form,
    search: args.search,
    limit: clampLimit(args.limit, LIST_STATES_LIMIT),
    offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
  };
}

// { total, limit, offset, items } — the paging contract for offset-paged lists.
function shapeStatesList(result, filters) {
  return {
    total: result.total,
    limit: filters.limit,
    offset: filters.offset,
    items: result.states,
  };
}

const noParticipantError = (userid, survey_name) =>
  `No participant "${userid}" in survey "${survey_name}". The userid must match ` +
  'exactly what list_states reports; use its `search` argument to find a partial id.';

// ---------------------------------------------------------------------------
// Data shaping.
// ---------------------------------------------------------------------------

// Errors, prefixed with the argument path, or [] when the options fit the type.
function validateExportOptions(export_type, options) {
  const schema = EXPORT_OPTION_SCHEMAS[export_type];
  if (!schema) return [`export_type: must be one of ${EXPORT_TYPES.join(', ')}`];
  return validateAgainstSchema(schema, options === undefined ? {} : options, ['options']);
}

// The row export_status stores, projected to what an agent needs. `user_id`
// is the caller's own email and `locked_at` is the worker's business, so
// neither is returned; the placeholder link ("Not Found") becomes null, as
// does any link on an export that is not done.
function shapeExportRow(row) {
  const downloadable = row.status === EXPORT_DONE_STATUS
    && row.export_link !== EXPORT_LINK_PLACEHOLDER;
  return {
    id: row.id,
    survey_name: row.survey_id,
    export_type: row.source,
    status: row.status,
    export_link: downloadable ? row.export_link : null,
    updated: row.updated,
    retry_count: row.retry_count,
    options: row.options,
  };
}

function shapeExportStarted({ export_id, source }, survey_name) {
  return {
    export_id,
    survey_name,
    export_type: source,
    status: 'Requested',
    note:
      'The export runs asynchronously. Call list_exports (with this survey_name) to ' +
      `watch it move through ${EXPORT_STATUSES.join(' -> ')}; when it is ` +
      `${EXPORT_DONE_STATUS} the row carries a download URL valid for ` +
      `${EXPORT_LINK_TTL_HOURS} hours.`,
  };
}

/*
 * { page_size, next_cursor, items }. The query stamps every row with the
 * cursor that points just past it, so the last row's token is the next page;
 * a short page is the last page.
 */
function shapeResponsesPage(rows, pageSize) {
  const full = rows.length >= pageSize;
  return {
    page_size: pageSize,
    next_cursor: full ? rows[rows.length - 1].token : null,
    items: rows,
  };
}

// ---------------------------------------------------------------------------
// Media shaping: where the bytes come from, and what an upload answers.
// ---------------------------------------------------------------------------

const BASE64_PATTERN = /^[A-Za-z0-9+/\s]*={0,2}\s*$/;

// Decoded size of a base64 string without decoding it — the cap is checked
// before a 130 MB string is turned into a 100 MB buffer.
function base64DecodedBytes(content) {
  const clean = String(content).replace(/\s+/g, '');
  const padding = (clean.match(/=+$/) || [''])[0].length;
  return Math.floor((clean.length * 3) / 4) - padding;
}

/*
 * -> { ok: true, source: 'url', url } | { ok: true, source: 'base64', bytes }
 * -> { ok: false, errors: [...] }
 *
 * Exactly one source, and neither one obviously over the cap, before any IO.
 */
function validateUploadSource(args) {
  const hasUrl = args.source_url !== undefined;
  const hasBytes = args.content_base64 !== undefined;

  if (hasUrl === hasBytes) {
    return {
      ok: false,
      errors: [
        hasUrl
          ? 'pass either source_url or content_base64, not both'
          : 'pass either source_url (preferred) or content_base64',
      ],
    };
  }

  if (hasUrl) {
    const check = checkSourceUrl(args.source_url);
    return check.ok ? { ok: true, source: 'url', url: check.url } : { ok: false, errors: [check.error] };
  }

  const content = String(args.content_base64);
  if (!content.trim() || !BASE64_PATTERN.test(content)) {
    return { ok: false, errors: ['content_base64 is not valid base64'] };
  }
  const bytes = base64DecodedBytes(content);
  if (bytes > MAX_UPLOAD_BYTES) {
    const maxMB = (MAX_UPLOAD_BYTES / (1024 * 1024)).toFixed(0);
    return {
      ok: false,
      errors: [`content_base64 decodes to ${(bytes / (1024 * 1024)).toFixed(1)} MB; the maximum is ${maxMB} MB`],
    };
  }
  return { ok: true, source: 'base64', bytes };
}

const decodeBase64 = content => Buffer.from(String(content).replace(/\s+/g, ''), 'base64');

/*
 * The JSON body an upload_media call can be. Over REST a file travels as
 * multipart and the JSON parser never sees it; over MCP `content_base64` is a
 * string INSIDE the JSON-RPC message, so the parser's limit is the upload
 * limit. Base64 is 4/3 of the bytes, plus one megabyte of envelope. server.js
 * mounts a parser with this limit on the MCP path ahead of the global one,
 * whose default is 100 KB.
 */
const MCP_BODY_LIMIT_BYTES = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 1024 * 1024;

function shapeUploadResult({ asset, deduplicated }) {
  return {
    ...asset,
    deduplicated: !!deduplicated,
    note: deduplicated
      ? 'These exact bytes were already in the library; this is the existing asset.'
      : 'The URL works immediately. Platform-side copies for faster sending are ' +
        'created in the background and are never required.',
  };
}

// ---------------------------------------------------------------------------
// Bounded lists and redaction — the two decisions every list tool shares.
// ---------------------------------------------------------------------------

/*
 * Every list a tool returns is bounded. The REST endpoints mostly are not
 * (list_states has no maximum limit over REST), and an agent that asks for
 * "everything" gets a context window full of rows. Absent or junk -> the
 * default; anything above the cap -> the cap.
 */
function clampLimit(value, { default: fallback, max }) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/*
 * A messaging credential row is `entity`, `key` (the platform account id) and
 * a `details` blob that holds the access token. Nothing from `details` leaves
 * this function except a display name, and the name is looked up by known
 * keys rather than by copying the blob, so a future column cannot leak by
 * accident. The recursive no-secret test in mcp.core.test.js is the contract.
 */
const DISPLAY_NAME_KEYS = ['name', 'verified_name', 'display_phone_number'];

function redactCredential(row) {
  const details = (row && row.details) || {};
  const nameKey = DISPLAY_NAME_KEYS.find(k => typeof details[k] === 'string' && details[k]);

  return {
    entity: row.entity,
    account_id: row.key,
    name: nameKey ? details[nameKey] : null,
    created: row.created || null,
  };
}

// ---------------------------------------------------------------------------
// Result shaping.
// ---------------------------------------------------------------------------

const toolResult = payload => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
});

const toolError = message => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

const invalidArgsError = errors =>
  toolError(`Invalid arguments:\n${errors.map(e => `  - ${e}`).join('\n')}`);

const NO_TYPEFORM_CREDENTIAL = [
  'No Typeform account is connected for this researcher, so Fly cannot read or write',
  'forms on their behalf. Connect one in the Fly dashboard (it is a one-time OAuth',
  'authorisation) and then retry. Nothing was created.',
].join(' ');

const NO_FLY_ACCOUNT =
  'This key authenticates, but no Fly account exists for its email — the key has ' +
  'outlived its account, so nothing can be created with it.';

/*
 * /mcp serves API-key callers only, because a key always carries the scope list
 * TOOL_SCOPES is checked against. A dashboard login or a service token carries
 * none, so it is refused rather than given every tool.
 */
const API_KEY_REQUIRED = 'api_key_required';

const API_KEY_REQUIRED_MESSAGE =
  'The Fly MCP endpoint accepts API keys only. Create a key on the Access page of ' +
  'the Fly dashboard (https://fly.vlab.digital), choosing the scopes the agent ' +
  'needs, and send it as "Authorization: Bearer fly_...". Dashboard login ' +
  'tokens and service tokens are not accepted here.';

const hasScopeList = scopes => Array.isArray(scopes);

module.exports = {
  // constants / data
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
  VERSIONING_NOTE,
  IDENTIFIER_NOTE,
  DEFAULT_THANKYOU_SCREENS,
  MAX_CHOICES,
  NO_TYPEFORM_CREDENTIAL,
  NO_FLY_ACCOUNT,
  API_KEY_REQUIRED,
  API_KEY_REQUIRED_MESSAGE,
  hasScopeList,

  // schema + validation
  validateAgainstSchema,
  validateToolArgs,
  toolByName,

  // typeform authoring
  resolveFieldType,
  letterLabels,
  expandChoices,
  applyFieldDefaults,
  validateFormSpec,
  buildTypeformCreatePayload,

  // survey shaping
  buildSurveyRecord,
  summariseSurveys,
  findById,
  surveyNameExists,
  resolvePreviousVersion,
  resolveFormVersion,
  shapeSurveyForm,
  buildVersionRequest,
  mergeSettings,

  // survey-scoped tools and monitoring
  STATE_NAMES,
  LIST_STATES_LIMIT,
  MONITORING_NOTE,
  unknownSurveyError,
  buildStatesFilters,
  shapeStatesList,
  noParticipantError,

  // data
  DATA_NOTE,
  EXPORT_TYPES,
  EXPORT_STATUSES,
  EXPORT_DONE_STATUS,
  EXPORT_LINK_TTL_HOURS,
  EXPORT_OPTION_SCHEMAS,
  EVENT_GROUPS,
  GET_RESPONSES_PAGE,
  validateExportOptions,
  shapeExportRow,
  shapeExportStarted,
  shapeResponsesPage,

  // templates and media
  MESSAGING_ASSETS_NOTE,
  MAX_UPLOAD_BYTES,
  MCP_BODY_LIMIT_BYTES,
  base64DecodedBytes,
  validateUploadSource,
  decodeBase64,
  shapeUploadResult,

  // bails
  BAILS_NOTE,
  BAIL_TYPES,
  BAIL_TIMINGS,
  BAIL_CONDITION_TYPES,
  BAIL_EVENTS_LIMIT,
  BAIL_EVENT_USER_SAMPLE,
  PREVIEW_USER_SAMPLE,
  MAX_USER_LIST,
  validateBailDefinition,
  buildBailRequest,
  shapeBail,
  shapeBailSummary,
  shapeBailEvent,
  shapeBailEvents,
  hasAttempts,
  shapeBailPreview,

  // accounts
  ACCOUNTS_NOTE,
  NO_TYPEFORM_CREDENTIAL_LIST,
  shapeTypeformForms,

  // bounded lists and redaction
  clampLimit,
  redactCredential,

  // results
  toolResult,
  toolError,
  invalidArgsError,
};
