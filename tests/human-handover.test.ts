import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOAIntervention } from '../src/modules/handover/service';
import { clearHumanPause, getHumanPauseUntil, HUMAN_PAUSE_MS, setHumanPauseUntil } from '../src/modules/handover/pause';
import { markBotSentMessage } from '../src/modules/zalo/outbound-tracking';
import { zaloUserSessions } from '../src/modules/conversation/state';
import { inMemoryCustomers } from '../src/modules/customer/state';

test('valid OA admin event pauses the customer even when its text matches a bot outbound', async () => {
  const user = `handover-${Date.now()}-a`;
  markBotSentMessage(user, 'same content');
  await handleOAIntervention({ eventName: 'oa_send_text', adminId: 'staff-1', recipient: { id: user }, message: { msg_id: `m-${user}`, text: 'same content' }, timestamp: Date.now(), oaId: 'oa-1' });
  const deadline = await getHumanPauseUntil([user]);
  assert.ok(deadline && deadline > Date.now());
  assert.equal(zaloUserSessions.get(user)?.humanTakeover, true);
  assert.equal(inMemoryCustomers.get(user)?.human_pause_until, new Date(deadline!).toISOString());
  await clearHumanPause([user]);
});

test('deduplicated staff webhook does not extend; missing message IDs are not deduplicated by text', async () => {
  const user = `handover-${Date.now()}-b`;
  const timestamp = Date.now();
  const event = { eventName: 'oa_send_text', adminId: 'staff-2', recipient: { id: user }, message: { msg_id: `duplicate-${user}`, text: 'hi' }, timestamp, oaId: 'oa-2' };
  await handleOAIntervention(event);
  const initial = await getHumanPauseUntil([user]);
  await handleOAIntervention(event);
  assert.equal(await getHumanPauseUntil([user]), initial);
  await handleOAIntervention({ ...event, message: { text: 'hi' }, timestamp: Date.now() + 10 });
  assert.ok((await getHumanPauseUntil([user]))! >= initial!);
  await clearHumanPause([user]);
});

test('pause setter only moves the deadline forward and handles absent CRM rows in memory', async () => {
  const user = `handover-${Date.now()}-c`;
  const later = Date.now() + 60_000;
  await setHumanPauseUntil([user], later);
  const result = await setHumanPauseUntil([user], Date.now() + 10_000);
  assert.ok(result >= later);
  assert.equal(HUMAN_PAUSE_MS, 30 * 60 * 1000);
  assert.ok(inMemoryCustomers.get(user)?.human_pause_until);
  await clearHumanPause([user]);
});
