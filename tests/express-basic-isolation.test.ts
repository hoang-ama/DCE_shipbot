import './setup';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { expressBasicRouter } from '../src/chatbot/express-basic/routes';
import { clearExpressBasicSessionsForTests, commitSessionChanges, ensureFormToken, getExperimentSession, getOrCreateZaloSession, getSession, getSessionByFormToken, isCurrentSession, resetZaloSession, withExperimentSessionLock, withSessionLock } from '../src/chatbot/express-basic/session';
import { geminiState } from '../src/chatbot/models/gemini';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryOrders } from '../src/modules/booking/state';
import { zaloLogHistory } from '../src/modules/zalo/events';

test('playground endpoint isolates experiments, deduplicates message IDs and has no live Zalo side effects', async () => {
  clearExpressBasicSessionsForTests();
  const before = { zalo: zaloUserSessions.size, orders: inMemoryOrders.length, logs: zaloLogHistory.length };
  const originalAI = geminiState.ai;
  const originalAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://forms.example.com';
  let calls = 0;
  (geminiState as any).ai = { models: { generateContent: async ({ contents }: { contents: string }) => {
    calls++;
    const result = contents.includes('Cảm ơn em nhé.') ? {
      fields: { pickup: null, destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null },
      unresolvedFields: [], requestQuote: false, stopRequested: false,
      spamAssessment: { isSpam: false, reason: 'thanks' }, replyAction: 'SILENT', reply: null,
    } : {
      fields: { pickup: null, destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null },
      unresolvedFields: [], requestQuote: false, stopRequested: false,
      spamAssessment: { isSpam: false, reason: 'normal test message' }, replyAction: 'CONTINUE', reply: null,
    };
    return { text: JSON.stringify(result), usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 } };
  } } };
  const app = express();
  app.use(express.json());
  app.use(expressBasicRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const request = (experimentId: string, messageId: string, message: string) => fetch(`${base}/api/express-basic/playground`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId, messageId, message }) });
    const first = await (await request('experiment-a', 'same-id', 'Chào bạn')).json();
    const duplicate = await (await request('experiment-a', 'same-id', 'Chào bạn')).json();
    const other = await (await request('experiment-b', 'different-id', 'Chào bạn')).json();
    const formSession = await (await request('experiment-form', 'form-message-id', 'Chào bạn')).json();
    const repeatedFormOffer = await (await request('experiment-form', 'form-message-id', 'Chào bạn')).json();
    const silentReply = await (await request('experiment-silent', 'silent-message-id', 'Cảm ơn em nhé.')).json();
    assert.deepEqual(first, duplicate);
    assert.deepEqual(formSession, repeatedFormOffer);
    assert.equal(formSession.formSent, false);
    assert.equal(formSession.formPath, null);
    assert.equal(calls, 7); // Four non-duplicate incomplete turns use two calls, SILENT uses only GE1.
    assert.equal(silentReply.reply, '');
    assert.equal(silentReply.closed, false);
    assert.deepEqual(getExperimentSession('experiment-silent')?.history.map((entry) => entry.role), ['user']);
    assert.equal(first.draft.pickup, '');
    assert.equal(other.draft.pickup, '');
    assert.equal(other.draft.destination, '');
    assert.equal(zaloUserSessions.size, before.zalo);
    assert.equal(inMemoryOrders.length, before.orders);
    assert.equal(zaloLogHistory.length, before.logs);
    const invalid = await request('../bad', 'x', 'hello');
    assert.equal(invalid.status, 400);
    const extra = await fetch(`${base}/api/express-basic/playground`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: 'x', message: 'hi', history: [] }) });
    assert.equal(extra.status, 400);

    const zaloOwner = { channel: 'ZALO' as const, oaId: 'oa-session-isolation', customerId: 'cust-session-isolation', recipientUserId: 'recipient-session-isolation', conversationSessionId: 'conversation-session-isolation' };
    const zaloSession = getOrCreateZaloSession(zaloOwner).session;
    assert.equal(getExperimentSession(zaloSession.sessionId), undefined);
    const privateRead = await fetch(`${base}/api/express-basic/session/${zaloSession.sessionId}`);
    assert.equal(privateRead.status, 404);
    const privateReset = await fetch(`${base}/api/express-basic/session/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: zaloSession.sessionId }),
    });
    assert.equal(privateReset.status, 200);
    assert.equal(getSession(zaloSession.sessionId)?.owner.channel, 'ZALO');
    assert.equal(getOrCreateZaloSession(zaloOwner).session.sessionId, zaloSession.sessionId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    (geminiState as any).ai = originalAI;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
    clearExpressBasicSessionsForTests();
  }
});

test('Web and Zalo share Express Basic while sessions and playground access stay isolated', async () => {
  const controller = await readFile(new URL('../src/chatbot/conversation/controller.ts', import.meta.url), 'utf8');
  const app = await readFile(new URL('../src/frontend/App.tsx', import.meta.url), 'utf8');
  const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const basicRoutes = await readFile(new URL('../src/chatbot/express-basic/routes.ts', import.meta.url), 'utf8');
  assert.match(controller, /processExpressBasic/u);
  assert.doesNotMatch(controller, /processChatPipeline|processZaloChat|runExpressAgent|handleCustomerZaloWorkflow|handleCustomerClosingWorkflow/u);
  assert.match(app, /\/api\/express-basic\/playground/u);
  assert.doesNotMatch(app, /\/api\/express-agent\/playground/u);
  assert.doesNotMatch(app, /\/api\/chat(?:\/jobs)?|passenger-transport|cargo-transport/u);
  assert.match(serverSource, /expressBasicRouter/u);
  assert.doesNotMatch(serverSource, /chatRouter|playgroundRouter|passengerTransportRouter|cargoTransportRouter|startIdleFollowUp/u);
  assert.match(basicRoutes, /getExperimentSession\(experimentId\)/u);
  const basic = await readFile(new URL('../src/chatbot/express-basic/service.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(basic + basicRoutes, /processChatPipeline|processZaloChat|runExpressAgent|expressStep|routeConversation|handleCustomerZaloWorkflow|handleCustomerClosingWorkflow|sendChatbotReply|zalo\/messaging|orchestrator/iu);

  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-a', customerId: 'cust-a', recipientUserId: 'recipient-a', conversationSessionId: 'chat-24h-a' };
  const zalo = getOrCreateZaloSession(owner, ['linked-a']).session;
  const otherCustomer = getOrCreateZaloSession({ ...owner, customerId: 'cust-b', recipientUserId: 'recipient-b', conversationSessionId: 'chat-24h-b' }).session;
  assert.notEqual(zalo.sessionId, otherCustomer.sessionId);
  assert.equal(getOrCreateZaloSession(owner, ['linked-a']).session.sessionId, zalo.sessionId);
  assert.equal(getSession(zalo.sessionId)?.owner.channel, 'ZALO');
  assert.equal(getSession('experiment-private-zalo-session'), undefined);
});

test('Zalo Express sessions separate customers and OAs while authenticated aliases converge', () => {
  clearExpressBasicSessionsForTests();
  const sharedConversation = 'same-chat-session';
  const customerA = getOrCreateZaloSession({ channel: 'ZALO', oaId: 'oa-one', customerId: 'customer-a', recipientUserId: 'customer-a', conversationSessionId: sharedConversation }, ['customer-a', 'alias-a']).session;
  const customerB = getOrCreateZaloSession({ channel: 'ZALO', oaId: 'oa-one', customerId: 'customer-b', recipientUserId: 'customer-b', conversationSessionId: sharedConversation }, ['customer-b']).session;
  const customerAByAlias = getOrCreateZaloSession({ channel: 'ZALO', oaId: 'oa-one', customerId: 'alias-a', recipientUserId: 'alias-a', conversationSessionId: sharedConversation }, ['customer-a', 'alias-a']).session;
  const customerAOtherOA = getOrCreateZaloSession({ channel: 'ZALO', oaId: 'oa-two', customerId: 'customer-a', recipientUserId: 'customer-a', conversationSessionId: sharedConversation }, ['customer-a']).session;
  assert.notEqual(customerA.sessionId, customerB.sessionId);
  assert.equal(customerAByAlias.sessionId, customerA.sessionId);
  assert.notEqual(customerAOtherOA.sessionId, customerA.sessionId);
  customerA.draft.pickup = 'A';
  customerB.draft.pickup = 'B';
  const tokenA = ensureFormToken(customerA);
  const tokenB = ensureFormToken(customerB);
  assert.equal(getSessionByFormToken(tokenA), customerA);
  assert.equal(getSessionByFormToken(tokenB), customerB);
  clearExpressBasicSessionsForTests();
});

test('experiment and form work serialize on the same session; reset invalidates stale form token and commit', async () => {
  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-lock', customerId: 'lock-customer', recipientUserId: 'lock-customer', conversationSessionId: 'lock-chat' };
  const initial = getOrCreateZaloSession(owner, ['lock-customer']).session;
  const oldToken = ensureFormToken(initial);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const order: string[] = [];
  const webWork = withExperimentSessionLock('lock-experiment', async () => withSessionLock(initial.sessionId, async () => {
    order.push('web-start');
    await gate;
    const working = structuredClone(initial);
    working.draft.pickup = 'old-session-write';
    commitSessionChanges(initial, working);
    order.push('web-end');
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const resetWork = resetZaloSession(owner, ['lock-customer']).then((next) => { order.push('reset'); return next; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['web-start']);
  release();
  await webWork;
  const next = await resetWork;
  assert.deepEqual(order, ['web-start', 'web-end', 'reset']);
  assert.notEqual(next.sessionId, initial.sessionId);
  assert.equal(isCurrentSession(initial), false);
  assert.equal(getSessionByFormToken(oldToken), undefined);
  assert.throws(() => commitSessionChanges(initial, structuredClone(initial)), /SUPERSEDED/u);
  clearExpressBasicSessionsForTests();
});

test('session lock waits for in-flight work and does not acquire the same lock recursively', async () => {
  clearExpressBasicSessionsForTests();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const first = withSessionLock('lock-session', async () => { events.push('first-start'); await gate; events.push('first-end'); });
  await new Promise((resolve) => setImmediate(resolve));
  const second = withSessionLock('lock-session', () => { events.push('second'); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['first-start']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second']);
  clearExpressBasicSessionsForTests();
});
