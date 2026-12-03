'use strict';

/*
 * Reconcile one messaging account's handles as soon as its credentials are
 * written: a newly connected account, a rotated key, or a number that moved
 * provider gets handles without waiting for the next CronJob tick. On a
 * handle-only provider (Turn) that wait is time every media send fails.
 *
 * It runs scripts/media-reconcile.js --account <key> as a child process rather
 * than in this one, for the reasons that script gives for not being an
 * endpoint: its uploads get their own process and failure surface, and a crash
 * there cannot take the dashboard down. Fire and forget: the CronJob is still
 * the backstop for anything this misses.
 */

const path = require('path');

const MESSAGING_ENTITIES = ['facebook_page', 'whatsapp_business'];
const SCRIPT = path.join(__dirname, '../../scripts/media-reconcile.js');

/**
 * @param {Object} deps
 * @param {Function} deps.spawn - child_process.spawn
 * @param {boolean} deps.enabled - false where there is no object storage to read bytes back from
 * @param {Function} [deps.log] - (level, message)
 * @returns {Function} ({ entity, key }) -> boolean, whether a run was started
 */
function makeAccountSync({ spawn, enabled, log }) {
  const say = log || ((level, message) => console[level === 'error' ? 'error' : 'log'](`[media/sync] ${message}`));

  return function syncAccountMedia({ entity, key } = {}) {
    if (!enabled || !MESSAGING_ENTITIES.includes(entity) || !key) return false;
    try {
      const child = spawn(process.execPath, [SCRIPT, '--account', String(key)], { stdio: 'inherit' });
      child.on('error', e => say('error', `reconcile for account ${key} could not start: ${e.message}`));
      child.on('exit', code => {
        if (code) say('error', `reconcile for account ${key} exited ${code}`);
      });
      return true;
    } catch (e) {
      say('error', `reconcile for account ${key} could not start: ${e.message}`);
      return false;
    }
  };
}

module.exports = { makeAccountSync, MESSAGING_ENTITIES, SCRIPT };
