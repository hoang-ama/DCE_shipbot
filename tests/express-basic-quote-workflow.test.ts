import './setup';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import { createQuoteWorkflowService, QUOTE_WORKFLOW_WAIT_MS } from '../src/chatbot/express-basic/quote-workflow/service';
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
