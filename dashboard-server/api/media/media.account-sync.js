'use strict';

/*
 * Reconcile one messaging account's handles as soon as its credentials are
 * written: a newly connected account, a rotated key, or a number that moved
 * provider gets handles without waiting for the next CronJob tick. On a
 * handle-only provider (Turn) that wait is time every media send fails.
 *
 * In process, one run at a time, and coalesced per account: connecting twenty
 * pages queues twenty small runs instead of starting twenty at once, and a key
 * written twice while queued runs once. Each run is the reconciler's own
 * bounded pass restricted to the account. Fire and forget: the CronJob is the
 * backstop for anything this misses, including a queue lost on restart.
 */

const { classifyAccount } = require('./media.providers');

const MESSAGING_ENTITIES = ['facebook_page', 'whatsapp_business'];

/**
 * @param {Object} deps
 * @param {Function} deps.run - (accountId) => Promise; one-account reconcile
 * @param {Object} deps.mediaProviders - parsed MEDIA_PROVIDERS
 * @param {boolean} deps.enabled - false where there is no object storage to read bytes back from
 * @param {Function} [deps.log] - (level, message)
 * @returns {{sync: Function, idle: Function}} sync({ entity, key, details }) -> whether a run was queued;
 *   idle() resolves when the queue is empty
 */
function makeAccountSync({ run, mediaProviders, enabled, log }) {
  const say = log || ((level, message) => console[level === 'error' ? 'error' : 'log'](`[media/sync] ${message}`));
  const pending = new Set();
  let draining = null;

  async function drain() {
    while (pending.size) {
      const key = pending.values().next().value;
      pending.delete(key);
      try {
        await run(key);
      } catch (e) {
        say('error', `reconcile for account ${key} failed: ${e.message}`);
      }
    }
    draining = null;
  }

  function sync({ entity, key, details } = {}) {
    if (!enabled || !MESSAGING_ENTITIES.includes(entity) || !key) return false;
    if (!classifyAccount({ entity, key, details }, mediaProviders).ok) return false;
    pending.add(String(key));
    if (!draining) draining = drain();
    return true;
  }

  return { sync, idle: () => draining || Promise.resolve() };
}

module.exports = { makeAccountSync, MESSAGING_ENTITIES };
