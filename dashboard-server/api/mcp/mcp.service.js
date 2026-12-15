/*
 * The imperative shell: everything that touches the database or the network.
 *
 * Creating a survey version is NOT implemented here. It is one shared function
 * in api/surveys/survey.service.js, called by both POST /api/v1/surveys and the
 * create_survey / create_survey_version tools, so the two paths cannot drift.
 *
 * What is here is the MCP-shaped work: authoring a form in Typeform, and the
 * read-modify-write on survey_settings. That read exists because Survey.update
 * is an upsert replacing both columns, so a partial update through it would
 * null the column the caller did not mention. The read is also what turns "not
 * yours" into a specific message: ownership itself is enforced inside the
 * statement, so this is the error message, not the access control.
 */

const { Survey } = require('../../queries');

const {
  SurveyFailure,
  typeformToken,
  registerSurveyVersion,
} = require('../surveys/survey.service');
const { findById, mergeSettings } = require('./mcp.core');
const { createForm } = require('./mcp.typeform');

/*
 * Every other area follows the registerSurveyVersion rule: the operation
 * lives with its module and is re-exported here so mcp.tools has one import
 * to stub. Nothing below is implemented in this file.
 */
const states = require('../states/states.service');
const health = require('../health/health.service');
const exportsService = require('../exports/exports.service');
const responses = require('../responses/response.service');

// Templates and media keep their dependency injection; the real deps are
// built once in each module's .deps.js and shared with the REST routes.
const templates = require('../message-templates/message-templates.service').makeService(
  require('../message-templates/message-templates.deps'),
);
const mediaService = require('../media/media.service');
const media = mediaService.makeService(require('../media/media.deps'));

// Bails talk to Exodus over HTTP; credentials and Typeform are plain reads.
const bails = require('../bails/bails.service');
const credentials = require('../credentials/credential.service');
const typeform = require('../typeform/typeform.service');
const { numberHealth, registerNumber } = require('../whatsapp/whatsapp.deps');

/*
 * Author a form in the researcher's own Typeform account.
 */
async function createTypeformForm({ email, payload }) {
  const token = await typeformToken({ email });
  if (!token) return { ok: false, missingCredential: true };

  const form = await createForm(token, payload);
  return { ok: true, form };
}

const listSurveys = ({ email }) => Survey.retrieve({ email });

// Only ever called with an id taken from the caller's own listSurveys, so the
// UUID cast in the statement never sees an invented id.
const getSurveyForm = ({ email, id }) => Survey.retrieveForm({ id, email });

/*
 * Read-modify-write on survey_settings.
 *
 * The read serves two purposes: it supplies the current values to merge onto,
 * and it is what makes a bad surveyid a message rather than a crash — the
 * write casts $1::UUID, which throws on anything that is not one, and an id an
 * agent invented is exactly the input that would hit that cast.
 *
 * `Survey.update` enforces ownership in the statement and returns nothing when
 * the survey is not the caller's, so a row that vanishes between the read and
 * the write is reported as not found rather than silently succeeding.
 */
async function updateSettings({ email, surveyid, args }) {
  const surveys = await Survey.retrieve({ email });
  const survey = findById(surveys, surveyid);

  if (!survey) {
    return { ok: false, notFound: true, surveys };
  }

  const settings = mergeSettings(survey, args);
  const updated = await Survey.update({ surveyid, email, ...settings });

  if (!updated) {
    return { ok: false, notFound: true, surveys };
  }

  return { ok: true, survey, settings: updated };
}

module.exports = {
  // Re-exported under its old name: mcp.tools only cares about `expected`.
  ToolFailure: SurveyFailure,
  typeformToken,
  listSurveys,
  getSurveyForm,
  createTypeformForm,
  registerSurveyVersion,
  updateSettings,

  // monitoring (api/states, api/health)
  resolveSurvey: states.resolveSurvey,
  statesSummary: states.statesSummary,
  listStates: states.listStates,
  stateDetail: states.stateDetail,
  healthFindings: health.healthFindings,
  platformNotices: health.platformNotices,

  // data (api/exports, api/responses)
  startExport: exportsService.startExport,
  listExports: exportsService.listExports,
  getResponses: responses.getResponses,

  // templates and media (api/message-templates, api/media)
  listTemplates: templates.listTemplates,
  getTemplate: templates.getTemplate,
  createTemplate: templates.createTemplate,
  deleteTemplate: templates.deleteTemplate,
  listAssets: media.listAssets,
  uploadAsset: media.uploadAsset,
  fetchSource: mediaService.fetchSource,

  // bails (api/bails) — every operation takes the user resolveVlabUser
  // returns, so no tool ever handles a user id.
  resolveVlabUser: bails.resolveVlabUser,
  listBails: bails.listBails,
  getBail: bails.getBail,
  createBail: bails.createBail,
  updateBail: bails.updateBail,
  deleteBail: bails.deleteBail,
  previewBail: bails.previewBail,
  bailEvents: bails.bailEvents,
  bailAttempts: bails.bailAttempts,
  userBailEvents: bails.userBailEvents,


  // accounts (api/credentials, api/whatsapp, api/typeform)
  listMessagingAccounts: credentials.listMessagingAccounts,
  numberHealth,
  registerNumber,
  listTypeformForms: typeform.listForms,
};
