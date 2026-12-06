/// <reference types="node" />
import { GenericContainer, Wait } from 'testcontainers';
import { Stack } from './stack';

import http from 'http';

// A bare PUT to the S3 gateway, which accepts unsigned requests when no
// identities are configured.
function put(url: string, body?: Buffer, contentType?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { 'Content-Length': body ? body.length : 0 };
    if (contentType) headers['Content-Type'] = contentType;
    const req = http.request(url, { method: 'PUT', headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => { text += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode || 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Stores an asset's bytes where the reconciler reads them: bucket `media`,
 * key `a/<asset id>` (dashboard-server media.core storageKeyFor).
 */
export async function putAssetBytes(stack: Stack, assetId: string, bytes: Buffer, contentType: string): Promise<void> {
  // The gateway listens before its filer is up; retry the bucket until it is.
  let last = '';
  for (let i = 0; ; i++) {
    const made = await put(`${stack.s3Url}/media`).catch((e: Error) => ({ status: 0, text: e.message }));
    if (made.status === 200 || made.status === 409) break;
    last = `${made.status} ${made.text}`;
    if (i === 60) throw new Error(`putAssetBytes: bucket not created (${last})`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const res = await put(`${stack.s3Url}/media/a/${assetId}`, bytes, contentType);
  if (res.status !== 200) throw new Error(`putAssetBytes: ${res.status} ${res.text}`);
}

/**
 * Runs dashboard-server's reconciler once for one account (node
 * scripts/media-reconcile.js --account <id>, the pass the credentials hook
 * queues in process) and returns its log. Throws if it does not complete.
 */
export async function reconcileAccount(stack: Stack, accountId: string): Promise<string> {
  const container = await new GenericContainer(stack.reconcilerImage)
    .withNetwork(stack.network)
    .withEnvironment(stack.reconcilerEnv)
    .withCommand(['node', 'scripts/media-reconcile.js', '--account', accountId])
    .withWaitStrategy(Wait.forOneShotStartup())
    .withStartupTimeout(60000)
    .start();

  const stream = (await container.logs()) as any;
  const logs = await new Promise<string>((resolve) => {
    let out = '';
    stream.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    stream.on('end', () => resolve(out));
    setTimeout(() => resolve(out), 2000);
  });
  await container.stop();

  if (!/run complete/.test(logs)) throw new Error(`reconciler did not complete:\n${logs}`);
  return logs;
}
