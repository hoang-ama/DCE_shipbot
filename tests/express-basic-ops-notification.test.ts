import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { databaseState } from '../src/database/connection';
import { supplierState } from '../src/modules/supplier/state';
import { buildOpsNotificationMessage, sendExpressBasicOpsNotification } from '../src/chatbot/express-basic/ops-notification';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import type { ExpressBasicAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { pricingState } from '../src/modules/pricing/state';

function makeSession(mode: 'NORMAL' | 'TEST' = 'NORMAL', channel: 'ZALO' | 'WEB_TEST' = 'ZALO'): ExpressBasicSession {
  return {
    sessionId: `ops-notification-${mode}-${channel}-${Math.random()}`,
    owner: channel === 'WEB_TEST'
      ? { channel, experimentId: 'local-experiment' }
      : { channel, mode, oaId: 'oa-test', customerId: 'customer-test', recipientUserId: 'customer-test', conversationSessionId: 'conversation-test' },
    formSent: false,
    formToken: null,
    draftVersion: 1,
    status: 'ACTIVE',
    draft: {
      ...createEmptyDraft(),
      pickup: '293 phố Vọng, Hà Nội',
      destination: '123 đường Lạch Tray, Hải Phòng',
      items: [{ id: 'item-1', name: 'Hoa quả', quantity: 2, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }],
      deliveryTime: 'Chiều mai',
      notes: 'Gọi trước khi đến',
      senderName: 'Nguyễn Văn An',
    },
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function installOpsAccounts(
  ids: string[],
  options: { fail?: boolean; gate?: Promise<void> } = {},
) {
  const previousPool = databaseState.dbPool;
  let queryCount = 0;
  databaseState.dbPool = {
    query: async () => {
      queryCount++;
      if (options.gate) await options.gate;
      if (options.fail) throw new Error('OPS_DB_READ_FAILED');
      return { rows: ids.map((user_id, index) => ({ user_id, created_at: new Date(index) })) };
    },
  } as never;
  return {
    queryCount: () => queryCount,
    restore: () => { databaseState.dbPool = previousPool; },
  };
}

test('production notification queries once and sends the accepted draft to all current Ops', async () => {
  const db = installOpsAccounts(['ops-a', 'ops-b', 'ops-c']);
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'legacy-stale-ops';
  try {
    const session = makeSession();
    const calls: Array<{ userId: string; text: string }> = [];
    const result = await sendExpressBasicOpsNotification(session, null, async (userId, text) => {
      calls.push({ userId, text });
      return { success: true };
    });

    assert.equal(db.queryCount(), 1);
    assert.equal(result.status, 'ok');
    assert.equal(result.mode, 'PRODUCTION');
    assert.equal(result.orderId, session.sessionId);
    assert.equal(result.recipientCount, 3);
    assert.equal(result.sentCount, 3);
    assert.equal(result.failedCount, 0);
    assert.deepEqual(calls.map(({ userId }) => userId), ['ops-a', 'ops-b', 'ops-c']);
    assert.match(calls[0].text, /Địa chỉ lấy hàng: 293 phố Vọng, Hà Nội/u);
    assert.match(calls[0].text, /Địa chỉ giao hàng: 123 đường Lạch Tray, Hải Phòng/u);
    assert.match(calls[0].text, /2 × Hoa quả — 5 kg, 30 × 20 × 15 cm/u);
    assert.match(calls[0].text, /Báo giá: Chưa có báo giá/u);
    assert.match(calls[0].text, /Khách hàng: Nguyễn Văn An/u);
    assert.match(calls[0].text, /Ghi chú: Gọi trước khi đến/u);
    assert.equal(session.opsNotification?.status, 'SENT');
  } finally {
    supplierState.dceOpsUserId = oldOpsUser;
    db.restore();
  }
});

test('one database Ops UID receives one notification', async () => {
  const db = installOpsAccounts(['single-ops']);
  try {
    const sent: string[] = [];
    const result = await sendExpressBasicOpsNotification(makeSession(), null, async (userId) => {
      sent.push(userId);
      return { success: true };
    });
    assert.equal(result.recipientCount, 1);
    assert.equal(result.sentCount, 1);
    assert.deepEqual(sent, ['single-ops']);
  } finally {
    db.restore();
  }
});

test('empty Ops database returns an error and performs no sends', async () => {
  const db = installOpsAccounts([]);
  try {
    const result = await sendExpressBasicOpsNotification(makeSession(), null, async () => {
      assert.fail('Must not send without Ops accounts');
    });
    assert.equal(result.status, 'error');
    assert.equal(result.reason, 'OPS_ZALO_ACCOUNT_NOT_LINKED');
    assert.equal(result.recipientCount, 0);
    assert.equal(result.failedCount, 0);
  } finally {
    db.restore();
  }
});

test('database unavailable or lookup failure does not fall back to the legacy UID', async () => {
  const previousPool = databaseState.dbPool;
  const oldOpsUser = supplierState.dceOpsUserId;
  supplierState.dceOpsUserId = 'legacy-stale-ops';
  try {
    databaseState.dbPool = null;
    const unavailable = await sendExpressBasicOpsNotification(makeSession(), null, async () => {
      assert.fail('Must not send without the database');
    });
    assert.equal(unavailable.status, 'error');
    assert.equal(unavailable.reason, 'OPS_ACCOUNT_LOOKUP_FAILED');
    assert.equal(unavailable.failedCount, 0);

    const db = installOpsAccounts([], { fail: true });
    try {
      const failedLookup = await sendExpressBasicOpsNotification(makeSession(), null, async () => {
        assert.fail('Must not fall back to the legacy Ops UID');
      });
      assert.equal(failedLookup.reason, 'OPS_ACCOUNT_LOOKUP_FAILED');
      assert.equal(failedLookup.failedCount, 0);
      assert.equal(db.queryCount(), 1);
    } finally {
      db.restore();
    }
  } finally {
    databaseState.dbPool = previousPool;
    supplierState.dceOpsUserId = oldOpsUser;
  }
});

test('continues sequential delivery after a false send result or sender exception', async () => {
  const db = installOpsAccounts(['ops-a', 'ops-b', 'ops-c']);
  try {
    const falseAttempts: string[] = [];
    const partial = await sendExpressBasicOpsNotification(makeSession(), null, async (userId) => {
      falseAttempts.push(userId);
      return { success: userId !== 'ops-b' };
    });
    assert.deepEqual(falseAttempts, ['ops-a', 'ops-b', 'ops-c']);
    assert.equal(partial.reason, 'OPS_PARTIAL_SEND_FAILED');
    assert.equal(partial.recipientCount, 3);
    assert.equal(partial.sentCount, 2);
    assert.equal(partial.failedCount, 1);

    const exceptionAttempts: string[] = [];
    const withException = await sendExpressBasicOpsNotification(makeSession(), null, async (userId) => {
      exceptionAttempts.push(userId);
      if (userId === 'ops-b') throw new Error('ZALO_SEND_EXCEPTION');
      return { success: true };
    });
    assert.deepEqual(exceptionAttempts, ['ops-a', 'ops-b', 'ops-c']);
    assert.equal(withException.reason, 'OPS_PARTIAL_SEND_FAILED');
    assert.equal(withException.sentCount, 2);
    assert.equal(withException.failedCount, 1);
  } finally {
    db.restore();
  }
});

test('all failed attempts use ZALO_SEND_FAILED and the batch is not retried', async () => {
  const db = installOpsAccounts(['ops-a', 'ops-b']);
  try {
    const session = makeSession();
    let attempts = 0;
    const sender = async () => { attempts++; return { success: false }; };
    const result = await sendExpressBasicOpsNotification(session, null, sender);
    const replay = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(result.reason, 'ZALO_SEND_FAILED');
    assert.equal(result.failedCount, 2);
    assert.equal(result.sentCount, 0);
    assert.equal(session.opsNotification?.status, 'FAILED');
    assert.equal(replay.duplicateSuppressed, true);
    assert.equal(attempts, 2);
  } finally {
    db.restore();
  }
});

test('does not query Ops for Web Test', async () => {
  const db = installOpsAccounts(['must-not-query']);
  try {
    const session = makeSession('NORMAL', 'WEB_TEST');
    let attempts = 0;
    const result = await sendExpressBasicOpsNotification(session, null, async () => {
      attempts++;
      return { success: true };
    });
    assert.equal(result.status, 'skip');
    assert.equal(result.mode, 'WEB_TEST');
    assert.equal(attempts, 0);
    assert.equal(db.queryCount(), 0);
    assert.equal(session.opsNotification, undefined);
  } finally {
    db.restore();
  }
});

test('#test notification keeps the warning prefix', async () => {
  const db = installOpsAccounts(['test-ops']);
  try {
    let sentText = '';
    const result = await sendExpressBasicOpsNotification(makeSession('TEST'), null, async (_userId, text) => {
      sentText = text;
      return { success: true };
    });
    assert.equal(result.mode, 'TEST');
    assert.equal(sentText.split('\n')[0], '⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG');
    assert.ok(sentText.includes('🔔 YÊU CẦU VẬN CHUYỂN MỚI – ĐI CHUNG EXPRESS'));
  } finally {
    db.restore();
  }
});

test('concurrent and repeated calls are suppressed while the database lookup is pending', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = installOpsAccounts(['ops-a', 'ops-b'], { gate });
  try {
    const session = makeSession();
    const sent: string[] = [];
    const sender = async (userId: string) => { sent.push(userId); return { success: true }; };
    const first = sendExpressBasicOpsNotification(session, null, sender);
    const concurrent = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(concurrent.duplicateSuppressed, true);
    assert.equal(db.queryCount(), 1);
    assert.deepEqual(sent, []);
    release();
    await first;
    const replay = await sendExpressBasicOpsNotification(session, null, sender);
    assert.equal(replay.duplicateSuppressed, true);
    assert.deepEqual(sent, ['ops-a', 'ops-b']);
    assert.equal(db.queryCount(), 1);
  } finally {
    release();
    db.restore();
  }
});

test('preserves 19- and 20-digit UIDs as exact strings', async () => {
  const ids = ['1234567890123456789', '98765432109876543210'];
  const db = installOpsAccounts(ids);
  try {
    const sent: string[] = [];
    const result = await sendExpressBasicOpsNotification(makeSession(), null, async (userId) => {
      sent.push(userId);
      return { success: true };
    });
    assert.deepEqual(sent, ids);
    assert.equal(result.recipientCount, 2);
    assert.equal(result.sentCount, 2);
  } finally {
    db.restore();
  }
});

test('formatter omits unrecorded optional customer and note fields', () => {
  const session = makeSession();
  session.draft.senderName = null;
  session.draft.notes = '';
  const text = buildOpsNotificationMessage(session, null, 'PRODUCTION');
  assert.doesNotMatch(text, /👤 Khách hàng:/u);
  assert.doesNotMatch(text, /📝 Ghi chú:/u);
});

test('Express Basic sends Ops notice only after delivered shipping confirmation', async () => {
  const db = installOpsAccounts(['linked-ops-user']);
  const oldRoutes = pricingState.activeStandardRoutes;
  pricingState.activeStandardRoutes = [];
  try {
    const session = makeSession('TEST');
    session.draft.items[0].weight = null;
    session.draft.deliveryTime = '';
    const baseFields: ExpressBasicAnalysis['fields'] = {
      pickup: null,
      destination: null,
      items: [{ operationId: 'update-fruit', operation: 'UPDATE', id: 'item-1', name: 'Hoa quả', quantity: 2, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }],
      deliveryTime: 'Chiều mai',
      senderName: null,
      senderPhone: null,
      receiverName: null,
      receiverPhone: null,
      notes: null,
    };
    const analysis: ExpressBasicAnalysis = {
      fields: baseFields,
      unresolvedFields: [],
      requestQuote: false,
      stopRequested: false,
      spamAssessment: { isSpam: false, reason: 'shipping details provided' },
      reply: 'Em đã nhận thông tin.',
    };
    let calls = 0;
    const modelCall: ModelCall = async (system) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
      calls++;
      return { value: calls === 1 ? analysis : { reply: 'Em đã cập nhật.' }, detail: {} };
    };
    const sent: string[] = [];
    const options = { opsMessageSender: async (_userId: string, text: string) => { sent.push(text); return { success: true }; } };

    const first = await processExpressBasic(session, 'Bổ sung 5kg hoa quả, chiều mai', modelCall, options);
    assert.equal(first.validation?.status, 'VALID');
    assert.equal(first.quote, undefined);
    assert.equal(first.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
    assert.equal(sent.length, 0);

    acknowledgeFlowDelivery(session, first.deliveryTransition);
    await processExpressBasic(session, '1', modelCall, options);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG/u);
    assert.equal(session.opsNotification?.status, 'SENT');

    const repeatedAnalysis: ExpressBasicAnalysis = {
      ...analysis,
      fields: { ...baseFields, items: null, deliveryTime: null },
      reply: 'Thông tin đã được ghi nhận.',
    };
    const replayCall: ModelCall = async () => ({ value: repeatedAnalysis, detail: {} });
    await processExpressBasic(session, 'Tôi đã gửi thông tin rồi', replayCall, options);
    assert.equal(sent.length, 1);
  } finally {
    db.restore();
    pricingState.activeStandardRoutes = oldRoutes;
  }
});
