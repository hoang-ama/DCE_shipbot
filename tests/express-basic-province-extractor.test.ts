import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChainError } from '../src/chatbot/chains/trace';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import {
  extractProvinceWithGemini,
  PROVINCE_EXTRACTION_SCHEMA,
  PROVINCE_EXTRACTION_SYSTEM,
  verifyProvinceName,
} from '../src/chatbot/express-basic/info/province-extractor';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { EXPRESS_BASIC_FINAL_SYSTEM, EXPRESS_BASIC_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import type { ExpressBasicAnalysis, ExpressBasicSession } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';

const usage = { thoughtsTokenCount: 1, promptTokenCount: 11, candidatesTokenCount: 3, totalTokenCount: 15 };
const draftSession = (draft: ExpressBasicSession['draft']): ExpressBasicSession => ({
  sessionId: 'province-draft-test', owner: { channel: 'WEB_TEST', experimentId: 'province-draft-test' },
  experimentId: 'province-draft-test', formSent: false, formToken: null, draftVersion: 0, status: 'ACTIVE', draft,
  history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0,
});

test('province verification accepts only an exact canonical name or current Rule Base alias', () => {
  assert.equal(verifyProvinceName('Hải Phòng'), 'Hải Phòng');
  assert.equal(verifyProvinceName('hai phong'), 'Hải Phòng');
  assert.equal(verifyProvinceName('hải phòng'), 'Hải Phòng');
  assert.equal(verifyProvinceName('Thành phố ABC'), null);
  assert.equal(verifyProvinceName('Hà Nội hoặc Hải Phòng'), null);
  assert.equal(verifyProvinceName(null), null);
});

test('province extractor sends only address and latest seven history messages', async () => {
  let seen: any;
  const call: ModelCall = async (system, input, schema) => {
    seen = { system, input, schema };
    return { value: { city: 'Hải Phòng' }, detail: { metadata: usage, rawOutput: '{"city":"Hải Phòng"}' } };
  };
  const history = Array.from({ length: 9 }, (_, index) => ({
    role: index % 2 ? 'model' as const : 'user' as const,
    content: `turn-${index}`,
  }));
  const result = await extractProvinceWithGemini({ address: 'Đà Nẵng, Ngô Quyền, Hải Phòng', history }, call);
  assert.deepEqual(Object.keys(seen.input).sort(), ['address', 'history']);
  assert.equal(seen.system, PROVINCE_EXTRACTION_SYSTEM);
  assert.equal(seen.schema, PROVINCE_EXTRACTION_SCHEMA);
  assert.equal(seen.input.history.length, 7);
  assert.deepEqual(seen.input.history, history.slice(-7));
  assert.equal(result.output?.city, 'Hải Phòng');
  assert.equal(result.tokenUsage?.totalTokenCount, usage.totalTokenCount);
});

test('Rule Base resolves a clear province without calling Gemini', async () => {
  let calls = 0;
  const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '293 phố Vọng, hai phong', 'CHAT', async () => {
    calls++;
    throw new Error('should not call Gemini');
  });
  assert.equal(result.state.city, 'Hải Phòng');
  assert.equal(result.geminiCalls, 0);
  assert.equal(calls, 0);
});

test('ambiguous address uses Gemini fallback, preserves customer text, and becomes priceable', async () => {
  const draft = createEmptyDraft();
  draft.destination = '293 phố Vọng, Hà Nội';
  draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  draft.deliveryTime = 'Chiều mai';
  const destination = await resolveExpressBasicAddress(draft, 'destination', draft.destination, 'CHAT');
  const seeded = updateDraft(draftSession(draft), { destination: draft.destination }, 'CHAT', { destination: destination.state });

  const result = await resolveExpressBasicAddress(
    seeded.draft,
    'pickup',
    '18/20/90/191 Đà Nẵng, Ngô Quyền, Hải Phòng',
    'CHAT',
    async (_system, input) => {
      assert.deepEqual(Object.keys(input as object).sort(), ['address', 'history']);
      return { value: { city: 'Hải Phòng' }, detail: { metadata: usage } };
    },
    undefined,
    [{ role: 'user', content: 'Địa chỉ lấy hàng ở Hải Phòng' }],
  );
  assert.equal(result.valueToSave, '18/20/90/191 Đà Nẵng, Ngô Quyền, Hải Phòng');
  assert.equal(result.state.city, 'Hải Phòng');
  assert.equal(result.state.source, 'GEMINI_PROVINCE');
  assert.equal(result.geminiCalls, 1);
  assert.equal(result.tokenUsage?.totalTokenCount, usage.totalTokenCount);
  assert.ok(result.traceSteps.some((step) => step.node === 'province_extraction' && step.status === 'ok'));

  const updated = updateDraft(draftSession(seeded.draft), { pickup: result.valueToSave }, 'CHAT', { pickup: result.state });
  assert.equal(validateExpressDraft(updated.draft, { validatedDeliveryTime: 'Chiều mai' }).rejected.some((issue) => issue.code === 'PROVINCE_REQUIRED'), false);
  assert.equal(adaptExpressDraftToPricing(updated.draft).ok, true);
});

test('province fallback is independent per address and preserves resolved city for unchanged text', async () => {
  const draft = createEmptyDraft();
  let calls = 0;
  const model: ModelCall = async () => {
    calls++;
    return { value: { city: calls === 1 ? 'Hải Phòng' : 'Hà Nội' }, detail: { metadata: usage } };
  };
  const pickup = await resolveExpressBasicAddress(draft, 'pickup', 'Đà Nẵng, Ngô Quyền, Hải Phòng', 'CHAT', model);
  const destination = await resolveExpressBasicAddress(draft, 'destination', 'Minh Khai, Hà Nội', 'CHAT', model);
  assert.equal(pickup.geminiCalls, 1);
  assert.equal(destination.geminiCalls, 0); // Rule Base identified Hà Nội.
  assert.equal(calls, 1);

  const saved = updateDraft(draftSession(draft), { pickup: pickup.valueToSave }, 'CHAT', { pickup: pickup.state });
  const unchanged = await resolveExpressBasicAddress(saved.draft, 'pickup', pickup.valueToSave!, 'CHAT', model);
  assert.equal(unchanged.state.city, 'Hải Phòng');
  assert.equal(unchanged.geminiCalls, 0);
  assert.equal(calls, 1);
});

test('pickup and destination failures call Gemini independently; Form addresses never call Gemini', async () => {
  let calls = 0;
  const model: ModelCall = async (_system, input) => {
    calls++;
    const address = (input as { address: string }).address;
    return { value: { city: address.includes('Quảng Ninh') ? 'Quảng Ninh' : 'Hải Phòng' }, detail: { metadata: usage } };
  };
  const pickup = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', 'Đà Nẵng, Ngô Quyền, Hải Phòng', 'CHAT', model);
  const destination = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', 'Đà Nẵng, Ngô Quyền, Quảng Ninh', 'CHAT', model);
  assert.equal(pickup.state.city, 'Hải Phòng');
  assert.equal(destination.state.city, 'Quảng Ninh');
  assert.equal(pickup.geminiCalls, 1);
  assert.equal(destination.geminiCalls, 1);
  assert.equal(calls, 2);

  const formAddress = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '246 Minh Khai', 'FORM', model);
  assert.equal(formAddress.geminiCalls, 0);
  assert.equal(formAddress.state.city, null);
  assert.equal(calls, 2);
});

test('province fallback null, invalid output, and timeout keep address and do not throw', async t => {
  const cases: Array<[string, ModelCall]> = [
    ['null city', async () => ({ value: { city: null }, detail: {} })],
    ['unknown province', async () => ({ value: { city: 'Thành phố ABC' }, detail: {} })],
    ['multiple provinces', async () => ({ value: { city: 'Hà Nội hoặc Hải Phòng' }, detail: {} })],
    ['timeout', async () => { throw new ChainError('GEMINI_TIMEOUT', { reason: 'timeout' }); }],
    ['invalid schema', async () => ({ value: { city: 12 }, detail: {} })],
  ];
  for (const [label, model] of cases) {
    await t.test(label, async () => {
      const raw = '246 Minh Khai';
      const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', raw, 'CHAT', model);
      assert.equal(result.valueToSave, raw);
      assert.equal(result.state.city, null);
      assert.equal(result.state.status, 'UNRESOLVED');
      assert.ok(result.state.issue?.code === 'PROVINCE_REQUIRED');
      assert.equal(result.geminiCalls, 1);
      assert.ok(result.traceSteps.some((step) => step.node === 'province_extraction'));
    });
  }
});

test('Express Basic service treats province Gemini errors as non-fatal and passes current message in bounded history', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('province-service-test');
  session.draft = {
    ...session.draft,
    destination: '293 phố Vọng, Hà Nội',
    items: [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }],
    deliveryTime: 'Chiều mai',
    addressResolution: {
      destination: {
        rawAddress: '293 phố Vọng, Hà Nội', normalizedAddress: '293 phố Vọng, Hà Nội', city: 'Hà Nội',
        status: 'RESOLVED', source: 'EXPLICIT_PROVINCE',
      },
    },
  };
  session.validatedDeliveryTime = 'Chiều mai';
  session.history = Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? 'model' as const : 'user' as const, content: `old-${index}` }));
  let calls = 0;
  let provinceInput: any;
  const analysis: ExpressBasicAnalysis = {
    fields: { pickup: 'Đà Nẵng, Ngô Quyền, Hải Phòng', destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null },
    unresolvedFields: [], requestQuote: false, stopRequested: false,
    spamAssessment: { isSpam: false, reason: 'normal' }, reply: 'Em đã ghi nhận.',
  };
  const model: ModelCall = async (system, input) => {
    calls++;
    if (system === EXPRESS_BASIC_SYSTEM) return { value: analysis, detail: { metadata: { promptTokenCount: 2, totalTokenCount: 2 } } };
    if (system === PROVINCE_EXTRACTION_SYSTEM) {
      provinceInput = input;
      throw new ChainError('GEMINI_TIMEOUT', { reason: 'test timeout' });
    }
    assert.equal(system, EXPRESS_BASIC_FINAL_SYSTEM);
    return { value: { reply: 'Vui lòng bổ sung tỉnh/thành phố của điểm lấy hàng.' }, detail: { metadata: { promptTokenCount: 3, totalTokenCount: 3 } } };
  };

  const result = await processExpressBasic(session, 'Địa chỉ lấy hàng ở Đà Nẵng, Ngô Quyền, Hải Phòng', model, { channel: 'WEB_TEST' });
  assert.equal(calls, 3);
  assert.deepEqual(Object.keys(provinceInput).sort(), ['address', 'history']);
  assert.equal(provinceInput.history.length, 7);
  assert.equal(provinceInput.history.at(-1).content, 'Địa chỉ lấy hàng ở Đà Nẵng, Ngô Quyền, Hải Phòng');
  assert.equal(result.draft.pickup, analysis.fields.pickup);
  assert.equal(result.draft.addressResolution?.pickup?.city, null);
  assert.equal(result.geminiFailureCode, undefined);
  assert.equal(result.aiTrace?.totalTokenCount, 5);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'province_extraction' && step.reason === 'PROVINCE_EXTRACTION_FAILED'));
});
