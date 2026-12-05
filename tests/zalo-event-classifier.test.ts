import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { classifyZaloEvent, normalizeZaloId } from '../src/modules/zalo/event-classifier';
import { verifyZaloWebhookSignature } from '../src/modules/zalo/webhook-signature';

test('Zalo event classifier separates customer, staff, unknown OA, status, and unknown events', () => {
  assert.equal(classifyZaloEvent({ event_name: 'user_send_text' }), 'CUSTOMER');
  assert.equal(classifyZaloEvent({ event_name: 'oa_send_image', sender: { admin_id: 'staff' } }), 'OA_ADMIN');
  assert.equal(classifyZaloEvent({ event_name: 'oa_send_text', sender: { admin_id: '0' } }), 'OA_API_OR_UNKNOWN');
  assert.equal(classifyZaloEvent({ event_name: 'user_received_message' }), 'STATUS_EVENT');
  assert.equal(classifyZaloEvent({ event_name: 'other' }), 'UNKNOWN');
  assert.equal(normalizeZaloId(' 9007199254740992 '), '9007199254740992');
  assert.equal(normalizeZaloId(9007199254740992), '');
});

test('direct OA event authentication uses raw body and Zalo X-ZEvent-Signature formula', () => {
  const rawBody = Buffer.from('{"app_id":"app","event_name":"oa_send_text","timestamp":"1700000000000"}');
  const signature = createHash('sha256').update(`app${rawBody.toString('utf8')}1700000000000secret`).digest('hex');
  const payload = JSON.parse(rawBody.toString());
  assert.equal(verifyZaloWebhookSignature({ payload, rawBody, signature, appSecret: 'secret' }), true);
  assert.equal(verifyZaloWebhookSignature({ payload, rawBody, signature: '0'.repeat(64), appSecret: 'secret' }), false);
  assert.equal(verifyZaloWebhookSignature({ payload, rawBody, signature, appSecret: '' }), false);
});
