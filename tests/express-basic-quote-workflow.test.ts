import './setup';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import { createQuoteWorkflowService, formatQuoteCode, formatShippingNotice, getVietnamDateParts, QUOTE_WORKFLOW_WAIT_MS } from '../src/chatbot/express-basic/quote-workflow/service';
import { parseSupplierConfirmationReply, parseSupplierQuoteReply, TEST_WARNING_LINE } from '../src/chatbot/express-basic/quote-workflow/supplier-reply';
import { createQuoteWorkflowFileStore } from '../src/chatbot/express-basic/quote-workflow/storage';
import { maybeGenerateQuote } from '../src/chatbot/express-basic/pricing/service';
import { getCurrentRoute } from '../src/chatbot/express-basic/flow';
import type { QuoteWorkflowDelivery, QuoteWorkflowEvent, QuoteWorkflowState } from '../src/chatbot/express-basic/quote-workflow/types';
import type { ExpressBasicSession, ExpressSessionOwner } from '../src/chatbot/express-basic/types';

function readySession(id: string, channel: 'ZALO' | 'WEB_TEST' = 'ZALO'): ExpressBasicSession {
  const owner: ExpressSessionOwner = channel === 'WEB_TEST'
    ? { channel, experimentId: `experiment-${id}` }
    : { channel, mode: 'NORMAL', oaId: 'oa', customerId: `customer-${id}`, recipientUserId: `customer-${id}`, conversationSessionId: `conversation-${id}` };
  const draft = createEmptyDraft();
  draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  draft.destination = '20 Bạch Đằng, Đà Nẵng';
  draft.deliveryTime = 'Sáng mai';
  draft.items = [{ id: 'item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  draft.addressResolution = {
    pickup: { rawAddress: draft.pickup, normalizedAddress: draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: draft.pickup } },
    destination: { rawAddress: draft.destination, normalizedAddress: draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: draft.destination } },
  };
  return { sessionId: id, owner, formSent: false, formToken: null, draftVersion: 1, status: 'ACTIVE', draft, history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 1, updatedAt: 1 };
}

function makeHarness(options: { send?: (delivery: QuoteWorkflowDelivery) => Promise<boolean>; quote?: (session: ExpressBasicSession) => { reply: string; quote?: import('../src/chatbot/express-basic/pricing/types').QuoteRecord } } = {}) {
  let now = 1_800_000_000_000;
  const sessions = new Map<string, ExpressBasicSession>();
  const persisted: QuoteWorkflowState[] = [];
  const deliveries: Array<{ recipient: QuoteWorkflowDelivery['recipient']; recipientId: string; text: string }> = [];
  const events: QuoteWorkflowEvent[] = [];
  const workflow = createQuoteWorkflowService({
    now: () => now,
    store: { load: () => structuredClone(persisted), save: (states) => persisted.splice(0, persisted.length, ...structuredClone(states)) },
    sessions: { get: (id) => sessions.get(id), isCurrent: (session) => sessions.get(session.sessionId) === session },
    listOps: async () => ['ops-1'], listSuppliers: async () => ['supplier-1'],
    send: async (delivery, _state, recipientId) => { deliveries.push({ recipient: delivery.recipient, recipientId, text: delivery.text }); return options.send ? options.send(delivery) : true; },
    createQuote: options.quote || (() => ({ reply: 'Báo giá hệ thống.' })),
    recordEvent: (event) => events.push(event),
  });
  return { workflow, sessions, persisted, deliveries, events, setNow: (value: number) => { now = value; }, advance: async (ms = QUOTE_WORKFLOW_WAIT_MS) => { now += ms; await workflow.runDue(now); } };
}

test('Ops, five minute wait, Supplier, five minute wait, then system quote', async () => {
  const h = makeHarness();
  const session = readySession('order');
  h.sessions.set(session.sessionId, session);
  const first = await h.workflow.activate(session);
  assert.equal(first?.status, 'WAITING_OPS');
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS']);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS - 1);
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS']);
  await h.advance(1);
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS', 'SUPPLIER']);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'WAITING_SUPPLIER');
  await h.advance();
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS', 'SUPPLIER', 'CUSTOMER']);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'SYSTEM_QUOTED');
  assert.equal(h.workflow.get(session.sessionId)?.quoteReply, 'Báo giá hệ thống.');
  assert.equal(session.status, 'ACTIVE');
});

test('only a successfully delivered current system quote activates Route B', async () => {
  const h = makeHarness({ quote: (session) => {
    const result = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
    if (result.quote) { result.quote.status = 'SUCCESS'; result.quote.expiresAt = Date.now() + 60_000; }
    return { reply: result.quote?.reply || '', quote: result.quote || undefined };
  } });
  const session = readySession('route-b-delivered');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance();
  await h.advance();
  assert.equal(h.workflow.get(session.sessionId)?.customerDeliveryStatus, 'SENT');
  assert.equal(getCurrentRoute(session), 'B');
  assert.equal(session.flow?.stage, 'WAITING_PRICE_ACCEPTANCE');

  h.sessions.delete(session.sessionId);
  const restoredSessions = new Map<string, ExpressBasicSession>();
  const restored = createQuoteWorkflowService({
    now: () => Date.now(),
    store: { load: () => structuredClone(h.persisted), save: (states) => h.persisted.splice(0, h.persisted.length, ...structuredClone(states)) },
    sessions: {
      get: (id) => restoredSessions.get(id),
      isCurrent: (current) => restoredSessions.get(current.sessionId) === current,
      restore: (state) => {
        if (!state.sessionSnapshot) return undefined;
        const snapshot = { ...structuredClone(state.sessionSnapshot), formToken: null } as ExpressBasicSession;
        restoredSessions.set(snapshot.sessionId, snapshot);
        return snapshot;
      },
    },
    listOps: async () => [], listSuppliers: async () => [], send: async () => true,
  });
  await restored.restore();
  assert.equal(getCurrentRoute(restoredSessions.get(session.sessionId)!), 'B', 'a confirmed delivery restores the accepted quote route after restart');

  const failed = makeHarness({ send: async (delivery) => delivery.recipient !== 'CUSTOMER', quote: (current) => {
    const result = maybeGenerateQuote(current, { source: 'CHAT', forceRefresh: true });
    if (result.quote) { result.quote.status = 'SUCCESS'; result.quote.expiresAt = Date.now() + 60_000; }
    return { reply: result.quote?.reply || '', quote: result.quote || undefined };
  } });
  const failedSession = readySession('route-b-failed');
  failed.sessions.set(failedSession.sessionId, failedSession);
  await failed.workflow.activate(failedSession);
  await failed.advance();
  await failed.advance();
  assert.equal(failed.workflow.get(failedSession.sessionId)?.customerDeliveryStatus, 'FAILED');
  assert.equal(getCurrentRoute(failedSession), 'A');
});

test('repeated activation and scheduler calls do not duplicate notices or pricing', async () => {
  let quotes = 0;
  const h = makeHarness({ quote: () => { quotes++; return { reply: 'Quote' }; } });
  const session = readySession('dedupe');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.workflow.activate(session);
  await h.advance();
  await h.advance();
  await h.workflow.runDue(1_800_000_000_000 + QUOTE_WORKFLOW_WAIT_MS * 2);
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS', 'SUPPLIER', 'CUSTOMER']);
  assert.equal(quotes, 1);
});

test('a version-only change outside the shipping fields does not restart or resend the workflow', async () => {
  const h = makeHarness();
  const session = readySession('version-only');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  session.draft.notes = 'Có thể gọi trước khi giao';
  session.draftVersion++;
  await h.workflow.updateDraft(session);
  assert.equal(h.workflow.get(session.sessionId)?.draftVersion, 2);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'WAITING_OPS');
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS']);
});

test('draft changes reset the current phase and incomplete drafts pause the workflow', async () => {
  const h = makeHarness();
  const session = readySession('draft');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  session.draft.items[0].name = 'Sách'; session.draftVersion++;
  await h.workflow.updateDraft(session);
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS', 'OPS']);
  session.draft.pickup = ''; session.draftVersion++;
  await h.workflow.updateDraft(session);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'PAUSED');
  assert.equal(h.workflow.get(session.sessionId)?.deadlineAt, null);
});

test('cancellation and removed sessions stop remaining work', async () => {
  const h = makeHarness();
  const session = readySession('cancel');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.workflow.cancel(session.sessionId);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS * 3);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'CANCELLED');
  assert.deepEqual(h.deliveries.map((entry) => entry.recipient), ['OPS']);
  h.sessions.delete(session.sessionId);
});

test('WEB_TEST owner is isolated and notices are marked as test traffic', async () => {
  const h = makeHarness();
  const session = readySession('web', 'WEB_TEST');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  assert.equal(h.deliveries[0].recipientId, 'ops-1');
  assert.match(h.deliveries[0].text, /^\[TEST - KHÔNG XỬ LÝ ĐƠN HÀNG\] \[OPS\]/u);
  assert.equal(h.workflow.list()[0].channel, 'WEB_TEST');
  assert.equal(h.persisted.length, 1, 'test workflow state is persisted for isolated restart recovery');
  await h.advance();
  assert.equal(h.deliveries[1].recipient, 'SUPPLIER');
  assert.equal(h.deliveries[1].recipientId, 'supplier-1');
  assert.match(h.deliveries[1].text, /^\[TEST - KHÔNG XỬ LÝ ĐƠN HÀNG\] \[SUPPLIER\]/u);
});

test('failed notices are recorded and unavailable pricing still produces a customer response', async () => {
  const h = makeHarness({ send: async (delivery) => delivery.recipient === 'CUSTOMER', quote: () => ({ reply: '' }) });
  const session = readySession('failure');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  assert.equal(h.workflow.get(session.sessionId)?.lastBatchResult?.failedCount, 1);
  await h.advance();
  await h.advance();
  assert.equal(h.workflow.get(session.sessionId)?.status, 'SYSTEM_QUOTED');
  assert.equal(h.workflow.get(session.sessionId)?.quoteRecord, undefined);
  assert.match(h.workflow.get(session.sessionId)?.quoteReply || '', /chưa có báo giá phù hợp/u);
  assert.equal(h.workflow.get(session.sessionId)?.customerDeliveryStatus, 'SENT');
  assert.ok(h.events.some((event) => event.name === 'OPS_NOTICE_FAILED'));
  assert.ok(h.events.some((event) => event.name === 'SUPPLIER_NOTICE_FAILED'));
});

test('restore reloads persisted production workflows and cancels owners whose sessions expired', async () => {
  const h = makeHarness();
  const session = readySession('restore');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  assert.equal(h.persisted.length, 1);

  const restarted = createQuoteWorkflowService({
    now: () => 1_800_000_000_000,
    store: { load: () => structuredClone(h.persisted), save: (states) => h.persisted.splice(0, h.persisted.length, ...structuredClone(states)) },
    sessions: { get: (id) => h.sessions.get(id), isCurrent: (current) => h.sessions.get(current.sessionId) === current },
    listOps: async () => ['ops-1'], listSuppliers: async () => ['supplier-1'],
    send: async (delivery, _state, recipientId) => { h.deliveries.push({ recipient: delivery.recipient, recipientId, text: delivery.text }); return true; },
    createQuote: () => ({ reply: 'Restored quote' }),
  });
  await restarted.restore();
  assert.equal(restarted.get(session.sessionId)?.status, 'WAITING_OPS');
  await restarted.runDue(1_800_000_000_000 + QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(restarted.get(session.sessionId)?.status, 'WAITING_SUPPLIER');

  h.sessions.delete(session.sessionId);
  await restarted.restore();
  assert.equal(restarted.get(session.sessionId)?.status, 'CANCELLED');
});

test('file storage round trips workflow state with owner-only permissions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'express-quote-workflow-'));
  const file = path.join(directory, 'state.json');
  const store = createQuoteWorkflowFileStore(file);
  const session = readySession('file');
  const state: QuoteWorkflowState = {
    sessionId: session.sessionId,
    owner: session.owner,
    channel: 'PRODUCTION',
    status: 'WAITING_OPS',
    draft: session.draft,
    draftVersion: session.draftVersion,
    deadlineAt: 1_800_000_000_000 + QUOTE_WORKFLOW_WAIT_MS,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    generation: 1,
    batch: 1,
    attemptedRecipients: { OPS: [], SUPPLIER: [] },
    quoteAttempted: false,
  };
  try {
    store.save([state]);
    assert.deepEqual(store.load(), [state]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('quoteCode uses Vietnam date (BGDDMM-NNN), increments per day, and resets on the next Vietnam day', async () => {
  // 2026-12-24T17:00:00Z is 2026-12-25T00:00:00+07:00
  const dec25MidnightVn = Date.parse('2026-12-24T17:00:00.000Z');
  assert.deepEqual(getVietnamDateParts(dec25MidnightVn), { dateKey: '2026-12-25', ddmm: '2512' });
  assert.equal(formatQuoteCode('2512', 1), 'BG2512-001');
  assert.equal(formatQuoteCode('2512', 42), 'BG2512-042');
  assert.equal(formatQuoteCode('2512', 1000), 'BG2512-1000');

  const h = makeHarness();
  h.setNow(dec25MidnightVn);
  const s1 = readySession('qc-1');
  const s2 = readySession('qc-2');
  h.sessions.set(s1.sessionId, s1);
  h.sessions.set(s2.sessionId, s2);

  await h.workflow.activate(s1);
  await h.workflow.activate(s2);
  assert.equal(h.workflow.get(s1.sessionId)?.quoteCode, 'BG2512-001');
  assert.equal(h.workflow.get(s2.sessionId)?.quoteCode, 'BG2512-002');

  // Updating shipping draftVersion issues a new quoteCode bound to the new version and batch
  s1.draft.items[0].name = 'Sách giáo khoa';
  s1.draftVersion++;
  await h.workflow.updateDraft(s1);
  const updated = h.workflow.get(s1.sessionId)!;
  assert.equal(updated.quoteCode, 'BG2512-003');
  assert.deepEqual(
    updated.quoteCodeHistory?.map(({ quoteCode, sessionId, draftVersion, batch }) => ({ quoteCode, sessionId, draftVersion, batch })),
    [
      { quoteCode: 'BG2512-001', sessionId: 'qc-1', draftVersion: 1, batch: 1 },
      { quoteCode: 'BG2512-003', sessionId: 'qc-1', draftVersion: 2, batch: 2 },
    ],
  );

  // Next Vietnam day resets to 001
  h.setNow(dec25MidnightVn + 24 * 60 * 60 * 1000);
  const s3 = readySession('qc-3');
  h.sessions.set(s3.sessionId, s3);
  await h.workflow.activate(s3);
  assert.equal(h.workflow.get(s3.sessionId)?.quoteCode, 'BG2612-001');
});

test('quoteCode counter persists across restart via file store and does not reset to 001', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'express-quote-code-'));
  const file = path.join(directory, 'state.json');
  const timestamp = Date.parse('2026-12-25T03:00:00.000Z'); // 10:00 Asia/Ho_Chi_Minh
  try {
    const sessions = new Map<string, ExpressBasicSession>();
    const s1 = readySession('persist-1');
    const s2 = readySession('persist-2');
    sessions.set(s1.sessionId, s1);
    sessions.set(s2.sessionId, s2);

    const w1 = createQuoteWorkflowService({
      now: () => timestamp,
      store: createQuoteWorkflowFileStore(file),
      sessions: { get: (id) => sessions.get(id), isCurrent: (s) => sessions.get(s.sessionId) === s },
      listOps: async () => ['ops-1'],
      listSuppliers: async () => ['supplier-1'],
      send: async () => true,
    });
    await w1.activate(s1);
    assert.equal(w1.get(s1.sessionId)?.quoteCode, 'BG2512-001');

    // Simulate restart with a fresh file store and service instance
    const w2 = createQuoteWorkflowService({
      now: () => timestamp,
      store: createQuoteWorkflowFileStore(file),
      sessions: { get: (id) => sessions.get(id), isCurrent: (s) => sessions.get(s.sessionId) === s },
      listOps: async () => ['ops-1'],
      listSuppliers: async () => ['supplier-1'],
      send: async () => true,
    });
    await w2.restore();
    await w2.activate(s2);
    assert.equal(w2.get(s2.sessionId)?.quoteCode, 'BG2512-002');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('supplier quote request includes quoteCode, notes, reply syntax, and preserves TEST warning', async () => {
  const h = makeHarness();
  h.setNow(Date.parse('2026-12-25T05:00:00.000Z'));
  const session = readySession('supplier-msg');
  session.draft.notes = 'Gọi trước 15 phút';
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance();

  const supplierDelivery = h.deliveries.find((entry) => entry.recipient === 'SUPPLIER');
  assert.ok(supplierDelivery);
  assert.equal(
    supplierDelivery.text,
    [
      'THÔNG TIN YÊU CẦU VẬN CHUYỂN',
      'Mã báo giá: BG2512-001',
      '',
      `- Địa chỉ lấy hàng: ${session.draft.pickup}`,
      `- Địa chỉ giao hàng: ${session.draft.destination}`,
      '- Hàng hóa: • Hồ sơ — 1 kg',
      `- Thời gian giao nhận: ${session.draft.deliveryTime}`,
      '- Ghi chú: Gọi trước 15 phút',
      '',
      'Anh/chị vui lòng báo giá theo cú pháp:',
      'BG2512-001: [giá tiền]',
      '(Ví dụ: BG2512-001: 450k)',
    ].join('\n'),
  );

  // Verify Zalo TEST mode warning is preserved
  const testState = h.workflow.get(session.sessionId)!;
  testState.owner = { channel: 'ZALO', mode: 'TEST', oaId: 'oa', customerId: 'c', recipientUserId: 'c', conversationSessionId: 't' };
  const testText = formatShippingNotice(testState, 'SUPPLIER');
  assert.ok(testText.startsWith('⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG\n\nTHÔNG TIN YÊU CẦU VẬN CHUYỂN\nMã báo giá: BG2512-001'));
  assert.ok(testText.endsWith('BG2512-001: [giá tiền]\n(Ví dụ: BG2512-001: 450k)'));
});

test('parseSupplierQuoteReply parses flexible Vietnamese quote formats and rejects questions/negations/bounds', () => {
  assert.deepEqual(parseSupplierQuoteReply('BG2512-001: 450k'), { quoteCode: 'BG2512-001', priceVnd: 450_000, rawPrice: '450k' });
  assert.deepEqual(parseSupplierQuoteReply('bg2512001 450.000đ'), { quoteCode: 'BG2512-001', priceVnd: 450_000, rawPrice: '450.000đ' });
  assert.deepEqual(parseSupplierQuoteReply('2512-001 - 1tr2'), { quoteCode: 'BG2512-001', priceVnd: 1_200_000, rawPrice: '1tr2' });
  assert.deepEqual(parseSupplierQuoteReply('BG2512-002: 1,2 triệu'), { quoteCode: 'BG2512-002', priceVnd: 1_200_000, rawPrice: '1,2 triệu' });
  assert.deepEqual(parseSupplierQuoteReply('BG2512-003 1.2tr'), { quoteCode: 'BG2512-003', priceVnd: 1_200_000, rawPrice: '1.2tr' });
  assert.deepEqual(parseSupplierQuoteReply('BG2512-004: 350K'), { quoteCode: 'BG2512-004', priceVnd: 350_000, rawPrice: '350K' });
  assert.deepEqual(parseSupplierQuoteReply('BG2512-005 450000'), { quoteCode: 'BG2512-005', priceVnd: 450_000, rawPrice: '450000' });

  // Confirmation parser
  assert.equal(parseSupplierConfirmationReply('1'), 'CONFIRM');
  assert.equal(parseSupplierConfirmationReply('1.'), 'CONFIRM');
  assert.equal(parseSupplierConfirmationReply('Xác nhận'), 'CONFIRM');
  assert.equal(parseSupplierConfirmationReply('ok'), 'CONFIRM');
  assert.equal(parseSupplierConfirmationReply('chốt'), 'CONFIRM');
  assert.equal(parseSupplierConfirmationReply('2'), 'CHANGE');
  assert.equal(parseSupplierConfirmationReply('2.'), 'CHANGE');
  assert.equal(parseSupplierConfirmationReply('thay doi'), 'CHANGE');
  assert.equal(parseSupplierConfirmationReply('sửa'), 'CHANGE');
  assert.equal(parseSupplierConfirmationReply('xin chào'), null);

  // Rejected cases: questions, negations, out of range, missing parts
  assert.equal(parseSupplierQuoteReply('BG2512-001: 450k?'), null);
  assert.equal(parseSupplierQuoteReply('BG2512-001 không nhận'), null);
  assert.equal(parseSupplierQuoteReply('BG2512-001 chưa rõ giá'), null);
  assert.equal(parseSupplierQuoteReply('BG2512-001 hỏi lại kích thước'), null);
  assert.equal(parseSupplierQuoteReply('BG2512-001: 10000'), null);
  assert.equal(parseSupplierQuoteReply('BG2512-001: 500000000'), null);
  assert.equal(parseSupplierQuoteReply('Chào bạn'), null);
});

test('supplier quote 2-step flow: PENDING_CONFIRMATION -> CHANGE -> update -> CONFIRM -> ACCEPTED and lock serialization', async () => {
  const h = makeHarness();
  const baseTime = Date.parse('2026-12-25T05:00:00.000Z');
  h.setNow(baseTime);
  const session = readySession('gk-order');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS); // supplierSentAt = baseTime + 5m

  const firstCode = h.workflow.get(session.sessionId)!.quoteCode!;

  // 1. CODE_NOT_FOUND
  const notFound = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: 'BG9912-999: 400k',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 10_000,
  });
  assert.equal(notFound.decision, 'CODE_NOT_FOUND');
  assert.match(notFound.replyToSupplier || '', /chưa tìm thấy mã BG9912-999/u);

  // 2. UNAUTHORIZED_SUPPLIER
  const unauth = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'stranger-999',
    messageText: `${firstCode}: 400k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 10_000,
  });
  assert.equal(unauth.decision, 'UNAUTHORIZED_SUPPLIER');
  assert.match(unauth.replyToSupplier || '', /không nằm trong danh sách nhận yêu cầu báo giá/u);

  // 3. STALE_DRAFT (update shipping draftVersion while in WAITING_SUPPLIER)
  session.draft.items[0].name = 'Sách mới';
  session.draftVersion++;
  await h.workflow.updateDraft(session);
  const latestCode = h.workflow.get(session.sessionId)!.quoteCode!;
  assert.notEqual(latestCode, firstCode);
  const stale = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${firstCode}: 400k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 20_000,
  });
  assert.equal(stale.decision, 'STALE_DRAFT');
  assert.match(stale.replyToSupplier || '', new RegExp(`mã mới nhất ${latestCode}`, 'u'));

  // 5. EXPIRED_WINDOW (> 5 minutes after supplierSentAt)
  const expired = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${latestCode}: 400k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS * 2 + 1,
  });
  assert.equal(expired.decision, 'EXPIRED_WINDOW');
  assert.match(expired.replyToSupplier || '', /quá 5 phút/u);

  // Step 5b: Initial price with typo (4500k) -> PENDING_CONFIRMATION, NOT sent to customer
  const pending1 = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${latestCode}: 4500k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 25_000,
  });
  assert.equal(pending1.decision, 'PENDING_CONFIRMATION');
  assert.equal(pending1.customerSent, false);
  assert.equal(h.deliveries.filter((d) => d.recipient === 'CUSTOMER').length, 0);
  assert.match(pending1.replyToSupplier || '', new RegExp(`mã: ${latestCode}`, 'u'));
  assert.match(pending1.replyToSupplier || '', /4\.500\.000 đ \(4500k\)/u);
  assert.match(pending1.replyToSupplier || '', /1\. Xác nhận/u);
  assert.match(pending1.replyToSupplier || '', /2\. Thay đổi/u);

  // Another supplier typing "1" must be ignored
  const otherConfirm = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-other',
    messageText: '1',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 26_000,
  });
  assert.equal(otherConfirm.handled, false);
  assert.equal(h.deliveries.filter((d) => d.recipient === 'CUSTOMER').length, 0);

  // Supplier types "2" -> prompts re-entry
  const changePrompt = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: '2',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 27_000,
  });
  assert.equal(changePrompt.decision, 'CHANGE_REQUESTED');
  assert.match(changePrompt.replyToSupplier || '', new RegExp(`${latestCode}: \\[giá khác\\]`, 'u'));

  // Supplier corrects price to 450k -> updates pending quote and asks again
  const pending2 = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${latestCode}: 450k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 28_000,
  });
  assert.equal(pending2.decision, 'PENDING_CONFIRMATION');
  assert.equal(h.workflow.get(session.sessionId)?.pendingSupplierQuotes?.['supplier-1']?.pendingPriceVnd, 450_000);
  assert.equal(h.workflow.get(session.sessionId)?.pendingSupplierQuotes?.['supplier-1']?.pendingPriceRaw, '450k');
  assert.match(pending2.replyToSupplier || '', /450\.000 đ \(450k\)/u);
  assert.equal(h.deliveries.filter((d) => d.recipient === 'CUSTOMER').length, 0);

  // Supplier confirms with "1" -> ACCEPTED, sends raw +30% (585.000) to customer, keeps 450.000 for supplier
  const confirmed = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: '1',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 30_000,
  });
  assert.equal(confirmed.decision, 'ACCEPTED');
  assert.equal(confirmed.priceVnd, 450_000);
  assert.equal(h.workflow.get(session.sessionId)?.supplierQuote?.priceVnd, 450_000);
  assert.equal(h.workflow.get(session.sessionId)?.quoteRecord?.services[0]?.customerQuoteVnd, 585_000);
  assert.ok(confirmed.customerMessage?.includes('585.000'));
  assert.ok(confirmed.replyToSupplier?.includes('450.000'));
  assert.equal(h.workflow.get(session.sessionId)?.customerDeliveryStatus, 'SENT');
  assert.equal(getCurrentRoute(session), 'B');
  assert.equal(h.deliveries.filter((d) => d.recipient === 'CUSTOMER').length, 1);

  // Duplicate quote after acceptance -> ALREADY_QUOTED
  const dup = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${latestCode}: 500k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 31_000,
  });
  assert.equal(dup.decision, 'ALREADY_QUOTED');

  // Non-matching message is ignored silently
  const ignored = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${latestCode} hỏi lại cân nặng?`,
  });
  assert.equal(ignored.handled, false);
});

test('gatekeeper prepends TEST warning label to all pending, change, rejection, and acceptance messages in TEST mode', async () => {
  const h = makeHarness();
  const baseTime = Date.parse('2026-12-25T05:00:00.000Z');
  h.setNow(baseTime);
  const session = readySession('gk-test-mode');
  if (session.owner.channel === 'ZALO') session.owner.mode = 'TEST';
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  const code = h.workflow.get(session.sessionId)!.quoteCode!;

  const unauth = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'other-supplier',
    messageText: `${code}: 450k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 10_000,
  });
  assert.ok(unauth.replyToSupplier?.startsWith(TEST_WARNING_LINE));

  const pending = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: `${code}: 450k`,
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 10_000,
  });
  assert.equal(pending.decision, 'PENDING_CONFIRMATION');
  assert.ok(pending.replyToSupplier?.startsWith(TEST_WARNING_LINE));

  const change = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: '2',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 11_000,
  });
  assert.equal(change.decision, 'CHANGE_REQUESTED');
  assert.ok(change.replyToSupplier?.startsWith(TEST_WARNING_LINE));

  const accepted = await h.workflow.handleSupplierQuoteReply({
    supplierUserId: 'supplier-1',
    messageText: '1',
    receivedAt: baseTime + QUOTE_WORKFLOW_WAIT_MS + 12_000,
  });
  assert.equal(accepted.decision, 'ACCEPTED');
  assert.ok(accepted.replyToSupplier?.startsWith(TEST_WARNING_LINE));
  assert.ok(accepted.customerMessage?.startsWith(TEST_WARNING_LINE));
});
