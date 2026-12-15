import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { routeTestMessage } from '../src/chatbot/conversation/test-controller';
import { ensureActiveChatSession, saveSessionsCache } from '../src/chatbot/conversation/service';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { clearTestSessionsForTests, startTestSession, findTestSession } from '../src/chatbot/conversation/test-session';
import { clearExpressBasicSessionsForTests } from '../src/chatbot/express-basic/session';
import { buildGeminiFailureReply } from '../src/chatbot/express-basic/failure-reply';
import { databaseState } from '../src/database/connection';
import type { ExpressBasicResponse } from '../src/chatbot/express-basic/types';
import type { processExpressBasic } from '../src/chatbot/express-basic/service';

const failureResponse = (session: any): ExpressBasicResponse => ({
  architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null,
  formSent: session.formSent, closed: session.status === 'CLOSED',
  draft: session.draft, draftVersion: session.draftVersion,
  geminiFailureCode: 'GEMINI_TIMEOUT',
  aiTrace: { source: 'error', reason: 'GEMINI_TIMEOUT', architecture: 'EXPRESS_BASIC', elapsedMs: 12, steps: [{ node: 'gemini_failure', status: 'error', reason: 'GEMINI_TIMEOUT' }] },
});

test('Production conversation locks on Gemini failure, sends once, and continues to store customer messages silently', async () => {
  const user = `gemini-failure-prod-${Date.now()}`;
  const now = new Date().toISOString();
  const originalTestOpen = process.env.ZALO_TEST_OPEN;
  const originalDbPool = databaseState.dbPool;
  process.env.ZALO_TEST_OPEN = 'false';
  // A connected database with no staff matches models the normal customer path;
  // an unavailable database must now fail closed before invoking customer AI.
  databaseState.dbPool = { query: async () => ({ rows: [] }) } as never;
  inMemoryCustomers.set(user, { user_id: user, name: 'Gemini failure test', phone: '', address: '', avatar: '', order_count: 0, first_interaction: now, last_interaction: now, last_message: '', shipping_info: {} });
  let processCalls = 0;
  const sent: string[] = [];
  const dependencies = {
    processExpressBasic: (async (working) => {
      processCalls++;
      // Model a first extraction accepted by Backend before the later Gemini call fails.
      working.draft.pickup = '293 phố Vọng, Hà Nội';
      working.draft.destination = '15 Lạch Tray, Hải Phòng';
      working.draft.items = [{ id: 'accepted-fruit', name: 'hoa quả', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }];
      return failureResponse(working);
    }) as typeof processExpressBasic,
    sendPauseNotice: async (_user: string, text: string) => { sent.push(text); return false; },
  };
  try {
    for (const [id, text] of [[`${user}-1`, 'Xin chào'], [`${user}-2`, 'Tôi cần gửi hàng']]) {
      await handleZaloConversationEvent({ event_name: 'user_send_text', user_id_by_app: user, sender: { id: user }, recipient: { id: 'test-oa' }, message: { msg_id: id, text } }, {}, dependencies);
    }
    const session = zaloUserSessions.get(user)!;
    assert.equal(processCalls, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /1\. Địa chỉ lấy hàng: 293 phố Vọng, Hà Nội/u);
    assert.match(sent[0], /2\. Địa chỉ giao hàng: 15 Lạch Tray, Hải Phòng/u);
    assert.match(sent[0], /3\. Hàng hóa: 1 kiện hoa quả, 10 kg\/kiện/u);
    assert.match(sent[0], /4\. Thời gian giao nhận: \[Cần bổ sung\]/u);
    assert.equal(session.isPaused, true);
    assert.equal(session.pauseReason, 'GEMINI_FAILURE');
    assert.equal(session.history.filter((entry) => entry.role === 'user').length, 2);
    assert.equal(session.history.filter((entry) => entry.role === 'model').length, 0);
  } finally {
    zaloUserSessions.delete(user);
    inMemoryCustomers.delete(user);
    saveSessionsCache();
    if (originalTestOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalTestOpen;
    databaseState.dbPool = originalDbPool;
    clearExpressBasicSessionsForTests();
  }
});

test('Test Sandbox Gemini failure pause is isolated and suppresses later AI and fallback sends', async () => {
  const originalTestOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  clearTestSessionsForTests();
  clearExpressBasicSessionsForTests();
  const oaId = `gemini-failure-oa-${Date.now()}`;
  const user = `gemini-failure-test-${Date.now()}`;
  const { session } = startTestSession({ oaId, customerId: user, recipientUserId: user, aliases: [user] });
  let processCalls = 0;
  const sent: string[] = [];
  const dependencies = {
    processExpressBasic: (async (working) => {
      processCalls++;
      // Model a first extraction accepted by Backend before the later Gemini call fails.
      working.draft.pickup = '293 phố Vọng, Hà Nội';
      working.draft.destination = '15 Lạch Tray, Hải Phòng';
      working.draft.items = [{ id: 'accepted-fruit', name: 'hoa quả', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }];
      return failureResponse(working);
    }) as typeof processExpressBasic,
    sendTestScopedReply: async (_user: string, text: string) => { sent.push(text); return true; },
  };
  const input = (messageId: string, text: string) => ({ oaId, customerId: user, recipientUserId: user, aliases: [user], text, messageId });
  try {
    await routeTestMessage(input('test-failure-1', 'Chào bạn'), dependencies);
    await routeTestMessage(input('test-failure-2', 'Gửi hàng'), dependencies);
    assert.equal(session.isPaused, true);
    assert.equal(session.pauseReason, 'GEMINI_FAILURE');
    assert.equal(processCalls, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /1\. Địa chỉ lấy hàng: 293 phố Vọng, Hà Nội/u);
    assert.match(sent[0], /2\. Địa chỉ giao hàng: 15 Lạch Tray, Hải Phòng/u);
    assert.match(sent[0], /3\. Hàng hóa: 1 kiện hoa quả, 10 kg\/kiện/u);
    assert.match(sent[0], /4\. Thời gian giao nhận: \[Cần bổ sung\]/u);
    assert.equal(session.messages.filter((entry) => entry.role === 'user').length, 2);
    assert.equal(findTestSession(oaId, [user]), session);
  } finally {
    clearTestSessionsForTests();
    clearExpressBasicSessionsForTests();
    if (originalTestOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalTestOpen;
  }
});
