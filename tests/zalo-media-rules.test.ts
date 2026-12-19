import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { ensureActiveChatSession, saveSessionsCache } from '../src/chatbot/conversation/service';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers, inMemoryMessages } from '../src/modules/customer/state';
import { clearExpressBasicSessionsForTests, getOrCreateZaloSession } from '../src/chatbot/express-basic/session';
import { databaseState } from '../src/database/connection';
import { runtime } from '../src/config/runtime';
import type { processExpressBasic } from '../src/chatbot/express-basic/service';
import { routeTestMessage } from '../src/chatbot/conversation/test-controller';
import { clearTestSessionsForTests, startTestSession } from '../src/chatbot/conversation/test-session';

function customer(userId: string) {
  const now = new Date().toISOString();
  inMemoryCustomers.set(userId, {
    user_id: userId, name: 'Media Rule Test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: now, last_interaction: now, last_message: '', shipping_info: {},
  });
}

function payload(event_name: string, userId: string, msgId: string, text?: string) {
  return {
    event_name, user_id_by_app: userId, sender: { id: userId }, recipient: { id: 'media-test-oa' },
    message: { msg_id: msgId, ...(text ? { text } : {}), ...(event_name === 'user_send_image' ? { attachments: [{ payload: { url: 'https://example.invalid/image.jpg' } }] } : {}) },
  };
}

async function clean(userId: string) {
  zaloUserSessions.delete(userId);
  inMemoryCustomers.delete(userId);
  clearExpressBasicSessionsForTests();
  saveSessionsCache();
}

test('stickers and GIFs are ignored before extraction, replying, or quote workflow changes', async () => {
  const userId = `media-ignore-${Date.now()}`;
  customer(userId);
  let processCalls = 0;
  let sendCalls = 0;
  let workflowCalls = 0;
  const dependencies = {
    processExpressBasic: (async () => { processCalls++; throw new Error('must not call extraction'); }) as typeof processExpressBasic,
    sendChatbotReply: async () => { sendCalls++; return true; },
    quoteWorkflow: { cancel: async () => { workflowCalls++; }, updateDraft: async () => { workflowCalls++; } } as never,
  };
  try {
    await handleZaloConversationEvent(payload('user_send_sticker', userId, `sticker-${userId}`), {}, dependencies);
    await handleZaloConversationEvent(payload('user_send_gif', userId, `gif-${userId}`), {}, dependencies);
    assert.equal(processCalls, 0);
    assert.equal(sendCalls, 0);
    assert.equal(workflowCalls, 0);
    assert.equal(zaloUserSessions.has(userId), false);
    assert.equal(inMemoryMessages.some((entry) => entry.user_id === userId && entry.sender === 'user' && ['[Khách gửi sticker]', '[Khách gửi GIF]'].includes(entry.message_text)), true);
  } finally { await clean(userId); }
});

test('image-only sends the fixed Rule Base response once without sending media to extraction or workflow', async () => {
  const userId = `media-image-${Date.now()}`;
  customer(userId);
  const originalDbPool = databaseState.dbPool;
  databaseState.dbPool = { query: async () => ({ rows: [] }) } as never;
  let processCalls = 0;
  const sent: string[] = [];
  let workflowCalls = 0;
  try {
    const { session } = ensureActiveChatSession(userId, { initialInfo: {} });
    const owner = { channel: 'ZALO' as const, oaId: 'media-test-oa', customerId: userId, recipientUserId: userId, conversationSessionId: session.sessionId || '' };
    const express = getOrCreateZaloSession(owner).session;
    express.draft.pickup = 'Địa chỉ đã có';
    const initialDraft = structuredClone(express.draft);
    const initialDraftVersion = express.draftVersion;
    const dependencies = {
      processExpressBasic: (async () => { processCalls++; throw new Error('must not call extraction'); }) as typeof processExpressBasic,
      sendChatbotReply: async (_user: string, text: string) => { sent.push(text); return true; },
      quoteWorkflow: { cancel: async () => { workflowCalls++; }, updateDraft: async () => { workflowCalls++; } } as never,
    };
    const image = payload('user_send_image', userId, `image-${userId}`);
    await handleZaloConversationEvent(image, {}, dependencies);
    await handleZaloConversationEvent(image, {}, dependencies);
    assert.equal(processCalls, 0);
    assert.equal(workflowCalls, 0);
    assert.deepEqual(sent, ['Dạ, hiện tại hệ thống chưa hỗ trợ đọc nội dung hình ảnh. Anh/chị có thể mô tả thông tin trong ảnh bằng tin nhắn để em hỗ trợ mình nhé.']);
    assert.deepEqual(express.draft, initialDraft);
    assert.equal(express.draftVersion, initialDraftVersion);
    assert.equal(session.isPaused, false);
    assert.equal(session.processedCustomerMessageIds.includes(`image-${userId}`), true);
    assert.equal(express.history.some((entry) => entry.content.includes('example.invalid') || entry.content.includes('Khách gửi hình ảnh')), false);
    assert.equal(inMemoryMessages.some((entry) => entry.user_id === userId && entry.sender === 'user' && entry.message_text === '[Khách gửi hình ảnh]'), true);
  } finally {
    databaseState.dbPool = originalDbPool;
    await clean(userId);
  }
});

test('image caption follows the existing text path using only the supplied text', async () => {
  const userId = `media-caption-${Date.now()}`;
  customer(userId);
  const originalDbPool = databaseState.dbPool;
  databaseState.dbPool = { query: async () => ({ rows: [] }) } as never;
  const extractedTexts: string[] = [];
  const dependencies = {
    processExpressBasic: (async (working, text) => {
      extractedTexts.push(text);
      return {
        architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: false,
        closed: false, draft: working.draft, draftVersion: working.draftVersion,
        aiTrace: { source: 'rule', reason: 'TEST', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [] },
      } as never;
    }) as typeof processExpressBasic,
    sendChatbotReply: async () => true,
  };
  try {
    await handleZaloConversationEvent(payload('user_send_image', userId, `caption-${userId}`, 'Giao giúp tôi vào chiều mai'), {}, dependencies);
    assert.deepEqual(extractedTexts, ['Giao giúp tôi vào chiều mai']);
  } finally {
    databaseState.dbPool = originalDbPool;
    await clean(userId);
  }
});

test('image Rule Base respects human handover and liveZalo=false', async () => {
  const userId = `media-policy-${Date.now()}`;
  customer(userId);
  const originalLive = runtime.zalo.live;
  runtime.zalo.live = false;
  let processCalls = 0;
  let injectedSendCalls = 0;
  try {
    await handleZaloConversationEvent(payload('user_send_image', userId, `policy-live-${userId}`), {}, {
      processExpressBasic: (async () => { processCalls++; throw new Error('must not call extraction'); }) as typeof processExpressBasic,
    });
    assert.equal(processCalls, 0);

    const staffPausedUser = `${userId}-handover`;
    customer(staffPausedUser);
    inMemoryCustomers.get(staffPausedUser)!.human_takeover = true;
    await handleZaloConversationEvent(payload('user_send_image', staffPausedUser, `policy-human-${userId}`), {}, {
      sendChatbotReply: async () => { injectedSendCalls++; return true; },
    });
    assert.equal(injectedSendCalls, 0);
    assert.equal(zaloUserSessions.get(staffPausedUser)?.isPaused, false);
    inMemoryCustomers.delete(staffPausedUser);
  } finally {
    runtime.zalo.live = originalLive;
    await clean(userId);
  }
});

test('image-only in an active Zalo test sandbox uses the scoped sender without running extraction', async () => {
  const originalTestOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  clearTestSessionsForTests();
  const oaId = `media-sandbox-oa-${Date.now()}`;
  const userId = `media-sandbox-${Date.now()}`;
  const { session } = startTestSession({ oaId, customerId: userId, recipientUserId: userId, aliases: [userId] });
  let processCalls = 0;
  const sent: string[] = [];
  try {
    const handled = await routeTestMessage({
      oaId, customerId: userId, recipientUserId: userId, aliases: [userId], text: '', messageId: `sandbox-image-${userId}`, mediaType: 'IMAGE',
    }, {
      processExpressBasic: (async () => { processCalls++; throw new Error('must not call extraction'); }) as typeof processExpressBasic,
      sendTestScopedReply: async (_recipient, text, purpose, context) => {
        assert.equal(purpose, 'AI_REPLY');
        assert.equal(context.testSessionId, session.id);
        sent.push(text);
        return true;
      },
    });
    assert.equal(handled, true);
    assert.equal(processCalls, 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^Dạ, hiện tại hệ thống chưa hỗ trợ đọc nội dung hình ảnh/u);
    assert.equal(session.customerMessageCount, 0);
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].role, 'model');
    assert.equal(session.messages[0].content, sent[0]);
  } finally {
    clearTestSessionsForTests();
    if (originalTestOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = originalTestOpen;
  }
});
