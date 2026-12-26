import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { ensureActiveChatSession, saveSessionsCache } from '../src/chatbot/conversation/service';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers, inMemoryMessages } from '../src/modules/customer/state';
import { clearExpressBasicSessionsForTests, getOrCreateZaloSession, getSession, isCurrentSession } from '../src/chatbot/express-basic/session';
import { createZaloQuoteWorkflowService } from '../src/chatbot/express-basic/quote-workflow/zalo';
import { destroyTestSession, startTestSession } from '../src/chatbot/conversation/test-session';
import { createQuoteWorkflowService, QUOTE_WORKFLOW_WAIT_MS } from '../src/chatbot/express-basic/quote-workflow/service';
import type { QuoteWorkflowDelivery, QuoteWorkflowState } from '../src/chatbot/express-basic/quote-workflow/types';
import type { ExpressBasicSession, ExpressSessionOwner } from '../src/chatbot/express-basic/types';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM } from '../src/chatbot/express-basic/prompt';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { databaseState } from '../src/database/connection';

function readySession(id: string): ExpressBasicSession {
  const owner: ExpressSessionOwner = {
    channel: 'ZALO', mode: 'NORMAL', oaId: 'test-oa', customerId: `customer-${id}`,
    recipientUserId: `customer-${id}`, conversationSessionId: `conversation-${id}`,
  };
  const draft = createEmptyDraft();
  draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  draft.destination = '20 Bạch Đằng, Đà Nẵng';
  draft.deliveryTime = 'Sáng mai';
  draft.items = [{ id: 'item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  draft.addressResolution = {
    pickup: { rawAddress: draft.pickup, normalizedAddress: draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: draft.pickup } },
    destination: { rawAddress: draft.destination, normalizedAddress: draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: draft.destination } },
  };
  return {
    sessionId: id, owner, formSent: false, formToken: null, draftVersion: 1, status: 'ACTIVE', draft,
    history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 1, updatedAt: 1,
  };
}

function makeAdapter(options: {
  now?: number;
  sessions?: Map<string, ExpressBasicSession>;
  live?: boolean;
  persistCustomerReply?: boolean;
  createQuote?: (session: ExpressBasicSession) => { reply: string } | Promise<{ reply: string }>;
  restoreSession?: (state: QuoteWorkflowState) => ExpressBasicSession | undefined;
} = {}) {
  let now = options.now ?? 1_800_000_000_000;
  const sessions = options.sessions || new Map<string, ExpressBasicSession>();
  const saved: QuoteWorkflowState[] = [];
  const deliveries: Array<{ recipient: QuoteWorkflowDelivery['recipient']; recipientId: string; text: string }> = [];
  const persistedReplies: Array<{ sessionId: string; text: string }> = [];
  const logs: string[] = [];
  const workflow = createZaloQuoteWorkflowService({
    now: () => now,
    waitMs: QUOTE_WORKFLOW_WAIT_MS,
    store: { load: () => structuredClone(saved), save: (states) => saved.splice(0, saved.length, ...structuredClone(states)) },
    getSession: (id) => sessions.get(id),
    restoreSession: options.restoreSession,
    isCurrent: (session) => sessions.get(session.sessionId) === session,
    listOps: async () => ['ops-account-1', 'ops-account-2'],
    listSuppliers: async () => ['supplier-account-1'],
    sendOps: async (recipientId, text) => { deliveries.push({ recipient: recipientId.startsWith('supplier-') ? 'SUPPLIER' : 'OPS', recipientId, text }); return true; },
    sendCustomer: async (recipientId, text) => { deliveries.push({ recipient: 'CUSTOMER', recipientId, text }); return true; },
    ...(options.persistCustomerReply !== true ? {
      persistCustomerReply: async (state: QuoteWorkflowState, text: string) => { persistedReplies.push({ sessionId: state.sessionId, text }); },
    } : {}),
    createQuote: options.createQuote,
    liveEnabled: () => options.live ?? true,
    log: (line) => logs.push(line),
  });
  return {
    workflow, sessions, saved, deliveries, persistedReplies, logs,
    setNow(value: number) { now = value; },
    async advance(ms = QUOTE_WORKFLOW_WAIT_MS) { now += ms; await workflow.runDue(now); },
  };
}

test('production Zalo adapter routes Ops, Supplier, and quote to the right customer after 5 and 10 minutes', async () => {
  const h = makeAdapter();
  const session = readySession('zalo-flow');
  h.sessions.set(session.sessionId, session);

  const incomplete = structuredClone(session);
  incomplete.sessionId = 'incomplete';
  incomplete.draft.pickup = '';
  h.sessions.set(incomplete.sessionId, incomplete);
  assert.equal(await h.workflow.activate(incomplete), undefined);
  assert.equal(h.deliveries.length, 0);

  await h.workflow.activate(session);
  assert.deepEqual(h.deliveries.filter((entry) => entry.recipient === 'OPS').map((entry) => entry.recipientId), ['ops-account-1', 'ops-account-2']);
  await h.workflow.activate(session);
  assert.equal(h.deliveries.filter((entry) => entry.recipient === 'OPS').length, 2);

  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.deliveries.filter((entry) => entry.recipient === 'SUPPLIER').length, 1);
  assert.equal(h.deliveries.find((entry) => entry.recipient === 'SUPPLIER')?.recipientId, 'supplier-account-1');
  assert.equal(h.deliveries.some((entry) => entry.recipient === 'CUSTOMER'), false);

  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  const customer = h.deliveries.filter((entry) => entry.recipient === 'CUSTOMER');
  assert.equal(customer.length, 1);
  assert.equal(customer[0].recipientId, 'customer-zalo-flow');
  assert.equal(h.persistedReplies.length, 1);
  assert.equal(h.workflow.get(session.sessionId)?.status, 'SYSTEM_QUOTED');
  assert.equal(session.status, 'ACTIVE');
});

test('concurrent Zalo owners stay isolated and a Draft update prevents delivery of the old version', async () => {
  const h = makeAdapter({ createQuote: (session) => ({ reply: `Báo giá theo địa chỉ ${session.draft.destination}` }) });
  const first = readySession('customer-a');
  const second = readySession('customer-b');
  h.sessions.set(first.sessionId, first);
  h.sessions.set(second.sessionId, second);
  await h.workflow.activate(first);
  await h.workflow.activate(second);

  first.draft.destination = 'Một địa chỉ mới, Hà Nội';
  first.draft.addressResolution!.destination = {
    rawAddress: first.draft.destination, normalizedAddress: first.draft.destination,
    city: 'Hà Nội', status: 'RESOLVED', source: 'TEST',
    detailValidation: { status: 'VALID', requirement: '', address: first.draft.destination },
  };
  first.draftVersion++;
  await h.workflow.updateDraft(first);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.deliveries.some((entry) => entry.recipient === 'CUSTOMER' && entry.recipientId === 'customer-customer-a'), false);
  assert.equal(h.deliveries.some((entry) => entry.recipient === 'SUPPLIER'), true);

  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  const customerIds = h.deliveries.filter((entry) => entry.recipient === 'CUSTOMER').map((entry) => entry.recipientId);
  assert.deepEqual(customerIds, ['customer-customer-a', 'customer-customer-b']);
  assert.equal(h.workflow.get(first.sessionId)?.draftVersion, 2);
  assert.match(h.workflow.get(first.sessionId)?.quoteReply || '', /Một địa chỉ mới/u);
});

test('reset, expiry, or handover cancellation prevents outstanding Zalo deliveries', async () => {
  const h = makeAdapter();
  const session = readySession('cancelled');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.workflow.cancel(session.sessionId, 'CUSTOMER_RESET');
  await h.advance(QUOTE_WORKFLOW_WAIT_MS * 3);
  assert.equal(h.deliveries.some((entry) => entry.recipient === 'SUPPLIER' || entry.recipient === 'CUSTOMER'), false);

  const expired = readySession('expired');
  h.sessions.set(expired.sessionId, expired);
  await h.workflow.activate(expired);
  h.sessions.delete(expired.sessionId);
  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.workflow.get(expired.sessionId)?.status, 'CANCELLED');

  const handover = readySession('handover');
  h.sessions.set(handover.sessionId, handover);
  await h.workflow.activate(handover);
  await h.workflow.cancelOwner(handover.owner, 'HUMAN_TAKEOVER');
  await h.advance(QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(h.workflow.get(handover.sessionId)?.status, 'CANCELLED');
});

test('restart restores a valid active Zalo session and resumes its deadline without repeating Ops notices', async () => {
  const h = makeAdapter();
  const session = readySession('restart');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  const opsCountBeforeRestart = h.deliveries.filter((entry) => entry.recipient === 'OPS').length;
  const restartedSessions = new Map<string, ExpressBasicSession>();
  const restarted = makeAdapter({
    now: 1_800_000_000_000,
    sessions: restartedSessions,
    restoreSession: (state) => {
      if (!state.sessionSnapshot) return undefined;
      const restored = { ...structuredClone(state.sessionSnapshot), formToken: null };
      restartedSessions.set(restored.sessionId, restored);
      return restored;
    },
  });
  restarted.saved.splice(0, restarted.saved.length, ...structuredClone(h.saved));
  await restarted.workflow.restore();
  assert.equal(restarted.deliveries.filter((entry) => entry.recipient === 'OPS').length, 0);
  assert.equal(restarted.workflow.get(session.sessionId)?.status, 'WAITING_OPS');
  await restarted.advance(QUOTE_WORKFLOW_WAIT_MS);
  assert.equal(restarted.deliveries.filter((entry) => entry.recipient === 'SUPPLIER').length, 1);
  assert.equal(restarted.deliveries.filter((entry) => entry.recipient === 'OPS').length, 0);
  assert.equal(opsCountBeforeRestart, 2);
});

test('liveZalo disabled blocks all real-channel sends, even while scheduler advances', async () => {
  const h = makeAdapter({ live: false });
  const session = readySession('live-disabled');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance();
  await h.advance();
  assert.equal(h.deliveries.length, 0);
  assert.equal(h.workflow.get(session.sessionId)?.customerDeliveryStatus, 'FAILED');
  assert.ok(h.logs.filter((line) => line.includes('LIVE_ZALO_DISABLED')).length >= 3);
});

test('system pricing failure yields the existing unavailable-price response to the same Zalo owner', async () => {
  const h = makeAdapter({ createQuote: () => { throw new Error('pricing unavailable'); } });
  const session = readySession('price-failure');
  h.sessions.set(session.sessionId, session);
  await h.workflow.activate(session);
  await h.advance();
  await h.advance();
  const customer = h.deliveries.find((entry) => entry.recipient === 'CUSTOMER');
  assert.equal(customer?.recipientId, 'customer-price-failure');
  assert.match(customer?.text || '', /chưa có báo giá phù hợp/u);
  assert.equal(h.workflow.get(session.sessionId)?.customerDeliveryStatus, 'SENT');
});

test('customer quote delivery updates Express history, Zalo conversation history, and CRM', async () => {
  const user = `quote-history-${Date.now()}`;
  const nowIso = new Date().toISOString();
  inMemoryCustomers.set(user, {
    user_id: user, name: 'Quote history test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: nowIso, last_interaction: nowIso, last_message: '', shipping_info: {},
  });
  const chat = ensureActiveChatSession(user).session;
  const owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }> = {
    channel: 'ZALO', mode: 'NORMAL', oaId: 'test-oa', customerId: user,
    recipientUserId: user, conversationSessionId: String(chat.sessionId || ''),
  };
  const session = getOrCreateZaloSession(owner).session;
  Object.assign(session, readySession(session.sessionId));
  session.owner = owner;
  const h = makeAdapter({ sessions: new Map([[session.sessionId, session]]), persistCustomerReply: true });
  try {
    await h.workflow.activate(session);
    await h.advance();
    await h.advance();
    const quoteMessage = h.deliveries.find((entry) => entry.recipient === 'CUSTOMER')?.text;
    assert.ok(quoteMessage);
    assert.equal(session.status, 'ACTIVE');
    assert.ok(session.quoteHistory.length > 0);
    assert.ok(session.history.some((entry) => entry.role === 'model' && entry.content === quoteMessage));
    assert.ok(chat.history.some((entry) => entry.role === 'model' && entry.content === quoteMessage));
    assert.ok(inMemoryMessages.some((entry) => entry.user_id === user && entry.sender === 'bot' && entry.message_text === quoteMessage));
    assert.equal(session.quoteDelivery[String(session.quoteHistory.at(-1)?.quoteVersion)], 'SENT');
  } finally {
    zaloUserSessions.delete(user);
    inMemoryCustomers.delete(user);
    for (let i = inMemoryMessages.length - 1; i >= 0; i--) if (inMemoryMessages[i].user_id === user) inMemoryMessages.splice(i, 1);
    clearExpressBasicSessionsForTests();
  }
});

test('Zalo controller activates the workflow only after committing a complete Draft', async () => {
  const user = `1234567890${Date.now()}`;
  const nowIso = new Date().toISOString();
  const previousDbPool = databaseState.dbPool;
  const previousLive = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'false';
  databaseState.dbPool = { query: async () => ({ rows: [] }) } as never;
  inMemoryCustomers.set(user, {
    user_id: user, name: 'Controller quote test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: nowIso, last_interaction: nowIso, last_message: '', shipping_info: {},
  });
  const notices: string[] = [];
  const store = { load: () => [] as QuoteWorkflowState[], save: () => undefined };
  const workflow = createQuoteWorkflowService({
    store,
    sessions: { get: getSession, isCurrent: (session) => isCurrentSession(session) },
    listOps: async () => ['mock-ops'], listSuppliers: async () => ['mock-supplier'],
    send: async (delivery) => { notices.push(delivery.recipient); return true; },
    createQuote: () => ({ reply: 'Mock quote' }),
  });
  try {
    await handleZaloConversationEvent({
      event_name: 'user_send_text', user_id_by_app: user, sender: { id: user }, recipient: { id: 'quote-controller-oa' },
      message: { msg_id: `quote-controller-${Date.now()}`, text: 'Tôi cần gửi hàng' },
    }, {}, {
      quoteWorkflow: workflow,
      processExpressBasic: (async (working) => {
        working.draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
        working.draft.destination = '20 Bạch Đằng, Đà Nẵng';
        working.draft.deliveryTime = 'Sáng mai';
        working.draft.items = [{ id: 'item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
        working.draft.addressResolution = {
          pickup: { rawAddress: working.draft.pickup, normalizedAddress: working.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: working.draft.pickup } },
          destination: { rawAddress: working.draft.destination, normalizedAddress: working.draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: working.draft.destination } },
        };
        working.draftVersion = 1;
        return {
          architecture: 'EXPRESS_BASIC', intent: 'SERVICE_REQUEST', reply: '', formPath: null,
          formSent: false, closed: false, draft: working.draft, draftVersion: working.draftVersion,
          spamAssessment: { isSpam: false, reason: 'test' },
        };
      }) as typeof processExpressBasic,
    });
    const expressSession = [...(workflow.list())][0];
    assert.ok(expressSession);
    assert.equal(expressSession.status, 'WAITING_OPS');
    assert.deepEqual(notices, ['OPS']);
    assert.equal(getSession(expressSession.sessionId)?.draft.pickup, 'Số 1 Đại Cồ Việt, Hà Nội');
  } finally {
    databaseState.dbPool = previousDbPool;
    if (previousLive === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previousLive;
    zaloUserSessions.delete(user);
    inMemoryCustomers.delete(user);
    clearExpressBasicSessionsForTests();
    saveSessionsCache();
  }
});

test('a silent customer turn during an active quote workflow does not cancel or restart it', async () => {
  const user = `reply-action-workflow-${Date.now()}`;
  const nowIso = new Date().toISOString();
  const previousDbPool = databaseState.dbPool;
  const previousTestOpen = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'false';
  databaseState.dbPool = { query: async () => ({ rows: [] }) } as never;
  inMemoryCustomers.set(user, {
    user_id: user, name: 'Reply action workflow test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: nowIso, last_interaction: nowIso, last_message: '', shipping_info: {},
  });
  const { session: chatSession } = ensureActiveChatSession(user, { initialInfo: {} });
  const owner: ExpressSessionOwner = {
    channel: 'ZALO', mode: 'NORMAL', oaId: 'reply-action-oa', customerId: user,
    recipientUserId: user, conversationSessionId: chatSession.sessionId || '',
  };
  const expressSession = getOrCreateZaloSession(owner, [user]).session;
  expressSession.draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  expressSession.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  expressSession.draft.deliveryTime = 'Sáng mai';
  expressSession.draft.items = [{ id: 'workflow-item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  expressSession.draft.addressResolution = {
    pickup: { rawAddress: expressSession.draft.pickup, normalizedAddress: expressSession.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: expressSession.draft.pickup } },
    destination: { rawAddress: expressSession.draft.destination, normalizedAddress: expressSession.draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: expressSession.draft.destination } },
  };
  expressSession.draftVersion = 1;
  const stores = { load: () => [] as QuoteWorkflowState[], save: () => undefined };
  const notices: string[] = [];
  const workflow = createQuoteWorkflowService({
    store: stores,
    sessions: { get: getSession, isCurrent: (session) => isCurrentSession(session) },
    listOps: async () => ['mock-ops'], listSuppliers: async () => ['mock-supplier'],
    send: async (delivery) => { notices.push(delivery.recipient); return true; },
    createQuote: () => ({ reply: 'Mock quote' }),
  });
  let customerSends = 0;
  const ge1: ModelCall = async (system) => {
    assert.equal(system, EXPRESS_BASIC_GEMINI_1_SYSTEM);
    return { value: {
      fields: { pickup: null, destination: null, items: null, deliveryTime: null, notes: null },
      unresolvedFields: [], requestQuote: false, stopRequested: false,
      spamAssessment: { isSpam: false, reason: 'thanks' }, replyAction: 'SILENT', reply: null,
    }, detail: {} };
  };
  try {
    await workflow.activate(expressSession);
    assert.equal(workflow.get(expressSession.sessionId)?.status, 'WAITING_OPS');
    const beforeVersion = expressSession.draftVersion;
    await handleZaloConversationEvent({
      event_name: 'user_send_text', user_id_by_app: user, sender: { id: user }, recipient: { id: 'reply-action-oa' },
      message: { msg_id: `reply-action-message-${user}`, text: 'Cảm ơn em nhé.' },
    }, {}, {
      quoteWorkflow: workflow,
      sendChatbotReply: async () => { customerSends += 1; return true; },
      processExpressBasic: (async (working, message, _call, options) => processExpressBasic(working, message, ge1, options)) as typeof processExpressBasic,
    });
    assert.equal(customerSends, 0);
    assert.equal(expressSession.draftVersion, beforeVersion);
    assert.equal(expressSession.status, 'ACTIVE');
    assert.equal(workflow.get(expressSession.sessionId)?.status, 'WAITING_OPS');
    assert.deepEqual(notices, ['OPS']);
  } finally {
    databaseState.dbPool = previousDbPool;
    if (previousTestOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previousTestOpen;
    zaloUserSessions.delete(user);
    inMemoryCustomers.delete(user);
    clearExpressBasicSessionsForTests();
    saveSessionsCache();
  }
});

test('Zalo TEST mode activates workflow, handles supplier quote reply, and labels all messages with TEST warning', async () => {
  const TEST_LABEL = '⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG';
  const { session: sandbox } = startTestSession({
    oaId: 'test-oa',
    customerId: 'customer-zalo-test-full-flow',
    recipientUserId: 'customer-zalo-test-full-flow',
    aliases: ['customer-zalo-test-full-flow'],
  });
  try {
    const h = makeAdapter();
    const testSession = readySession('zalo-test-full-flow');
    testSession.owner = {
      channel: 'ZALO',
      mode: 'TEST',
      oaId: sandbox.oaId,
      customerId: sandbox.customerId,
      recipientUserId: sandbox.recipientUserId,
      conversationSessionId: sandbox.id,
    };
    h.sessions.set(testSession.sessionId, testSession);

    const started = await h.workflow.activate(testSession);
    assert.ok(started?.quoteCode);
    assert.ok(h.deliveries.filter((d) => d.recipient === 'OPS').every((d) => d.text.startsWith(TEST_LABEL)));

    await h.advance(QUOTE_WORKFLOW_WAIT_MS);
    const supplierReq = h.deliveries.find((d) => d.recipient === 'SUPPLIER');
    assert.ok(supplierReq);
    assert.ok(supplierReq.text.startsWith(TEST_LABEL));
    assert.ok(supplierReq.text.includes(`Mã báo giá: ${started.quoteCode}`));

    const pending = await h.workflow.handleSupplierQuoteReply({
      supplierUserId: 'supplier-account-1',
      messageText: `${started.quoteCode}: 450k`,
      receivedAt: 1_800_000_000_000 + QUOTE_WORKFLOW_WAIT_MS + 30_000,
    });
    assert.equal(pending.handled, true);
    assert.equal(pending.decision, 'PENDING_CONFIRMATION');
    assert.equal(pending.customerSent, false);
    assert.ok(pending.replyToSupplier?.startsWith(TEST_LABEL));

    const reply = await h.workflow.handleSupplierQuoteReply({
      supplierUserId: 'supplier-account-1',
      messageText: '1',
      receivedAt: 1_800_000_000_000 + QUOTE_WORKFLOW_WAIT_MS + 35_000,
    });
    assert.equal(reply.handled, true);
    assert.equal(reply.decision, 'ACCEPTED');
    assert.equal(reply.priceVnd, 450_000);
    assert.ok(reply.replyToSupplier?.startsWith(TEST_LABEL));
    assert.ok(reply.customerMessage?.startsWith(TEST_LABEL));

    const customerDelivery = h.deliveries.find((d) => d.recipient === 'CUSTOMER');
    assert.ok(customerDelivery);
    assert.ok(customerDelivery.text.startsWith(TEST_LABEL));
    assert.ok(customerDelivery.text.includes('585.000'));
    assert.ok(reply.replyToSupplier?.includes('450.000'));
  } finally {
    destroyTestSession(sandbox.id);
  }
});
