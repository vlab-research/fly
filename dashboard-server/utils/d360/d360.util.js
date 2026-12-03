'use strict';

const nodeFetch = require('node-fetch');
const { normaliseResponse } = require('./d360.core');

/**
 * 360dialog's Messaging API for one base URL. The API key selects the number
 * and its Messaging account, so no call names a phone_number_id or WABA id.
 * The key goes in the D360-API-KEY header and never in a URL, so it cannot
 * reach an error message or an access log. Every call resolves to a
 * Graph-shaped body (d360.core#normaliseResponse); only a network failure
 * throws.
 *
 * @param {Object} opts
 * @param {string} opts.baseUrl - e.g. https://waba-v2.360dialog.io
 * @param {Function} [opts.fetch] - node-fetch compatible
 */
function makeD360Client({ baseUrl, fetch = nodeFetch }) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function call(method, path, apiKey, json) {
    const headers = { 'D360-API-KEY': apiKey };
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (e) {
      body = null;
    }
    return normaliseResponse(res.status, body);
  }

  return {
    healthStatus: (apiKey, fields) =>
      call('GET', `/health_status?${new URLSearchParams({ fields: fields.join(',') })}`, apiKey),
    setWebhook: (apiKey, config) => call('POST', '/v1/configs/webhook', apiKey, config),
    createTemplate: (apiKey, payload) => call('POST', '/message_templates', apiKey, payload),
    getTemplate: (apiKey, templateId) =>
      call('GET', `/message_templates/${encodeURIComponent(templateId)}`, apiKey),
    // Graph's rule, which 360dialog mirrors: hsm_id alone deletes nothing, and
    // name alone deletes every language.
    deleteTemplate: (apiKey, templateId, name) =>
      call('DELETE', `/message_templates?${new URLSearchParams({ hsm_id: templateId, name })}`, apiKey),
  };
}

module.exports = { makeD360Client };
