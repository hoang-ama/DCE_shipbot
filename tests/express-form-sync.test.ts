import './setup';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { formsRouter } from '../src/modules/forms/routes';
import { expressBasicRouter } from '../src/chatbot/express-basic/routes';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { clearExpressBasicSessionsForTests, ensureFormToken, getOrCreateSession, getOrCreateZaloSession, getSessionByFormToken, invalidateFormToken } from '../src/chatbot/express-basic/session';
import { updateDraft } from '../src/chatbot/express-basic/draft';
import { clearTestSessionsForTests, getTestSessionById, startTestSession } from '../src/chatbot/conversation/test-session';
import type { ExpressBasicAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';

async function withServer(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(formsRouter);
  app.use(expressBasicRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const formPatch = (version: number, patch: unknown) => ({
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version, patch }),
});

test('linked form loads and updates the one session draft; stale versions return the latest draft', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-sync-a');
  session.formSent = true;
  const token = ensureFormToken(session);
  await withServer(async (base) => {
    const loaded = await fetch(`${base}/api/forms/express/session/${token}`);
    assert.equal(loaded.status, 200);
    const loadedBody = await loaded.json();
    assert.equal(loadedBody.version, 0);
    assert.deepEqual(loadedBody.draft.items, []);
    assert.doesNotMatch(JSON.stringify(loadedBody.aiTrace), new RegExp(token, 'u'));

    const saved = await fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, {
      pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
      items: [{ id: 'form-item-1', name: 'Hồ sơ', weight: 300, weightUnit: 'g' }],
    }));
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.version, 1);
    assert.equal(savedBody.draft.pickup, '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội');
    assert.equal(savedBody.draft.items[0].id, 'form-item-1');
    assert.equal(savedBody.draft.items[0].weight, 300);
    assert.equal(savedBody.draft.items[0].weightUnit, 'g');

    const stale = await fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, { destination: '123 Lạch Tray, Hải Phòng' }));
    assert.equal(stale.status, 409);
    const latest = await stale.json();
    assert.equal(latest.version, 1);
    assert.equal(latest.draft.pickup, '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội');
    assert.equal(latest.aiTrace.steps[0].node, 'draft_version_conflict');

    const fresh = await fetch(`${base}/api/forms/express/session/${token}`);
    const freshBody = await fresh.json();
    assert.equal(freshBody.draft.items[0].weight, 300);
  });
  clearExpressBasicSessionsForTests();
});

test('Test Sandbox Form updates append a redacted full trace event to their Test Session', async () => {
  clearExpressBasicSessionsForTests();
  clearTestSessionsForTests();
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  try {
    const test = startTestSession({ oaId: 'oa-form-trace', customerId: 'form-trace-user', recipientUserId: 'form-trace-user', aliases: ['form-trace-user'] }).session;
    const owner = {
      channel: 'ZALO' as const,
      mode: 'TEST' as const,
      oaId: test.oaId,
      customerId: test.customerId,
      recipientUserId: test.recipientUserId,
      conversationSessionId: test.id,
      canonicalCustomerId: test.customerId,
      customerAliases: test.aliases,
      testExpiresAt: test.expiresAt,
    };
    const session = getOrCreateZaloSession(owner, test.aliases).session;
    const token = ensureFormToken(session);
    await withServer(async (base) => {
      const response = await fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, {
        pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
      }));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.aiTrace.steps.some((step: any) => step.node === 'address_resolution_result'));
      assert.equal(test.traceEvents.length, 1);
      assert.equal(test.traceEvents[0].source, 'FORM');
      assert.ok((test.traceEvents[0].aiTrace as any).steps.some((step: any) => step.node === 'draft_update'));
      assert.doesNotMatch(JSON.stringify(test.traceEvents), new RegExp(token, 'u'));
      assert.equal(getTestSessionById(test.id), test);
    });
  } finally {
    clearTestSessionsForTests();
    clearExpressBasicSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('chat updates the same draft with stable item identity and the form reads it on next poll', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-sync-chat');
  session.formSent = true;
  const token = ensureFormToken(session);
  const addChatItem: ExpressBasicAnalysis = {
    fields: { pickup: null, destination: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null, items: [{ operationId: 'add-book', operation: 'ADD', id: null, name: 'Sách', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null }] },
    unresolvedFields: [], requestQuote: false, stopRequested: false, replyAction: 'CONTINUE', reply: null, spamAssessment: { isSpam: false, reason: 'provides shipping information' },
  };
  const result = await processExpressBasic(session, '2 kg sách', async (_system, input) => {
    if ((input as any).message) return { value: addChatItem, detail: {} };
    return { value: { reply: 'Vui lòng bổ sung thông tin còn thiếu.' }, detail: {} };
  });
  assert.equal(result.draftVersion, 1);
  assert.equal(result.draft.items[0].name, 'Sách');
  const stableId = result.draft.items[0].id;
  assert.ok(stableId);

  await withServer(async (base) => {
    const response = await fetch(`${base}/api/forms/express/session/${token}`);
    const body = await response.json();
    assert.equal(body.draft.items[0].id, stableId);
    assert.equal(body.draft.items[0].weight, 2);
    assert.equal(body.version, 1);
  });
  clearExpressBasicSessionsForTests();
});

test('same-version concurrent form patches serialize, with one writer receiving a conflict', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-sync-race');
  const token = ensureFormToken(session);
  await withServer(async (base) => {
    const results = await Promise.all([
      fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, { pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội' })),
      fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, { destination: '123 Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng' })),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const latest = await fetch(`${base}/api/forms/express/session/${token}`);
    assert.equal((await latest.json()).version, 1);
  });
  clearExpressBasicSessionsForTests();
});

test('city-only address remains marked for detail clarification while invalid sibling fields remain rejected', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-sync-invalid');
  session.draft.pickup = '293 phố Vọng, Hà Nội';
  session.draft.items = [{ id: 'goods-1', name: 'Hồ sơ', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null }];
  const result = updateDraft(session, {
    pickup: 'Hà Nội',
    destination: '123 Lạch Tray, Hải Phòng',
    items: [{ id: 'goods-1', weight: -5, weightUnit: 'kg' }],
  }, 'FORM', {
    pickup: { rawAddress: 'Hà Nội', normalizedAddress: 'Hà Nội', city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'NEEDS_CLARIFICATION', requirement: 'Bổ sung số nhà hoặc địa điểm cụ thể.', address: 'Hà Nội' } },
    destination: { rawAddress: '123 Lạch Tray, Hải Phòng', normalizedAddress: '123 Lạch Tray, Hải Phòng', city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: '123 Lạch Tray, Hải Phòng' } },
  });
  assert.equal(result.draft.pickup, 'Hà Nội');
  assert.ok(result.validation.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'ADDRESS_DETAIL_REQUIRED'));
  assert.equal(result.draft.destination, '123 Lạch Tray, Hải Phòng');
  assert.equal(result.draft.items[0].weight, 2);
  assert.ok(result.rejectedFields.some((issue) => issue.field === 'items[goods-1].weight'));
  assert.equal(result.versionAfter, 1);
  clearExpressBasicSessionsForTests();
});

test('form retains an unresolvable changed address as a reference and blocks stale-address completeness', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-address-failure');
  const accepted = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  session.draft.pickup = accepted;
  const token = ensureFormToken(session);
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/forms/express/session/${token}`, formPatch(0, { pickup: 'http://example.com/not-a-maps-link' }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.draft.pickup, accepted);
    assert.equal(body.draft.addressResolution.pickup.rawAddress, 'http://example.com/not-a-maps-link');
    assert.equal(body.draft.addressResolution.pickup.status, 'UNRESOLVED');
    assert.equal(body.validation.status, 'NEED_CLARIFICATION');
    assert.ok(body.rejected.some((issue: any) => issue.field === 'pickup'));

    const reloaded = await fetch(`${base}/api/forms/express/session/${token}`);
    const loaded = await reloaded.json();
    assert.equal(loaded.draft.addressResolution.pickup.rawAddress, 'http://example.com/not-a-maps-link');
    assert.equal(loaded.validation.status, 'NEED_CLARIFICATION');
  });
  clearExpressBasicSessionsForTests();
});

test('Form token remains session-scoped; stop/reset invalidate it', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-lifecycle');
  const firstToken = ensureFormToken(session);
  assert.match(firstToken, /^[a-f0-9]{64}$/u);
  assert.equal(ensureFormToken(session), firstToken);
  const token = session.formToken;
  assert.ok(token);
  invalidateFormToken(session);
  assert.equal(session.formToken, null);
  assert.equal(getSessionByFormToken(token), undefined);
  const reset = getOrCreateSession('form-reset');
  const resetToken = ensureFormToken(reset);
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/express-basic/session/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ experimentId: 'form-reset' }),
    });
    assert.equal(response.status, 200);
    assert.equal(getSessionByFormToken(resetToken), undefined);
  });
  clearExpressBasicSessionsForTests();
});

test('form token isolates sessions and rejects invalidated links', async () => {
  clearExpressBasicSessionsForTests();
  const a = getOrCreateSession('isolated-a'); const b = getOrCreateSession('isolated-b');
  const tokenA = ensureFormToken(a); const tokenB = ensureFormToken(b);
  updateDraft(a, { pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội' }, 'FORM');
  await withServer(async (base) => {
    const [responseA, responseB] = await Promise.all([
      fetch(`${base}/api/forms/express/session/${tokenA}`),
      fetch(`${base}/api/forms/express/session/${tokenB}`),
    ]);
    assert.equal((await responseA.json()).draft.pickup, '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội');
    assert.equal((await responseB.json()).draft.pickup, '');
    const bad = await fetch(`${base}/api/forms/express/session/not-a-token`);
    assert.equal(bad.status, 410);
  });
  clearExpressBasicSessionsForTests();
});
