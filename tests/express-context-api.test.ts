import './setup';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { clearExpressBasicSessionsForTests, getOrCreateSession, getOrCreateZaloSession } from '../src/chatbot/express-basic/session';
import { router as customerRouter } from '../src/modules/customer/routes';

test('CRM Express context reads only exact existing Zalo owner/session and never creates a session', async () => {
  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-context-test', customerId: 'crm-customer-context', recipientUserId: 'recipient-context', conversationSessionId: 'crm-chat-session-context' };
  const session = getOrCreateZaloSession(owner, ['crm-customer-context', 'crm-alias-context']).session;
  session.draft.items = [{ id: 'one-item', name: 'Hoa quả', quantity: 1, weight: 7, weightUnit: 'kg', dimensions: null }];
  session.draftVersion = 3;
  session.lastIntent = 'PROVIDE_INFO';
  const experiment = getOrCreateSession('context-experiment');
  const app = express();
  app.use(customerRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const url = `${base}/api/crm/customers/${encodeURIComponent(owner.customerId)}/express-context?sessionId=${encodeURIComponent(owner.conversationSessionId)}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json() as any;
    assert.equal(body.version, 3);
    assert.equal(body.draft.items[0].weight, 7);
    assert.equal(body.intent, 'PROVIDE_INFO');
    assert.equal(body.sessionId, undefined);
    assert.equal((await fetch(`${base}/api/crm/customers/wrong-customer/express-context?sessionId=${owner.conversationSessionId}`)).status, 404);
    assert.equal((await fetch(`${base}/api/crm/customers/${owner.customerId}/express-context?sessionId=wrong-session`)).status, 404);
    assert.equal((await fetch(`${base}/api/crm/customers/${owner.customerId}/express-context?sessionId=${experiment.sessionId}`)).status, 404);
    assert.equal((await fetch(`${base}/api/crm/customers/${owner.customerId}/express-context`)).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearExpressBasicSessionsForTests();
  }
});

test('Zalo context frontend stays isolated from legacy Waybill and Express controller maintains isolated polling', async () => {
  const serverSource = await readFile(new URL('../server.ts', import.meta.url), 'utf8');
  const appSource = await readFile(new URL('../src/frontend/App.tsx', import.meta.url), 'utf8');
  const chatPanel = await readFile(new URL('../src/frontend/components/ZaloLiveChatPanel.tsx', import.meta.url), 'utf8');
  const crmModal = await readFile(new URL('../src/frontend/components/CrmModal.tsx', import.meta.url), 'utf8');
  const contextPanel = await readFile(new URL('../src/frontend/components/express-basic/ZaloExpressContextPanel.tsx', import.meta.url), 'utf8');
  assert.match(serverSource, /app\.use\(accessGuard\)/u);
  assert.match(appSource, /<ZaloExpressContextPanel/u);
  assert.match(appSource, /<PanelErrorBoundary/u);
  assert.doesNotMatch(appSource, /<WaybillCard/u);
  assert.match(chatPanel, /selectedCustomer\.current_session_id/u);
  assert.match(crmModal, /shipping_info\.expressBasic !== true/u);
  assert.match(contextPanel, /setTimeout\(\(\) => \{ void poll\(\); \}, 3_000\)/u);
  assert.doesNotMatch(contextPanel, /onQuoteAvailable|handleSimulateQuote/u);
});
