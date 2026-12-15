import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOAIntervention } from '../src/chatbot/conversation/handover/service';
import { clearHumanPause, getHumanPauseUntil, HUMAN_PAUSE_MS, setHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';
import { markBotSentMessage } from '../src/modules/zalo/messaging/outbound-tracking';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { inMemoryMessages } from '../src/modules/customer/state';
import { getLinkedZaloIds, linkZaloIds } from '../src/modules/zalo/messaging/outbound-tracking';

test('only an authenticated OA admin event pauses its recipient; message text cannot override admin_id', async () => {
  const user = `handover-${Date.now()}-a`;
  markBotSentMessage(user, 'Giống câu bot vừa gửi');
  await handleOAIntervention({
    eventName: 'oa_send_text', adminId: 'staff-1', recipient: { id: user },
    message: { msg_id: `m-${user}`, text: 'Giống câu bot vừa gửi' }, timestamp: Date.now(), oaId: 'oa-1',
  });
  const deadline = await getHumanPauseUntil([user]);
  assert.ok(deadline && deadline > Date.now());
  assert.equal(zaloUserSessions.get(user)?.humanTakeover, true);
  assert.equal(inMemoryCustomers.get(user)?.human_takeover, true);
  assert.equal(inMemoryCustomers.get(user)?.human_pause_until, new Date(deadline!).toISOString());
  await clearHumanPause([user]);
});

test('unauthenticated admin, OA API/unknown, and status events do not start a pause', async () => {
  const user = `handover-${Date.now()}-b`;
  const base = { event_name: 'oa_send_text', sender: { id: 'oa', admin_id: 'staff-2' }, recipient: { id: user }, message: { msg_id: 'x' }, timestamp: Date.now() };
  await handleZaloConversationEvent(base, { authenticated: false });
  assert.equal(await getHumanPauseUntil([user]), undefined);
  await handleZaloConversationEvent({ ...base, sender: { id: 'oa' } }, { authenticated: true });
  await handleZaloConversationEvent({ ...base, event_name: 'user_seen_message' }, { authenticated: true });
  assert.equal(await getHumanPauseUntil([user]), undefined);
});

test('duplicate admin webhooks do not extend deadline; identical text without message ID is not deduplicated', async () => {
  const user = `handover-${Date.now()}-c`;
  const timestamp = Date.now();
  const event = { eventName: 'oa_send_text', adminId: 'staff-3', recipient: { id: user }, message: { msg_id: `duplicate-${user}`, text: 'hello' }, timestamp, oaId: 'oa-3' };
  await handleOAIntervention(event);
  const initial = await getHumanPauseUntil([user]);
  await handleOAIntervention(event);
  assert.equal(await getHumanPauseUntil([user]), initial);
  await handleOAIntervention({ ...event, message: { text: 'hello' }, timestamp: Date.now() + 10 });
  assert.ok((await getHumanPauseUntil([user]))! >= initial!);
  assert.equal(HUMAN_PAUSE_MS, 30 * 60 * 1000);
  const beforeDuplicate = inMemoryMessages.filter((message) => message.user_id === user && message.sender === 'agent').length;
  await handleOAIntervention(event);
  const afterDuplicate = inMemoryMessages.filter((message) => message.user_id === user && message.sender === 'agent').length;
  assert.equal(afterDuplicate, beforeDuplicate, 'a duplicate OA event must not create a second CRM interaction');
  await clearHumanPause([user]);
});

test('late OA admin webhook with an expired 30-minute window does not restart handover', async () => {
  const user = `handover-${Date.now()}-stale`;
  await handleOAIntervention({
    eventName: 'oa_send_text', adminId: 'staff-stale', recipient: { id: user },
    message: { msg_id: `stale-${user}`, text: 'old event' }, timestamp: Date.now() - HUMAN_PAUSE_MS - 60_000, oaId: 'oa-stale',
  });
  assert.equal(await getHumanPauseUntil([user]), undefined);
});

test('pause deadline uses max rather than shortening an existing customer deadline', async () => {
  const user = `handover-${Date.now()}-d`;
  const later = Date.now() + 120_000;
  await setHumanPauseUntil([user], later);
  const result = await setHumanPauseUntil([user], Date.now() + 30_000);
  assert.ok(result >= later);
  await clearHumanPause([user]);
});

test('pause follows customer aliases without affecting a different customer', async () => {
  const customer = `handover-alias-${Date.now()}`;
  const appId = `${customer}-app`;
  const other = `${customer}-other`;
  linkZaloIds(customer, appId);
  await setHumanPauseUntil([customer], Date.now() + 90_000);
  assert.ok((await getHumanPauseUntil(getLinkedZaloIds(appId)))! > Date.now());
  assert.equal(await getHumanPauseUntil([other]), undefined);
  await clearHumanPause([customer, appId]);
});
