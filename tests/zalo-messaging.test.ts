import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setZaloLive } from '../src/config/env';
import { sendZaloOATextRequest, probeZaloOAToken } from '../src/modules/zalo/messaging/client';
import { wasRecentlySentByBot } from '../src/modules/zalo/messaging/outbound-tracking';
import { clearHumanPause, setHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';
import { startTestSession, destroyTestSession, clearTestSessionsForTests } from '../src/chatbot/conversation/test-session';
import type { TestSendContext } from '../src/modules/zalo/messaging/policy';
import { ensureActiveChatSession } from '../src/chatbot/conversation/service';
import { zaloUserSessions } from '../src/chatbot/conversation/state';

test('sandbox context is required for test sends and never grants normal sends', async (t) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const user = `sandbox-${randomUUID()}`;
  const other = `other-${randomUUID()}`;
  const originalOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ error: 0 }), { status: 200 });
  });
  const sandbox = startTestSession({ oaId: 'oa-test', customerId: user, recipientUserId: user, aliases: [user] }).session;
  const context: TestSendContext = { testSessionId: sandbox.id, oaId: sandbox.oaId };
  try {
    setZaloLive(false);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'normal blocked'), /ZALO_OA_SEND_BLOCKED/);
    await assert.rejects(probeZaloOAToken('fake'), /ZALO_OA_STATUS_PROBE_BLOCKED/);
    await assert.rejects(sendZaloOATextRequest('fake', other, 'wrong recipient', 'AI_REPLY', context), /ZALO_TEST_SEND_BLOCKED/);
    await sendZaloOATextRequest('fake', user, 'test message', 'AI_REPLY', context);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { recipient: { user_id: user }, message: { text: 'test message' } });
    assert.equal(wasRecentlySentByBot([user], 'test message'), true);
    destroyTestSession(sandbox.id);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'after end', 'AI_REPLY', context), /ZALO_TEST_SEND_BLOCKED/);
    assert.equal(calls.length, 1);
  } finally {
    clearTestSessionsForTests();
    setZaloLive(false);
    if (originalOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalOpen;
  }
});

test('human pause blocks Test Sandbox automatic sending too', async (t) => {
  const user = `human-pause-${randomUUID()}`;
  const originalOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  const sandbox = startTestSession({ oaId: 'oa-pause', customerId: user, recipientUserId: user, aliases: [user] }).session;
  const context: TestSendContext = { testSessionId: sandbox.id, oaId: sandbox.oaId };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: 0 }), { status: 200 }));
  setZaloLive(false);
  await setHumanPauseUntil([user], Date.now() + 60_000);
  try {
    await assert.rejects(sendZaloOATextRequest('fake', user, 'AI reply', 'AI_REPLY', context), /ZALO_HUMAN_PAUSE_BLOCKED/);
  } finally {
    await clearHumanPause([user]);
    clearTestSessionsForTests();
    if (originalOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalOpen;
  }
});

test('normal conversation pause continues to block normal AI sends', async (t) => {
  const user = `conversation-pause-${randomUUID()}`;
  const { session } = ensureActiveChatSession(user, { linkedIds: [user] });
  session.isPaused = true;
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify({ error: 0 }), { status: 200 });
  });
  setZaloLive(true);
  try {
    await assert.rejects(sendZaloOATextRequest('fake', user, 'AI reply', 'AI_REPLY'), /ZALO_CONVERSATION_PAUSED/);
    await assert.rejects(sendZaloOATextRequest('fake', user, 'follow up', 'AI_FOLLOW_UP'), /ZALO_CONVERSATION_PAUSED/);
    assert.equal(calls.length, 0);
  } finally {
    zaloUserSessions.delete(user);
    setZaloLive(false);
  }
});
