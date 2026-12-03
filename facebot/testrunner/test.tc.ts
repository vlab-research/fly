/// <reference types="node" />
import 'chai';
import parallel from 'mocha.parallel';
import sendMessage, { postTurnWebhook, postD360Webhook, webhookToken } from './sender';
import r2 from 'r2';
import { makeQR, makePostback, makeTextResponse, makeReferral, makeSynthetic, getFields, fieldsFromForm, makeNotify, makeEcho, makeHandover, makeWhatsAppReferral, makeWhatsAppText, makeWhatsAppReply, makeWhatsAppTextStart, makeWhatsAppStatus, makeWhatsAppListReply, Field } from './mox';
import { v4 as uuid } from 'uuid';
import farmhash from 'farmhash';
import {
  seed,
  LEGACY_ATTACHMENT_ID,
  MESSENGER_PLATFORM_MEDIA_ID,
  WHATSAPP_PLATFORM_MEDIA_ID,
  MEDIA_URL_NO_HANDLE,
  THIRD_PARTY_MEDIA_URL,
  PAGE_A,
  PAGE_B,
  WA_A,
  WA_B,
  ACCOUNT_TOKENS,
  ACCOUNT_PLATFORM,
  WA_TURN,
  WA_D360,
  MEDIA_URL_WHATSAPP_HANDLE,
  MEDIA_ASSET_TURN_MISS,
  MEDIA_ASSET_TURN_META,
  META_MEDIA_ID_ON_TURN,
} from './seed-db';
import { flowMaster, flowMasterWhatsApp, TestFlow, ErrorResponse, SuccessResponse, receiveSent, receiveSentEnvelope, registerAccounts, waSentText } from './socket';
import { snooze, waitFor } from './utils';
import { getResponses, getState, getAllStates, getChatLog, getMessages, countMessages, messagesHasAccountColumn } from './responses';
import { onPageA, onPageB, onWaA, onWaB, onWaTurn, onWaD360, stateKey, stateKeyGlob, legacyStateKey, Conversation } from './conversation';
import { makeReferralFor, makeTextResponseFor, makeQRFor, makeEchoFor, makeSyntheticRaw } from './mox';
import { asTurn, TurnWebhook, asD360 } from './mox';
import Redis from 'ioredis';
import { startStack, stopStack, consumeTopic, topicEndOffsets, Stack } from './stack';
import type { StartedTestContainer } from 'testcontainers';
import { triggerDean } from './dean-trigger';
import { putAssetBytes, reconcileAccount } from './media-reconcile';
import crypto from 'crypto';
import { Pool } from 'pg';
import mustache from 'mustache';
import fs from 'fs';
import path from 'path';

///////////////////////////////////////////////
// SETUP -----------------------------------
let stack: Stack;
let chatbase: { pool: Pool };

// The participant's state on one account, once `predicate` holds.
async function waitForState(userId: string, accountId: string, predicate: (s: any) => boolean, timeout = 30000): Promise<any> {
  return waitFor(async () => {
    const s = await getState(chatbase, userId, accountId);
    return s && predicate(s) ? s : null;
  }, timeout);
}

interface Message {
  text: string;
  metadata: string;
}

function makeRepeat(field: Field, text: string): Message {
  const ref = JSON.parse(field.metadata || '{}').ref;
  return {
    text: text,
    metadata: JSON.stringify({ repeat: true, ref })
  };
}

function makeRepeated(field: Field): Field {
  return { ...field, metadata: JSON.stringify({ isRepeat: true, ...JSON.parse(field.metadata || '{}') }) };
}

interface OffMessage {
  message: {
    text: string;
  };
  metadata: {
    ref: string;
  };
}

function makeOff(): OffMessage {
  return {
    message: {
      text: "We're sorry, but this survey is now over and closed."
    },
    metadata: {
      ref: 'off_message'
    }
  };
}

// The referral ref that triggers replybot's RESET branch (machine.js, REFERRAL).
// Must match REPLYBOT_RESET_SHORTCODE, which stack.ts injects into the replybot
// container -- see the note there for why the harness had to start setting it.
// Kept identical to the staging/production value.
const RESET_SHORTCODE = 'reset';

const ok: SuccessResponse = { res: 'success' };
const err: ErrorResponse = { error: { message: 'test error', code: 555 } };
const err2: ErrorResponse = { error: { message: 'test error', code: -1 } };

function interpolate(str: string, values: Record<string, string>): string {
  return mustache.parse(str)
    .map((token: any[]) => {
      const [type, value] = token;
      return type === 'name' ? values[value] : value;
    })
    .join('');
}

const get = { text: 'get message' }; // Define get message

// Receive one outbound Messenger payload, ack it, and echo it back into the
// pipeline — exactly what flowMaster does per interaction, minus the equality
// assertion, so a test can assert the FULL POST body (which flowMaster hides,
// since it only ever compares data.message) and still drive the conversation.
//
// Every message a form produces MUST be consumed this way. The stack runs
// message-worker with NUM_WORKERS=8, so an un-acked send no longer blocks the
// entire pool — but it still blocks the one worker its user_id hashes to for
// facebot's full 10s timeout, starving every other user that shares that
// worker. Leaving a message un-acked is still a bug, just a less total one.
async function receiveAndEcho(userId: string): Promise<any> {
  const sent = await receiveSent(userId);
  await sendMessage(makeEcho({
    metadata: sent.message?.metadata,
    text: sent.message?.text,
  } as Field, userId));
  return sent;
}

// Print everything a human needs to actually inspect a held stack: the docker
// names to `docker logs`, and the host-mapped endpoints to query directly.
//
// Without this KEEP_STACK is only half a debugging tool -- the containers are up,
// but they carry testcontainers' random names and randomly-mapped ports, so
// finding the right one is a `docker ps | grep` guessing game every time.
function printStackHandles(s: Stack): void {
  const containers: [string, StartedTestContainer][] = [
    ['cockroach', s.cockroach],
    ['redpanda', s.redpanda],
    ['redis', s.redis],
    ['scribble-states', s.scribbleStates],
    ['scribble-responses', s.scribbleResponses],
    ['scribble-messages', s.scribbleMessages],
    ['scribble-chat-log', s.scribbleChatlLog],
    ['formcentral', s.formcentral],
    ['dinersclub', s.dinersclub],
    ['botserver (hermes)', s.botserver],
    ['replybot', s.replybot],
    ['message-worker', s.messageWorker],
    ['facebot', s.facebot],
  ];

  console.log('\n' + '='.repeat(72));
  console.log('KEEP_STACK is set -- the stack is HELD. Press Ctrl-C to tear it down.');
  // Mocha runs root `after` hooks BEFORE it emits the run-end event, and the
  // reporter's epilogue (the "N passing / N failing" counts and the failure stack
  // traces) is printed on that event. So while the stack is held you have the
  // per-test ✓/✗ lines above but NOT the summary. Say so, rather than let someone
  // conclude the run died.
  console.log('The per-test results above are complete; the summary and failure');
  console.log('stack traces print after you Ctrl-C (mocha prints its epilogue after');
  console.log('root hooks return).');
  console.log('='.repeat(72));
  for (const [label, c] of containers) {
    console.log(`  ${label.padEnd(20)} docker logs -f ${c.getName().replace(/^\//, '')}`);
  }
  console.log('');
  console.log(`  cockroach   psql '${s.chatbaseConnString}'`);
  console.log(`  redis       redis-cli -u ${s.redisUrl}`);
  console.log(`  facebot     ${s.facebotUrl}`);
  console.log(`  botserver   ${s.botserverUrl}`);
  console.log('='.repeat(72) + '\n');
}

///////////////////////////////////////////////
// TESTS -----------------------------------
describe('Test Bot flow Survey Integration Testing', () => {

  before(async function() {
    this.timeout(900000); // image builds take time on first run
    stack = await startStack();
    process.env.FACEBOT_URL = stack.facebotUrl;
    process.env.BOTSERVER_URL = stack.botserverUrl;
    const pool = new Pool({ connectionString: stack.chatbaseConnString });
    chatbase = { pool };
    await seed(chatbase);

    // Tell the facebot mock which credential token belongs to which account.
    // Needed only by the conversation-isolation tests, and harmless for
    // everything else: an unregistered token still resolves to accountId null,
    // and the legacy GET /sent/:userId route is untouched.
    //
    // This registration is what makes an outbound MESSENGER send attributable at
    // all -- the page id appears nowhere in /me/messages, only in the bearer
    // token (message-worker/messenger_client.go:96-103).
    await registerAccounts(
      Object.entries(ACCOUNT_TOKENS).map(([accountId, token]) => ({
        token,
        accountId,
        platform: ACCOUNT_PLATFORM[accountId],
      })),
    );

    console.log('Test starting!');
  });

  after(async function() {
    this.timeout(60000);

    // KEEP_STACK: hold the containers up so a human can inspect them.
    //
    // This is the workflow the README documents for debugging this suite, and it
    // did not work. Mocha applies the hook timeout to HOOKS as well as tests, so
    // the old `await new Promise(() => {})` was killed at 60s, reported as an
    // EXTRA FAILURE on top of whatever was being debugged, and `--exit` then tore
    // the stack down anyway -- the exact opposite of what was asked for, with no
    // explanation left behind. Three things fix it:
    //
    //   1. this.timeout(0) -- no hook timeout, so holding is not a failure.
    //      Mechanically: mocha 6's Runnable#timeout(0) sets `_enableTimeouts =
    //      false` (runnable.js). It does NOT clear the already-armed 60s timer --
    //      but that timer's own callback re-checks `_enableTimeouts` and returns
    //      without failing the hook, so the effect is the same. Don't "tidy" this
    //      into a later this.timeout(60000): `_enableTimeouts` is sticky-false, so
    //      such a call sets `_timeout` and arms nothing. It would read as a
    //      restored guard while being a no-op.
    //   2. `--exit` never fires, because mocha only exits once the run COMPLETES
    //      and this hook has not returned. The process staying alive is also what
    //      keeps the containers alive: testcontainers' Ryuk reaper removes them
    //      when the session's connection drops, i.e. when this process dies. So
    //      "hold the process" and "hold the stack" are the same thing.
    //   3. AN EXPLICIT KEEP-ALIVE TIMER. An awaited promise does NOT keep node
    //      running, and neither do the signal listeners below -- node unrefs its
    //      signal handles, so a process whose only remaining "work" is a pending
    //      promise plus `process.once('SIGINT', ...)` exits IMMEDIATELY, code 0,
    //      silently. Verified directly. This was the second half of the bug and it
    //      is the one that survives fixing the first: with only (1) and (2) the
    //      stack held for ~2 minutes -- exactly as long as testcontainers' own
    //      residual sockets and timers kept the loop referenced -- and then
    //      vanished with no message. A ref'd interval is what actually holds it.
    //
    // Ctrl-C (or SIGTERM) releases the hook and falls through to a NORMAL
    // teardown, rather than leaving orphaned containers behind.
    if (process.env.KEEP_STACK && stack) {
      this.timeout(0);
      printStackHandles(stack);
      // ~12.4 days; the point is only that it is a REF'D handle. See note (3).
      const keepAlive = setInterval(() => { /* hold the event loop */ }, 1 << 30);
      await new Promise<void>((resolve) => {
        const release = (sig: string) => {
          console.log(`\n[KEEP_STACK] ${sig} received -- tearing the stack down.`);
          clearInterval(keepAlive);
          resolve();
        };
        process.once('SIGINT', () => release('SIGINT'));
        process.once('SIGTERM', () => release('SIGTERM'));
      });
    }

    if (chatbase?.pool) await chatbase.pool.end();
    if (stack) await stopStack(stack);
    console.log('Test finished!');
  });

  parallel('Basic Functionality', function () {
    this.timeout(45000);

    it('Recieves bailout event and switches forms', async () => {
      const userId = uuid();
      const fieldsA = getFields('forms/v7R942.json');
      const fieldsB = getFields('forms/BhaV5G.json');
      const err: ErrorResponse = { error: { message: 'test error', code: 555 } };

      const testFlow: TestFlow = [
        [err, fieldsA[0], [makeSynthetic(userId, { type: 'bailout', value: { form: 'BhaV5G' } })]],
        [ok, fieldsB[0], []],
        [ok, fieldsB[1], []],
      ];

      await sendMessage(makeReferral(userId, 'v7R942'));
      await flowMaster(userId, testFlow);
    });

    it('Follows logic jumps based on external events: payment success', async () => {
      const userId = uuid();
      const fields = getFields('forms/SNomCIYT.json');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeTextResponse(userId, '+918888000000')]],
        [ok, fields[1], [makeQR(fields[1], userId, 0)]],
        [ok, fields[2], []],
        [ok, fields[5], []],
      ];

      await sendMessage(makeReferral(userId, 'SNomCIYT'));
      await flowMaster(userId, testFlow);
    });

    it('Follows logic jumps based on external events: payment failure', async () => {
      const userId = uuid();
      const vals = { 'hidden:e_payment_fake_error_message': 'you fake' };
      const form = fs.readFileSync('forms/gk3gt9ag.json', 'utf-8');
      const fields = fieldsFromForm(JSON.parse(interpolate(form, vals)));

      const testFlow: TestFlow = [
        [ok, fields[0], [makeTextResponse(userId, '+918888000000')]],
        [ok, fields[1], [makeQR(fields[1], userId, 0)]],
        [ok, fields[2], []],
        [ok, fields[3], []],
        [ok, fields[4], [makeEcho(get, userId)]],
        [ok, fields[0], []],
      ];

      await sendMessage(makeReferral(userId, 'gk3gt9ag'));
      await flowMaster(userId, testFlow);
    });

    it('Interpolates hidden fields into message text at runtime', async () => {
      // Unlike the 'payment failure' test above, this does NOT pre-substitute
      // the {{hidden:...}} placeholder into the form JSON before parsing. The
      // value is delivered the same way the absolute-timeout test proves it
      // flows: via referral extra segments (getMetadata's ref-splitting), so
      // replybot's real interpolateField/getFromMetadata engine renders the
      // message text at runtime. A missing hidden field renders as an empty
      // string (never an error) per replybot/HANDOFF_PROTOCOL.md.
      const userId = uuid();
      const fields = getFields('forms/hiddenInterp.json');

      const testFlow: TestFlow = [
        [ok, { ...fields[0], text: 'Hello Nandan, welcome!' }, []],
        [ok, { ...fields[1], text: 'Your code is:' }, []],
        [ok, fields[2], []],
      ];

      await sendMessage(makeReferral(userId, 'hiddenInterp.greeting_name.Nandan'));
      await flowMaster(userId, testFlow);
    });

    it('Resumes survey after handover, interpolating flattened e_handover_metadata_*', async () => {
      const userId = uuid();
      const ECHO = '976665718578167';   // previous owner (echo app) → e_handover_target_app_id
      const FLY = '111222333';          // new owner (return leg); any value — FACEBOOK_APP_ID unset so guard bypassed
      const fields = getFields('forms/handoffTest.json');

      await sendMessage(makeReferral(userId, 'handoffTest'));
      await flowMaster(userId, [
        [ok, fields[0], [makeTextResponse(userId, 'hi')]],   // answer q0 → bot sends handoff statement
        [ok, fields[1], []],                                 // handoff statement; flowMaster auto-echo arms the wait + fires HANDOFF
      ]);

      // wait until the handoff wait is armed before the external app returns control
      await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'WAIT_EXTERNAL_EVENT' ? s : null;
      }, 30000);

      // external app returns thread control with metadata (mirrors smoke-echo's { smoke_echo:'ok', echo_text:<text> })
      await sendMessage(makeHandover(userId, FLY, ECHO, { echo_text: 'hi', smoke_echo: 'ok' }));

      // survey resumes; field[2] rendered with flattened handover metadata
      await flowMaster(userId, [
        [ok, { ...fields[2], text: 'Echo said: hi (status ok)' }, []],
        [ok, fields[3], []],
      ]);
    });

    [0, 1].forEach(idx => {
      it(`Test chat flow with logic jump idx ${idx}`, async () => {
        const userId = uuid();
        const fields = getFields('forms/LDfNCy.json');
        const testFlow: TestFlow = [
          [ok, fields[0], [makePostback(fields[0], userId, 0)]],
          [ok, fields[1], [makePostback(fields[1], userId, idx)]],
          [ok, fields[3], []],
          [ok, fields[5], []],
        ];

        await sendMessage(makeReferral(userId, 'LDfNCy'));
        await flowMaster(userId, testFlow);
      });
    });

    it('Puts user into blocked state when given facebook error', async () => {
      const userId = uuid();
      const fields = getFields('forms/LDfNCy.json');
      const err: ErrorResponse = { error: { message: 'test error', code: 555 } };

      const testFlow: TestFlow = [
        [err, fields[0], []]
      ];

      await sendMessage(makeReferral(userId, 'LDfNCy'));
      await flowMaster(userId, testFlow);

      const state = await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state !== 'RESPONDING' ? s : null;
      });
      state.current_state.should.equal('BLOCKED');
      state.fb_error_code.should.equal('555');
    });

    it('Puts user into error state when given a bad form', async () => {
      const userId = uuid();
      await sendMessage(makeReferral(userId, 'DOESNTEXIST'));

      const state = await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state !== 'RESPONDING' ? s : null;
      });
      state.current_state.should.equal('ERROR');

      // The thin-error contract: states.error carries ONLY tag/code/message/ts.
      // The rich context -- formcentral's response body, the HTTP status, the
      // stack -- stays on the machine_report event in `messages` and is
      // deliberately not duplicated onto the hot states row. `messages` is the
      // durable log; states.error is a live-state projection of it.
      // See documentation/error-events.md and replybot/README.md.
      const error = state.state_json.error;
      error.tag.should.equal('FORM_NOT_FOUND');
      error.message.should.include('DOESNTEXIST');

      // ts is the onset of the error episode -- the triggering event's
      // timestamp -- which is what onset-aged error queries read.
      error.ts.should.be.a('number');

      // Nothing outside the whitelist may leak back onto the states row.
      Object.keys(error).forEach((k: string) => {
        ['tag', 'code', 'message', 'ts'].should.include(k);
      });
      error.should.not.have.property('status');
      error.should.not.have.property('stack');
    });

    it('Test chat flow with logic jump from previous question', async () => {
      const userId = uuid();
      const fields = getFields('forms/jISElk.json');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeQR(fields[0], userId, 1)]],
        [ok, fields[1], [makeQR(fields[1], userId, 5)]],
        [ok, fields[2], [makeTextResponse(userId, 'LOL')]],
        [ok, fields[4], []],
        [ok, fields[5], []],
      ];

      await sendMessage(makeReferral(userId, 'jISElk'));
      await flowMaster(userId, testFlow);
    });

    ['red', 'blue'].forEach((color, idx) => {
      it(`Test chat flow with choice-condition logic jump: ${color}`, async () => {
        const userId = uuid();
        const fields = getFields('forms/choiceJump.json');
        const target = color === 'red' ? fields[1] : fields[2];

        const testFlow: TestFlow = [
          [ok, fields[0], [makeQR(fields[0], userId, idx)]],
          [ok, target, []],
          [ok, fields[3], []],
          [ok, fields[4], []],
        ];

        await sendMessage(makeReferral(userId, 'choiceJump'));
        await flowMaster(userId, testFlow);
      });
    });

    it('Test chat flow with webview field (keepMoving, no user input required)', async () => {
      const userId = uuid();
      const fields = getFields('forms/webviewTest.json');

      const testFlow: TestFlow = [
        [ok, fields[0], []],
        [ok, fields[1], []],
        [ok, fields[2], []],
      ];

      await sendMessage(makeReferral(userId, 'webviewTest'));
      await flowMaster(userId, testFlow);
    });

    // RED (TDD, expected to fail against the current message-worker):
    // replybot correctly carries a field's `sendParams` through to
    // `command.message.metadata.sendParams` (locked at the replybot layer by
    // `replybot/lib/typewheels/transition.test.js`), but the Go worker's
    // `FacebookSendRequest` (message-worker/messenger_client.go) only has
    // `{Recipient, Message}` — there is no top-level `messaging_type`/`tag`
    // anywhere in the worker, so sendParams never reaches the outbound
    // Facebook Send API payload. Message tags are in active production use
    // (97 forms / 3,078 participants, last 3-6mo) — this is a real gap, not
    // a deprecated path. This test will go green once the worker forwards
    // `metadata.sendParams` onto the top level of the POST body it sends to
    // facebot. We use `receiveSent` (not `flowMaster`/`getFields`) because
    // both of those only ever look at `data.message`, stripping the very
    // top-level `messaging_type`/`tag` fields this test asserts on.
    it('Forwards message-tag sendParams to messaging_type/tag on the outbound Facebook payload [RED: worker drops sendParams]', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'tagTest'));
      const sent = await receiveSent(userId);

      sent.messaging_type.should.equal('MESSAGE_TAG');
      sent.tag.should.equal('CONFIRMED_EVENT_UPDATE');
    });

    // RED (TDD, expected to fail against the current message-worker):
    // utility_message templates are the go-forward re-contact mechanism
    // (Meta's "UTILITY" category, the only out-of-24hr-window send path FB
    // currently allows) and have never been exercised through V2.
    // `replybot/lib/generic-translator.js`'s `translateUtilityMessage` emits
    // a plain `question` message (template/language/params tucked into
    // `metadata`, with `metadata.type === 'utility_message'`), but the Go
    // worker's `translateMessengerQuestion` (message-worker/translator.go)
    // never inspects `metadata.type` the way `translateMessengerText` does
    // for webview/notify/notification_messages — it just renders Options as
    // plain quick_replies and never sets `messaging_type`. So today this
    // field is sent as an ordinary text-with-quick-replies message, not a
    // UTILITY template. This test will go green once the worker gains a
    // utility_message translator that emits `messaging_type: 'UTILITY'` and
    // a `message.template` with body/buttons components as below.
    it('Sends utility_message fields as a Facebook UTILITY template message [RED: worker has no utility_message translator]', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'utilityTest'));
      const sent = await receiveSent(userId);

      sent.messaging_type.should.equal('UTILITY');
      sent.message.template.name.should.equal('recontact_test');
      sent.message.template.language.code.should.equal('en_US');

      const components = sent.message.template.components;
      components[0].type.should.equal('body');
      components[0].parameters[0].should.eql({ type: 'text', text: '₦1,000' });

      // One choice on forms/utilityTest.json -> exactly one buttons component,
      // whose POSTBACK payload is the field's own ref (not the choice's ref) —
      // see scripts/test-utility-send.js's `candidate` variant, which repeats
      // the field ref once per button inside a single `buttons` component.
      const buttonsComponent = components.find((c: any) => c.type === 'buttons');
      buttonsComponent.parameters.should.eql([{ type: 'POSTBACK', payload: 'utilityField' }]);
    });

    it('Test chat flow logic jump from hidden seed_2 field', async () => {
      const fields = getFields('forms/nFgfNE.json');

      const makeId = (): string => {
        const uid = uuid();
        const suitable = farmhash.fingerprint32('nFgfNE' + uid) % 2 === 0;
        return suitable ? uid : makeId();
      };

      const userId = makeId();

      const testFlow: TestFlow = [
        [ok, fields[0], [makeQR(fields[0], userId, 1)]],
        [ok, fields[1], [makePostback(fields[1], userId, 0)]],
        [ok, fields[3], []],
      ];

      await sendMessage(makeReferral(userId, 'nFgfNE'));
      await flowMaster(userId, testFlow);
    });

    it('Test chat flow with validation failures', async () => {
      const userId = uuid();
      const fields = getFields('forms/ciX4qo.json');

      const repeatPhone = makeRepeat(fields[0], 'Sorry, please enter a valid phone number.');
      const repeatEmail = makeRepeat(fields[1], 'Sorry, please enter a valid email address.');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeTextResponse(userId, '23345')]],
        [ok, repeatPhone, []],
        [ok, makeRepeated(fields[0]), [makeTextResponse(userId, '+918888000000')]],
        [ok, fields[1], [makeTextResponse(userId, 'foo')]],
        [ok, repeatEmail, []],
        [ok, makeRepeated(fields[1]), [makeTextResponse(userId, 'foo@gmail.com')]],
        [ok, fields[2], []]
      ];

      await sendMessage(makeReferral(userId, 'ciX4qo'));
      await flowMaster(userId, testFlow);
    });

    it('Test chat flow with custom validation error messages', async () => {
      // This test only needs to prove that a custom repeat-message *text* is
      // substituted on validation failure; the full two-field round trip is
      // redundant with the 'validation failures' (ciX4qo) test above.
      const userId = uuid();
      const fields = getFields('forms/KAvzEUWn.json');

      const repeatNumber = makeRepeat(fields[0], 'foo number bar');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeTextResponse(userId, 'haha not number')]],
        [ok, repeatNumber, []],
        [ok, makeRepeated(fields[0]), [makeTextResponse(userId, '590')]],
        [ok, fields[1], []],
      ];

      await sendMessage(makeReferral(userId, 'KAvzEUWn'));
      await flowMaster(userId, testFlow);
    });

    it('Test chat flow with stitched forms: stitches and maintains seed', async () => {
      const makeId = (): string => {
        const uid = uuid();
        const suitable = farmhash.fingerprint32('Llu24B' + uid) % 5 === 0;
        return suitable ? uid : makeId();
      };

      const userId = makeId();
      const fieldsA = getFields('forms/Llu24B.json');
      const fieldsB = getFields('forms/tKG55U.json');

      const testFlow: TestFlow = [
        [ok, fieldsA[0], [makeTextResponse(userId, 'LOL')]],
        [ok, fieldsA[1], []],
        [ok, fieldsB[0], [makePostback(fieldsB[0], userId, 0)]],
        [ok, fieldsB[2], []],
      ];

      await sendMessage(makeReferral(userId, 'Llu24B'));
      await flowMaster(userId, testFlow);

      const res = await waitFor(async () => {
        const r = await getResponses(chatbase, userId);
        return r.length >= 2 ? r : null;
      }, 30000);
      res.length.should.equal(2);
      res.map(r => r['response']).should.include('LOL');
      res.map(r => r['response']).should.include('Yes');
      res.map(r => r['parent_shortcode']).should.eql(['Llu24B', 'Llu24B']);
    });

    it('Test chat flow with stitched forms, does not allow first form to be retaken', async () => {
      const makeId = (): string => {
        const uid = uuid();
        const suitable = farmhash.fingerprint32('Llu24B' + uid) % 5 === 0;
        return suitable ? uid : makeId();
      };

      const userId = makeId();
      const fieldsA = getFields('forms/Llu24B.json');
      const fieldsB = getFields('forms/tKG55U.json');

      // Re-referral to the already-taken first form MID-FLOW (while awaiting the
      // answer to form B's first question) must not reopen it; the bot repeats
      // the retake-block message. NOTE: this only holds mid-flow — a re-referral
      // after the survey has completed does not emit this message.
      const testFlow: TestFlow = [
        [ok, fieldsA[0], [makeTextResponse(userId, 'LOL')]],
        [ok, fieldsA[1], []],
        [ok, fieldsB[0], [makeReferral(userId, 'Llu24B')]],
        [ok, makeRepeat(fieldsB[0], "Sorry, that answer is not valid. Please try to answer the question again."), []],
      ];

      await sendMessage(makeReferral(userId, 'Llu24B'));
      await flowMaster(userId, testFlow);
    });

    it('Test chat flow - does not allow retaking of forms even after switching', async () => {
      const userId = uuid();
      const fieldsA = getFields('forms/LDfNCy.json');
      const fieldsB = getFields('forms/tKG55U.json');

      const testFlow: TestFlow = [
        [ok, fieldsA[0], [makePostback(fieldsA[0], userId, 0)]],
        [ok, fieldsA[1], [makeReferral(userId, 'tKG55U')]],
        [ok, fieldsB[0], [makeReferral(userId, 'LDfNCy')]],
        [ok, makeRepeat(fieldsB[0], "Sorry, that answer is not valid. Please try to answer the question again."), []],
      ];

      await sendMessage(makeReferral(userId, 'LDfNCy'));
      await flowMaster(userId, testFlow);
    });

    it('Test chat flow on forms with translated responses', async () => {
      const userId = uuid();
      const [source, dest] = ['hc2slBXH', 'mzs7qmvZ'];

      const query = `update surveys set translation_conf = jsonb_set(translation_conf, ARRAY['destination'], to_json((select id from surveys where shortcode = $1 limit 1)::STRING)) where shortcode = $2;`;

      await chatbase.pool.query(query, [dest, source]);

      const fields = getFields('forms/hc2slBXH.json');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeQR(fields[0], userId, 0)]],
        [ok, fields[1], [makeTextResponse(userId, 'LOL')]],
        [ok, fields[2], []],
      ];

      await sendMessage(makeReferral(userId, 'hc2slBXH'));
      await flowMaster(userId, testFlow);

      const res = await waitFor(async () => {
        const r = await getResponses(chatbase, userId);
        return r.length >= 2 ? r : null;
      }, 30000);
      res.length.should.equal(2);
      res.map(r => r['response']).should.include('LOL');
      res.map(r => r['response']).should.include('Good');
      res.map(r => r['translated_response']).should.include('LOL');
      res.map(r => r['translated_response']).should.include('Bien');
    });

    it('Test chat flow with multiple links and keepMoving tag', async () => {
      const userId = uuid();
      const fields = getFields('forms/B6cIAn.json');

      const testFlow: TestFlow = [
        [ok, fields[0], []],
        [ok, fields[1], []],
        [ok, fields[2], []]
      ];

      await sendMessage(makeReferral(userId, 'B6cIAn'));
      await flowMaster(userId, testFlow);
    });

    it('Multi-part attachment question sends both the image and the multiple-choice', async () => {
      const userId = uuid();
      const fields = getFields('forms/multi-part-attachment.json');

      const testFlow: TestFlow = [
        [ok, fields[0], []],
        [ok, fields[1], [makeQR(fields[1], userId, 0)]],
        [ok, fields[2], []]
      ];

      await sendMessage(makeReferral(userId, 'multi-part-attachment'));
      await flowMaster(userId, testFlow);
    });

    ///////////////////////////////////////////////
    // MEDIA RESOLUTION (planning/media-abstraction.md §8.3, §10 section 4)
    //
    // These assert the SHAPE of the attachment payload that reached facebot —
    // which key is present and, just as importantly, which is absent — because
    // `attachment_id` and `url` are both `omitempty` on
    // types.AttachmentPayload. Asserting only "a message arrived" would pass
    // with the resolver disabled entirely and would therefore prove nothing.
    //
    // They live in `Basic Functionality` because they are ordinary Messenger
    // send-path tests: each uses its own uuid user, reads only seeded rows and
    // never triggers dean, so it satisfies the one constraint mocha.parallel
    // imposes here. The serial blocks exist for dean/QOUT ordering
    // (documentation/testing.md, "Cross-cutting harness gotchas"), which none
    // of this touches.
    //
    // Each media form ends in an unanswered multiple_choice, which is where the
    // conversation stops. Every test below therefore drains BOTH messages the
    // form produces (see receiveAndEcho): leaving the trailing question un-acked
    // costs facebot's 10s send timeout on the stack's single worker goroutine
    // and cascades into unrelated failures across this whole parallel block.

    // Rule 1 (§8.3): a legacy `media_attachment_id` is passed through
    // byte-for-byte and never resolved. §11.1's production audit found this
    // path carries ~100% of live media traffic, so this is the regression that
    // matters most. `is_reusable` and `url` belong only to the URL form; their
    // presence would mean the legacy branch had been rerouted.
    it('Legacy Messenger attachment_id is sent untouched, with no url or is_reusable', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'mediaLegacyId'));
      const sent = await receiveAndEcho(userId);

      sent.message.attachment.type.should.equal('image');
      const payload = sent.message.attachment.payload;
      payload.should.have.property('attachment_id', LEGACY_ATTACHMENT_ID);
      payload.should.not.have.property('url');
      payload.should.not.have.property('is_reusable');

      await receiveAndEcho(userId); // drain the terminal question
    });

    // Rule 2, hit: the asset URL parses, the handle row exists for THIS page id,
    // so the send carries the seeded platform_media_id rather than the URL.
    it('Asset URL with a live Messenger handle sends by attachment_id, not by url', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'mediaAssetHandle'));
      const sent = await receiveAndEcho(userId);

      const payload = sent.message.attachment.payload;
      payload.should.have.property('attachment_id', MESSENGER_PLATFORM_MEDIA_ID);
      payload.should.not.have.property('url');
      payload.should.not.have.property('is_reusable');

      await receiveAndEcho(userId); // drain the terminal question
    });

    // Rule 2, miss: an asset of ours with no handle row on any account. The
    // handle layer is an optimisation, never a requirement — a miss degrades to
    // a URL send rather than failing the message (§13).
    it('Asset URL with no handle degrades to a url send', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'mediaAssetNoHandle'));
      const sent = await receiveAndEcho(userId);

      const payload = sent.message.attachment.payload;
      payload.should.have.property('url', MEDIA_URL_NO_HANDLE);
      payload.should.have.property('is_reusable', true);
      payload.should.not.have.property('attachment_id');

      await receiveAndEcho(userId); // drain the terminal question
    });

    // A third-party URL is deliberately out of scope (§2, "Third-party URLs are
    // out of scope"): it fails ParseAssetID, so no lookup happens at all and it
    // is sent exactly as it is today. This is the no-regression pin for authors
    // who paste imgur links.
    it('Third-party URL is always sent by url, never resolved', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'mediaThirdParty'));
      const sent = await receiveAndEcho(userId);

      const payload = sent.message.attachment.payload;
      payload.should.have.property('url', THIRD_PARTY_MEDIA_URL);
      payload.should.have.property('is_reusable', true);
      payload.should.not.have.property('attachment_id');

      await receiveAndEcho(userId); // drain the terminal question
    });

    // HANDLE REUSE — the single most important case here (§10 section 4).
    // The worker resolves per command, so a handle that worked once must work
    // every time. Without this, every send in the suite could be a silent URL
    // fallback and everything would still pass green. The echo between the two
    // sends is built from the metadata facebot actually received, so it does not
    // depend on the JS translator agreeing with the Go one.
    it('Sending the same asset twice in one flow sends by attachment_id both times', async () => {
      const userId = uuid();

      await sendMessage(makeReferral(userId, 'mediaHandleReuse'));

      const first = await receiveAndEcho(userId);
      first.message.attachment.payload.should.have.property('attachment_id', MESSENGER_PLATFORM_MEDIA_ID);
      first.message.attachment.payload.should.not.have.property('url');

      const second = await receiveAndEcho(userId);
      second.message.attachment.payload.should.have.property('attachment_id', MESSENGER_PLATFORM_MEDIA_ID);
      second.message.attachment.payload.should.not.have.property('url');

      // Distinct fields, so this really is a second resolution and not the same
      // message observed twice.
      JSON.parse(second.message.metadata).ref
        .should.not.equal(JSON.parse(first.message.metadata).ref);

      await receiveAndEcho(userId); // drain the terminal question
    });

    it('Waits for external event and continues after event', async () => {
      const userId = uuid();
      const fields = getFields('forms/Ep5wnS.json');

      const testFlow: TestFlow = [
        [ok, fields[0], [makePostback(fields[0], userId, 0)]],
        [ok, fields[1], [makeSynthetic(userId, { type: 'external', value: { type: 'moviehouse:play', id: 164118668 } })]],
        [ok, fields[2], [makePostback(fields[2], userId, 0)]],
        [ok, fields[3], []]
      ];

      await sendMessage(makeReferral(userId, 'Ep5wnS'));
      await flowMaster(userId, testFlow);
    });

    it('Works with multiple or clauses - india endline seed_16 bug', async () => {
      const fields = getFields('forms/UGqDwc.json');

      const makeId = (): string => {
        const uid = uuid();
        const suitable = farmhash.fingerprint32('UGqDwc' + uid) % 16 === 3;
        return suitable ? uid : makeId();
      };

      const userId = makeId();

      const testFlow: TestFlow = [
        [ok, fields[0], [makeQR(fields[0], userId, 0)]],
        [ok, fields[1], []],
        [ok, fields[2], []],
        [ok, fields[3], []],
        [ok, fields[4], []],
        [ok, fields[5], []],
        [ok, fields[6], []],
        [ok, fields[22], []],
        [ok, fields[23], []],
        [ok, fields[24], []]
      ];

      await sendMessage(makeReferral(userId, 'UGqDwc'));
      await flowMaster(userId, testFlow);
    });
  });

  describe('Timeouts', function () {
    this.timeout(60000);

    it('Sends timeout message response when interrupted in a timeout, then waits', async function() {
      this.timeout(60000);
      const userId = uuid();
      const fields = getFields('forms/vHXzrh.json');

      await sendMessage(makeReferral(userId, 'vHXzrh'));
      await flowMaster(userId, [
        [ok, fields[0], [makeTextResponse(userId, 'LOL')]],
        [ok, { text: 'Please wait!', metadata: '{"repeat":true,"ref":"bd2b2376-d722-4b51-8e1e-c2000ce6ec55"}' }, []],
        [ok, makeRepeated(fields[0]), []],
      ]);
      await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'WAIT_EXTERNAL_EVENT' ? s : null;
      }, 30000);
      await snooze(2000);
      await triggerDean(stack.network, stack.deanImage, stack.deanEnv, 'timeouts');
      await snooze(5000);
      await flowMaster(userId, [
        [ok, fields[1], [makeTextResponse(userId, 'LOL')]],
        [ok, fields[2], []],
      ]);
    });

    it('Sends message after timeout absolute timeout', async function() {
      this.timeout(60000);

      const userId = uuid();
      const timeoutDate = (new Date(Math.floor(Date.now() / 1000 - 5) * 1000)).toISOString();

      const vals = { 'hidden:timeout_date': timeoutDate };
      const form = fs.readFileSync('forms/j1sp7ffL.json', 'utf-8');
      const fields = fieldsFromForm(JSON.parse(interpolate(form, vals)));

      await sendMessage(makeReferral(userId, `j1sp7ffL.timeout_date.${timeoutDate}`));
      // Receive first message, respond with nothing (enters waiting/timeout state)
      await flowMaster(userId, [
        [ok, fields[0], []],
      ]);
      await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'WAIT_EXTERNAL_EVENT' ? s : null;
      }, 30000);
      // Dean fires the timeout
      await triggerDean(stack.network, stack.deanImage, stack.deanEnv, 'timeouts');
      await snooze(5000);
      // Bot sends the timeout-triggered message
      await flowMaster(userId, [
        [ok, fields[1], [makeTextResponse(userId, 'loved it')]],
        [ok, fields[2], []],
      ]);
    });

    it('Sends messages with notify token after timeout', async function() {
      this.timeout(60000);

      const userId = uuid();
      const fields = getFields('forms/dbFwhd.json');

      await sendMessage(makeReferral(userId, 'dbFwhd'));
      await flowMaster(userId, [
        [ok, fields[0], [makeNotify(userId, '{ "ref": "908088b3-5e9e-4b53-b746-799ac51bc758"}')]],
      ]);
      await flowMaster(userId, [
        [ok, fields[1], []],
        [ok, fields[2], [makePostback(fields[2], userId, 1)]],
        [ok, fields[3], []],
      ]);
      await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'WAIT_EXTERNAL_EVENT' ? s : null;
      }, 30000);
      await snooze(2000);
      await triggerDean(stack.network, stack.deanImage, stack.deanEnv, 'timeouts');
      await snooze(5000);
      await flowMaster(userId, [
        [ok, fields[4], [makeQR(fields[4], userId, 1)], 'FOOBAR'],
        [ok, fields[5], []],
      ]);
    });

    it('Sends follow ups when the user does not respond', async function() {
      this.timeout(60000);

      const userId = uuid();
      const fields = getFields('forms/ulrtpfSQ.json');

      const followUp = makeRepeat(fields[1], 'this is a follow up');

      // Dean only nudges someone who has answered something -- a bare ad tap
      // is never followed up -- so answer the first question and stall on the
      // second.
      await sendMessage(makeReferral(userId, 'ulrtpfSQ'));
      await flowMaster(userId, [
        [ok, fields[0], [makeQR(fields[0], userId, 0)]],
        [ok, fields[1], []],
      ]);
      // Dean's followups query only matches current_state = 'QOUT' on the
      // stalled question; waiting for just any QOUT row races the scribble
      // upsert of the answer and dean finds 0 users.
      const stalledRef = JSON.parse(fields[1].metadata || '{}').ref;
      await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'QOUT' && s.state_json?.question === stalledRef ? s : null;
      }, 30000);
      await triggerDean(stack.network, stack.deanImage, stack.deanEnv, 'followups');
      await snooze(5000);
      // Bot sends the followup message and continues
      await flowMaster(userId, [
        [ok, followUp, []],
        [ok, makeRepeated(fields[1]), [makeTextResponse(userId, 'because')]],
        [ok, fields[2], []],
      ]);
    });

    it('Retries sending the message when it fails with a proper code', async function() {
      this.timeout(60000);

      const userId = uuid();
      const fields = getFields('forms/LDfNCy.json');
      const errRetry: ErrorResponse = { error: { message: 'test error', code: -1 } };

      // Delivery error with retryable code blocks the user
      await sendMessage(makeReferral(userId, 'LDfNCy'));
      await flowMaster(userId, [
        [errRetry, fields[0], []],
      ]);
      // Give Kafka time to propagate BLOCKED state
      await snooze(3000);
      const state = await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state !== 'RESPONDING' ? s : null;
      }, 30000);
      state.current_state.should.equal('BLOCKED');
      state.fb_error_code.should.equal('-1');
    });
  });

  describe('Phone normalization via e164 transform', function () {
    this.timeout(60000);

    it('Normalizes messy phone input and sends clean E.164 to payment provider', async () => {
      const userId = uuid();
      const fields = getFields('forms/phoneE164.json');

      const testFlow: TestFlow = [
        [ok, fields[0], [makeTextResponse(userId, '+918888000000 use this')]],
        [ok, fields[1], []],
        [ok, fields[2], []],
      ];

      await sendMessage(makeReferral(userId, 'phoneE164'));
      await flowMaster(userId, testFlow);

      const state = await waitFor(async () => {
        const s = await getState(chatbase, userId);
        return s?.current_state === 'END' ? s : null;
      }, 30000);

      state.state_json.md.e_payment_fake_phone.should.equal('+918888000000');
      state.state_json.md.e_payment_fake_success.should.equal(true);
    });
  });

  // End-to-end WhatsApp coverage: inbound events enter via Hermes' /whatsapp
  // handler (source:'whatsapp'), the replybot normalizes them to UniversalEvents
  // and drives the SAME platform-agnostic state machine, and outbound messages
  // go out through the real message-worker WhatsApp client to the facebot mock's
  // /{phone_number_id}/messages endpoint. Because WhatsApp has no native message
  // echo, the worker emits the bot_echo that advances the conversation.
  parallel('WhatsApp E2E', function () {
    this.timeout(60000);

    it('Processes a WhatsApp text answer and advances the survey', async () => {
      const userId = 'wa_' + uuid();
      const fields = getFields('forms/KAvzEUWn.json');

      await sendMessage(makeWhatsAppReferral(userId, 'KAvzEUWn'));
      await flowMasterWhatsApp(userId, [
        [ok, fields[0], [makeWhatsAppText(userId, '590')]],
        [ok, fields[1], []],
      ]);
    });

    it('Starts survey via bare-text form ref (wa.me link entry point)', async () => {
      const userId = 'wa_' + uuid();
      const fields = getFields('forms/KAvzEUWn.json');

      await sendMessage(makeWhatsAppTextStart(userId, 'KAvzEUWn'));
      await flowMasterWhatsApp(userId, [
        [ok, fields[0], [makeWhatsAppText(userId, '590')]],
        [ok, fields[1], []],
      ]);
    });

    // webview arrives from replybot as a platform-agnostic `text` message with
    // the destination tucked in metadata.url, so a translator that dispatches
    // only on MessageContent.Type sends the prose and silently drops the link —
    // which is exactly what WhatsApp did until translateWhatsAppWebview existed
    // (the survey then waits forever on a moviehouse event the user can never
    // trigger). Assert the cta_url envelope itself, not just the body text:
    // flowMasterWhatsApp compares interactive.body.text and would pass on a
    // plain-text send that carries no button at all.
    it('Sends a webview field as a cta_url button carrying the url', async () => {
      const userId = 'wa_' + uuid();

      await sendMessage(makeWhatsAppReferral(userId, 'webviewTest'));

      await receiveSent(userId);            // introStatement
      await snooze(1000);                   // let the worker echo advance state
      const sent = await receiveSent(userId); // webviewField

      sent.type.should.equal('interactive');
      sent.interactive.type.should.equal('cta_url');
      sent.interactive.body.text.should.equal('Check out our website!');
      sent.interactive.action.name.should.equal('cta_url');
      sent.interactive.action.parameters.display_text.should.equal('Open Website');
      sent.interactive.action.parameters.url.should.equal('https://example.com/survey-extra');

      // CONSUME EVERY MESSAGE THE FORM PRODUCES. `keepMoving: true` makes the
      // webview field auto-advance, so webviewTest.json emits a THIRD send -- the
      // thankyou screen -- and this test used to walk away from it. The Messenger
      // twin ('Test chat flow with webview field') consumes all three; only the
      // WhatsApp one stopped at two.
      //
      // MEASURED COST of leaving it: the message-worker log showed a 12.1s stall
      // with SIX WhatsApp commands queued behind the un-acked send, because the
      // stack pins NUM_WORKERS=1 and facebot's send timeout is 10s. That did not
      // fail anything (~14s against a 45s timeout), but it starves every other test
      // in this `parallel` block for the duration and makes every timing
      // measurement in it noisier -- exactly the failure mode the README warns
      // about, where the symptom appears as unrelated timeouts elsewhere.
      const thankyou = await receiveSent(userId);
      thankyou.type.should.equal('text');
      thankyou.text.body.should.equal('Done! Your information was sent perfectly.');
    });

    // MEDIA RESOLUTION on WhatsApp (§10 section 4, case 5). types.WhatsAppMedia
    // has `omitempty` on BOTH `link` and `id`, so exactly one must be present
    // and the other absent — a payload carrying both, or neither, is something
    // the Cloud API would reject and that an "a message arrived" assertion would
    // miss entirely. These live in the WhatsApp block for the same reason every
    // other WhatsApp send-shape test does: the outbound envelope is a different
    // shape, and the flow is advanced by the worker's own bot_echo rather than
    // by an echo the test sends.
    it('WhatsApp asset URL with a live handle sends {id} and no {link}', async () => {
      const userId = 'wa_' + uuid();

      await sendMessage(makeWhatsAppReferral(userId, 'mediaAssetHandleWa'));
      const sent = await receiveSent(userId);

      sent.type.should.equal('image');
      sent.image.should.have.property('id', WHATSAPP_PLATFORM_MEDIA_ID);
      sent.image.should.not.have.property('link');

      // Drain the terminal question. On WhatsApp the worker emits the bot_echo
      // itself, so the next message arrives whether or not this test wants it;
      // leaving it un-acked burns facebot's 10s timeout on the single worker.
      await snooze(1000);
      await receiveSent(userId);
    });

    it('WhatsApp asset URL with no handle sends {link} and no {id}', async () => {
      const userId = 'wa_' + uuid();

      await sendMessage(makeWhatsAppReferral(userId, 'mediaAssetNoHandle'));
      const sent = await receiveSent(userId);

      sent.type.should.equal('image');
      sent.image.should.have.property('link', MEDIA_URL_NO_HANDLE);
      sent.image.should.not.have.property('id');

      await snooze(1000);
      await receiveSent(userId); // drain the terminal question
    });

    ['red', 'blue'].forEach((color, idx) => {
      it(`Follows a WhatsApp interactive choice logic jump: ${color}`, async () => {
        const userId = 'wa_' + uuid();
        const fields = getFields('forms/choiceJump.json');
        const target = color === 'red' ? fields[1] : fields[2];

        await sendMessage(makeWhatsAppReferral(userId, 'choiceJump'));
        await flowMasterWhatsApp(userId, [
          [ok, fields[0], [makeWhatsAppReply(fields[0], userId, idx)]],
          [ok, target, []],
          [ok, fields[3], []],
          [ok, fields[4], []],
        ]);
      });
    });
  });

  // =========================================================================
  // TURN.IO PROVIDER (planning/turn-integration.md §2.5)
  //
  // A Turn-connected number is still platform 'whatsapp'; only its credentials
  // row says provider 'turn'. Inbound arrives at hermes POST /turn/{account_id}/{token}
  // in the on-premise shape (token derived from PROVIDER_WEBHOOK_TOKEN_KEY); outbound leaves the
  // worker as POST /v1/messages with the account's Bearer token. Everything in
  // between is the ordinary WhatsApp pipeline.
  //
  // SERIAL: the fault-injection test arms a fault on the shared WA_TURN token.
  // Faults are narrowed to one recipient, but serial keeps a failure in one test
  // from surfacing as a timeout in another.
  // =========================================================================
  describe('Turn WhatsApp provider', function () {
    this.timeout(120000);

    const TURN_TOKEN = ACCOUNT_TOKENS[WA_TURN];
    const turnFields = getFields('forms/turnSurvey.json');

    // wa_ids are phone numbers; keep the test ids digit-only like real ones.
    const waId = (): string => '1555' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');

    // Pop the next send for this conversation, assert it went out through Turn
    // with the Turn token and carries `expected`'s text, ack it, then deliver
    // the participant's answers. The pause is the same one flowMasterWhatsApp
    // takes: the worker's bot_echo has to advance the state before an answer.
    async function turnStep(conv: Conversation, expected: Field, answers: TurnWebhook[] = []): Promise<any> {
      const env = await receiveSentEnvelope(conv);
      env.provider.should.equal('turn', `send for ${conv.userId} went through ${env.provider}, not Turn`);
      env.authToken.should.equal(TURN_TOKEN);
      env.accountId.should.equal(WA_TURN);
      env.data.to.should.equal(conv.userId);
      waSentText(env.data).should.equal(expected.text);
      await snooze(1000);
      for (const a of answers) await sendMessage(a);
      return env.data;
    }

    // Nothing was queued for this participant on any account. A successful pop
    // here is itself the failure, so its callback is left to time out.
    async function assertNothingSent(userId: string): Promise<void> {
      const res = await r2.get(`${stack.facebotUrl}/sent/${encodeURIComponent(userId)}`).json;
      res.should.have.property('missing', true);
    }

    it('Turn-1: a CTWA referral starts the survey and the first question goes out via /v1/messages', async () => {
      const conv = onWaTurn(waId());

      await sendMessage(asTurn(makeWhatsAppReferral(conv.userId, 'turnSurvey')));
      const sent = await turnStep(conv, turnFields[0]);

      sent.type.should.equal('text');
      sent.text.body.should.equal('What is your name?');

      const state = await waitForState(conv.userId, WA_TURN, (s) => s.current_state === 'QOUT');
      state.state_json.forms.slice(-1)[0].should.equal('turnSurvey');
    });

    it('Turn-2: a full survey with text, button and list answers reaches END with responses stored', async () => {
      const conv = onWaTurn(waId());
      const u = conv.userId;

      await sendMessage(asTurn(makeWhatsAppReferral(u, 'turnSurvey')));
      await turnStep(conv, turnFields[0], [asTurn(makeWhatsAppText(u, 'Ada'))]);

      const buttons = await turnStep(conv, turnFields[1], [asTurn(makeWhatsAppReply(turnFields[1], u, 1))]);
      buttons.interactive.type.should.equal('button');

      const list = await turnStep(conv, turnFields[2], [asTurn(makeWhatsAppListReply(turnFields[2], u, 2))]);
      list.interactive.type.should.equal('list');

      await turnStep(conv, turnFields[3]);

      await waitForState(u, WA_TURN, (s) => s.current_state === 'END');

      const responses = await waitFor(async () => {
        const r = await getResponses(chatbase, u, WA_TURN);
        return r.length >= 3 ? r : null;
      }, 30000);
      const byRef: Record<string, string> = {};
      for (const r of responses) byRef[r.question_ref] = r.response;
      byRef.should.include({ turn_name: 'Ada', turn_pill: 'blue pill', turn_season: 'Autumn' });
    });

    it('Turn-3: a missing token is 401, a wrong one 403, and neither creates state', async () => {
      const userId = waId();
      const body = asTurn(makeWhatsAppReferral(userId, 'turnSurvey')).body;

      (await postTurnWebhook(WA_TURN, body, { token: null })).status.should.equal(401);
      (await postTurnWebhook(WA_TURN, body, { token: webhookToken(WA_TURN, 'not-our-key') }))
        .status.should.equal(403);
      // A valid token for another account does not open this one.
      (await postTurnWebhook(WA_TURN, body, { token: webhookToken(WA_A) })).status.should.equal(403);
      (await postTurnWebhook(WA_TURN, body, { token: webhookToken(WA_A), tokenAt: 'header' }))
        .status.should.equal(403);

      // Authenticated but not the `whatsapp` subscription: accepted and dropped.
      (await postTurnWebhook(WA_TURN, body, { subscription: 'turn' })).status.should.equal(200);

      await snooze(5000);
      (await getAllStates(chatbase, userId)).length.should.equal(0);
      await assertNothingSent(userId);
    });

    it('Turn-4: a failed status with errors[] blocks the participant, as on Meta', async () => {
      const conv = onWaTurn(waId());

      await sendMessage(asTurn(makeWhatsAppReferral(conv.userId, 'turnSurvey')));
      await turnStep(conv, turnFields[0]);
      await waitForState(conv.userId, WA_TURN, (s) => s.current_state === 'QOUT');

      // A delivery receipt is only a watermark.
      await sendMessage(asTurn(makeWhatsAppStatus(conv.userId, 'delivered')));
      await snooze(2000);
      (await getState(chatbase, conv.userId, WA_TURN))!.current_state.should.equal('QOUT');

      await sendMessage(asTurn(makeWhatsAppStatus(conv.userId, 'failed', {
        errors: [{ code: 131026, title: 'Message undeliverable', details: 'Receiver is incapable of receiving this message' }],
      })));

      const state = await waitForState(conv.userId, WA_TURN, (s) => s.current_state === 'BLOCKED');
      state.fb_error_code.should.equal('131026');
    });

    it('Turn-5: a 429 from Turn is retried and the message is delivered', async () => {
      const conv = onWaTurn(waId());

      await r2.post(`${stack.facebotUrl}/faults`, {
        json: { provider: 'turn', credential: TURN_TOKEN, to: conv.userId, kind: 'rate_limit', count: 1, retryAfter: 1 },
      }).response;

      await sendMessage(asTurn(makeWhatsAppReferral(conv.userId, 'turnSurvey')));
      await turnStep(conv, turnFields[0]);

      const faults = await r2.get(`${stack.facebotUrl}/faults`).json;
      faults.served.filter((f: any) => f.to === conv.userId && f.status === 429).length.should.equal(1);
      faults.pending.filter((f: any) => f.to === conv.userId).length.should.equal(0);

      const state = await waitForState(conv.userId, WA_TURN, (s) => s.current_state !== 'RESPONDING');
      state.current_state.should.equal('QOUT');
    });

    it('Turn-6: the same participant on a Turn number and a Meta number keeps separate conversations', async () => {
      const userId = waId();
      const convTurn = onWaTurn(userId);
      const convMeta = onWaA(userId);
      const metaFields = getFields('forms/KAvzEUWn.json');

      await sendMessage(asTurn(makeWhatsAppReferral(userId, 'turnSurvey')));
      await turnStep(convTurn, turnFields[0]);

      await sendMessage(makeWhatsAppReferral(userId, 'KAvzEUWn', Date.now(), WA_A));
      const metaFirst = await receiveSentEnvelope(convMeta);
      metaFirst.provider.should.equal('meta');
      metaFirst.accountId.should.equal(WA_A);
      waSentText(metaFirst.data).should.equal(metaFields[0].text);
      await snooze(1000);

      await sendMessage(asTurn(makeWhatsAppText(userId, 'Grace')));
      await turnStep(convTurn, turnFields[1]);

      await sendMessage(makeWhatsAppText(userId, '590', Date.now(), WA_A));
      const metaSecond = await receiveSentEnvelope(convMeta);
      metaSecond.provider.should.equal('meta');
      metaSecond.accountId.should.equal(WA_A);
      waSentText(metaSecond.data).should.equal(metaFields[1].text);

      const states = await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);
      const turnRow = states.find((s: any) => s.pageid === WA_TURN);
      const metaRow = states.find((s: any) => s.pageid === WA_A);
      (turnRow !== undefined && metaRow !== undefined).should.equal(true);
      turnRow!.state_json.forms.slice(-1)[0].should.equal('turnSurvey');
      metaRow!.state_json.forms.slice(-1)[0].should.equal('KAvzEUWn');
      JSON.stringify(turnRow!.state_json.qa).should.not.include('590');
      JSON.stringify(metaRow!.state_json.qa).should.not.include('Grace');
    });

    // Turn sends media by handle only (MEDIA_PROVIDERS turn.modes = ["handle"]),
    // and only a handle Turn issued. With none, the send is a plain error: the
    // conversation goes to ERROR (STATE_ACTIONS), the reconciler uploads the
    // asset through Turn's /v1/media, and dean's errored sweep retries. Each
    // test needs exactly one retry: the first has no next_retry and runs at
    // once, a second would wait for the backoff.
    async function turnUploadOf(bytes: Buffer): Promise<any> {
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      const uploads = await r2.get(`${stack.facebotUrl}/uploads`).json;
      return uploads.find((u: any) => u.provider === 'turn' && u.sha256 === sha);
    }

    async function handleOn(assetId: string, accountId: string): Promise<any> {
      const { rows } = await chatbase.pool.query(
        'SELECT provider, platform_media_id, expires_at FROM media_handle WHERE asset_id = $1 AND account_id = $2',
        [assetId, accountId],
      );
      return rows[0];
    }

    // The image fields wait for a reply (no keepMoving), so the image is the
    // conversation's last send and its ERROR stands until dean retries it. With
    // keepMoving the next message's echo would move the state on first.
    async function drainSent(conv: Conversation): Promise<any[]> {
      const sent: any[] = [];
      for (;;) {
        const res = await r2.get(`${stack.facebotUrl}/sent/${conv.accountId}/${encodeURIComponent(conv.userId)}`).json;
        if (res.missing) return sent;
        await r2.post(`${stack.facebotUrl}/respond/${res.token}`, { json: { res: 'success' } }).response;
        sent.push(res.data);
      }
    }

    async function expectMediaError(conv: Conversation): Promise<void> {
      const state = await waitForState(conv.userId, WA_TURN, (s) => s.current_state !== 'RESPONDING' && s.current_state !== 'START');
      state.current_state.should.equal('ERROR');
      state.state_json.error.tag.should.equal('STATE_ACTIONS');
      await snooze(2000);
      (await drainSent(conv)).filter((d: any) => d.type === 'image').should.have.length(0);
    }

    // Dean's retry replays the failed image; whatever else the replay sends is
    // drained.
    async function retryAndReceiveImage(conv: Conversation): Promise<any> {
      await triggerDean(stack.network, stack.deanImage, stack.deanEnv, 'errored');
      for (let i = 0; i < 3; i++) {
        const env = await receiveSentEnvelope(conv).catch(async (e: Error) => {
          const s = await getState(chatbase, conv.userId, WA_TURN);
          throw new Error(`${e.message}\nstate after retry: ${JSON.stringify({ current_state: s && s.current_state, json: s && s.state_json })}`);
        });
        env.provider.should.equal('turn');
        env.accountId.should.equal(WA_TURN);
        if (env.data.type === 'image') {
          await snooze(2000);
          await drainSent(conv);
          return env.data.image;
        }
      }
      throw new Error(`no image sent for ${conv.userId} after the retry`);
    }

    it('Turn-7: media with no Turn handle errors; the reconciler uploads it through Turn and the retry sends that id', async () => {
      const conv = onWaTurn(waId());
      const bytes = Buffer.from(`turn-7 image bytes ${Date.now()}`);

      await sendMessage(asTurn(makeWhatsAppReferral(conv.userId, 'mediaAssetTurnMiss')));
      await expectMediaError(conv);

      await putAssetBytes(stack, MEDIA_ASSET_TURN_MISS, bytes, 'image/png');
      const log = await reconcileAccount(stack, WA_TURN);

      const upload = await turnUploadOf(bytes);
      (upload !== undefined).should.equal(true, `no Turn upload of the asset bytes; reconciler said:\n${log}`);
      upload.accountId.should.equal(WA_TURN);
      upload.encoding.should.equal('multipart');
      upload.type.should.equal('image/png');
      const handle = await handleOn(MEDIA_ASSET_TURN_MISS, WA_TURN);
      handle.provider.should.equal('turn');
      handle.platform_media_id.should.equal(upload.id);
      (handle.expires_at !== null).should.equal(true);

      const image = await retryAndReceiveImage(conv);
      image.id.should.equal(upload.id);
      image.should.not.have.property('link');
    });

    it('Turn-8: a number moved from Meta to Turn never sends its Meta handle; the reconciler re-issues it through Turn', async () => {
      const conv = onWaTurn(waId());
      const bytes = Buffer.from(`turn-8 image bytes ${Date.now()}`);
      (await handleOn(MEDIA_ASSET_TURN_META, WA_TURN)).provider.should.equal('meta');

      await sendMessage(asTurn(makeWhatsAppReferral(conv.userId, 'mediaAssetTurnMeta')));
      await expectMediaError(conv);

      await putAssetBytes(stack, MEDIA_ASSET_TURN_META, bytes, 'image/png');
      const log = await reconcileAccount(stack, WA_TURN);

      const upload = await turnUploadOf(bytes);
      (upload !== undefined).should.equal(true, `no Turn upload of the asset bytes; reconciler said:\n${log}`);
      const handle = await handleOn(MEDIA_ASSET_TURN_META, WA_TURN);
      handle.provider.should.equal('turn');
      handle.platform_media_id.should.equal(upload.id);

      const image = await retryAndReceiveImage(conv);
      image.id.should.equal(upload.id);
      image.id.should.not.equal(META_MEDIA_ID_ON_TURN);
    });
  });

  // =========================================================================
  // 360DIALOG PROVIDER (planning/360dialog-integration.md, e2e tests 1-10)
  //
  // A 360dialog-connected number is still platform 'whatsapp'; only its
  // credentials row says provider '360dialog'. Inbound arrives at hermes POST
  // /360dialog/{account_id} as Meta's Cloud API webhook, unchanged, with the
  // derived token in X-Vlab-Webhook-Token (asD360 wraps any makeWhatsApp* body);
  // hermes drops any change whose phone_number_id is not the path's account.
  // Outbound leaves the worker as POST /d360/messages with the account's
  // D360-API-KEY.
  //
  // SERIAL: the fault tests arm faults on the shared WA_D360 key, narrowed to
  // one recipient.
  // =========================================================================
  describe('360dialog WhatsApp provider', function () {
    this.timeout(120000);

    const D360_KEY = ACCOUNT_TOKENS[WA_D360];
    const turnFields = getFields('forms/turnSurvey.json');

    const waId = (): string => '1556' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');

    async function armFault(fault: Record<string, unknown>): Promise<void> {
      await r2.post(`${stack.facebotUrl}/faults`, {
        json: { provider: '360dialog', credential: D360_KEY, count: 1, ...fault },
      }).response;
    }

    async function servedFaults(userId: string): Promise<any[]> {
      const faults = await r2.get(`${stack.facebotUrl}/faults`).json;
      faults.pending.filter((f: any) => f.to === userId).length.should.equal(0);
      return faults.served.filter((f: any) => f.to === userId);
    }

    // Pop the next send for this conversation and assert it went out through
    // 360dialog with the account's key and the fields 360dialog requires.
    async function d360Send(conv: Conversation): Promise<any> {
      const env = await receiveSentEnvelope(conv);
      env.provider.should.equal('360dialog', `send for ${conv.userId} went through ${env.provider}, not 360dialog`);
      env.authToken.should.equal(D360_KEY);
      env.accountId.should.equal(WA_D360);
      env.data.to.should.equal(conv.userId);
      env.data.messaging_product.should.equal('whatsapp');
      env.data.recipient_type.should.equal('individual');
      return env.data;
    }

    it('D360-1: a CTWA referral posted to /360dialog starts the survey and the first question goes to /d360/messages', async () => {
      const conv = onWaD360(waId());

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));
      waSentText(await d360Send(conv)).should.equal(turnFields[0].text);

      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state === 'QOUT');
      state.state_json.forms.slice(-1)[0].should.equal('turnSurvey');
      (await getAllStates(chatbase, conv.userId)).map((s: any) => s.pageid).should.deep.equal([WA_D360]);
    });

    it('D360-2: a full survey with text, button and list answers reaches END with responses stored', async () => {
      const conv = onWaD360(waId());
      const u = conv.userId;
      const step = async (expected: Field, answer?: any): Promise<void> => {
        waSentText(await d360Send(conv)).should.equal(expected.text);
        await snooze(1000);
        if (answer) await sendMessage(asD360(answer));
      };

      await sendMessage(asD360(makeWhatsAppReferral(u, 'turnSurvey', Date.now(), WA_D360)));
      await step(turnFields[0], makeWhatsAppText(u, 'Ada', Date.now(), WA_D360));
      await step(turnFields[1], makeWhatsAppReply(turnFields[1], u, 1, Date.now(), WA_D360));
      await step(turnFields[2], makeWhatsAppListReply(turnFields[2], u, 2, Date.now(), WA_D360));
      await step(turnFields[3]);

      await waitForState(u, WA_D360, (s) => s.current_state === 'END');
      const responses = await waitFor(async () => {
        const r = await getResponses(chatbase, u, WA_D360);
        return r.length >= 3 ? r : null;
      }, 30000);
      const byRef: Record<string, string> = {};
      for (const r of responses) byRef[r.question_ref] = r.response;
      byRef.should.include({ turn_name: 'Ada', turn_pill: 'blue pill', turn_season: 'Autumn' });
    });

    it('D360-3: a missing token is 401, a wrong one 403, and none creates state', async () => {
      const userId = waId();
      const body = asD360(makeWhatsAppReferral(userId, 'turnSurvey', Date.now(), WA_D360)).body;

      (await postD360Webhook(WA_D360, body, { token: null })).status.should.equal(401);
      (await postD360Webhook(WA_D360, body, { token: webhookToken(WA_D360, 'not-our-key') }))
        .status.should.equal(403);
      (await postD360Webhook(WA_D360, body, { token: webhookToken(WA_TURN) })).status.should.equal(403);
      (await postD360Webhook(WA_D360, body, { token: webhookToken(WA_TURN), tokenAt: 'path' }))
        .status.should.equal(403);

      await snooze(5000);
      (await getAllStates(chatbase, userId)).length.should.equal(0);
    });

    it('D360-4: a body for another phone_number_id is 200 and creates no state anywhere', async () => {
      const userId = waId();
      const misrouted = asD360(makeWhatsAppReferral(userId, 'turnSurvey', Date.now(), WA_A), WA_D360);

      (await postD360Webhook(misrouted.accountId, misrouted.body)).status.should.equal(200);

      await snooze(5000);
      (await getAllStates(chatbase, userId)).length.should.equal(0);
    });

    it('D360-5: a failed status with errors[] blocks the participant, as on Meta', async () => {
      const conv = onWaD360(waId());

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));
      waSentText(await d360Send(conv)).should.equal(turnFields[0].text);
      await waitForState(conv.userId, WA_D360, (s) => s.current_state === 'QOUT');

      await sendMessage(asD360(makeWhatsAppStatus(conv.userId, 'failed', {
        errors: [{ code: 131026, title: 'Message undeliverable' }],
      }, WA_D360)));

      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state === 'BLOCKED');
      state.fb_error_code.should.equal('131026');
    });

    it('D360-6: a 429 is retried and the message is delivered', async () => {
      const conv = onWaD360(waId());
      await armFault({ to: conv.userId, kind: 'rate_limit', retryAfter: 1 });

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));
      waSentText(await d360Send(conv)).should.equal(turnFields[0].text);

      (await servedFaults(conv.userId)).map((f: any) => f.status).should.deep.equal([429]);
      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state !== 'RESPONDING');
      state.current_state.should.equal('QOUT');
    });

    it('D360-7: a Graph error 131047 on send blocks without a retry, as on Meta', async () => {
      const conv = onWaD360(waId());
      await armFault({ to: conv.userId, kind: 'graph_error', code: 131047, count: 2 });

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));

      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state === 'BLOCKED');
      state.fb_error_code.should.equal('131047');

      const faults = await r2.get(`${stack.facebotUrl}/faults`).json;
      faults.served.filter((f: any) => f.to === conv.userId).length.should.equal(1, 'a 131047 must not be retried');
      await r2.post(`${stack.facebotUrl}/faults/reset`, { json: { provider: '360dialog' } }).response;
    });

    it('D360-8: insufficient_balance sends the conversation to ERROR, not BLOCKED', async () => {
      const conv = onWaD360(waId());
      await armFault({ to: conv.userId, kind: 'insufficient_balance' });

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));

      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state !== 'RESPONDING' && s.current_state !== 'START');
      state.current_state.should.equal('ERROR');
      (state.fb_error_code === null || state.fb_error_code === undefined).should.equal(true);
      state.state_json.error.tag.should.equal('STATE_ACTIONS');
      (await servedFaults(conv.userId)).map((f: any) => f.status).should.deep.equal([403]);
    });

    it('D360-11: a codeless 401 (key rejected) sends the conversation to ERROR, not BLOCKED', async () => {
      const conv = onWaD360(waId());
      await armFault({ to: conv.userId, kind: 'string_error', status: 401, message: 'Invalid api key' });

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'turnSurvey', Date.now(), WA_D360)));

      const state = await waitForState(conv.userId, WA_D360, (s) => s.current_state !== 'RESPONDING' && s.current_state !== 'START');
      state.current_state.should.equal('ERROR');
      (state.fb_error_code === null || state.fb_error_code === undefined).should.equal(true);
      state.state_json.error.tag.should.equal('STATE_ACTIONS');
      (await servedFaults(conv.userId)).map((f: any) => f.status).should.deep.equal([401]);
    });

    it('D360-9: the same participant on 360dialog, Turn and Meta numbers keeps three conversations', async () => {
      const userId = waId();
      const convD360 = onWaD360(userId);
      const convTurn = onWaTurn(userId);
      const convMeta = onWaA(userId);
      const metaFields = getFields('forms/KAvzEUWn.json');

      await sendMessage(asD360(makeWhatsAppReferral(userId, 'turnSurvey', Date.now(), WA_D360)));
      waSentText(await d360Send(convD360)).should.equal(turnFields[0].text);
      await snooze(1000);

      await sendMessage(asTurn(makeWhatsAppReferral(userId, 'turnSurvey')));
      const turnFirst = await receiveSentEnvelope(convTurn);
      turnFirst.provider.should.equal('turn');
      turnFirst.authToken.should.equal(ACCOUNT_TOKENS[WA_TURN]);
      await snooze(1000);

      await sendMessage(makeWhatsAppReferral(userId, 'KAvzEUWn', Date.now(), WA_A));
      const metaFirst = await receiveSentEnvelope(convMeta);
      metaFirst.provider.should.equal('meta');
      metaFirst.accountId.should.equal(WA_A);
      waSentText(metaFirst.data).should.equal(metaFields[0].text);
      await snooze(1000);

      await sendMessage(asD360(makeWhatsAppText(userId, 'Hopper', Date.now(), WA_D360)));
      waSentText(await d360Send(convD360)).should.equal(turnFields[1].text);

      const states = await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 3 ? s : null;
      }, 30000);
      states.map((s: any) => s.pageid).sort().should.deep.equal([WA_A, WA_TURN, WA_D360].sort());
      const d360Row = states.find((s: any) => s.pageid === WA_D360);
      const turnRow = states.find((s: any) => s.pageid === WA_TURN);
      JSON.stringify(d360Row!.state_json.qa).should.include('Hopper');
      JSON.stringify(turnRow!.state_json.qa).should.not.include('Hopper');
    });

    it('D360-10: media with a cached handle for the account goes out by link, not id', async () => {
      const conv = onWaD360(waId());

      await sendMessage(asD360(makeWhatsAppReferral(conv.userId, 'mediaAssetHandleWa', Date.now(), WA_D360)));
      const sent = await d360Send(conv);

      sent.type.should.equal('image');
      sent.image.should.have.property('link', MEDIA_URL_WHATSAPP_HANDLE);
      sent.image.should.not.have.property('id');

      // Drain the next question so it does not hold a worker for facebot's 10s.
      await snooze(1000);
      await d360Send(conv);
    });
  });

  // =========================================================================
  // CONVERSATION IDENTITY
  //
  // A conversation is (platform, account_id, user_id). Keying it by user id alone
  // means one participant messaging two of a researcher's accounts shares one
  // state blob, which kills conversations with FIELD_NOT_FOUND and writes one
  // researcher's participant data into another's scope.
  //
  // SERIAL, NOT mocha.parallel. Every test drives two conversations for one user
  // id and asserts on shared Redis and DB state. Under mocha.parallel, with
  // message-worker at NUM_WORKERS=1, interleaved flows make failures
  // unattributable: one un-drained send starves its neighbours for facebot's full
  // 10s timeout and surfaces as unrelated 45s timeouts.
  // =========================================================================
  describe('Conversation identity: (platform, account_id, user_id)', function () {
    this.timeout(120000);

    let redis: Redis;

    // Narrow away `undefined` AND fail with a useful message. A bare non-null
    // assertion would turn "the row this test is about does not exist" into an
    // opaque TypeError several lines later.
    function must<T>(v: T | undefined | null, what: string): T {
      if (v === undefined || v === null) {
        throw new Error(`expected ${what} to exist, got ${String(v)}`);
      }
      return v;
    }

    before(async () => {
      redis = new Redis(stack.redisUrl);
    });

    after(async () => {
      if (redis) await redis.quit();
    });

    // Count the cache keys a participant holds, across all accounts. SCAN, not
    // KEYS: production Redis has a large keyspace and KEYS blocks the server.
    async function scanKeys(pattern: string): Promise<string[]> {
      const found: string[] = [];
      let cursor = '0';
      do {
        const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = next;
        found.push(...batch);
      } while (cursor !== '0');
      return found.sort();
    }

    // Force a cache miss for one conversation, whatever key shape is live.
    //
    // Deletes both the tuple key and the older flat key, so these tests exercise
    // REPLAY SCOPING rather than key shape -- which B1 and B10 already cover.
    //
    // Returns keys removed. Callers assert this is > 0: a replay test that never
    // actually forced a miss proves nothing.
    async function forceCacheMiss(...convs: { userId: string; accountId: string; platform: 'messenger' | 'whatsapp' }[]): Promise<number> {
      const keys = new Set<string>();
      for (const c of convs) {
        keys.add(stateKey(c));
        keys.add(legacyStateKey(c.userId));
      }
      return await redis.del(...Array.from(keys));
    }

    // Did replybot log a FIELD_NOT_FOUND while this test ran? The live 2026-08-16
    // reproduction failed exactly this way -- form.js:185 raising on a field ref
    // that belongs to the OTHER account's form -- and the resulting ERROR state
    // is terminal, because FIELD_NOT_FOUND is not in DEAN_ERROR_TAGS so no sweep
    // ever retries it.
    async function replybotLogsSince(marker: number): Promise<string> {
      const stream: any = await stack.replybot.logs({ since: marker });
      return await new Promise((resolve) => {
        let buf = '';
        stream.on('data', (c: Buffer) => { buf += c.toString(); });
        stream.on('end', () => resolve(buf));
        setTimeout(() => resolve(buf), 2500);
      });
    }

    // ---------------------------------------------------------------- B1-1
    // Two Messenger pages, two researchers, one participant, two forms.
    it('B1-1: two Messenger pages, same user, progress independently', async () => {
      const userId = uuid();
      const convA = onPageA(userId);
      const convB = onPageB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      // Entry on both accounts. Researcher A owns isoFormA; researcher B owns
      // isoFormB, and isoFormB is deliberately NOT seeded under researcher A --
      // so a leak cannot resolve to a form the other account can serve.
      await sendMessage(makeReferralFor(convA, 'isoFormA'));
      await flowMaster(convA, [[ok, fieldsA[0], []]]);

      await sendMessage(makeReferralFor(convB, 'isoFormB'));
      await flowMaster(convB, [[ok, fieldsB[0], []]]);

      // Strictly interleaved answers, each through its own account-scoped driver.
      await sendMessage(makeTextResponseFor(convA, 'blue'));
      await flowMaster(convA, [[ok, fieldsA[1], []]]);

      await sendMessage(makeQRFor(fieldsB[0], convB, 0));
      await flowMaster(convB, [[ok, fieldsB[1], []]]);

      // TWO conversations, not one. This count is the crispest statement of the
      // isolation property.
      const states = await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);
      states.length.should.equal(2);

      const rowA = must(states.find((s: any) => s.pageid === PAGE_A), `states row on page A (${PAGE_A})`);
      const rowB = must(states.find((s: any) => s.pageid === PAGE_B), `states row on page B (${PAGE_B})`);

      // Each row is on its OWN form, and its md names its OWN account. md.pageid
      // is one of the two fields that bleed, so assert it explicitly.
      rowA.state_json.forms.slice(-1)[0].should.equal('isoFormA');
      rowB.state_json.forms.slice(-1)[0].should.equal('isoFormB');
      rowA.state_json.md.pageid.should.equal(PAGE_A);
      rowB.state_json.md.pageid.should.equal(PAGE_B);

      // Neither conversation observed the other's answers.
      JSON.stringify(rowA.state_json.qa).should.not.include('isob_');
      JSON.stringify(rowB.state_json.qa).should.not.include('isoa_');

      // Two distinct cache keys, and the flat legacy key is gone.
      const keys = await scanKeys(stateKeyGlob(userId));
      keys.length.should.equal(2);
      keys.should.include(stateKey(convA));
      keys.should.include(stateKey(convB));
      ((await redis.exists(legacyStateKey(userId))) === 0).should.equal(true);
    });

    // ---------------------------------------------------------------- B1-2
    // THE SHARPEST REGRESSION TEST. `wa_id` is the participant's phone number
    // and is IDENTICAL across every business number they message, so this fails
    // 100% of the time pre-fix -- whereas the Messenger case (B1-1) depends on
    // PSID reuse across pages. If only one isolation test can be maintained,
    // keep this one.
    it('B1-2: two WhatsApp numbers, same wa_id, progress independently', async () => {
      const userId = '1541' + Math.floor(Math.random() * 1e6);
      const convA = onWaA(userId);
      const convB = onWaB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      await sendMessage(makeReferralFor(convA, 'isoFormA'));
      await flowMasterWhatsApp(convA, [[ok, fieldsA[0], []]]);

      await sendMessage(makeReferralFor(convB, 'isoFormB'));
      await flowMasterWhatsApp(convB, [[ok, fieldsB[0], []]]);

      await sendMessage(makeTextResponseFor(convA, 'blue'));
      await flowMasterWhatsApp(convA, [[ok, fieldsA[1], []]]);

      const states = await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);
      states.length.should.equal(2);

      const rowA = must(states.find((s: any) => s.pageid === WA_A), `states row on WA number A (${WA_A})`);
      const rowB = must(states.find((s: any) => s.pageid === WA_B), `states row on WA number B (${WA_B})`);
      rowA.state_json.forms.slice(-1)[0].should.equal('isoFormA');
      rowB.state_json.forms.slice(-1)[0].should.equal('isoFormB');
      rowA.platform.should.equal('whatsapp');
      rowB.platform.should.equal('whatsapp');

      const keys = await scanKeys(stateKeyGlob(userId));
      keys.length.should.equal(2);
    });

    // ---------------------------------------------------------------- B1-3
    // Cross-platform: a Messenger page and a WhatsApp number, one user id.
    //
    // CONTRIVED BY CONSTRUCTION -- a real participant cannot share an identifier
    // across Messenger and WhatsApp. It is here because it is the ONLY test that
    // proves `platform` is a live component of the cache key rather than dead
    // weight, which is exactly what the settled full-triple key shape asserts.
    it('B1-3: same user id on Messenger and WhatsApp are distinct conversations', async () => {
      const userId = '1' + Math.floor(Math.random() * 1e11);
      const convM = onPageA(userId);
      const convW = onWaB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      await sendMessage(makeReferralFor(convM, 'isoFormA'));
      await flowMaster(convM, [[ok, fieldsA[0], []]]);

      await sendMessage(makeReferralFor(convW, 'isoFormB'));
      await flowMasterWhatsApp(convW, [[ok, fieldsB[0], []]]);

      const states = await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);

      const m = must(states.find((s: any) => s.pageid === PAGE_A), 'Messenger states row');
      const w = must(states.find((s: any) => s.pageid === WA_B), 'WhatsApp states row');

      // Asserting `states.platform` literally is safe HERE and only here: these are
      // FRESH conversations driven through the live harness, and replybot persists
      // md.platform at conversation start, so the computed column is non-NULL.
      //
      // Do NOT copy this assertion into anything that reads historical rows. In
      // production `states.platform` is NULL for the overwhelming majority of rows
      // -- 3,820 of the 3,831 multi-account rows -- because it is computed from
      // state_json->'md'->>'platform' and predates that field being persisted.
      // COALESCE(platform, 'messenger') is correct today but is an INFERENCE, not an
      // observation. A check written as `platform = 'messenger'` matches 6 rows in
      // production, not 3,826. See finding (12a) in the test plan.
      m.platform.should.equal('messenger');
      w.platform.should.equal('whatsapp');

      const keys = await scanKeys(stateKeyGlob(userId));
      keys.length.should.equal(2);
      keys.should.include(stateKey(convM));
      keys.should.include(stateKey(convW));
    });

    // ---------------------------------------------------------------- B1-4
    // The Kafka key must STAY the user id.
    //
    // This is a non-regression test, not a bug test -- it passes today and must
    // keep passing. Both of a participant's conversations are produced under the
    // same key, so they land on one partition and are processed in strict order by
    // one replybot spine. That is WHY the bug is a deterministic
    // last-writer-wins rather than a race, and why the two-account tests above are
    // reproducible rather than flaky. If anyone
    // "helpfully" also changes the PARTITION key, ordering guarantees the rest of
    // the system leans on break silently.
    //
    // Consumed from inside the docker network via rpk -- see consumeTopic().
    it('B1-4: both conversations are produced to chat-events under the same user-id key', async () => {
      const userId = uuid();
      const convA = onPageA(userId);
      const convB = onPageB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      // Bookmark the topic BEFORE driving anything, and read only what follows.
      //
      // A bookmark keeps the read proportional to what THIS test produced. Reading
      // the oldest N records instead breaks on suite growth alone, and fails as a
      // bare mocha timeout naming nothing. See consumeTopic() in stack.ts.
      const since = await topicEndOffsets(stack, 'chat-events');

      await sendMessage(makeReferralFor(convA, 'isoFormA'));
      await flowMaster(convA, [[ok, fieldsA[0], []]]);
      await sendMessage(makeReferralFor(convB, 'isoFormB'));
      await flowMaster(convB, [[ok, fieldsB[0], []]]);

      const records = await consumeTopic(stack, 'chat-events', { from: since });
      const mine = records.filter(r => r.key === userId);

      // Both accounts' events are present...
      mine.length.should.be.greaterThan(1);
      // ...and EVERY one of them is keyed on the participant, not the account.
      mine.forEach(r => { (r.key as string).should.equal(userId); });
      records.filter(r => r.key === PAGE_A).length.should.equal(0);
      records.filter(r => r.key === PAGE_B).length.should.equal(0);
    });

    // ---------------------------------------------------------------- B2-1
    // *** THE REGRESSION TEST FOR THE WHOLE BUG. *** The live reproduction,
    // verbatim: entry on account A poisons a LIVE conversation on account B.
    [
      { name: 'A poisons B', live: 'B', entry: 'A' },
      { name: 'B poisons A', live: 'A', entry: 'B' },
    ].forEach(({ name, live, entry }) => {
      it(`B2-1: the live reproduction -- ${name}`, async () => {
        const userId = uuid();
        const liveConv = live === 'B' ? onPageB(userId) : onPageA(userId);
        const entryConv = entry === 'A' ? onPageA(userId) : onPageB(userId);
        const liveForm = live === 'B' ? 'isoFormB' : 'isoFormA';
        const entryForm = entry === 'A' ? 'isoFormA' : 'isoFormB';
        const liveFields = getFields(`forms/${liveForm}.json`);
        const entryFields = getFields(`forms/${entryForm}.json`);

        const marker = Math.floor(Date.now() / 1000);

        // Any failure in this test is a statement about what replybot did with a
        // shared state blob, so dump its log on the way out. Without this the
        // failure is "no message arrived", which says nothing about WHY.
        try {
          await runRepro();
        } catch (e) {
          const logs = await replybotLogsSince(marker);
          const relevant = logs
            .split('\n')
            .filter((l) => /STATE:|REPORT:|FIELD_NOT_FOUND|Error|error|ERROR/.test(l))
            .slice(-25)
            .join('\n');
          console.log(`\n===== replybot log during ${name} =====\n${relevant}\n=====\n`);
          throw e;
        }
        return;

        // eslint-disable-next-line no-unreachable
        async function runRepro() {
        // 1. A live conversation on the "live" account, parked on its first
        //    question. isoFormB's first field is a multiple_choice, so there is
        //    a button to press in step 3.
        await sendMessage(makeReferralFor(liveConv, liveForm));
        await flowMaster(liveConv, [[ok, liveFields[0], []]]);

        // 2. A fresh entry on the OTHER account. This is the write that poisons
        //    state:<userId> today.
        await sendMessage(makeReferralFor(entryConv, entryForm));
        await flowMaster(entryConv, [[ok, entryFields[0], []]]);

        // 3. The participant answers in the LIVE conversation.
        const answer = liveForm === 'isoFormB'
          ? makeQRFor(liveFields[0], liveConv, 0)
          : makeTextResponseFor(liveConv, 'blue');
        await sendMessage(answer);

        // ASSERTION 1 (FIRST, deliberately): the two conversations have not MERGED.
        //
        // Ordered ahead of everything else because pre-fix the corruption happens
        // IMMEDIATELY on processing this answer, whereas every assertion below is
        // downstream of a reply that never arrives -- so later, the test would die
        // on a receive() timeout and the actual signature would never print.
        await snooze(4000);
        const earlyLogs = await replybotLogsSince(marker);
        const hits = earlyLogs
          .split('\n')
          .filter((l) => /FIELD_NOT_FOUND|FORM_NOT_FOUND/.test(l));
        if (hits.length > 0) {
          throw new Error(
            `Terminal form/field error raised on the ${liveConv.accountId} conversation ` +
            `after a state write from ${entryConv.accountId} -- this is the bug. ` +
            `First ${Math.min(hits.length, 2)} of ${hits.length} line(s):\n` +
            hits.slice(0, 2).join('\n'),
          );
        }

        // The sharpest deterministic assertion available: the live conversation's
        // form stack must contain ONLY its own form. A merged stack is the bug in
        // its purest observable form, independent of which error tag fires.
        const mid = await getState(chatbase, userId, liveConv.accountId);
        if (mid && mid.state_json && mid.state_json.forms) {
          mid.state_json.forms.should.eql([liveForm]);
        }

        // ASSERTION 2: the reply is the live form's NEXT question -- not an
        // error, not a field from the other researcher's form.
        const envelope = await receiveSentEnvelope(liveConv);
        envelope.data.message.text.should.equal(liveFields[1].text);

        // ASSERTION 3: it went out on the account the event arrived on. On
        // Messenger this is only observable via the bearer token, which is why
        // seed-db gives each account a distinct one.
        envelope.accountId.should.equal(liveConv.accountId);

        // Echo the send back, ON THIS CONVERSATION'S ACCOUNT. receiveSentEnvelope
        // acks but does not echo, and on Messenger it is the echo that advances
        // the machine off RESPONDING. Without it the state assertion below would
        // time out waiting for a transition that can never happen -- a misleading
        // failure that looks nothing like the bug under test.
        await sendMessage(makeEchoFor(
          { metadata: envelope.data.message?.metadata, text: envelope.data.message?.text } as Field,
          liveConv,
        ));

        // ASSERTION 4: the state row is not ERROR, and carries no error payload.
        const row = await waitFor(async () => {
          const s = await getState(chatbase, userId, liveConv.accountId);
          return s && s.current_state !== 'RESPONDING' ? s : null;
        }, 30000);
        row.current_state.should.not.equal('ERROR');
        (row.state_json.error === undefined).should.equal(true);

        // ASSERTION 5: the account on the row matches the account the event
        // arrived on, and the conversation is still on its own form.
        row.pageid.should.equal(liveConv.accountId);
        row.state_json.md.pageid.should.equal(liveConv.accountId);
        row.state_json.forms.slice(-1)[0].should.equal(liveForm);

        // ASSERTION 6: still no FIELD_NOT_FOUND by the end of the interaction.
        const logs = await replybotLogsSince(marker);
        logs.should.not.include('FIELD_NOT_FOUND');
        }
      });
    });

    // ---------------------------------------------------------------- B2-2
    // The WhatsApp twin of B2-1. Deterministic pre-fix, because wa_id is global.
    it('B2-2: the live reproduction on two WhatsApp numbers', async () => {
      const userId = '1541' + Math.floor(Math.random() * 1e6);
      const liveConv = onWaB(userId);
      const entryConv = onWaA(userId);
      const liveFields = getFields('forms/isoFormB.json');
      const entryFields = getFields('forms/isoFormA.json');
      const marker = Math.floor(Date.now() / 1000);

      await sendMessage(makeReferralFor(liveConv, 'isoFormB'));
      await flowMasterWhatsApp(liveConv, [[ok, liveFields[0], []]]);

      await sendMessage(makeReferralFor(entryConv, 'isoFormA'));
      await flowMasterWhatsApp(entryConv, [[ok, entryFields[0], []]]);

      await sendMessage(makeQRFor(liveFields[0], liveConv, 0));

      // FIELD_NOT_FOUND first -- see the ordering note in B2-1.
      await snooze(4000);
      const earlyLogs = await replybotLogsSince(marker);
      const hits = earlyLogs.split('\n').filter((l) => l.includes('FIELD_NOT_FOUND'));
      if (hits.length > 0) {
        throw new Error(
          `FIELD_NOT_FOUND raised on the ${WA_B} conversation after a state write ` +
          `from ${WA_A} -- the bug, on WhatsApp:\n${hits.slice(0, 3).join('\n')}`,
        );
      }

      const envelope = await receiveSentEnvelope(liveConv);
      envelope.accountId.should.equal(WA_B);

      // On WhatsApp the send carries no metadata to echo, so message-worker emits
      // the bot_echo itself; give it a moment to advance the state.
      await snooze(1000);

      const row = await waitFor(async () => {
        const s = await getState(chatbase, userId, WA_B);
        return s && s.current_state !== 'RESPONDING' ? s : null;
      }, 30000);
      row.current_state.should.not.equal('ERROR');
      row.state_json.forms.slice(-1)[0].should.equal('isoFormB');

      const logs = await replybotLogsSince(marker);
      logs.should.not.include('FIELD_NOT_FOUND');
    });

    // ---------------------------------------------------------------- B3-1
    // Cross-researcher containment. This is what the dashboard's visibility
    // scoping relies on: dashboard-server/queries/states/states.queries.js
    // scopes `states.pageid` to the accounts the requesting owner holds, so a row
    // written under the WRONG account is a row the wrong researcher can read.
    it('B3-1: one researcher\'s participant data never lands in the other\'s scope', async () => {
      const userId = uuid();
      const convA = onPageA(userId);
      const convB = onPageB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      const ANSWER_A = 'ANSWER-FOR-R1';

      await sendMessage(makeReferralFor(convA, 'isoFormA'));
      await flowMaster(convA, [[ok, fieldsA[0], []]]);
      await sendMessage(makeReferralFor(convB, 'isoFormB'));
      await flowMaster(convB, [[ok, fieldsB[0], []]]);

      await sendMessage(makeTextResponseFor(convA, ANSWER_A));
      await flowMaster(convA, [[ok, fieldsA[1], []]]);
      await sendMessage(makeQRFor(fieldsB[0], convB, 0));
      await flowMaster(convB, [[ok, fieldsB[1], []]]);

      await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);

      // Responses are scoped to their own account and their own form's refs.
      //
      // DIAGNOSTIC WAIT, not a softened assertion. `responses` rows reach the DB on
      // a DIFFERENT Kafka topic and a DIFFERENT scribble sink than `states` does, so
      // waiting for two states rows says nothing about whether the responses sink
      // has caught up. This polls for the rows the test is about to assert on, and
      // on failure reports what DID arrive -- which is what distinguishes "the row
      // was written on the wrong account" (an isolation bug, the test's subject)
      // from "the responses sink wrote nothing at all" (a sink that is down or
      // crash-looping, which is not this test's subject and must not be reported as
      // if it were). The assertions below are unchanged.
      await waitFor(async () => {
        const a = await getResponses(chatbase, userId, PAGE_A);
        const b = await getResponses(chatbase, userId, PAGE_B);
        return a.length > 0 && b.length > 0 ? true : null;
      }, 30000).catch(async () => {
        const all = await getResponses(chatbase, userId);
        const states = await getAllStates(chatbase, userId);
        throw new Error(
          `B3-1: expected response rows on BOTH accounts for user ${userId} within 30s.\n` +
          `  responses on PAGE_A (${PAGE_A}): ${(await getResponses(chatbase, userId, PAGE_A)).length}\n` +
          `  responses on PAGE_B (${PAGE_B}): ${(await getResponses(chatbase, userId, PAGE_B)).length}\n` +
          `  responses on ANY account:        ${all.length}` +
          (all.length
            ? ` -> ${JSON.stringify(all.map((r: any) => ({ pageid: r.pageid, ref: r.question_ref, resp: r.response })))}`
            : ' (the responses sink wrote NOTHING -- check scribble-responses is alive)') +
          `\n  states rows: ${JSON.stringify(states.map((s: any) => ({ pageid: s.pageid, state: s.current_state, forms: s.state_json && s.state_json.forms })))}`,
        );
      });

      const respA = await getResponses(chatbase, userId, PAGE_A);
      const respB = await getResponses(chatbase, userId, PAGE_B);

      respA.length.should.be.greaterThan(0);
      respB.length.should.be.greaterThan(0);
      respA.forEach((r: any) => {
        r.pageid.should.equal(PAGE_A);
        r.question_ref.should.match(/^isoa_/);
      });
      respB.forEach((r: any) => {
        r.pageid.should.equal(PAGE_B);
        r.question_ref.should.match(/^isob_/);
      });

      // Researcher A's answer text must not appear anywhere in researcher B's
      // scope -- not in a response row, and not in the state transcript.
      JSON.stringify(respB).should.not.include(ANSWER_A);
      const rowB = must(await getState(chatbase, userId, PAGE_B), 'states row on page B');
      JSON.stringify(rowB.state_json.qa).should.not.include(ANSWER_A);

      // And no response row for either account carries the other form's refs.
      const all = await getResponses(chatbase, userId);
      all.length.should.equal(respA.length + respB.length);
    });

    // ---------------------------------------------------------------- B3-2
    // md must not cross either. Payment fields in particular
    // specifically: state.md is what carries e_payment_* results, and md is
    // exactly what a shared cache blob merges.
    it('B3-2: md does not cross between accounts', async () => {
      const userId = uuid();
      const convA = onPageA(userId);
      const convB = onPageB(userId);
      const fieldsA = getFields('forms/isoFormA.json');
      const fieldsB = getFields('forms/isoFormB.json');

      await sendMessage(makeReferralFor(convA, 'isoFormA'));
      await flowMaster(convA, [[ok, fieldsA[0], []]]);
      await sendMessage(makeReferralFor(convB, 'isoFormB'));
      await flowMaster(convB, [[ok, fieldsB[0], []]]);

      await waitFor(async () => {
        const s = await getAllStates(chatbase, userId);
        return s.length === 2 ? s : null;
      }, 30000);

      const rowA = must(await getState(chatbase, userId, PAGE_A), 'states row on page A');
      const rowB = must(await getState(chatbase, userId, PAGE_B), 'states row on page B');

      // The forms differ, so md.form must differ. A shared blob makes them equal.
      rowA.state_json.md.form.should.not.equal(rowB.state_json.md.form);
      rowA.state_json.md.pageid.should.equal(PAGE_A);
      rowB.state_json.md.pageid.should.equal(PAGE_B);

      // Neither md carries the other account's id under any key.
      JSON.stringify(rowA.state_json.md).should.not.include(PAGE_B);
      JSON.stringify(rowB.state_json.md).should.not.include(PAGE_A);
    });

    // ---------------------------------------------------------------- B8
    // Replay. BLOCKED ON A8 (the messages sink) -- without an archived event log
    // there is nothing to replay and every assertion here passes VACUOUSLY,
    // which is the worst outcome available in this exercise. Hence the guard.
    describe('B8: replay is scoped to the conversation', function () {
      this.timeout(120000);

      // B8-5a and B8-5b are meaningful only together: B8-5a proves NULL-account
      // rows are still tolerated, B8-5b proves a populated NON-MATCHING account is
      // excluded. B8-5b is the one that distinguishes the tolerant contract from
      // having no account predicate at all.

      // NON-VACUITY GUARD. Asserts a POSITIVE, SPECIFIC archived-row count --
      // not merely non-zero -- before any replay assertion is allowed to run.
      // If the messages sink is not running, or `chat-events` is not being
      // archived, this fails LOUDLY rather than letting the suite look green.
      async function guardArchived(userId: string, atLeast: number): Promise<number> {
        const n = await waitFor(async () => {
          const c = await countMessages(chatbase, userId);
          return c >= atLeast ? c : null;
        }, 30000).catch(async () => {
          const actual = await countMessages(chatbase, userId);
          throw new Error(
            `B8 NON-VACUITY GUARD FAILED: expected at least ${atLeast} archived ` +
            `rows in chatroach.messages for user ${userId}, found ${actual}. ` +
            'Every replay assertion below would pass vacuously against an empty ' +
            'log, so the suite refuses to run them. Check that the scribble ' +
            'messages sink (A8) is running and consuming chat-events.',
          );
        });
        return n as number;
      }

      // Insert an archived event directly into chatroach.messages, in exactly the
      // shape scribble writes it TODAY: scribble/message.go's SendBatch inserts
      // (userid, timestamp, content, account_id, platform), taking the Kafka key as
      // userid and the raw body as content; `hsh` is a computed fnv64a(content).
      //
      // THE ACCOUNT COLUMNS ARE LOAD-BEARING. Seeding NULL-account rows and then
      // demanding they be scoped apart contradicts B8-5a, which asserts NULL-account
      // rows ARE replayed (the migration-tolerance clause -- see the DO NOT TIGHTEN
      // note there). Keep this helper in step with scribble/message.go. The decisive
      // control is that B8-1 passes: the end-to-end version, whose log is
      // built by the real pipeline, proves replay scoping genuinely works. Only the
      // fabricated rows leaked, because they were fabricated wrong.
      //
      // For a row that deliberately predates the backfill, use
      // seedHistoricalArchivedEvent below -- explicitly, so a NULL account is
      // always a choice a test made rather than a shape the helper drifted into.
      //
      // Seeding the archived log directly lets the replay path be exercised without
      // driving the pipeline, since the replay reads `messages` and nothing else.
      const archivedContent = (
        accountId: string,
        platform: 'messenger' | 'whatsapp',
        body: any,
        timestamp: number,
      ): string => JSON.stringify({
        ...body,
        source: platform,
        account_id: accountId,
        platform,
        timestamp,
      });

      async function seedArchivedEvent(
        userId: string,
        accountId: string,
        platform: 'messenger' | 'whatsapp',
        body: any,
        timestamp: number,
      ): Promise<void> {
        await chatbase.pool.query(
          `INSERT INTO messages(userid, timestamp, content, account_id, platform)
           VALUES($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [userId, new Date(timestamp), archivedContent(accountId, platform, body, timestamp),
            accountId, platform],
        );
      }

      // A row as it exists BEFORE the backfill reaches it: content carries the
      // account (it always did -- it is inside the event body), but the columns are
      // NULL. `messages.account_id` is nullable precisely so the backfill can be
      // incremental, and scribble/message.go declares AccountID as *string for the
      // same reason, so this is a real shape and not a fabrication.
      //
      // Only B8-5a and B8-5b's first row want this. Everything else wants a row
      // that looks like what scribble writes now.
      async function seedHistoricalArchivedEvent(
        userId: string,
        accountId: string,
        platform: 'messenger' | 'whatsapp',
        body: any,
        timestamp: number,
      ): Promise<void> {
        await chatbase.pool.query(
          'INSERT INTO messages(userid, timestamp, content) VALUES($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, new Date(timestamp), archivedContent(accountId, platform, body, timestamp)],
        );
      }

      // A Messenger referral as hermes produces it, post-envelope-work.
      const referralBody = (userId: string, accountId: string, formId: string) => ({
        sender: { id: userId },
        recipient: { id: accountId },
        referral: { ref: `form.${formId}`, source: 'SHORTLINK', type: 'OPEN_THREAD' },
      });

      // ------------------------------------------------------------- B8-1b
      // Replay scoping, isolated from cache scoping.
      //
      // Seeds an archived log containing TWO conversations for one participant --
      // researcher A's isoFormA on page A, researcher B's isoFormB on page B --
      // then forces a miss and drives a single event on account A. Replay must
      // reconstruct account A's conversation ONLY.
      //
      // RETIREMENT CANDIDATE. What this asserts is a strict subset of B8-1, from
      // fabricated rows rather than real ones -- and fabricated rows are how it went
      // wrong before, when the seeder drifted out of step with migration 26.
      //
      // Kept because it is fast and is the only replay test that isolates the query
      // from the whole pipeline, so it is the one that would still localise a fault
      // if the cache key regressed.
      it('B8-1b: replay reads only the conversation\'s own archived events', async () => {
        const userId = uuid();
        const convA = onPageA(userId);
        const convB = onPageB(userId);
        const base = Date.now() - 600000;

        // Two conversations in the archived log, interleaved in time.
        await seedArchivedEvent(userId, PAGE_A, 'messenger', referralBody(userId, PAGE_A, 'isoFormA'), base);
        await seedArchivedEvent(userId, PAGE_B, 'messenger', referralBody(userId, PAGE_B, 'isoFormB'), base + 1000);

        // Guard: the log really does hold both, so a green result cannot come from
        // an empty log.
        const archived = await guardArchived(userId, 2);
        archived.should.be.greaterThan(1);

        // No cache for either conversation -> the next event must replay.
        await forceCacheMiss(convA, convB);

        // Drive account A. Its state must be rebuilt from A's events alone.
        await sendMessage(makeTextResponseFor(convA, 'replay-scoping-probe'));

        const rowA = await waitFor(async () => {
          const r = await getState(chatbase, userId, PAGE_A);
          return r && r.state_json && r.state_json.forms ? r : null;
        }, 30000);

        rowA.state_json.forms.should.eql(['isoFormA']);
        rowA.state_json.md.pageid.should.equal(PAGE_A);
        const qa = JSON.stringify(rowA.state_json.qa || []);
        if (qa.includes('isob_')) {
          throw new Error(
            "replay for account A included account B's archived events -- " +
            `chatbase.get() is keyed on userid alone. A's qa: ${qa}`,
          );
        }
      });

      // -------------------------------------------------------------- B8-1
      // A cache miss must replay ONLY that conversation's events.
      //
      // The end-to-end proof: an unscoped replay would interleave both
      // conversations' events, and a states join on userid alone would duplicate
      // every message row once per account. B8-1b above tests the same replay
      // property from a seeded log; this one drives the real pipeline.
      it('B8-1: a cache miss replays only that conversation', async () => {
        const userId = uuid();
        const convA = onPageA(userId);
        const convB = onPageB(userId);
        const fieldsA = getFields('forms/isoFormA.json');
        const fieldsB = getFields('forms/isoFormB.json');

        // Build history on both accounts.
        await sendMessage(makeReferralFor(convA, 'isoFormA'));
        await flowMaster(convA, [[ok, fieldsA[0], []]]);
        await sendMessage(makeTextResponseFor(convA, 'blue'));
        await flowMaster(convA, [[ok, fieldsA[1], []]]);

        await sendMessage(makeReferralFor(convB, 'isoFormB'));
        await flowMaster(convB, [[ok, fieldsB[0], []]]);

        // GUARD FIRST. Four inbound events minimum: referral + answer on A,
        // referral + answer on B... conservatively require 4.
        await guardArchived(userId, 4);

        // Force a cache miss for account A. Asserting >0 proves a miss was really
        // forced, so a green result cannot come from "the cache was still warm".
        const removed = await forceCacheMiss(convA);
        removed.should.be.greaterThan(0);

        // Drive account A again. Replybot must reconstruct A's state from the
        // log alone.
        await sendMessage(makeTextResponseFor(convA, '7'));

        const envelope = await receiveSentEnvelope(convA);
        envelope.accountId.should.equal(PAGE_A);
        await sendMessage(makeEchoFor(
          { metadata: envelope.data.message?.metadata, text: envelope.data.message?.text } as Field,
          convA,
        ));

        const rowA = await waitFor(async () => {
          const s = await getState(chatbase, userId, PAGE_A);
          return s && s.state_json.qa && s.state_json.qa.length >= 2 ? s : null;
        }, 30000);

        // THE ASSERTION. A's replayed transcript contains A's refs and NONE of B's,
        // and A's form stack is A's alone.
        //
        // PRE-FIX this fails because chatbase.get() is `WHERE userid = $1`: the
        // replay pulls BOTH conversations' archived events, interleaved, and the
        // reconstructed state carries researcher B's form and answers. A LEFT JOIN
        // on states USING (userid) additionally returns one row per account,
        // duplicating every message row N times.
        const qa = JSON.stringify(rowA.state_json.qa);
        qa.should.include('isoa_');
        if (qa.includes('isob_')) {
          throw new Error(
            "replay on account A picked up account B's events -- chatbase.get() is " +
            'keyed on userid alone, so both conversations replay interleaved. ' +
            `A's qa was: ${qa}`,
          );
        }
        rowA.state_json.forms.should.eql(['isoFormA']);

        // B is untouched by A's replay.
        const rowB = must(await getState(chatbase, userId, PAGE_B), 'states row on page B');
        rowB.state_json.forms.slice(-1)[0].should.equal('isoFormB');
      });

      // -------------------------------------------------------------- B8-2
      // The message_pointer leak.
      it('B8-2: form.reset on one account does not stop truncation on the other', async () => {
        const userId = uuid();
        const convA = onPageA(userId);
        const convB = onPageB(userId);
        const fieldsA = getFields('forms/isoFormA.json');
        const fieldsB = getFields('forms/isoFormB.json');

        // History on both.
        await sendMessage(makeReferralFor(convA, 'isoFormA'));
        await flowMaster(convA, [[ok, fieldsA[0], []]]);
        await sendMessage(makeReferralFor(convB, 'isoFormB'));
        await flowMaster(convB, [[ok, fieldsB[0], []]]);
        await sendMessage(makeQRFor(fieldsB[0], convB, 0));
        await flowMaster(convB, [[ok, fieldsB[1], []]]);

        await guardArchived(userId, 4);

        // Reset account A, which sets A's message_pointer (04-pointers.sql, a
        // computed column over state_json.pointer).
        //
        // A repeat referral does NOT restart a survey -- do not reach for one here.
        // `machine.js`'s REFERRAL case:
        //
        //     if (_hasForm(state, form)) {
        //       if (state.state === 'QOUT') return _repeat(state)   // <-- here
        //       return _noop()
        //     }
        //
        // A referral naming a form already in the participant's history REPEATS the
        // outstanding question, and `_repeat` returns
        // `{ action: 'RESPOND', validation: { valid: false } }` -- an invalid-answer
        // repeat. So the test received a VALIDATION REPEAT where it expected a
        // fresh first question, which is exactly the symptom that was observed. No
        // reset ever happened, `state_json.pointer` was never written, and the
        // `message_pointer` wait below could only have timed out afterwards.
        //
        // The ONLY referral branch that sets the pointer is the reset shortcode:
        //
        //     if (form === process.env.REPLYBOT_RESET_SHORTCODE) {
        //       return { action: 'RESET', stateUpdate: { pointer: nxt.timestamp } }
        //     }
        //
        // ...and `REPLYBOT_RESET_SHORTCODE` was NOT SET in the harness at all --
        // `devops/values/{staging,production}.yaml` set it to "reset",
        // `replybot/kube-dev/dev.yaml` does not. stack.ts now supplies it, so the
        // branch is reachable here for the first time.
        //
        // NOTE: a RESET sends NO outbound message. transition.js `run()`
        // short-circuits on `output.action === 'RESET'` and returns before
        // actionsResponses, so there is nothing for flowMaster to receive -- waiting
        // for one is what would hang. Wait on the pointer landing instead.
        await sendMessage(makeReferralFor(convA, RESET_SHORTCODE));

        const pointerA = await waitFor(async () => {
          const s = await getState(chatbase, userId, PAGE_A);
          return s && s.message_pointer ? s : null;
        }, 30000).catch(async () => {
          const s: any = await getState(chatbase, userId, PAGE_A);
          throw new Error(
            `B8-2: account A never got a message_pointer after a '${RESET_SHORTCODE}' ` +
            'referral, so the pointer half of this test has nothing to measure. ' +
            'Check REPLYBOT_RESET_SHORTCODE reached the replybot container (stack.ts). ' +
            `states row on PAGE_A: ${JSON.stringify(s && {
              current_state: s.current_state,
              message_pointer: s.message_pointer,
              pointer: s.state_json && s.state_json.pointer,
              forms: s.state_json && s.state_json.forms,
            })}`,
          );
        });
        (pointerA.message_pointer === null).should.equal(false);

        // Force a cache miss on B and replay it.
        (await forceCacheMiss(convB)).should.be.greaterThan(0);
        await sendMessage(makeTextResponseFor(convB, 'more feedback'));
        await receiveSentEnvelope(convB);

        const rowB = await waitFor(async () => {
          const s = await getState(chatbase, userId, PAGE_B);
          return s && s.state_json.qa ? s : null;
        }, 30000);

        // B's replay is truncated at B's OWN pointer: B is still on isoFormB and
        // its transcript never picked up A's events.
        rowB.state_json.forms.slice(-1)[0].should.equal('isoFormB');
        JSON.stringify(rowB.state_json.qa).should.not.include('isoa_');

        // And no message appears twice -- that is the multi-row duplication,
        // separately observable from the pointer bug.
        const msgs = await getChatLog(chatbase, userId, PAGE_B);
        const keys = msgs.map((m: any) => `${m.timestamp}|${m.direction}|${m.content}`);
        new Set(keys).size.should.equal(keys.length);
      });

      // -------------------------------------------------------------- B8-3
      // Archived rows must carry the account and the platform. If the forward path
      // does not stamp these there is nothing for the replay to key
      // on.
      it('B8-3: archived messages carry account_id and platform', async () => {
        const userId = uuid();
        const conv = onPageA(userId);
        const fields = getFields('forms/isoFormA.json');

        await sendMessage(makeReferralFor(conv, 'isoFormA'));
        await flowMaster(conv, [[ok, fields[0], []]]);
        await guardArchived(userId, 1);

        const rows = await getMessages(chatbase, userId, PAGE_A);
        rows.length.should.be.greaterThan(0);
        rows.forEach((r: any) => {
          r.account_id.should.equal(PAGE_A);
          r.platform.should.equal('messenger');
        });
      });

      // -------------------------------------------------------------- B8-4
      // DELIBERATELY NOT WRITTEN HERE -- covered better elsewhere.
      //
      // Backfill correctness is proved at layers closer to the code than this one:
      //
      //   - PARITY (the SQL rule vs the Go rule): scribble's TestBackfillSQLMatchesGo
      //     evaluates devops/sql/messages-{account-id,platform}-expr.sql -- the
      //     actual files the batched UPDATE substitutes -- against the shared echo
      //     fixture and asserts they agree with ConversationFromHistoricalContent.
      //     Drift-verified: inverting `= 'true'` to `!= 'true'` fails exactly the
      //     three echo vectors.
      //   - REAL-SHAPE BEHAVIOUR, poison resilience, idempotency, resumability:
      //     devops/backfill/integration_test.go, against a real CockroachDB seeded
      //     with one row per branch of the rule.
      //
      // A version here would have to FABRICATE historical rows, because the harness
      // is a fresh database in which every row is written by current code -- the
      // same structural fact that broke this file's first B8-6 mechanism. That
      // would duplicate the stream's test while sitting further from the code and
      // giving a worse failure signal.
      //
      // The forward/backward consistency question -- does the backfill's derivation
      // agree with what the live pipeline actually writes -- is already B8-3 above,
      // in its only meaningful form. And the forward/backward OVERWRITE seam does
      // not exist: devops/backfill's UpdateQuery carries `AND account_id IS NULL`,
      // so forward-written rows are excluded by construction and there is nothing
      // for the backfill to clobber. Asserted directly by that package's
      // TestBackfillNeverOverwritesAForwardWrittenAccount.
      //
      // If the backfill ever gains a branch that WRITES over a non-NULL
      // account_id, this decision is void and B8-4 must be written.

      // -------------------------------------------------------------- B8-5
      // THE MIGRATION-WINDOW CONTRACT for chatbase.get().
      //
      // CONTRACT (decided 2026-08-17, deliberately NOT the strict form):
      //     WHERE userid = $1 AND (account_id = $2 OR account_id IS NULL)
      //
      // An earlier revision of this test pinned the STRICT contract -- that a
      // tuple-keyed get() returns EMPTY for rows whose account_id is NULL -- and
      // thereby forced "fully backfilled before the read path ships". That was wrong,
      // and the reason is `STATE_STORE_LIMIT=30000` combined with
      // `ORDER BY timestamp ASC`: replay reads the OLDEST 30k events, not the
      // newest. So under the strict contract any conversation whose *old* events
      // are not yet backfilled replays as EMPTY -- turning the "every existing
      // conversation replays as empty" catastrophe from a sequencing risk into a
      // guarantee. There is no recency bound to exploit precisely because of that
      // ASC ordering, and a full backfill is ~106M rows of write amplification
      // (87% of `messages` predates 2025-02; only ~8% is newer than 2026-01-01).
      //
      // Under the tolerant contract, historical un-backfilled rows behave exactly
      // as they do today -- no better, no worse -- new rows are strictly scoped,
      // and the clause becomes a no-op as the backfill drains.
      //
      // DO NOT "TIGHTEN" THIS BACK. Returning NULL-account_id rows is not a leak;
      // it is the only thing standing between the backfill and mass conversation
      // loss. See the test plan's finding on the ASC-ordering fact.
      it('B8-5a: a NULL-account_id archived row IS replayed (tolerant migration contract)', async () => {
        const userId = uuid();
        const conv = onPageA(userId);
        const base = Date.now() - 600000;

        // A historical-shaped archived row: no account_id column value at all.
        // Pre-migration-26 that is inherent; post-26 it is an un-backfilled row.
        await seedHistoricalArchivedEvent(userId, PAGE_A, 'messenger', referralBody(userId, PAGE_A, 'isoFormA'), base);
        await guardArchived(userId, 1);

        await forceCacheMiss(conv);
        await sendMessage(makeTextResponseFor(conv, 'tolerant-contract-probe'));

        // The conversation MUST be reconstructed from that row. An empty replay
        // here is the catastrophe this contract exists to prevent.
        const row = await waitFor(async () => {
          const r = await getState(chatbase, userId, PAGE_A);
          return r && r.state_json && r.state_json.forms ? r : null;
        }, 30000);

        row.state_json.forms.should.include('isoFormA');
      });

      // The other half, and the important one: tolerance must not collapse into
      // "no scoping at all". A row with a POPULATED, NON-MATCHING account_id must
      // still be excluded. Without this assertion the tolerant clause is
      // indistinguishable from having no account predicate whatsoever.
      it('B8-5b: a populated NON-MATCHING account_id row is NOT replayed', async () => {
        if (!(await messagesHasAccountColumn(chatbase))) {
          throw new Error(
            'B8-5b cannot run: chatroach.messages has no account_id column yet ' +
            '(migration 26). This test is the ONLY thing proving the tolerant ' +
            'contract still scopes by account rather than degenerating into no ' +
            'predicate at all, so it must not be skipped silently once 26 lands.',
          );
        }

        const userId = uuid();
        const convA = onPageA(userId);
        const base = Date.now() - 600000;

        // One un-backfilled row for A (NULL -> must be included) ...
        await seedHistoricalArchivedEvent(userId, PAGE_A, 'messenger', referralBody(userId, PAGE_A, 'isoFormA'), base);
        // ... and one fully-backfilled row belonging to researcher B (populated,
        // non-matching -> must be excluded).
        await seedArchivedEvent(userId, PAGE_B, 'messenger', referralBody(userId, PAGE_B, 'isoFormB'), base + 1000);

        await guardArchived(userId, 2);
        await forceCacheMiss(convA);
        await sendMessage(makeTextResponseFor(convA, 'scoping-still-works-probe'));

        const row = await waitFor(async () => {
          const r = await getState(chatbase, userId, PAGE_A);
          return r && r.state_json && r.state_json.forms ? r : null;
        }, 30000);

        row.state_json.forms.should.include('isoFormA');   // NULL row: included
        row.state_json.forms.should.not.include('isoFormB'); // populated other account: excluded
      });

      // -------------------------------------------------------------- B8-6
      // THE REMOVAL CONDITION -- intent guard, in the half that a test can
      // actually own.
      //
      // The NULL branch is explicitly temporary, and temporary is what becomes
      // permanent by accident once the pressure that created it is gone. But note
      // carefully WHERE the removal trigger can live:
      //
      //   - "The tolerance still works"        -> a harness test. That is B8-5a.
      //   - "The tolerance is still NEEDED"    -> a PRODUCTION query. NOT a harness
      //                                           test.
      //
      // An earlier version of this test asserted that NULL account_id rows still
      // exist in the harness DB, intending to fail once the backfill completed and
      // thereby force the cleanup conversation. That was wrong, and it failed
      // immediately for the wrong reason: the harness is a FRESH database in which
      // every row is written by current code, so it has zero NULL rows BY
      // CONSTRUCTION. Production has ~106M of them. A fresh-DB row count says
      // nothing whatsoever about production's backfill progress, so the assertion
      // was a false positive dressed up as a tripwire.
      //
      // The removal trigger therefore belongs with the other production-data
      // invariants, and is specified in the
      // plan. What THIS test owns is the intent: the decision must stay written down
      // and greppable, so that whoever finds the odd-looking `OR account_id IS NULL`
      // clause finds the reasoning rather than guessing at it -- and so that
      // deleting the tolerance means deleting a documented decision on purpose,
      // not quietly tightening a WHERE clause.
      it('B8-6: the NULL-account_id tolerance keeps its documented removal condition', async () => {
        const REMOVAL_MARKER = 'NULL-ACCOUNT-ID TOLERANCE REMOVAL CONDITION';

        // Walk up to the repo root rather than hard-coding a depth. At runtime
        // __dirname is facebot/testrunner/dist, NOT facebot/testrunner -- the same
        // gotcha stack.ts:92 calls out -- so a fixed '../../' silently resolves to
        // facebot/ and this test fails on ENOENT instead of on its actual subject.
        function repoRoot(): string {
          let dir = __dirname;
          for (let i = 0; i < 6; i++) {
            if (fs.existsSync(path.join(dir, 'planning'))) return dir;
            dir = path.dirname(dir);
          }
          throw new Error(`could not locate repo root (no planning/ above ${__dirname})`);
        }
        const planPath = path.join(repoRoot(), 'planning/conversation-identity-test-plan.md');
        const plan = fs.readFileSync(planPath, 'utf-8');

        if (!plan.includes(REMOVAL_MARKER)) {
          throw new Error(
            `The tolerant NULL-account_id contract must stay documented: expected the ` +
            `marker "${REMOVAL_MARKER}" in ${planPath}.\n` +
            'If you removed the tolerance deliberately, delete B8-5a and this test in ' +
            'the same change and tighten B8-5b to the strict contract. If you removed ' +
            'the DOCUMENTATION but kept the clause, put it back -- an undocumented ' +
            'permanent-looking migration hack is exactly what this guards against.',
          );
        }

        // And the condition must still name the observable that decides it, so the
        // marker cannot decay into a bare heading.
        plan.should.include('account_id IS NULL');
      });
    });

    // ---------------------------------------------------------------- B10-8
    // A tuple-less event must still advance the conversation -- degraded to a
    // replay, never an error. This is what makes the no-fallback rule safe to
    // ship: refusing to touch the cache must not refuse to serve the participant.
    it('B10-8: a synthetic event with no platform still advances the conversation', async () => {
      const userId = uuid();
      const conv = onPageA(userId);
      const fields = getFields('forms/isoFormA.json');

      await sendMessage(makeReferralFor(conv, 'isoFormA'));
      await flowMaster(conv, [[ok, fields[0], []]]);

      // WAIT FOR THE ARCHIVE FIRST -- this is a non-vacuity guard, in the same
      // spirit as B8's, and without it this test measures a race instead of its
      // subject.
      //
      // A tuple-less event MUST NOT touch the cache (B10-4/B10-5), so it is
      // served by a REPLAY of chatroach.messages. If the scribble messages sink has
      // not archived the referral yet, that replay returns an EMPTY log, the state
      // reconstructs as START, and machine.js's `_handleExternalEvent` takes its
      //
      //     if (state.state === 'START') return _blankStart(nxt)
      //
      // branch -- which calls getMetadata() on an event with no referral ref, so
      // `md.form` falls through to FALLBACK_FORM and the conversation is switched
      // onto survey '305'. That is exactly the observed failure:
      // `expected '305' to equal 'isoFormA'`.
      //
      // NOT ONLY A TEST BUG -- see the note in the README. The same window exists
      // in production: "refuse the cache, degrade to a replay" is only as
      // safe as the archive is current, and inside the archive lag a tuple-less
      // synthetic silently re-enters the participant on the fallback survey rather
      // than erroring. Making the harness wait keeps THIS test on its own subject;
      // the production exposure is reported separately.
      await waitFor(async () => {
        const n = await countMessages(chatbase, userId);
        return n >= 2 ? n : null;
      }, 30000).catch(async () => {
        throw new Error(
          `B10-8: the archive never caught up for user ${userId} (found ` +
          `${await countMessages(chatbase, userId)} rows in chatroach.messages, wanted >= 2). ` +
          'A tuple-less event is served by REPLAY, so with an empty log this test ' +
          'would assert against a state reconstructed from nothing.',
        );
      });

      // A synthetic event carrying NEITHER platform NOR account_id -- the shape
      // replybot's own machine_report posts today (lib/index.js:14-28).
      await sendMessage(makeSyntheticRaw({
        user: userId,
        page: PAGE_A,
        event: { type: 'external', value: { type: 'moviehouse:play', id: 'noop' } },
      }));

      // The conversation must still be alive and still on its own form.
      const row = await waitFor(async () => {
        const s = await getState(chatbase, userId, PAGE_A);
        return s ? s : null;
      }, 30000);
      row.current_state.should.not.equal('ERROR');
      row.state_json.forms.slice(-1)[0].should.equal('isoFormA');
    });
  });
});
