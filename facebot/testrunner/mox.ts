import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { PAGE_A, WHATSAPP_PHONE_NUMBER_ID, ACCOUNT_PLATFORM, WA_TURN, WA_D360 } from './seed-db';
import { Conversation } from './conversation';

// translate-typeform has no TypeScript types
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { translator, addCustomType } = require('@vlab-research/translate-typeform');

// Alias for backward compatibility. PAGE_A is the default Messenger page;
// existing 40+ tests hardcode this id and rely on it as the default account.
export const PAGE_ID = PAGE_A;

export interface QuickReply {
  content_type: string;
  title?: string;
  payload?: string;
}

export interface Button {
  type: string;
  title: string;
  payload: string;
}

export interface Field {
  metadata?: string;
  text?: string;
  quick_replies?: QuickReply[];
  attachment?: {
    type: string;
    payload: {
      template_type?: string;
      text?: string;
      buttons?: Button[];
      [key: string]: any;
    };
  };
  [key: string]: any;
}

export interface SyntheticEvent {
  type: string;
  value: Record<string, any>;
}

export function fieldsFromForm(form: any): Field[] {
  return form.fields.map(addCustomType).map((f: any) => translator(f).message);
}

export function getFields(path: string): Field[] {
  return fieldsFromForm(JSON.parse(fs.readFileSync(path, 'utf-8')));
}

function baseMessage(userId: string, extra: any, time = Date.now(), pageId = PAGE_ID): any {
  return {
    id: uuidv4(),
    time,
    messaging: [{
      sender: { id: userId },
      recipient: { id: pageId },
      timestamp: time,
      ...extra,
    }],
  };
}

export function makeReferral(userId: string, formId: string, time = Date.now(), pageId = PAGE_ID): any {
  return {
    id: uuidv4(),
    time,
    messaging: [{
      recipient: { id: pageId },
      timestamp: Date.now(),
      sender: { id: userId },
      referral: {
        ref: `form.${formId}`,
        source: 'SHORTLINK',
        type: 'OPEN_THREAD',
      },
    }],
  };
}

// Emit an echo (inversion of sender/recipient). The account parameter MUST be the
// account the conversation is running on. Passing the wrong one stamps the echo with
// the wrong page, which corrupts the very state a two-account test is measuring.
// Tip: prefer makeEchoFor(conv, message, time) to avoid this footgun.
export function makeEcho(message: Field, userId: string, time = Date.now(), pageId = PAGE_ID): any {
  const extra = {
    sender: { id: pageId },
    recipient: { id: userId },
    message: {
      is_echo: true,
      metadata: message.metadata,
      text: message.text ?? message.attachment?.payload?.text,
    },
  };
  // Note: baseMessage's sender/recipient are overwritten by the spread of extra.
  // The sender here is the PAGE (account), and recipient is the USER (echo inversion).
  return baseMessage(userId, extra, time);
}

export function makePostback(message: Field, userId: string, idx: number, time = Date.now(), pageId = PAGE_ID): any {
  if (message.attachment?.payload?.buttons) {
    const button = message.attachment.payload.buttons[idx];
    const postback = { payload: button.payload, title: button.title };
    return baseMessage(userId, { postback }, time, pageId);
  }
  if (message.quick_replies) {
    const payload = message.quick_replies[idx].payload;
    const qr = { quick_reply: { payload } };
    return baseMessage(userId, { message: qr }, time, pageId);
  }
  throw new Error('makePostback: field has neither buttons nor quick_replies');
}

export function makeQR(message: Field, userId: string, idx: number, time = Date.now(), pageId = PAGE_ID): any {
  if (!message.quick_replies) {
    throw new Error('makeQR: field has no quick_replies');
  }
  const payload = message.quick_replies[idx].payload;
  const qr = { quick_reply: { payload } };
  return baseMessage(userId, { message: qr }, time, pageId);
}

export function makeTextResponse(userId: string, text: string, time = Date.now(), pageId = PAGE_ID): any {
  return baseMessage(userId, { message: { text } }, time, pageId);
}

// Emit a synthetic event with the full account envelope.
// The platform is derived from the account id; pass explicitly only if the account
// belongs to an unseen platform (which should not happen in the test suite).
// Keeps 'page' as a deprecated alias.
export function makeSynthetic(userId: string, event: SyntheticEvent, accountId = PAGE_A, platform?: string): any {
  const plat = platform || ACCOUNT_PLATFORM[accountId];
  if (!plat) {
    throw new Error(
      `makeSynthetic: unknown account '${accountId}'. Seeded accounts are: ` +
      Object.keys(ACCOUNT_PLATFORM).join(', ')
    );
  }
  return {
    user: userId,
    source: 'synthetic',
    account_id: accountId,
    page: accountId,
    platform: plat,
    event,
  };
}

// Post a deliberately malformed synthetic body untouched through the synthetic
// routing path (source: 'synthetic'), for testing rejection and accept-but-not-require
// rollout steps. This is how we test that Hermes rejects incomplete events (missing
// account_id or platform), and that the pre-rejection "accept and stamp" phase is
// non-breaking for legacy posters that don't send the fields yet.
export function makeSyntheticRaw(body: any): any {
  return {
    source: 'synthetic',
    ...body,
  };
}

export function makeHandover(
  userId: string,
  newOwnerAppId: string,
  previousOwnerAppId: string,
  metadata: Record<string, any>,
  time = Date.now(),
  pageId = PAGE_ID,
): any {
  return baseMessage(userId, {
    pass_thread_control: {
      new_owner_app_id: newOwnerAppId,
      previous_owner_app_id: previousOwnerAppId,
      metadata: JSON.stringify(metadata),
    },
  }, time, pageId);
}

export function makeNotify(userId: string, payload: string, time = Date.now(), pageId = PAGE_ID): any {
  const extra = {
    optin: {
      type: 'one_time_notif_req',
      payload,
      one_time_notif_token: 'FOOBAR',
    },
  };
  return baseMessage(userId, extra, time, pageId);
}

export const _baseMessage = baseMessage;

// --- WhatsApp Cloud API webhook builders ---
// These produce the { entry: [ { changes: [ { value: { messages: [...] } } ] } ] }
// shape Hermes' /whatsapp handler consumes, tagged source:'whatsapp' so
// sender.ts routes them there. The account is the seeded phone_number_id.

export const WA_PHONE_NUMBER_ID = WHATSAPP_PHONE_NUMBER_ID;

function waEnvelope(userId: string, message: any, phoneNumberId = WA_PHONE_NUMBER_ID): any {
  return {
    source: 'whatsapp',
    entry: [{
      id: 'WABA_TEST',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
          contacts: [{ profile: { name: 'Tester' }, wa_id: userId }],
          messages: [message],
        },
      }],
    }],
  };
}

export function makeWhatsAppReferral(userId: string, formId: string, time = Date.now(), phoneNumberId = WA_PHONE_NUMBER_ID): any {
  return waEnvelope(userId, {
    from: userId,
    id: uuidv4(),
    timestamp: Math.floor(time / 1000),
    type: 'text',
    text: { body: `start ${formId}` },
    referral: { ref: `form.${formId}`, source: 'ctwa', type: 'OPEN' },
  }, phoneNumberId);
}

export function makeWhatsAppText(userId: string, text: string, time = Date.now(), phoneNumberId = WA_PHONE_NUMBER_ID): any {
  return waEnvelope(userId, {
    from: userId,
    id: uuidv4(),
    timestamp: Math.floor(time / 1000),
    type: 'text',
    text: { body: text },
  }, phoneNumberId);
}

export function makeWhatsAppTextStart(userId: string, formId: string, time = Date.now(), phoneNumberId = WA_PHONE_NUMBER_ID): any {
  return waEnvelope(userId, {
    from: userId,
    id: uuidv4(),
    timestamp: Math.floor(time / 1000),
    type: 'text',
    text: { body: `form.${formId}` },
  }, phoneNumberId);
}

// Answer a multiple-choice field via a WhatsApp interactive reply. The reply
// title must be the field's choice LABEL — the machine validates choice answers
// against labels, and the normalizer maps button_reply.title to payload.value.
export function makeWhatsAppReply(field: Field, userId: string, idx: number, time = Date.now(), phoneNumberId = WA_PHONE_NUMBER_ID): any {
  if (!field.quick_replies) {
    throw new Error('makeWhatsAppReply: field has no quick_replies');
  }
  const qr = field.quick_replies[idx];
  return waEnvelope(userId, {
    from: userId,
    id: uuidv4(),
    timestamp: Math.floor(time / 1000),
    type: 'interactive',
    interactive: {
      type: 'button_reply',
      button_reply: { id: qr.payload || String(idx), title: qr.title || '' },
    },
  }, phoneNumberId);
}

// Answer a field shown as a WhatsApp list (more choices than buttons allow).
export function makeWhatsAppListReply(field: Field, userId: string, idx: number, time = Date.now(), phoneNumberId = WA_PHONE_NUMBER_ID): any {
  const qr = choice(field, idx, 'makeWhatsAppListReply');
  return waEnvelope(userId, {
    from: userId,
    id: uuidv4(),
    timestamp: Math.floor(time / 1000),
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: qr.payload || String(idx), title: qr.title || '' } },
  }, phoneNumberId);
}

export interface WhatsAppStatusError {
  code: number;
  title: string;
  message?: string;
}

// A Cloud API status item: the recipient is at the top-level recipient_id.
export function makeWhatsAppStatus(
  userId: string,
  status: 'sent' | 'delivered' | 'read' | 'failed',
  opts: { errors?: WhatsAppStatusError[]; time?: number } = {},
  phoneNumberId = WA_PHONE_NUMBER_ID,
): any {
  const item: any = {
    id: `wamid.${uuidv4()}`,
    status,
    timestamp: String(Math.floor((opts.time ?? Date.now()) / 1000)),
    recipient_id: userId,
  };
  if (opts.errors) item.errors = opts.errors;
  const env = waEnvelope(userId, null, phoneNumberId);
  const value = env.entry[0].changes[0].value;
  delete value.messages;
  delete value.contacts;
  value.statuses = [item];
  return env;
}

// --- Turn.io webhook builders ---
// Turn delivers the on-premise WhatsApp shape: top-level contacts[], messages[]
// and statuses[], with no entry/changes envelope and no metadata, so the account
// is only in the URL (POST /turn/{account_id}). Message items are the same as a
// Cloud API value.messages[] item. Samples: https://whatsapp.turn.io/docs/api/webhooks.md
//
// Each builder returns { source: 'turn', accountId, body }; sender.ts posts
// `body` with the account's webhook token. Use postTurnWebhook directly to send
// a bad or missing token.

export interface TurnWebhook {
  source: 'turn';
  accountId: string;
  body: any;
}

function turnMessage(userId: string, message: any, accountId = WA_TURN): TurnWebhook {
  return {
    source: 'turn',
    accountId,
    body: {
      contacts: [{ profile: { name: 'Tester' }, wa_id: userId }],
      messages: [{ from: userId, id: uuidv4(), ...message }],
    },
  };
}

// Turn sends timestamps as seconds, in a string.
const turnTs = (time: number): string => String(Math.floor(time / 1000));

export function makeTurnText(userId: string, text: string, time = Date.now(), accountId = WA_TURN): TurnWebhook {
  return turnMessage(userId, { timestamp: turnTs(time), type: 'text', text: { body: text } }, accountId);
}

// First message of a click-to-WhatsApp ad. Turn does not document `referral`;
// this assumes it forwards the on-premise one unchanged (turn-integration.md §2.2).
export function makeTurnReferral(userId: string, formId: string, time = Date.now(), accountId = WA_TURN): TurnWebhook {
  return turnMessage(userId, {
    timestamp: turnTs(time),
    type: 'text',
    text: { body: `start ${formId}` },
    referral: {
      source_url: 'https://fb.me/test',
      source_id: '120200000000000000',
      source_type: 'ad',
      headline: 'Take our survey',
      body: 'Tap to start',
      ref: `form.${formId}`,
    },
  }, accountId);
}

function choice(field: Field, idx: number, builder: string): QuickReply {
  if (!field.quick_replies || !field.quick_replies[idx]) {
    throw new Error(`${builder}: field has no quick_reply at index ${idx}`);
  }
  return field.quick_replies[idx];
}

// The reply title must be the choice LABEL: the machine validates choice
// answers against labels (see makeWhatsAppReply).
export function makeTurnButtonReply(field: Field, userId: string, idx: number, time = Date.now(), accountId = WA_TURN): TurnWebhook {
  const qr = choice(field, idx, 'makeTurnButtonReply');
  return turnMessage(userId, {
    timestamp: turnTs(time),
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: qr.payload || String(idx), title: qr.title || '' } },
  }, accountId);
}

export function makeTurnListReply(field: Field, userId: string, idx: number, time = Date.now(), accountId = WA_TURN): TurnWebhook {
  const qr = choice(field, idx, 'makeTurnListReply');
  return turnMessage(userId, {
    timestamp: turnTs(time),
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: qr.payload || String(idx), title: qr.title || '' } },
  }, accountId);
}

export interface TurnError {
  code: number;
  title: string;
  details?: string;
  href?: string;
}

// A status item as Turn sends it: the recipient is ONLY at message.recipient_id,
// never at the top-level recipient_id the Cloud API uses.
export function makeTurnStatus(
  userId: string,
  status: 'sent' | 'delivered' | 'read' | 'failed',
  opts: { messageId?: string; errors?: TurnError[]; time?: number } = {},
  accountId = WA_TURN,
): TurnWebhook {
  const item: any = {
    id: opts.messageId || uuidv4(),
    status,
    timestamp: turnTs(opts.time ?? Date.now()),
    message: { recipient_id: userId },
  };
  if (opts.errors) item.errors = opts.errors;
  return { source: 'turn', accountId, body: { statuses: [item] } };
}

// --- Conversation-aware convenience builders ---
// These dispatch to the appropriate builder (Messenger or WhatsApp) based on
// the conversation's platform. Use these in two-account tests to avoid repeating
// if/else logic on every step.

export function makeReferralFor(conv: Conversation, formId: string, time = Date.now()): any {
  if (conv.platform === 'whatsapp') {
    return makeWhatsAppReferral(conv.userId, formId, time, conv.accountId);
  } else {
    return makeReferral(conv.userId, formId, time, conv.accountId);
  }
}

export function makeTextResponseFor(conv: Conversation, text: string, time = Date.now()): any {
  if (conv.platform === 'whatsapp') {
    return makeWhatsAppText(conv.userId, text, time, conv.accountId);
  } else {
    return makeTextResponse(conv.userId, text, time, conv.accountId);
  }
}

export function makePostbackFor(field: Field, conv: Conversation, idx: number, time = Date.now()): any {
  if (conv.platform === 'whatsapp') {
    return makeWhatsAppReply(field, conv.userId, idx, time, conv.accountId);
  } else {
    return makePostback(field, conv.userId, idx, time, conv.accountId);
  }
}

export function makeQRFor(field: Field, conv: Conversation, idx: number, time = Date.now()): any {
  if (conv.platform === 'whatsapp') {
    return makeWhatsAppReply(field, conv.userId, idx, time, conv.accountId);
  } else {
    return makeQR(field, conv.userId, idx, time, conv.accountId);
  }
}

export function makeEchoFor(message: Field, conv: Conversation, time = Date.now()): any {
  return makeEcho(message, conv.userId, time, conv.accountId);
}

export function makeSyntheticFor(conv: Conversation, event: SyntheticEvent): any {
  return makeSynthetic(conv.userId, event, conv.accountId, conv.platform);
}

// --- 360dialog webhooks ---
//
// 360dialog forwards Meta's Cloud API webhook unchanged, so a 360dialog body is
// any makeWhatsApp* body whose phone_number_id is the 360dialog number. This
// wraps one for POST /360dialog/{accountId}; `accountId` defaults to the number
// in the body, and differs from it only to test a misrouted webhook.

export interface D360Webhook {
  source: '360dialog';
  accountId: string;
  body: any;
}

export function asD360(waMessage: any, accountId?: string): D360Webhook {
  const { source: _source, ...body } = waMessage;
  const inBody = body.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
  return { source: '360dialog', accountId: accountId ?? inBody ?? WA_D360, body };
}
