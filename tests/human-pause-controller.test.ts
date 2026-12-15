import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { clearHumanPause, getHumanPauseUntil, setHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { ensureActiveChatSession } from '../src/chatbot/conversation/service';
import { clearTestSessionsForTests, findTestSession } from '../src/chatbot/conversation/test-session';

test('a human pause does not contaminate the independent Test Sandbox or NORMAL session', async () => {
  const user = `pause-test-priority-${Date.now()}`;
  const now = new Date().toISOString();
  const originalOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  inMemoryCustomers.set(user, {
    user_id: user, name: 'Pause test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: now, last_interaction: now, last_message: '', shipping_info: {},
  });
  const { session } = ensureActiveChatSession(user);
  session.customerMessageCount = 20;
  session.consecutiveSpamCount = 2;
  const normalSnapshot = structuredClone(session);
  await setHumanPauseUntil([user], Date.now() + 60_000);

  try {
    await handleZaloConversationEvent({
      event_name: 'user_send_text', user_id_by_app: user,
      sender: { id: user }, recipient: { id: 'oa-account' },
      message: { msg_id: `${user}-message`, text: '#test' },
    }, { authenticated: true });

    const sandbox = findTestSession('oa-account', [user]);
    assert.ok(sandbox);
    assert.equal(sandbox.customerMessageCount, 0);
    assert.equal(sandbox.isPaused, false);
    assert.deepEqual(session, normalSnapshot);
    assert.ok((await getHumanPauseUntil([user]))! > Date.now());
  } finally {
    await clearHumanPause([user]);
    clearTestSessionsForTests();
    zaloUserSessions.delete(user);
    inMemoryCustomers.delete(user);
    if (originalOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalOpen;
  }
});
