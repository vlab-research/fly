import r2 from 'r2';
import crypto from 'crypto';
import { TURN_WEBHOOK_SECRET } from './seed-db';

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

/** Turn's X-Turn-Hook-Signature: base64(HMAC-SHA256(raw body, secret)). */
export function turnSignature(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

export interface TurnPostOptions {
  /** HMAC secret to sign with. Defaults to the one hermes is configured with. */
  secret?: string;
  /** Send this header value verbatim instead of computing one; null omits the header. */
  signature?: string | null;
  /** X-Turn-Hook-Subscription; null omits the header. Defaults to 'whatsapp'. */
  subscription?: string | null;
}

export interface TurnPostResult {
  status: number;
  text: string;
}

/**
 * POST a Turn-shaped webhook body to hermes' /turn/{accountId}, signed the way
 * Turn signs it. The body is serialized once and those exact bytes are both
 * signed and sent: re-serializing between the two would change the HMAC input.
 */
export async function postTurnWebhook(
  accountId: string,
  body: any,
  opts: TurnPostOptions = {},
): Promise<TurnPostResult> {
  const raw = JSON.stringify(body);
  const headers: Record<string, string> = { 'content-type': 'application/json' };

  const signature = opts.signature === undefined
    ? turnSignature(raw, opts.secret ?? TURN_WEBHOOK_SECRET)
    : opts.signature;
  if (signature !== null) headers['X-Turn-Hook-Signature'] = signature;

  const subscription = opts.subscription === undefined ? 'whatsapp' : opts.subscription;
  if (subscription !== null) headers['X-Turn-Hook-Subscription'] = subscription;

  const res: any = await r2.post(`${botserverUrl()}/turn/${encodeURIComponent(accountId)}`, { body: raw, headers }).response;
  return { status: res.status, text: await res.text() };
}

const sendMessage = async function (message: Message): Promise<Response> {
  const BOTSERVER_URL = botserverUrl();
  let json: any;
  let url: string;
  const {source} = message;

  if (source === 'turn') {
    // Turn builders (mox.ts) produce { source, accountId, body }; only `body`
    // goes on the wire. A rejected Turn webhook fails the test here, where the
    // cause is visible, rather than as a later poll timeout.
    const { status, text } = await postTurnWebhook(message.accountId, message.body);
    if (status !== 200) {
      throw new Error(`POST /turn/${message.accountId} answered ${status}: ${text}`);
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
