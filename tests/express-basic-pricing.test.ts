import './setup';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { createEmptyDraft, updateDraft, rememberPendingUpdateIssues } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, getOrCreateSession, getOrCreateZaloSession, withSessionLock } from '../src/chatbot/express-basic/session';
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
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';

const fullDraft = (weights: Array<{ weight: number | null; weightUnit: 'kg' | 'g'; quantity?: number; dimensions?: { length: number; width: number; height: number } | null }>) => ({
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  deliveryTime: 'Chiều mai khoảng 14h',
  notes: '',
  items: weights.map((item, index) => ({ id: `cargo-${index + 1}`, name: index ? 'Thùng sách' : 'Hồ sơ', quantity: item.quantity ?? 1, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions ?? null })),
});

function readySession(id: string): ExpressBasicSession {
  const session = getOrCreateSession(id);
  const result = updateDraft(session, fullDraft([{ weight: 1, weightUnit: 'kg' }]), 'FORM');
  assert.equal(result.validation.status, 'VALID');
  session.lastValidation = result.validation;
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

const analysis = (_legacyLabel: string, reply = '', fields: ExpressBasicAnalysis['fields'] = { pickup: null, destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null }): ExpressBasicAnalysis => ({ fields, unresolvedFields: [], requestQuote: false, stopRequested: false, reply, spamAssessment: { isSpam: false, reason: 'valid test message' } });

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

test('ADD after a delivered quote preserves old cargo, confirms the new draft, then reprices after confirmation', async () => {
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
  assert.equal(response.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  acknowledgeFlowDelivery(session, response.deliveryTransition);
  const repriced = await processExpressBasic(session, '1', async () => { throw new Error('exact confirmation must not call Gemini'); });
  assert.equal(repriced.quoteVersion, 2);
  assert.equal(repriced.quote?.status, 'SUCCESS');
  assert.equal(repriced.deliveryTransition?.type, 'QUOTE');
  clearExpressBasicSessionsForTests();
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

test('six-turn item-operation regression requires shipping confirmation before every quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('item-operation-six-turn-regression');
  const turns = [
    'Gửi 5kg hoa quả. Lấy tại 293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội; giao tại 123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng. Lấy chiều mai khoảng 14h.',
    'Mình muốn thêm 10 cân quần áo',
    'Hoa quả đổi thành 7kg',
    'Bỏ quần áo, thêm 500g giấy',
    'Giấy đổi thành 2kg',
    'Tổng khối lượng tôi đang gửi bao nhiêu cân?',
  ];
  const expectedWeights = [5, 15, 17, 7.5, 9];
  const operations: Array<Array<{ operation: 'ADD' | 'UPDATE' | 'REMOVE'; name: string; weight?: number; weightUnit?: 'kg' | 'g'; target?: string }>> = [
    [{ operation: 'ADD', name: 'Hoa quả', weight: 5, weightUnit: 'kg' }],
    [{ operation: 'ADD', name: 'Quần áo', weight: 10, weightUnit: 'kg' }],
    [{ operation: 'UPDATE', name: 'Hoa quả', target: 'Hoa quả', weight: 7, weightUnit: 'kg' }],
    [{ operation: 'REMOVE', name: 'Quần áo', target: 'Quần áo' }, { operation: 'ADD', name: 'Giấy', weight: 500, weightUnit: 'g' }],
    [{ operation: 'UPDATE', name: 'Giấy', target: 'Giấy', weight: 2, weightUnit: 'kg' }],
  ];
  for (let index = 0; index < turns.length; index++) {
    const turnIndex = index;
    const call: ModelCall = async (system, input) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
      if (system === EXPRESS_BASIC_GEMINI_3_SYSTEM) return { value: { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, unresolvedFields: [], shippingUpdateRequested: turnIndex < 5, priceAcceptance: 'NONE', requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }, detail: {} };
      if (system === EXPRESS_BASIC_GEMINI_4_SYSTEM) return { value: { reply: 'Tổng khối lượng hiện tại là 9 kg.' }, detail: {} };
      if (system !== EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: { reply: 'Thông tin đã được xử lý.' }, detail: {} };
      if (turnIndex === 5) return { value: analysis('INQUIRY', 'Tổng khối lượng hiện tại là 9 kg.'), detail: {} };
      const items = operations[turnIndex].map((operation, opIndex) => {
        const target = operation.target ? session.draft.items.find((item) => item.name === operation.target) : undefined;
        return { operationId: `turn-${turnIndex + 1}-operation-${opIndex + 1}`, operation: operation.operation, id: operation.operation === 'ADD' ? null : target?.id ?? null, name: operation.name, quantity: operation.operation === 'ADD' ? 1 : null, weight: operation.weight ?? null, weightUnit: operation.weightUnit ?? null, dimensions: null };
      });
      const fields: ExpressBasicAnalysis['fields'] = {
        pickup: turnIndex === 0 ? '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội' : null,
        destination: turnIndex === 0 ? '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng' : null,
        deliveryTime: turnIndex === 0 ? 'Chiều mai khoảng 14h' : null,
        senderName: null, senderPhone: null, receiverName: null, receiverPhone: null,
        notes: null, items,
      };
      return { value: analysis('PROVIDE_INFO', '', fields), detail: {} };
    };
    const beforeQuoteCount = session.quoteHistory.length;
    const beforeVersion = session.draftVersion;
    const result = await processExpressBasic(session, turns[index], call);
    if (index < 5) {
      assert.equal(result.draftVersion, beforeVersion + 1, `turn ${index + 1} should apply one atomic draft update`);
      assert.equal(session.quoteHistory.length, beforeQuoteCount, `turn ${index + 1} must await shipping confirmation`);
      assert.equal(result.quoteVersion, undefined);
      assert.equal(result.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
      const total = session.draft.items.reduce((sum, item) => sum + (item.weight === null ? 0 : item.weightUnit === 'g' ? item.weight / 1000 : item.weight) * (item.quantity ?? 0), 0);
      assert.equal(total, expectedWeights[index]);
      acknowledgeFlowDelivery(session, result.deliveryTransition);
      const quoteResponse = await processExpressBasic(session, '1', async () => { throw new Error('exact confirmation must not call Gemini'); });
      assert.equal(session.quoteHistory.length, beforeQuoteCount + 1);
      assert.equal(quoteResponse.quoteVersion, index + 1);
      assert.equal(quoteResponse.quote?.source, 'CHAT');
      acknowledgeFlowDelivery(session, quoteResponse.deliveryTransition);
    } else {
      assert.match(result.reply, /9 kg/u);
      assert.equal(result.quoteVersion, 5, 'the existing current quote may be included in the inquiry reply');
      assert.equal(result.quote?.quoteVersion, 5);
      assert.equal(result.draftVersion, beforeVersion);
      assert.equal(session.quoteHistory.length, beforeQuoteCount, 'INQUIRY must not create a new quote');
    }
  }
  assert.deepEqual(session.draft.items.map(({ name, weight, weightUnit }) => ({ name, weight, weightUnit })), [
    { name: 'Hoa quả', weight: 7, weightUnit: 'kg' },
    { name: 'Giấy', weight: 2, weightUnit: 'kg' },
  ]);
  assert.deepEqual(session.quoteHistory.map((quote) => quote.quoteVersion), [1, 2, 3, 4, 5]);
  assert.equal(session.quoteHistory.filter((quote) => quote.source === 'CHAT').length, 5);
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

test('Gemini 1 and Gemini 2 receive current validation without a stale quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-invalid');
  maybeGenerateQuote(session, { source: 'CHAT' });
  rememberPendingUpdateIssues(session, [{ field: 'items[cargo-1].weight', code: 'INVALID_REQUESTED_UPDATE', message: 'Cân nặng thay đổi chưa được áp dụng.' }]);
  let extractionInput: any;
  let finalInput: any;
  const call: ModelCall = async (system, input) => {
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) { extractionInput = input; return { value: analysis('PROVIDE_INFO', ''), detail: {} }; }
    finalInput = input;
    return { value: { reply: 'Đơn đang thiếu cân nặng hợp lệ.' }, detail: {} };
  };
  const response = await processExpressBasic(session, 'Tôi còn thiếu thông tin gì?', call);
  assert.equal(extractionInput.currentValidation.status, 'NEED_CLARIFICATION');
  assert.ok(finalInput.missingFields.includes('items[cargo-1].weight'));
  assert.equal(finalInput.currentQuote, null, 'an invalid pending edit must suppress the stale quote');
  assert.equal(response.reply, 'Đơn đang thiếu cân nặng hợp lệ.');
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
  assert.equal(draftResult.validation.status, 'VALID');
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

test('an unconfirmed draft asks for shipping confirmation instead of reusing an old quote', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-price-inquiry');
  maybeGenerateQuote(session, { source: 'CHAT' });
  const draftBefore = structuredClone(session.draft);
  const versionBefore = session.draftVersion;
  const quotesBefore = structuredClone(session.quoteHistory);
  const deliveryBefore = structuredClone(session.quoteDelivery);
  let calls = 0;
  const call: ModelCall = async (system) => {
    calls++;
    return { value: system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? analysis('INQUIRY', '') : { reply: 'Không kỳ vọng Gemini 2.' }, detail: {} };
  };
  const response = await processExpressBasic(session, 'Báo giá hiện tại bao nhiêu?', call);
  assert.equal(response.intent, null);
  assert.match(response.reply, /1\. Xác nhận/u);
  assert.equal(response.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  assert.equal(response.aiTrace?.replySource, 'RULE_BASE');
  assert.equal(calls, 1);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(session.draftVersion, versionBefore);
  assert.deepEqual(session.draft, draftBefore);
  assert.deepEqual(session.quoteHistory, quotesBefore);
  assert.deepEqual(session.quoteDelivery, deliveryBefore);
  clearExpressBasicSessionsForTests();
});

test('route A ignores contact-only input and requests confirmation without changing quote data', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-non-pricing-fields');
  const initial = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  updateDraft(session, { notes: 'Xin gọi trước khi đến.' }, 'FORM');
  const quoteAfterNote = getValidCurrentQuote(session);
  assert.equal(quoteAfterNote?.quoteVersion, initial.quoteVersion);
  const reused = maybeGenerateQuote(session, { source: 'CHAT' });
  assert.equal(reused.created, false);
  assert.equal(reused.quote?.quoteVersion, initial.quoteVersion);
  const draft = structuredClone(session.draft);
  const call: ModelCall = async (system) => ({ value: system === EXPRESS_BASIC_GEMINI_1_SYSTEM
    ? analysis('PROVIDE_INFO', '', { pickup: null, destination: null, items: null, deliveryTime: null, senderName: 'Nguyễn An', senderPhone: null, receiverName: null, receiverPhone: null, notes: null })
    : { reply: 'Không kỳ vọng Gemini 2.' }, detail: {} });
  const response = await processExpressBasic(session, 'Người gửi là Nguyễn An', call);
  assert.equal(response.draftVersion, session.draftVersion);
  assert.equal(session.draft.notes, draft.notes);
  assert.equal(session.draft.senderName, null);
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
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
    if (system !== EXPRESS_BASIC_GEMINI_2_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    const context = input as any;
    assert.equal(context.quoteHistory.length, 7);
    assert.deepEqual(context.quoteHistory.map((quote: any) => quote.quoteNumber), [1, 2, 3, 4, 5, 6, 7]);
    return { value: { reply: 'Dạ, em xin giải thích về các báo giá ạ.' }, detail: {} };
  };
  await processExpressBasic(session, 'Tại sao giá lại thay đổi?', call);
  assert.equal(session.quoteHistory.length, 7);
  clearExpressBasicSessionsForTests();
});

test('expired quote is not reused and unconfirmed shipping still requests confirmation', async () => {
  clearExpressBasicSessionsForTests();
  const session = readySession('quote-inquiry-expired');
  const quote = maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  quote.expiresAt = Date.now() - 1;
  const quoteCountBefore = session.quoteHistory.length;
  let calls = 0;
  const call: ModelCall = async (system) => {
    calls++;
    return { value: system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? analysis('INQUIRY', '') : { reply: 'Không kỳ vọng Gemini 2.' }, detail: {} };
  };
  const response = await processExpressBasic(session, 'Giá hiện tại bao nhiêu?', call);
  assert.match(response.reply, /1\. Xác nhận/u);
  assert.equal(response.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  assert.equal(response.quoteVersion, undefined);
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
    session.draftVersion++;
    const unavailable = maybeGenerateQuote(session, { source: 'CHAT' });
    assert.equal(unavailable.quote?.status, 'UNAVAILABLE');
    assert.equal(unavailable.quote?.services.length, 0);
    session.draft.destination = fullDraft([{ weight: 1, weightUnit: 'kg' }]).destination;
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

test('complete shipping draft asks for confirmation and does not quote in the same turn', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('quote-no-gemini-phase2');
  const fields = fullDraft([{ weight: 1, weightUnit: 'kg' }]);
  const call: ModelCall = async (system) => {
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    return { value: analysis('PROVIDE_INFO', '', { pickup: fields.pickup, destination: fields.destination, deliveryTime: fields.deliveryTime, items: fields.items.map((cargo, index) => ({ operationId: `add-${index}`, operation: 'ADD', id: null, name: cargo.name, quantity: 1, weight: cargo.weight, weightUnit: cargo.weightUnit, dimensions: cargo.dimensions })), senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null }), detail: {} };
  };
  const response = await processExpressBasic(session, 'Gửi 1kg hồ sơ từ Hà Nội đến Hải Phòng chiều mai', call);
  assert.equal(response.validation?.status, 'VALID');
  assert.equal(response.quoteVersion, undefined);
  assert.equal(response.quote, undefined);
  assert.equal(session.quoteHistory.length, 0);
  assert.equal(response.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  assert.match(response.reply, /1\. Xác nhận/u);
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
