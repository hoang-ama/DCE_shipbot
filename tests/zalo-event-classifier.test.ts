import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { classifyZaloEvent, normalizeZaloId } from '../src/modules/zalo/event-classifier';
import { verifyZaloWebhookSignature } from '../src/modules/zalo/webhook-signature';

test('Zalo event classifier distinguishes customer, OA admin, unknown OA and status events', () => {
  assert.equal(classifyZaloEvent({ event_name: 'user_send_text', sender: { id: 'cust' } }), 'CUSTOMER');
  assert.equal(classifyZaloEvent({ event_name: 'oa_send_image', sender: { admin_id: 'admin' } }), 'OA_ADMIN');
  assert.equal(classifyZaloEvent({ event_name: 'oa_send_text', sender: { admin_id: 0 } }), 'OA_API_OR_UNKNOWN');
  assert.equal(classifyZaloEvent({ event_name: 'user_received_message' }), 'STATUS_EVENT');
  assert.equal(classifyZaloEvent({ event_name: 'unrecognized' }), 'UNKNOWN');
  assert.equal(normalizeZaloId(9007199254740992), '');
  assert.equal(normalizeZaloId(' 9007199254740992 '), '9007199254740992');
});

test('direct OA webhook authentication validates the Zalo signature using raw JSON bytes', () => {
  const body = Buffer.from('{"app_id":"app-1","event_name":"oa_send_text","timestamp":"1700000000000"}');
  const appId = 'app-1';
  const timestamp = '1700000000000';
  const secret = 'test-secret';
  const signature = createHash('sha256').update(appId + body.toString('utf8') + timestamp + secret).digest('hex');
  assert.equal(verifyZaloWebhookSignature({ payload: JSON.parse(body.toString()), rawBody: body, signature: `mac = ${signature}`, appSecret: secret, expectedAppId: appId }), true);
  assert.equal(verifyZaloWebhookSignature({ payload: JSON.parse(body.toString()), rawBody: body, signature: '0'.repeat(64), appSecret: secret, expectedAppId: appId }), false);
  assert.equal(verifyZaloWebhookSignature({ payload: JSON.parse(body.toString()), rawBody: body, signature, appSecret: '', expectedAppId: appId }), false);
  assert.equal(verifyZaloWebhookSignature({ payload: JSON.parse(body.toString()), rawBody: body, signature, appSecret: secret, expectedAppId: 'other-app' }), false);
  assert.equal(verifyZaloWebhookSignature({ payload: JSON.parse(body.toString()), signature, appSecret: secret, expectedAppId: appId }), false);
});
