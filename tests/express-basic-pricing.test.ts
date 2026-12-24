import './setup';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { createEmptyDraft, updateDraft, rememberPendingUpdateIssues } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, getOrCreateSession, getOrCreateZaloSession, restoreZaloSessionSnapshot, withSessionLock } from '../src/chatbot/express-basic/session';
import { paymentState } from '../src/modules/payment/state';
import { createExpressBasicRouter } from '../src/chatbot/express-basic/routes';
import { createQuoteWorkflowService } from '../src/chatbot/express-basic/quote-workflow/service';
import { getCurrentValidation, getValidCurrentQuote, maybeGenerateQuote } from '../src/chatbot/express-basic/pricing/service';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { pricingState } from '../src/modules/pricing/state';
import { calculateDCExpressPriceFromShippingInfo } from '../src/modules/pricing/engine';
import type { ExpressBasicAnalysis, ExpressBasicSession } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { formsRouter } from '../src/modules/forms/routes';
import { deliverFormQuoteLocked } from '../src/chatbot/express-basic/delivery';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';
import { validateExpressDraft } from '../src/chatbot/express-basic/draft';

const fullDraft = (weights: Array<{ weight: number | null; weightUnit: 'kg' | 'g'; quantity?: number; dimensions?: { length: number; width: number; height: number } | null }>) => ({
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  deliveryTime: 'Chiều mai khoảng 14h',
  notes: '',
  items: weights.map((item, index) => ({ id: `cargo-${index + 1}`, name: index ? 'Thùng sách' : 'Hồ sơ', quantity: item.quantity ?? 1, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions ?? null })),
});

const setValidatedAddresses = (session: ExpressBasicSession) => {
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
};

function readySession(id: string): ExpressBasicSession {
  const session = getOrCreateSession(id);
  const result = updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  setValidatedAddresses(session);
  const validation = validateExpressDraft(session.draft);
  assert.equal(validation.status, 'VALID');
  session.lastValidation = validation;
  return session;
}

async function withFormsServer(run: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(formsRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const analysis = (_legacyLabel: string, _reply = '', fields: ExpressBasicAnalysis['fields'] = { pickup: null, destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null }): ExpressBasicAnalysis => ({ fields, unresolvedFields: [], requestQuote: false, stopRequested: false, replyAction: 'CONTINUE', reply: null, spamAssessment: { isSpam: false, reason: 'valid test message' } });

test('incomplete draft is not priced', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-incomplete');
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote, null);
  assert.equal(result.created, false);
  assert.ok(['DRAFT_INCOMPLETE', 'PENDING_UPDATE'].includes(result.traceSteps[0].reason || ''));
  clearExpressBasicSessionsForTests();
});

test('complete draft creates quote version 1 with only customer-facing fields', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-first');
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote?.quoteVersion, 1);
  assert.equal(result.quote?.status, 'SUCCESS');
  assert.equal(result.quote?.source, 'CHAT');
  assert.equal(result.quote?.services[0].routeCode, 'HN-HP-ROAD');
  assert.ok(result.quote?.reply.includes('156.000'));
  assert.doesNotMatch(JSON.stringify(result.quote), /baseCostVnd|marginPercent|marginAmountVnd|negotiatedQuote/u);
  assert.ok(result.traceSteps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});

test('a valid data edit generates the next quote version', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-edited');
  const first = maybeGenerateQuote(session, { source: 'FORM' });
  updateDraft(session, { items: [{ id: 'cargo-1', weight: 6, weightUnit: 'kg' }] }, 'FORM');
  const second = maybeGenerateQuote(session, { source: 'FORM', changedFields: ['items[cargo-1].weight'] });
  assert.equal(first.quote?.quoteVersion, 1);
  assert.equal(second.quote?.quoteVersion, 2);
  assert.equal(second.quote?.status, 'SUCCESS');
  assert.deepEqual(second.quote?.changedFields, ['items[cargo-1].weight']);
  clearExpressBasicSessionsForTests();
});

test('Route B shipping edit invalidates the old quote and resumes Route A collection', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-add-item');
  session.draft.items = [{ id: 'fruit-5kg', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }];
  session.draftVersion += 1;
  const first = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(first.quote?.quoteVersion, 1);
  session.quoteDelivery['1'] = 'SENT';
  session.flow = { stage: 'WAITING_PRICE_ACCEPTANCE', confirmationVersion: session.draftVersion, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: null };
  const startingVersion = session.draftVersion;
  const call: ModelCall = async (system, input) => {
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, unresolvedFields: [], shippingUpdateRequested: true, priceAcceptance: 'NONE', requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: analysis('PROVIDE_INFO', '', { pickup: null, destination: null, items: [{ operationId: 'add-clothes', operation: 'ADD', id: null, name: 'Quần áo', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }], deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null }), detail: {} };
    return { value: { reply: 'Đã cập nhật.' }, detail: {} };
  };
  const response = await processExpressBasic(session, 'Mình muốn thêm 10 cân quần áo', call);
  assert.equal(response.draftVersion, startingVersion + 1);
  assert.deepEqual(response.draft.items.map(({ name, weight, weightUnit }) => ({ name, weight, weightUnit })), [
    { name: 'Hoa quả', weight: 5, weightUnit: 'kg' },
    { name: 'Quần áo', weight: 10, weightUnit: 'kg' },
  ]);
  assert.equal(response.draft.items.reduce((sum, item) => sum + (item.weight === null ? 0 : item.weightUnit === 'g' ? item.weight / 1000 : item.weight), 0), 15);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  assert.equal(response.stage, 'SUMMARY_PENDING');
  assert.equal(session.quoteHistory.length, 1, 'collection flow preserves old Quote History without adding a quote');
  clearExpressBasicSessionsForTests();
});

test('Route B accepts quote and sends Rule Base contact & payment guide without calling GE4, then locks session on ack', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('route-b-contacts');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  assert.equal(quote?.status, 'SUCCESS');
  session.quoteDelivery[String(quote!.quoteVersion)] = 'SENT';
  session.flow = { stage: 'WAITING_PRICE_ACCEPTANCE', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: null };
  const startingVersion = session.draftVersion;
  let gemini4Called = false;
  const call: ModelCall = async (system) => {
    if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: 'Nguyễn An', senderPhone: '0912 345 678', receiverName: 'Trần Bình', receiverPhone: '0987 654 321' }, priceAcceptance: 'ACCEPTED', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_4_SYSTEM) {
      gemini4Called = true;
      return { value: { reply: 'Đã ghi nhận thông tin liên hệ.' }, detail: {} };
    }
    throw new Error('Unexpected model call');
  };
  const result = await processExpressBasic(session, 'Tôi đồng ý, thông tin người gửi Nguyễn An 0912 345 678, người nhận Trần Bình 0987 654 321', call);
  assert.equal(result.route, 'B');
  assert.equal(result.stage, 'COLLECTING_CONTACTS');
  assert.equal(gemini4Called, false);
  assert.equal(result.deliveryTransition?.type, 'PAYMENT_GUIDE');
  assert.equal(result.aiTrace?.replySource, 'RULE_BASE');
  assert.equal(session.paymentGuideDelivery, undefined, 'must not mark SENT before outbound ack');
  assert.equal(session.draft.senderPhone, '0912345678');
  assert.equal(session.draft.receiverPhone, '0987654321');
  assert.equal(session.draftVersion, startingVersion, 'contact-only changes must not version or invalidate shipping quote');
  assert.ok(result.reply.includes('Nguyễn An'));
  assert.ok(result.reply.includes('0912345678'));
  assert.ok(result.reply.includes('Trần Bình'));
  assert.ok(result.reply.includes('0987654321'));
  assert.ok(result.reply.includes('156.000 VNĐ'));
  assert.ok(result.reply.includes(paymentState.paymentBankId));
  assert.ok(result.reply.includes(paymentState.paymentAccountNo));
  assert.ok(result.reply.includes(paymentState.paymentAccountName));
  assert.equal(result.aiTrace?.steps.some((step) => step.node === 'gemini_3_contact_extraction'), true);
  assert.equal(result.aiTrace?.steps.some((step) => step.node === 'gemini_4_contact_reply'), false);
  assert.doesNotMatch(JSON.stringify(result.aiTrace), /0912345678|0987654321|Nguyễn An|Trần Bình/u);

  // Simulate outbound success -> SENT + CLOSED/COMPLETED
  acknowledgeFlowDelivery(session, result.deliveryTransition);
  assert.equal(getOrCreateSession('route-b-contacts').paymentGuideDelivery?.status, 'SENT');
  assert.equal(session.status, 'CLOSED');
  assert.equal(session.flow?.stage, 'COMPLETED');

  // Next message must be suppressed with no Gemini call
  const followUp = await processExpressBasic(session, 'Cảm ơn shop nhé', async () => {
    throw new Error('Must not call Gemini after payment guide closed session');
  });
  assert.equal(followUp.suppressed, true);
  assert.equal(followUp.closed, true);
  assert.equal(followUp.reply, '');
  clearExpressBasicSessionsForTests();
});

test('Route B continues to GE4 when fewer than 4 contact fields are valid', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('route-b-partial-contacts');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
  session.flow = { stage: 'WAITING_PRICE_ACCEPTANCE', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: null };
  let gemini4Called = false;
  const call: ModelCall = async (system) => {
    if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: 'Nguyễn An', senderPhone: '0912345678', receiverName: null, receiverPhone: null }, priceAcceptance: 'ACCEPTED', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_4_SYSTEM) {
      gemini4Called = true;
      return { value: { reply: 'Anh/chị cho em xin tên và SĐT người nhận ạ.' }, detail: {} };
    }
    throw new Error('Unexpected model call');
  };
  const result = await processExpressBasic(session, 'Đồng ý, người gửi Nguyễn An 0912345678', call);
  assert.equal(gemini4Called, true);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.paymentGuideDelivery, undefined);
  assert.doesNotMatch(result.reply, new RegExp(paymentState.paymentAccountNo));
  clearExpressBasicSessionsForTests();
});

test('Route B does not send payment guide when bank configuration is incomplete', async () => {
  clearExpressBasicSessionsForTests();
  const savedAccountNo = paymentState.paymentAccountNo;
  paymentState.paymentAccountNo = '';
  try {
    const session = readySession('route-b-missing-bank');
    const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
    session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
    session.flow = { stage: 'WAITING_PRICE_ACCEPTANCE', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: null };
    let gemini4Called = false;
    const call: ModelCall = async (system) => {
      if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: 'Nguyễn An', senderPhone: '0912345678', receiverName: 'Trần Bình', receiverPhone: '0987654321' }, priceAcceptance: 'ACCEPTED', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
      if (system === EXPRESS_BASIC_GEMINI_4_SYSTEM) {
        gemini4Called = true;
        return { value: { reply: 'Đã ghi nhận thông tin liên hệ.' }, detail: {} };
      }
      throw new Error('Unexpected model call');
    };
    const result = await processExpressBasic(session, 'Đồng ý, đủ thông tin', call);
    assert.equal(gemini4Called, true);
    assert.equal(result.deliveryTransition, undefined);
    assert.equal(session.paymentGuideDelivery, undefined);
    assert.equal(session.status, 'ACTIVE');
  } finally {
    paymentState.paymentAccountNo = savedAccountNo;
    clearExpressBasicSessionsForTests();
  }
});

test('Route B ignores extracted contacts until the current quote is accepted', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('route-b-no-acceptance');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  session.quoteDelivery[String(quote!.quoteVersion)] = 'SENT';
  session.flow = { stage: 'WAITING_PRICE_ACCEPTANCE', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: null };
  let backendAllowsContacts = true;
  const call: ModelCall = async (system, input) => system === EXPRESS_BASIC_GEMINI_3_SYSTEM
    ? { value: { fields: { senderName: 'Nguyễn An', senderPhone: '0912345678', receiverName: null, receiverPhone: null }, priceAcceptance: 'NONE', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} }
    : system === EXPRESS_BASIC_GEMINI_4_SYSTEM
      ? (backendAllowsContacts = (input as { allowContactCollection: boolean }).allowContactCollection, { value: { reply: 'Anh/chị cho biết thêm về mức giá nhé.' }, detail: {} })
      : (() => { throw new Error('Unexpected model call'); })();
  const result = await processExpressBasic(session, 'Thông tin người gửi Nguyễn An, 0912345678', call);
  assert.equal(backendAllowsContacts, false);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(session.paymentGuideDelivery, undefined);
  assert.equal(session.draft.senderName, null);
  assert.equal(session.flow?.stage, 'WAITING_PRICE_ACCEPTANCE');
  clearExpressBasicSessionsForTests();
});

test('Route B payment guide does not resend after UNKNOWN delivery or restart snapshot', async () => {
  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-pg-test', customerId: 'cust-pg', recipientUserId: 'cust-pg', conversationSessionId: 'conv-pg' };
  const session = getOrCreateZaloSession(owner, [owner.customerId]).session;
  updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  setValidatedAddresses(session);
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
  session.flow = { stage: 'COLLECTING_CONTACTS', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: quote.quoteVersion };
  session.draft.senderName = 'Nguyễn An';
  session.draft.senderPhone = '0912345678';
  session.draft.receiverName = 'Trần Bình';
  session.draft.receiverPhone = '0987654321';

  // Case A: failed/uncertain send leaves status UNKNOWN and session ACTIVE, no auto-resend
  session.paymentGuideDelivery = { status: 'UNKNOWN', quoteVersion: quote.quoteVersion, updatedAt: Date.now() };
  let gemini4Called = false;
  const call: ModelCall = async (system) => {
    if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, priceAcceptance: 'NONE', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_4_SYSTEM) {
      gemini4Called = true;
      return { value: { reply: 'Dạ em đang kiểm tra lại ạ.' }, detail: {} };
    }
    throw new Error('Unexpected model call');
  };
  const unknownRes = await processExpressBasic(session, 'Có nhận được chưa?', call);
  assert.equal(unknownRes.deliveryTransition, undefined);
  assert.equal(gemini4Called, true);
  assert.equal(session.paymentGuideDelivery?.status, 'UNKNOWN');
  assert.equal(session.status, 'ACTIVE');

  // Case B: restore snapshot with UNKNOWN -> still never resends
  const snapshot = structuredClone(session);
  delete (snapshot as { formToken?: string | null }).formToken;
  clearExpressBasicSessionsForTests();
  const restored = restoreZaloSessionSnapshot(snapshot);
  assert.ok(restored);
  assert.equal(restored!.paymentGuideDelivery?.status, 'UNKNOWN');
  const afterRestore = await processExpressBasic(restored!, 'Alo?', call);
  assert.equal(afterRestore.deliveryTransition, undefined);
  clearExpressBasicSessionsForTests();
});

test('Web Chat Test router sends Rule Base payment guide, acks delivery, and locks session', async () => {
  clearExpressBasicSessionsForTests();
  const experimentId = 'web-payment-guide-test';
  const session = getOrCreateSession(experimentId);
  updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  setValidatedAddresses(session);
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
  session.flow = { stage: 'COLLECTING_CONTACTS', confirmationVersion: null, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: quote.quoteVersion };
  session.draft.senderName = 'Nguyễn An';
  session.draft.senderPhone = '0912345678';
  session.draft.receiverName = 'Trần Bình';
  session.draft.receiverPhone = '0987654321';

  const workflow = createQuoteWorkflowService({
    store: { load: () => [], save: () => {} },
    sessions: { get: (id) => id === session.sessionId ? session : undefined },
    listOps: async () => [],
    listSuppliers: async () => [],
    send: async () => true,
  });
  const app = express();
  app.use(express.json());
  app.use(createExpressBasicRouter({
    quoteWorkflow: workflow,
    processExpressBasic: async (s, msg, _call, opts) => processExpressBasic(s, msg, async (system) => {
      if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, priceAcceptance: 'NONE', shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
      throw new Error('Unexpected model call');
    }, opts),
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const first = await fetch(`http://127.0.0.1:${address.port}/api/express-basic/playground`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId, messageId: 'm1', message: 'Xác nhận giúp em' }),
    });
    assert.equal(first.status, 200);
    const body1 = await first.json();
    assert.equal(body1.deliveryTransition?.type, 'PAYMENT_GUIDE');
    assert.equal(body1.closed, true);
    assert.equal(body1.stage, 'COMPLETED');
    assert.ok(body1.reply.includes(paymentState.paymentAccountNo));
    assert.equal(session.paymentGuideDelivery?.status, 'SENT');
    assert.equal(session.status, 'CLOSED');

    const second = await fetch(`http://127.0.0.1:${address.port}/api/express-basic/playground`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId, messageId: 'm2', message: 'Nhắn thêm lần nữa' }),
    });
    assert.equal(second.status, 200);
    const body2 = await second.json();
    assert.equal(body2.suppressed, true);
    assert.equal(body2.closed, true);
    assert.equal(body2.reply, '');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearExpressBasicSessionsForTests();
  }
});

test('quantity-only draft change increments version and passes group total weight to pricing exactly once', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quantity-pricing-adapter');
  updateDraft(session, {
    pickup: session.draft.pickup,
    destination: session.draft.destination,
    deliveryTime: session.draft.deliveryTime,
    items: [{ id: 'cargo-1', name: 'Ô mai', quantity: 7, weight: 11, weightUnit: 'kg', dimensions: null }],
  }, 'FORM');
  const beforeVersion = session.draftVersion;
  const changed = updateDraft(session, { items: [{ id: 'cargo-1', quantity: 8 }] }, 'FORM');
  assert.equal(changed.versionAfter, beforeVersion + 1);
  assert.deepEqual(changed.changedFields, ['items[cargo-1].quantity']);
  const adapted = adaptExpressDraftToPricing(session.draft);
  assert.equal(adapted.ok, true);
  if (adapted.ok) {
    assert.equal(adapted.shippingInfo.cargo.weightKg, 88);
    assert.equal(adapted.shippingInfo.cargo.items?.[0].weight, '88 kg');
  }
  const unchanged = updateDraft(session, { items: [{ id: 'cargo-1', quantity: 8 }] }, 'FORM');
  assert.equal(unchanged.versionAfter, changed.versionAfter);
  assert.deepEqual(unchanged.changedFields, []);
  const dims = adaptExpressDraftToPricing({ ...session.draft, items: [{ ...session.draft.items[0], quantity: 2, dimensions: { length: 30, width: 20, height: 10 } }] });
  assert.equal(dims.ok, true);
  if (dims.ok) assert.equal(dims.shippingInfo.cargo.totalVolumeCm3, 12_000);
  clearExpressBasicSessionsForTests();
});

test('multi-turn collection accumulates data, sends one summary, and keeps the session open', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('multi-turn-collection');
  const turns = [
    { text: 'Gửi hồ sơ từ Hà Nội.', fields: { pickup: '293 phố Vọng, Hà Nội', items: [{ operationId: 'add-files', operation: 'ADD', id: null, name: 'Hồ sơ', quantity: 1, weight: 500, weightUnit: 'g', dimensions: null }] } },
    { text: 'Giao đến Đà Nẵng.', fields: { destination: '20 Bạch Đằng, Đà Nẵng' } },
    { text: 'Lấy vào sáng mai.', fields: { deliveryTime: 'Sáng mai' } },
  ];
  for (const [index, turn] of turns.entries()) {
    const call: ModelCall = async (system, input) => system === EXPRESS_BASIC_GEMINI_1_SYSTEM
      ? { value: analysis('PROVIDE_INFO', '', { ...turn.fields } as any), detail: {} }
      : { value: { reply: 'Em đã ghi nhận, anh/chị cho em xin phần thông tin còn thiếu ạ.', addressValidation: Object.fromEntries(Object.keys((input as any)?.requirements || {}).map((field) => [field, true])) }, detail: {} };
    const result = await processExpressBasic(session, turn.text, call);
    assert.equal(session.quoteHistory.length, 0);
    assert.equal(result.quoteVersion, undefined);
    if (index < turns.length - 1) assert.equal(result.deliveryTransition, undefined);
    else {
      assert.equal(result.deliveryTransition?.type, 'SUMMARY');
      assert.equal(session.draft.pickup, '293 phố Vọng, Hà Nội');
      assert.equal(session.draft.destination, '20 Bạch Đằng, Đà Nẵng');
      assert.equal(session.draft.items.length, 1);
      acknowledgeFlowDelivery(session, result.deliveryTransition);
      let extraCalls = 0;
      const followUp = await processExpressBasic(session, 'Tổng khối lượng là bao nhiêu?', async () => { extraCalls++; throw new Error('model should receive follow-up'); });
      assert.notEqual(followUp.suppressed, true);
      assert.equal(extraCalls, 1);
      assert.notEqual(followUp.deliveryTransition?.type, 'SUMMARY');
    }
  }
  clearExpressBasicSessionsForTests();
});

test('new quote version states price unchanged when edited weight remains in the same tier', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-unchanged');
  const first = maybeGenerateQuote(session, { source: 'FORM' });
  updateDraft(session, { items: [{ id: 'cargo-1', weight: 2, weightUnit: 'kg' }] }, 'FORM');
  const second = maybeGenerateQuote(session, { source: 'FORM' });
  assert.equal(second.quote?.quoteVersion, 2);
  assert.equal(second.quote?.services[0].customerQuoteVnd, first.quote?.services[0].customerQuoteVnd);
  assert.match(second.quote?.reply || '', /giá dự kiến vẫn giữ nguyên/iu);
  clearExpressBasicSessionsForTests();
});

test('unchanged draft reuses current quote and an explicit refresh creates a new version', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-repeat');
  const first = maybeGenerateQuote(session, { source: 'CHAT' });
  const repeated = maybeGenerateQuote(session, { source: 'CHAT' });
  const refreshed = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
  assert.equal(first.quote?.quoteVersion, 1);
  assert.equal(repeated.created, false);
  assert.equal(repeated.quote?.quoteVersion, 1);
  assert.equal(refreshed.quote?.quoteVersion, 2);
  clearExpressBasicSessionsForTests();
});

test('pending invalid edit blocks current quote and never reuses the preceding price', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-invalid-edit');
  const previous = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  updateDraft(session, { items: [{ operationId: 'update-cargo', operation: 'UPDATE', id: 'cargo-1', weight: -4, weightUnit: 'kg' }] }, 'CHAT');
  rememberPendingUpdateIssues(session, [{ field: 'items[cargo-1].weight', code: 'INVALID_REQUESTED_UPDATE', message: 'Cân nặng thay đổi chưa được áp dụng.' }]);
  assert.equal(getCurrentValidation(session).status, 'NEED_CLARIFICATION');
  assert.equal(getValidCurrentQuote(session), null);
  const result = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(result.quote, null);
  assert.equal(session.quoteHistory.at(-1)?.quoteVersion, previous?.quoteVersion);
  clearExpressBasicSessionsForTests();
});

test('active collection does not pass stale quote data or invoke pricing for an incomplete pricing edit', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-invalid');
  const existingQuote = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  rememberPendingUpdateIssues(session, [{ field: 'items[cargo-1].weight', code: 'INVALID_REQUESTED_UPDATE', message: 'Cân nặng thay đổi chưa được áp dụng.' }]);
  let extractionInput: any;
  let calls = 0;
  const call: ModelCall = async (system, input) => {
    calls++;
    extractionInput = input;
    return { value: analysis('PROVIDE_INFO', ''), detail: {} };
  };
  const response = await processExpressBasic(session, 'Tôi còn thiếu thông tin gì?', call);
  assert.equal(calls, 1);
  assert.equal(extractionInput.currentValidation.status, 'VALID', 'collection validates its four required fields separately from pricing-only issues');
  assert.equal('currentQuote' in extractionInput, false);
  assert.equal(response.validation?.status, 'VALID');
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  assert.equal(response.quote, undefined);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(session.quoteHistory.at(-1)?.quoteVersion, existingQuote?.quoteVersion);
  assert.ok(!response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});
test('Form patch saves complete draft but waits for chat confirmation before pricing', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-form-patch');
  session.formSent = true;
  const { ensureFormToken } = await import('../src/chatbot/express-basic/session');
  const token = ensureFormToken(session);
  await withFormsServer(async (base) => {
    const response = await fetch(`${base}/api/forms/express/session/${token}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 0, patch: fullDraft([{ weight: 1, weightUnit: 'kg' }]) }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.quote, undefined);
    assert.equal(body.quoteVersion, undefined);
    assert.equal(body.quoteHistory.length, 0);
    assert.equal(session.quoteHistory.length, 0);
    assert.ok(body.aiTrace.steps.some((step: any) => step.reason === 'FORM_UPDATE_REQUIRES_CHAT_CONFIRMATION'));
  });
  clearExpressBasicSessionsForTests();
});

test('Form quote is suppressed and never backfilled when its Zalo conversation is paused', async () => {
  clearExpressBasicSessionsForTests();
  const owner = { channel: 'ZALO' as const, oaId: 'oa-form-pause', customerId: 'form-pause-customer', recipientUserId: 'form-pause-customer', conversationSessionId: 'form-pause-chat' };
  const session = getOrCreateZaloSession(owner, [owner.customerId]).session;
  const draftResult = updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  setValidatedAddresses(session);
  assert.equal(validateExpressDraft(session.draft).status, 'VALID');
  const quote = maybeGenerateQuote(session, { source: 'FORM' }).quote;
  assert.ok(quote);
  zaloUserSessions.set(owner.customerId, {
    sessionId: owner.conversationSessionId,
    canonicalCustomerId: owner.customerId,
    sessionStartedAt: Date.now(),
    history: [],
    currentInfo: {},
    lastActive: Date.now(),
    consecutiveSpamCount: 3,
    customerMessageCount: 3,
    isPaused: true,
    pauseReason: 'SPAM_THRESHOLD',
    pausedAt: new Date().toISOString(),
    processedCustomerMessageIds: [],
  });
  try {
    const result = await deliverFormQuoteLocked(session, quote.quoteVersion);
    assert.equal(result.status, 'SUPPRESSED');
    assert.equal(session.quoteDelivery[String(quote.quoteVersion)], 'SUPPRESSED');
  } finally {
    zaloUserSessions.delete(owner.customerId);
    clearExpressBasicSessionsForTests();
  }
});

test('concurrent source updates serialize and do not duplicate an identical quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-concurrent');
  const outcomes = await Promise.all([
    withSessionLock(session.sessionId, () => maybeGenerateQuote(session, { source: 'CHAT' })),
    withSessionLock(session.sessionId, () => maybeGenerateQuote(session, { source: 'FORM' })),
  ]);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.created).length, 1);
  clearExpressBasicSessionsForTests();
});

test('multiple weights and dimension groups aggregate safely for pricing', () => {
  const weightedDraft = fullDraft([{ weight: 1, weightUnit: 'kg' }, { weight: 500, weightUnit: 'g' }]);
  const weighted = adaptExpressDraftToPricing(weightedDraft);
  assert.equal(weighted.ok, true);
  if (weighted.ok) assert.equal(weighted.shippingInfo.cargo.weightKg, 1.5);

  const sizedDraft = fullDraft([
    { weight: 1, weightUnit: 'kg', dimensions: { length: 10, width: 10, height: 10 } },
    { weight: 2, weightUnit: 'kg', dimensions: { length: 20, width: 20, height: 20 } },
  ]);
  const sized = adaptExpressDraftToPricing(sizedDraft);
  assert.equal(sized.ok, true);
  if (sized.ok) {
    assert.equal(sized.shippingInfo.cargo.totalVolumeCm3, 9_000);
    const price = calculateDCExpressPriceFromShippingInfo(sized.shippingInfo, pricingState.activeStandardRoutes);
    assert.equal(price.volumetricWeightRoadKg, 1.8);
    assert.equal(price.volumetricWeightAirKg, 1.5);
  }
});

test('dimension-only groups price by aggregate volume while mixed weight-only and size-only groups stay unsupported', () => {
  const dimensionOnly = adaptExpressDraftToPricing(fullDraft([
    { weight: null, weightUnit: 'kg', quantity: 2, dimensions: { length: 30, width: 20, height: 15 } },
    { weight: null, weightUnit: 'kg', quantity: 1, dimensions: { length: 10, width: 10, height: 10 } },
  ]));
  assert.equal(dimensionOnly.ok, true);
  if (dimensionOnly.ok) assert.equal(dimensionOnly.shippingInfo.cargo.totalVolumeCm3, 19_000);

  const mixed = adaptExpressDraftToPricing(fullDraft([
    { weight: 10, weightUnit: 'kg' },
    { weight: null, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } },
  ]));
  assert.equal(mixed.ok, false);
  if (!mixed.ok) assert.equal(mixed.reason, 'MIXED_CARGO_WEIGHT_DIMENSIONS_UNSUPPORTED');
});

test('one item with dimensions and no weight is priced by the legacy volumetric calculation', () => {
  const draft = fullDraft([{ weight: null, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } }]);
  const adapted = adaptExpressDraftToPricing(draft);
  assert.equal(adapted.ok, true);
  if (adapted.ok) {
    assert.equal(adapted.shippingInfo.cargo.weightKg, null);
    assert.deepEqual(adapted.shippingInfo.cargo.dimensions, { length: 30, width: 20, height: 15, raw: '30 x 20 x 15 cm' });
  }
});

test('active collection summarizes a complete draft without reusing an old quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-price-inquiry');
  const existingQuote = maybeGenerateQuote(session, { source: 'CHAT' }).quote;
  const quoteHistoryBefore = structuredClone(session.quoteHistory);
  let calls = 0;
  const call: ModelCall = async () => {
    calls++;
    return { value: analysis('INQUIRY', ''), detail: {} };
  };
  const response = await processExpressBasic(session, 'Báo giá hiện tại bao nhiêu?', call);
  assert.equal(response.intent, 'PROVIDE_INFO');
  assert.match(response.reply, /Địa chỉ lấy hàng/u);
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  assert.equal(response.aiTrace?.replySource, 'RULE_BASE');
  assert.equal(calls, 1);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.quote, undefined);
  assert.equal(session.quoteHistory.at(-1)?.quoteVersion, existingQuote?.quoteVersion);
  assert.deepEqual(session.quoteHistory, quoteHistoryBefore);
  assert.ok(!response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});
test('active collection ignores contact-only fields and returns the current shipping summary', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-non-pricing-fields');
  const existingQuote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  updateDraft(session, { notes: 'Xin gọi trước khi đến.' }, 'FORM');
  const draftBefore = structuredClone(session.draft);
  const response = await processExpressBasic(session, 'Người gửi là Nguyễn An', async () => ({
    value: analysis('PROVIDE_INFO', '', { pickup: null, destination: null, items: null, deliveryTime: null, senderName: 'Nguyễn An', senderPhone: null, receiverName: null, receiverPhone: null, notes: null }),
    detail: {},
  }));
  assert.deepEqual(session.draft, draftBefore);
  assert.equal(session.draft.senderName, null);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(session.quoteHistory[0].quoteVersion, existingQuote.quoteVersion);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.quote, undefined);
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  clearExpressBasicSessionsForTests();
});
test('Gemini 2 receives quote history only when backend needs a customer-facing clarification', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-context-limit');
  for (let index = 0; index < 7; index++) maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
  assert.equal(session.quoteHistory.length, 7);
  session.draft.deliveryTime = '';
  const call: ModelCall = async (system, input) => {
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: analysis('INQUIRY', ''), detail: {} };
    if (system !== EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    const context = input as any;
    assert.equal(context.quoteHistory.length, 7);
    assert.deepEqual(context.quoteHistory.map((quote: any) => quote.quoteNumber), [1, 2, 3, 4, 5, 6, 7]);
    return { value: { reply: 'Dạ, em xin giải thích về các báo giá ạ.' }, detail: {} };
  };
  await processExpressBasic(session, 'Tại sao giá lại thay đổi?', call);
  assert.equal(session.quoteHistory.length, 7);
  clearExpressBasicSessionsForTests();
});

test('active collection summarizes an expired quote draft without generating or reusing a quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-expired');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  quote.expiresAt = Date.now() - 1;
  const quoteCountBefore = session.quoteHistory.length;
  let calls = 0;
  const response = await processExpressBasic(session, 'Giá hiện tại bao nhiêu?', async () => {
    calls++;
    return { value: analysis('INQUIRY', ''), detail: {} };
  });
  assert.match(response.reply, /Địa chỉ giao hàng/u);
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.quote, undefined);
  assert.equal(calls, 1);
  assert.equal(session.quoteHistory.length, quoteCountBefore);
  assert.ok(!response.aiTrace?.steps.some((step) => step.node === 'pricing_calculation'));
  clearExpressBasicSessionsForTests();
});
test('unpriced route is recorded without inventing price and active route changes invalidate current quote', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-route-state');
  const originalRoutes = structuredClone(pricingState.activeStandardRoutes);
  try {
    session.draft.destination = '12 đường Mậu Thân, Phường Xuân Khánh, Quận Ninh Kiều, Cần Thơ';
    session.draft.addressResolution!.destination = { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Cần Thơ', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } };
    session.draftVersion++;
    const unavailable = maybeGenerateQuote(session, { source: 'CHAT' });
    assert.equal(unavailable.quote?.status, 'UNAVAILABLE');
    assert.equal(unavailable.quote?.services.length, 0);
    session.draft.destination = fullDraft([{ weight: 1, weightUnit: 'kg' }]).destination;
    session.draft.addressResolution!.destination = { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } };
    session.draftVersion++;
    const first = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
    const route = pricingState.activeStandardRoutes.find((item) => item.routeCode === 'HN-HP-ROAD')!;
    route.tiers[0].baseCostVnd += 10_000;
    assert.equal(getValidCurrentQuote(session), null);
    const refreshed = maybeGenerateQuote(session, { source: 'CHAT' });
    assert.equal(refreshed.quote?.quoteVersion, first.quoteVersion + 1);
    assert.ok(refreshed.quote!.services[0].customerQuoteVnd > first.services[0].customerQuoteVnd);
  } finally {
    pricingState.activeStandardRoutes = originalRoutes;
    clearExpressBasicSessionsForTests();
  }
});

test('complete shipping collection sends one summary and waits for outbound acknowledgment', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-no-gemini-phase2');
  const fields = fullDraft([{ weight: 1, weightUnit: 'kg' }]);
  let calls = 0;
  const call: ModelCall = async (system, input) => {
    calls++;
    if (system === EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM) return { value: { reply: '', addressValidation: Object.fromEntries(Object.keys((input as any)?.requirements || {}).map((field) => [field, true])) }, detail: {} };
    return { value: analysis('PROVIDE_INFO', '', { pickup: fields.pickup, destination: fields.destination, deliveryTime: fields.deliveryTime, items: fields.items.map((cargo, index) => ({ operationId: `add-${index}`, operation: 'ADD', id: null, name: cargo.name, quantity: 1, weight: cargo.weight, weightUnit: cargo.weightUnit, dimensions: cargo.dimensions })), senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null }), detail: {} };
  };
  const response = await processExpressBasic(session, 'Gửi 1kg hồ sơ từ Hà Nội đến Hải Phòng chiều mai', call);
  assert.equal(response.validation?.status, 'VALID');
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.quote, undefined);
  assert.equal(session.quoteHistory.length, 0);
  assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  assert.match(response.reply, /Địa chỉ lấy hàng/u);
  assert.equal(session.status, 'ACTIVE', 'the session remains open while summary delivery is pending');
  assert.equal(calls, 2);
  acknowledgeFlowDelivery(session, response.deliveryTransition);
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.flow?.stage, 'COMPLETED');
  clearExpressBasicSessionsForTests();
});
test('resetting a session resets its quote history', () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-reset');
  maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(session.quoteHistory.length, 1);
  clearExpressBasicSessionsForTests();
  assert.equal(getOrCreateSession('quote-reset').quoteHistory.length, 0);
});
