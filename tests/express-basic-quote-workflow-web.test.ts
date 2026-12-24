import './setup';
import assert from 'node:assert/strict';
import express from 'express';
import test from 'node:test';
import { createExpressBasicRouter } from '../src/chatbot/express-basic/routes';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import { createZaloQuoteWorkflowService } from '../src/chatbot/express-basic/quote-workflow/zalo';
import { QUOTE_WORKFLOW_WAIT_MS } from '../src/chatbot/express-basic/quote-workflow/service';
import type { QuoteWorkflowDelivery, QuoteWorkflowState, QuoteWorkflowStore } from '../src/chatbot/express-basic/quote-workflow/types';
import type { ExpressBasicSession, ExpressSessionOwner } from '../src/chatbot/express-basic/types';
import type { QuoteRecord } from '../src/chatbot/express-basic/pricing/types';
import { clearExpressBasicSessionsForTests, getExperimentSession, getSession } from '../src/chatbot/express-basic/session';
import type { processExpressBasic } from '../src/chatbot/express-basic/service';
import { expressBasicQuoteChatMessageId, isCurrentExpressBasicQuote, shouldSyncExpressBasicQuoteToChat } from '../src/frontend/utils/express-basic-quote-sync';
import type { ExpressBasicQuoteView } from '../src/frontend/components/express-basic/ExpressBasicContextView';
import { inMemoryCustomers, inMemoryMessages } from '../src/modules/customer/state';
import { zaloUserSessions } from '../src/chatbot/conversation/state';

function setCompleteDraft(session: ExpressBasicSession): void {
  session.draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  session.draft.deliveryTime = 'Sáng mai';
  session.draft.items = [{ id: 'item', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
  session.draftVersion = 1;
}

function validResult(session: ExpressBasicSession) {
  return {
    architecture: 'EXPRESS_BASIC' as const, intent: 'SERVICE_REQUEST' as const, reply: '', formPath: null,
    formSent: false, closed: false, draft: session.draft, draftVersion: session.draftVersion,
    spamAssessment: { isSpam: false, reason: 'test' },
  };
}

function makeTestServer(options: { fakeNow?: number; liveZalo?: boolean } = {}) {
  let now = options.fakeNow ?? 1_800_000_000_000;
  const savedProductionStates: QuoteWorkflowState[] = [];
  const store: QuoteWorkflowStore = {
    load: () => structuredClone(savedProductionStates),
    save: (states) => savedProductionStates.splice(0, savedProductionStates.length, ...structuredClone(states)),
  };
  const deliveries: Array<{ recipient: QuoteWorkflowDelivery['recipient']; recipientId: string; text: string }> = [];
  const workflow = createZaloQuoteWorkflowService({
    store,
    now: () => now,
    waitMs: QUOTE_WORKFLOW_WAIT_MS,
    getSession,
    isCurrent: (session, owner) => owner.channel === 'WEB_TEST' && session.owner.channel === 'WEB_TEST'
      && session.owner.experimentId === owner.experimentId && getExperimentSession(owner.experimentId) === session,
    listOps: async () => ['ops-configured-a', 'ops-configured-b'],
    listSuppliers: async () => ['supplier-configured'],
    sendOps: async (recipientId, text) => {
      deliveries.push({ recipient: recipientId.startsWith('supplier-') ? 'SUPPLIER' : 'OPS', recipientId, text });
      return true;
    },
    sendCustomer: async (recipientId, text) => { deliveries.push({ recipient: 'CUSTOMER', recipientId, text }); return false; },
    liveEnabled: () => options.liveZalo ?? true,
    createQuote: (session) => {
      const quote: QuoteRecord = {
        quoteVersion: session.quoteHistory.length + 1,
        draftVersion: session.draftVersion,
        status: 'UNAVAILABLE',
        source: 'CHAT',
        draftSnapshot: structuredClone(session.draft),
        services: [], surcharges: [], changedFields: [],
        reply: `Chưa có báo giá cho ${session.owner.channel === 'WEB_TEST' ? session.owner.experimentId : 'owner sai'}.`,
        createdAt: now, expiresAt: null, pricingContextHash: 'test-only',
      };
      session.quoteHistory.push(quote);
      return { reply: quote.reply, quote };
    },
    log: () => undefined,
  });
  const processDraft: typeof processExpressBasic = async (working, message) => {
    if (message === 'complete') setCompleteDraft(working);
    if (message === 'invalidate') {
      working.draft.pickup = '';
      working.draftVersion++;
    }
    if (message === 'change') {
      working.draft.destination = '30 Lê Lợi, Hải Phòng';
      working.draft.addressResolution!.destination = {
        rawAddress: working.draft.destination, normalizedAddress: working.draft.destination,
        city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST',
        detailValidation: { status: 'VALID', requirement: '', address: working.draft.destination },
      };
      working.draftVersion++;
    }
    return validResult(working);
  };
  const app = express();
  app.use(express.json());
  app.use(createExpressBasicRouter({ quoteWorkflow: workflow, processExpressBasic: processDraft }));
  const server = app.listen(0);
  return {
    workflow, deliveries, savedProductionStates,
    async start(): Promise<string> {
      await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      return `http://127.0.0.1:${address.port}`;
    },
    async close() { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
    async advance(ms = QUOTE_WORKFLOW_WAIT_MS) { now += ms; await workflow.runDue(now); },
  };
}

test('Web routes activate only complete drafts, send labeled role notices, and publish quote history to that session', async () => {
  clearExpressBasicSessionsForTests();
  const server = makeTestServer();
  const base = await server.start();
  try {
    const incomplete = await fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId: 'web-incomplete', messageId: 'incomplete-1', message: 'hello' }),
    });
    assert.equal(incomplete.status, 200);
    assert.equal(server.workflow.get((await incomplete.json()).sessionId)?.status, undefined);
    assert.equal(server.deliveries.length, 0);

    const post = await fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId: 'web-complete', messageId: 'complete-1', message: 'complete' }),
    });
    const postResult = await post.json();
    assert.equal(post.status, 200);
    assert.equal(postResult.experimentId, 'web-complete');
    assert.equal(server.workflow.get(postResult.sessionId)?.status, 'WAITING_OPS');
    assert.deepEqual(server.deliveries.map((entry) => [entry.recipient, entry.recipientId]), [
      ['OPS', 'ops-configured-a'], ['OPS', 'ops-configured-b'],
    ]);
    assert.ok(server.deliveries.every((entry) => entry.text.startsWith('[TEST - KHÔNG XỬ LÝ ĐƠN HÀNG]')));
    assert.equal(server.savedProductionStates.length, 1, 'the isolated Web Test workflow is persisted for restart recovery');

    await server.advance();
    assert.equal(server.deliveries.at(-1)?.recipient, 'SUPPLIER');
    assert.equal(server.deliveries.at(-1)?.recipientId, 'supplier-configured');
    assert.ok(server.deliveries.at(-1)?.text.startsWith('[TEST - KHÔNG XỬ LÝ ĐƠN HÀNG]'));
    await server.advance();
    assert.equal(server.deliveries.some((entry) => entry.recipient === 'CUSTOMER'), false);

    const read = async () => fetch(`${base}/api/express-basic/session/web-complete`, { cache: 'no-store' }).then((response) => response.json());
    const firstRead = await read();
    const secondRead = await read();
    assert.equal(firstRead.experimentId, 'web-complete');
    assert.equal(firstRead.sessionId, postResult.sessionId);
    assert.equal(firstRead.quoteHistory.length, 1);
    assert.equal(firstRead.quoteHistory[0].source, 'CHAT');
    assert.equal(firstRead.quoteHistory[0].draftVersion, firstRead.version);
    assert.equal(secondRead.quoteHistory.length, 1);
    assert.equal(firstRead.quoteHistory[0].reply, secondRead.quoteHistory[0].reply);
    assert.equal(server.workflow.get(postResult.sessionId)?.status, 'SYSTEM_QUOTED');
    assert.equal(getExperimentSession('web-complete')?.status, 'ACTIVE');
    assert.equal(inMemoryCustomers.has('web-complete'), false);
    assert.equal(inMemoryMessages.some((message) => message.user_id === 'web-complete'), false);
    assert.equal(zaloUserSessions.has('web-complete'), false);

    const savedStates = structuredClone(server.savedProductionStates);
    clearExpressBasicSessionsForTests();
    const restarted = createZaloQuoteWorkflowService({
      store: { load: () => structuredClone(savedStates), save: () => undefined },
      now: () => 1_800_000_000_000,
      getSession,
      isCurrent: (session, owner) => owner.channel === 'WEB_TEST' && session.owner.channel === 'WEB_TEST'
        && session.owner.experimentId === owner.experimentId && getExperimentSession(owner.experimentId) === session,
      listOps: async () => [], listSuppliers: async () => [], log: () => undefined,
    });
    await restarted.restore();
    assert.equal(getExperimentSession('web-complete')?.quoteHistory.length, 1, 'Web Test session snapshot restores with its system quote after restart');
  } finally {
    await server.close();
    clearExpressBasicSessionsForTests();
  }
});

test('Web reset and incomplete Draft updates cancel old quotes; separate experiments do not share results', async () => {
  clearExpressBasicSessionsForTests();
  const server = makeTestServer();
  const base = await server.start();
  const post = (experimentId: string, messageId: string, message: string) => fetch(`${base}/api/express-basic/playground`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ experimentId, messageId, message }),
  });
  try {
    const [aResponse, bResponse] = await Promise.all([
      post('web-a', 'a-1', 'complete'), post('web-b', 'b-1', 'complete'),
    ]);
    const [a, b] = await Promise.all([aResponse.json(), bResponse.json()]);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(server.workflow.get(a.sessionId)?.owner.channel, 'WEB_TEST');
    assert.equal(server.workflow.get(b.sessionId)?.owner.channel, 'WEB_TEST');

    await fetch(`${base}/api/express-basic/session/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: 'web-a' }),
    });
    assert.equal(server.workflow.get(a.sessionId)?.status, 'CANCELLED');
    const replacement = await post('web-a', 'a-2', 'complete').then((response) => response.json());
    assert.notEqual(replacement.sessionId, a.sessionId);

    await post('web-b', 'b-2', 'invalidate');
    assert.equal(server.workflow.get(b.sessionId)?.status, 'PAUSED');
    await server.advance(QUOTE_WORKFLOW_WAIT_MS * 2);
    const currentA = await fetch(`${base}/api/express-basic/session/web-a`).then((response) => response.json());
    const currentB = await fetch(`${base}/api/express-basic/session/web-b`).then((response) => response.json());
    assert.equal(currentA.sessionId, replacement.sessionId);
    assert.equal(currentA.quoteHistory.length, 0);
    assert.equal(currentB.quoteHistory.length, 0);
    assert.equal(server.deliveries.filter((entry) => entry.recipient === 'CUSTOMER').length, 0);
    assert.ok(server.savedProductionStates.every((state) => state.channel === 'WEB_TEST'));
  } finally {
    await server.close();
    clearExpressBasicSessionsForTests();
  }
});

test('polling sync admits CHAT and FORM quotes once per current experiment session and Draft version', () => {
  const quote = { source: 'CHAT', quoteVersion: 3, draftVersion: 7 } as ExpressBasicQuoteView;
  const identity = { experimentId: 'web-a', sessionId: 'session-a', draftVersion: 7 };
  assert.equal(shouldSyncExpressBasicQuoteToChat(quote), true);
  assert.equal(isCurrentExpressBasicQuote(quote, identity, identity), true);
  assert.equal(isCurrentExpressBasicQuote(quote, identity, { ...identity, sessionId: 'session-b' }), false);
  assert.equal(isCurrentExpressBasicQuote(quote, identity, { ...identity, experimentId: 'web-b' }), false);
  assert.equal(isCurrentExpressBasicQuote(quote, identity, { ...identity, draftVersion: 8 }), false);
  assert.equal(expressBasicQuoteChatMessageId('web-a', 3, 'session-a'), expressBasicQuoteChatMessageId('web-a', 3, 'session-a'));
  assert.notEqual(expressBasicQuoteChatMessageId('web-a', 3, 'session-a'), expressBasicQuoteChatMessageId('web-a', 3, 'session-b'));
});

test('a completed quote is excluded from the current Web chat after its Draft version changes', async () => {
  clearExpressBasicSessionsForTests();
  const server = makeTestServer();
  const base = await server.start();
  try {
    const send = (messageId: string, message: string) => fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId: 'web-stale', messageId, message }),
    });
    const created = await send('stale-1', 'complete').then((response) => response.json());
    await server.advance();
    await server.advance();
    const quoted = await fetch(`${base}/api/express-basic/session/web-stale`).then((response) => response.json());
    assert.equal(quoted.quoteHistory.length, 1);
    assert.equal(quoted.quoteHistory[0].draftVersion, 1);

    await send('stale-2', 'change');
    const changed = await fetch(`${base}/api/express-basic/session/web-stale`).then((response) => response.json());
    assert.equal(changed.sessionId, created.sessionId);
    assert.equal(changed.version, 2);
    assert.equal(changed.quoteHistory[0].draftVersion, 1);
    const staleQuote = changed.quoteHistory[0] as ExpressBasicQuoteView;
    const quoteIdentity = { experimentId: changed.experimentId, sessionId: changed.sessionId, draftVersion: changed.version };
    assert.equal(isCurrentExpressBasicQuote(staleQuote, { ...quoteIdentity, draftVersion: staleQuote.draftVersion }, quoteIdentity), false);
    assert.equal(server.workflow.get(created.sessionId)?.status, 'WAITING_OPS');
  } finally {
    await server.close();
    clearExpressBasicSessionsForTests();
  }
});

test('disabled liveZalo blocks Web role notices without routing the quote to a Zalo customer', async () => {
  clearExpressBasicSessionsForTests();
  const server = makeTestServer({ liveZalo: false });
  const base = await server.start();
  try {
    const response = await fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId: 'web-live-off', messageId: 'live-off-1', message: 'complete' }),
    });
    const created = await response.json();
    await server.advance();
    await server.advance();
    const view = await fetch(`${base}/api/express-basic/session/web-live-off`).then((result) => result.json());
    assert.equal(server.deliveries.some((entry) => entry.recipient === 'CUSTOMER'), false);
    assert.equal(server.deliveries.length, 0);
    assert.equal(view.quoteHistory.length, 1);
    assert.equal(view.quoteHistory[0].source, 'CHAT');
    assert.equal(view.sessionId, created.sessionId);
  } finally {
    await server.close();
    clearExpressBasicSessionsForTests();
  }
});
