import r2 from 'r2';
import crypto from 'crypto';
import { PROVIDER_WEBHOOK_TOKEN_KEY } from './seed-db';

interface Message {
  source: 'synthetic' | string;
  [key: string]: any;
}

interface Response {
  body?: {
    error?: string;
  };
}

const botserverUrl = (): string => process.env.BOTSERVER_URL || 'http://localhost:3000';

/** The token hermes expects for a partner-provider account: hex(HMAC-SHA256(key, accountId)). */
export function webhookToken(accountId: string, key: string = PROVIDER_WEBHOOK_TOKEN_KEY): string {
  return crypto.createHmac('sha256', key).update(accountId).digest('hex');
}

export interface PartnerPostOptions {
  /** Send this token verbatim instead of deriving one; null sends none. */
  token?: string | null;
  /** Where the token goes: the X-Vlab-Webhook-Token header or the last path segment. */
  tokenAt?: 'header' | 'path';
  /** Turn only: X-Turn-Hook-Subscription; null omits the header. Defaults to 'whatsapp'. */
  subscription?: string | null;
}

export interface PartnerPostResult {
  status: number;
  text: string;
}

/** POST a webhook body to hermes' /{route}/{accountId}, authenticated with the derived token. */
async function postPartnerWebhook(
  route: 'turn' | '360dialog',
  accountId: string,
  body: any,
  opts: PartnerPostOptions,
  defaultTokenAt: 'header' | 'path',
): Promise<PartnerPostResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = opts.token === undefined ? webhookToken(accountId) : opts.token;
  const tokenAt = opts.tokenAt ?? defaultTokenAt;

  let url = `${botserverUrl()}/${route}/${encodeURIComponent(accountId)}`;
  if (token !== null && tokenAt === 'path') url += `/${encodeURIComponent(token)}`;
  if (token !== null && tokenAt === 'header') headers['X-Vlab-Webhook-Token'] = token;

  if (route === 'turn') {
    const subscription = opts.subscription === undefined ? 'whatsapp' : opts.subscription;
    if (subscription !== null) headers['X-Turn-Hook-Subscription'] = subscription;
  }

  const res: any = await r2.post(url, { body: JSON.stringify(body), headers }).response;
  return { status: res.status, text: await res.text() };
}

/**
 * POST a Turn-shaped webhook body to /turn/{accountId}. The token goes in the
 * path by default, the setup documentation/turn-whatsapp.md recommends.
 */
export function postTurnWebhook(accountId: string, body: any, opts: PartnerPostOptions = {}): Promise<PartnerPostResult> {
  return postPartnerWebhook('turn', accountId, body, opts, 'path');
}

/**
 * POST a Cloud API webhook body to /360dialog/{accountId}. The token goes in the
 * header by default, the setup documentation/360dialog-whatsapp.md recommends.
 */
export function postD360Webhook(accountId: string, body: any, opts: PartnerPostOptions = {}): Promise<PartnerPostResult> {
  return postPartnerWebhook('360dialog', accountId, body, opts, 'header');
}

const sendMessage = async function (message: Message): Promise<Response> {
  const BOTSERVER_URL = botserverUrl();
  let json: any;
  let url: string;
  const {source} = message;

  if (source === 'turn' || source === '360dialog') {
    // Partner builders (mox.ts) produce { source, accountId, body }; only `body`
    // goes on the wire. A rejected webhook fails the test here, where the
    // cause is visible, rather than as a later poll timeout.
    const post = source === 'turn' ? postTurnWebhook : postD360Webhook;
    const { status, text } = await post(message.accountId, message.body);
    if (status !== 200) {
      throw new Error(`POST /${source}/${message.accountId} answered ${status}: ${text}`);
    }
    return {};
  }

  switch (source) {
    case 'synthetic':
      url = `${BOTSERVER_URL}/synthetic`;
      json = message;
      break;

    case 'whatsapp':
      // WhatsApp builders already produce the full { entry: [...] } webhook body.
      url = `${BOTSERVER_URL}/whatsapp`;
      json = message;
      break;

    default:
      url = `${BOTSERVER_URL}/webhooks`;
      json = { entry: [message] };
  }

  const res = await r2.post(url, { json }).response;

  if (res.body && res.body.error) {
    throw new Error(res.body.error);
  }
  return res;
};

export default sendMessage;
