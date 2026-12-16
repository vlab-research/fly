'use strict';

/*
 * Tests for the shared survey-create path used by BOTH POST /api/v1/surveys and
 * the MCP create tools. `queries/` and `utils/` are replaced outright
 * (proxyquire in noCallThru mode), so no pg Pool is ever constructed and no
 * database or Typeform endpoint is contacted.
 *
 * What is worth pinning here is the sequencing the pure core cannot see: which
 * arguments reach the query layer, and what the service refuses to write.
 */

const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();

const EMAIL = 'researcher@example.org';

const VALID_FORM = JSON.stringify({ id: 'f1', title: 'Form', fields: [] });

function load(overrides = {}) {
  const calls = [];
  const push = (name, args) => calls.push({ name, args });

  const queries = {
    Survey: {
      async create(row) {
        push('Survey.create', row);
        return { id: 'new-id', ...row };
      },
      async retrieve(args) {
        push('Survey.retrieve', args);
        return overrides.surveys || [];
      },
      async update(args) {
        push('Survey.update', args);
        if (overrides.updateWritesNothing) return undefined;
        return { surveyid: args.surveyid, timeouts: args.timeouts, off_time: args.off_time };
      },
    },
    User: {
      async user(args) {
        push('User.user', args);
        return overrides.user === undefined ? { id: 'user-1' } : overrides.user;
      },
    },
    Credential: {
      async getOne(args) {
        push('Credential.getOne', args);
        const reads = calls.filter(c => c.name === 'Credential.getOne').length;
        if (reads > 1 && overrides.credentialOnReread !== undefined) {
          return overrides.credentialOnReread;
        }
        return overrides.credential === undefined
          ? { details: { access_token: 'tf-token' } }
          : overrides.credential;
      },
      async update(args) {
        push('Credential.update', args);
        return args;
      },
    },
  };

  const utils = {
    SurveyUtil: {
      validate(row) {
        push('SurveyUtil.validate', row);
        if (overrides.validateError) throw new Error(overrides.validateError);
      },
      async validateTranslation(args) {
        push('SurveyUtil.validateTranslation', args);
        return overrides.translationError || undefined;
      },
    },
    TypeformUtil: {
      makeKey: email => `${email}:typeform`,
      async TypeformRefresh(refreshToken) {
        push('TypeformRefresh', refreshToken);
        if (overrides.refreshError) throw new Error(overrides.refreshError);
        return overrides.refresh;
      },
      async TypeformForm(token, formid) {
        push('TypeformForm', { token, formid });
        return overrides.form === undefined ? VALID_FORM : overrides.form;
      },
      async TypeformMessages(token, formid) {
        push('TypeformMessages', { token, formid });
        return '{}';
      },
    },
  };

  const service = proxyquire('./survey.service', {
    '../../queries': queries,
    '../../utils': utils,
  });

  return { service, calls };
}

const find = (calls, name) => calls.find(c => c.name === name);

describe('survey.service: Typeform credential', () => {
  it('looks the token up by the same key the dashboard writes it under', async () => {
    const { service, calls } = load();
    await service.typeformToken({ email: EMAIL });

    expect(find(calls, 'Credential.getOne').args).to.eql({
      email: EMAIL,
      entity: 'typeform_token',
      key: `${EMAIL}:typeform`,
    });
  });

  it('returns the token when the credential is there, and null when it is not', async () => {
    expect(await load().service.typeformToken({ email: EMAIL })).to.equal('tf-token');
    expect(await load({ credential: null }).service.typeformToken({ email: EMAIL })).to.equal(null);
  });

  it('treats a credential row with no access_token as no credential', async () => {
    const { service } = load({ credential: { details: {} } });
    expect(await service.typeformToken({ email: EMAIL })).to.equal(null);
  });
});

describe('survey.service: Typeform token refresh', () => {
  const ISSUED = '2026-12-01T00:00:00.000Z';
  const LATER = new Date('2026-12-10T00:00:00Z');
  const EARLY = new Date('2026-12-02T00:00:00Z');
  const stale = {
    details: {
      access_token: 'old', refresh_token: 'r1', expires_in: 7 * 24 * 3600, obtained_at: ISSUED,
    },
  };

  it('uses a token that is not yet due without calling Typeform', async () => {
    const { service, calls } = load({ credential: stale });
    expect(await service.typeformToken({ email: EMAIL, now: EARLY })).to.equal('old');
    expect(find(calls, 'TypeformRefresh')).to.equal(undefined);
  });

  it('refreshes an expired token and stores the rotated pair', async () => {
    const { service, calls } = load({
      credential: stale,
      refresh: { access_token: 'new', refresh_token: 'r2', expires_in: 604800 },
    });
    expect(await service.typeformToken({ email: EMAIL, now: LATER })).to.equal('new');

    expect(find(calls, 'TypeformRefresh').args).to.equal('r1');
    expect(find(calls, 'Credential.update').args).to.eql({
      email: EMAIL,
      entity: 'typeform_token',
      key: `${EMAIL}:typeform`,
      details: {
        access_token: 'new', refresh_token: 'r2', expires_in: 604800, obtained_at: LATER.toISOString(),
      },
    });
  });

  it('joins concurrent refreshes so the single-use refresh token is spent once', async () => {
    const { service, calls } = load({
      credential: stale,
      refresh: { access_token: 'new', refresh_token: 'r2', expires_in: 604800 },
    });
    const both = await Promise.all([
      service.typeformToken({ email: EMAIL, now: LATER }),
      service.typeformToken({ email: EMAIL, now: LATER }),
    ]);
    expect(both).to.eql(['new', 'new']);
    expect(calls.filter(c => c.name === 'TypeformRefresh')).to.have.lengthOf(1);
  });

  it('uses the token another replica stored when its own refresh is refused', async () => {
    const { service, calls } = load({
      credential: stale,
      refresh: { error: 'invalid_grant' },
      credentialOnReread: { details: { access_token: 'theirs', refresh_token: 'r2' } },
    });
    expect(await service.typeformToken({ email: EMAIL, now: LATER })).to.equal('theirs');
    expect(find(calls, 'Credential.update')).to.equal(undefined);
  });

  it('falls back to the stale token when nothing fresher exists', async () => {
    const { service } = load({ credential: stale, refreshError: 'network down' });
    expect(await service.typeformToken({ email: EMAIL, now: LATER })).to.equal('old');
  });
});

describe('survey.service: registerSurveyVersion', () => {
  const args = {
    email: EMAIL,
    formid: 'f1',
    shortcode: 'sc',
    survey_name: 'Study',
    title: 'Screener',
    now: new Date('2026-03-01T00:00:00Z'),
  };

  it('writes the row the REST create path writes', async () => {
    const { service, calls } = load();
    const out = await service.registerSurveyVersion(args);

    expect(out.ok).to.equal(true);
    expect(find(calls, 'Survey.create').args).to.eql({
      formid: 'f1',
      form: VALID_FORM,
      messages: '{}',
      title: 'Screener',
      userid: 'user-1',
      shortcode: 'sc',
      survey_name: 'Study',
      metadata: {},
      translation_conf: {},
      created: args.now,
    });
  });

  // The controller passes req.body's translation_conf straight through, and
  // validateTranslation dereferences it — so an omitted value is a TypeError
  // there. Defaulting it is the difference between a 500 and a survey.
  it('defaults translation_conf to {} instead of dereferencing undefined', async () => {
    const { service, calls } = load();
    await service.registerSurveyVersion(args);

    expect(find(calls, 'SurveyUtil.validateTranslation').args.translation_conf).to.eql({});
  });

  it('reports a missing Typeform credential without touching the database', async () => {
    const { service, calls } = load({ credential: null });
    const out = await service.registerSurveyVersion(args);

    expect(out).to.eql({ ok: false, missingCredential: true });
    expect(find(calls, 'Survey.create')).to.equal(undefined);
  });

  /*
   * Typeform answers an unknown form id with a 404 BODY rather than an error,
   * and TypeformForm returns res.text() unconditionally. Without this check the
   * error blob is stored verbatim as a survey definition and the failure only
   * surfaces later, to a participant, as a broken conversation.
   */
  it('refuses to store a Typeform response that is not a form', async () => {
    const { service, calls } = load({
      form: JSON.stringify({ code: 'FORM_NOT_FOUND', description: 'Non existing form' }),
    });

    let error;
    try {
      await service.registerSurveyVersion(args);
    } catch (e) {
      error = e;
    }

    expect(error.expected).to.equal(true);
    expect(error.message).to.match(/Typeform has no form with id "f1"/);
    expect(find(calls, 'Survey.create')).to.equal(undefined);
  });

  it('refuses unparseable Typeform output', async () => {
    const { service } = load({ form: '<html>502</html>' });
    let error;
    try {
      await service.registerSurveyVersion(args);
    } catch (e) {
      error = e;
    }
    expect(error.message).to.match(/unreadable form/);
  });

  it('surfaces a formcentral translation rejection as an expected failure', async () => {
    const { service, calls } = load({ translationError: 'no such destination shortcode' });
    let error;
    try {
      await service.registerSurveyVersion({ ...args, translation_conf: { destination: 'x' } });
    } catch (e) {
      error = e;
    }

    expect(error.expected).to.equal(true);
    expect(error.message).to.match(/no such destination shortcode/);
    expect(find(calls, 'Survey.create')).to.equal(undefined);
  });

  /*
   * Reported as an outcome rather than thrown, so each caller keeps its own
   * status for it: POST /surveys has always answered this with a 404.
   */
  it('reports an unknown researcher rather than writing an orphan row', async () => {
    const { service, calls } = load({ user: null });

    const result = await service.registerSurveyVersion(args);

    expect(result).to.deep.equal({ ok: false, noAccount: true });
    expect(find(calls, 'Survey.create')).to.equal(undefined);
  });
});
