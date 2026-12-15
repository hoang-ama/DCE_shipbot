import { createHash, timingSafeEqual } from 'node:crypto';

export function verifyZaloWebhookSignature(input: {
  payload: any;
  rawBody?: Buffer | string;
  signature?: string;
  appSecret?: string;
  expectedAppId: string;
}): boolean {
  const appId = typeof input.payload?.app_id === 'string' ? input.payload.app_id.trim() : '';
  const timestamp = input.payload?.timestamp == null ? '' : String(input.payload.timestamp).trim();
  const secret = String(input.appSecret || '').trim();
  const expectedAppId = String(input.expectedAppId || '').trim();
  const signature = String(input.signature || '').trim().replace(/^mac\s*=\s*/i, '').toLowerCase();
  const body = input.rawBody == null ? '' : Buffer.isBuffer(input.rawBody) ? input.rawBody.toString('utf8') : input.rawBody;
  if (!appId || !expectedAppId || appId !== expectedAppId || !timestamp || !secret || !body || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHash('sha256').update(appId + body + timestamp + secret, 'utf8').digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
