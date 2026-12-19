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
import { EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, EXPRESS_BASIC_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import type { ExpressBasicAnalysis, ExpressBasicSession } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { ADDRESS_DETAIL_VALIDATOR_SYSTEM, ADDRESS_COMBINED_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/info/address-validator';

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
  const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '293 phố Vọng, hai phong', 'CHAT', async (system) => {
    calls++;
    assert.equal(system, ADDRESS_DETAIL_VALIDATOR_SYSTEM);
    return { value: { detailSufficient: true, detailRequirement: '' }, detail: {} };
  });
  assert.equal(result.state.city, 'Hải Phòng');
  assert.equal(result.geminiCalls, 1);
  assert.equal(calls, 1);
});

test('ambiguous text uses one combined address validation, preserves customer text, and becomes priceable', async () => {
  const draft = createEmptyDraft();
  draft.destination = '293 phố Vọng, Hà Nội';
  draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  draft.deliveryTime = 'Chiều mai';
  const destination = await resolveExpressBasicAddress(draft, 'destination', draft.destination, 'CHAT', async () => ({ value: { detailSufficient: true, detailRequirement: '' }, detail: {} }));
  const seeded = updateDraft(draftSession(draft), { destination: draft.destination }, 'CHAT', { destination: destination.state });

  const result = await resolveExpressBasicAddress(
    seeded.draft,
    'pickup',
    '18/20/90/191 Đà Nẵng, Ngô Quyền, Hải Phòng',
    'CHAT',
    async (_system, input) => {
      assert.deepEqual(input, { address: '18/20/90/191 Đà Nẵng, Ngô Quyền, Hải Phòng', history: [{ role: 'user', content: 'Địa chỉ lấy hàng ở Hải Phòng' }] });
      return { value: { city: 'Hải Phòng', detailSufficient: true, detailRequirement: '' }, detail: { metadata: usage } };
    },
    undefined,
    [{ role: 'user', content: 'Địa chỉ lấy hàng ở Hải Phòng' }],
  );
  assert.equal(result.valueToSave, '18/20/90/191 Đà Nẵng, Ngô Quyền, Hải Phòng');
  assert.equal(result.state.city, 'Hải Phòng');
  assert.equal(result.state.source, 'GEMINI_COMBINED_VALIDATOR');
  assert.equal(result.geminiCalls, 1);
  assert.equal(result.tokenUsage?.totalTokenCount, usage.totalTokenCount);
  assert.ok(result.traceSteps.some((step) => step.node === 'address_validation' && step.status === 'ok'));

  const updated = updateDraft(draftSession(seeded.draft), { pickup: result.valueToSave }, 'CHAT', { pickup: result.state });
  assert.equal(validateExpressDraft(updated.draft, { validatedDeliveryTime: 'Chiều mai' }).rejected.some((issue) => issue.code === 'PROVINCE_REQUIRED'), false);
  assert.equal(adaptExpressDraftToPricing(updated.draft).ok, true);
});

test('address validation is independent per address and reuses unchanged validated text', async () => {
  const draft = createEmptyDraft();
  let calls = 0;
  const model: ModelCall = async (system, input) => {
    calls++;
    const address = (input as { address: string }).address;
    return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM
      ? { detailSufficient: true, detailRequirement: '' }
      : { city: address.includes('Hải Phòng') ? 'Hải Phòng' : null, detailSufficient: true, detailRequirement: '' }, detail: { metadata: usage } };
  };
  const pickup = await resolveExpressBasicAddress(draft, 'pickup', 'Đà Nẵng, Ngô Quyền, Hải Phòng', 'CHAT', model);
  const destination = await resolveExpressBasicAddress(draft, 'destination', 'Minh Khai, Hà Nội', 'CHAT', model);
  assert.equal(pickup.geminiCalls, 1);
  assert.equal(destination.geminiCalls, 1); // Rule Base city still receives detail validation.
  assert.equal(calls, 2);

  const saved = updateDraft(draftSession(draft), { pickup: pickup.valueToSave }, 'CHAT', { pickup: pickup.state });
  const unchanged = await resolveExpressBasicAddress(saved.draft, 'pickup', pickup.valueToSave!, 'CHAT', model);
  assert.equal(unchanged.state.city, 'Hải Phòng');
  assert.equal(unchanged.geminiCalls, 0);
  assert.equal(calls, 2);

  const contextChanged = await resolveExpressBasicAddress(saved.draft, 'pickup', pickup.valueToSave!, 'CHAT', model, undefined, [
    { role: 'user', content: 'Địa chỉ giao hàng là ở Quảng Ninh' },
  ]);
  assert.equal(contextChanged.geminiCalls, 1, 'a changed address context invalidates the cached validator result');
  const contextSession = draftSession(saved.draft);
  const contextSaved = updateDraft(contextSession, { pickup: contextChanged.valueToSave }, 'CHAT', { pickup: contextChanged.state });
  const irrelevantContext = await resolveExpressBasicAddress(contextSaved.draft, 'pickup', pickup.valueToSave!, 'CHAT', model, undefined, [
    { role: 'user', content: 'Địa chỉ giao hàng là ở Quảng Ninh' },
    { role: 'user', content: 'Cảm ơn bạn' },
  ]);
  assert.equal(irrelevantContext.geminiCalls, 0, 'irrelevant conversation changes do not invalidate cached address validation');
  const sameContext = await resolveExpressBasicAddress(contextSaved.draft, 'pickup', pickup.valueToSave!, 'CHAT', model, undefined, [
    { role: 'user', content: 'Địa chỉ giao hàng là ở Quảng Ninh' },
  ]);
  assert.equal(sameContext.geminiCalls, 0, 'an unchanged address and context reuse the validator result');
  assert.equal(calls, 3);
});

test('pickup and destination text use separate combined validators, including Form addresses', async () => {
  let calls = 0;
  const addresses: string[] = [];
  const model: ModelCall = async (system, input) => {
    calls++;
    const address = (input as { address: string }).address;
    addresses.push(address);
    return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : { city: address.includes('Quảng Ninh') ? 'Quảng Ninh' : 'Hải Phòng', detailSufficient: true, detailRequirement: '' }, detail: { metadata: usage } };
  };
  const pickup = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', 'Đà Nẵng, Ngô Quyền, Hải Phòng', 'CHAT', model);
  const destination = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', 'Đà Nẵng, Ngô Quyền, Quảng Ninh', 'CHAT', model);
  assert.equal(pickup.state.city, 'Hải Phòng');
  assert.equal(destination.state.city, 'Quảng Ninh');
  assert.equal(pickup.geminiCalls, 1);
  assert.equal(destination.geminiCalls, 1);
  assert.equal(calls, 2);
  assert.deepEqual(addresses, ['Đà Nẵng, Ngô Quyền, Hải Phòng', 'Đà Nẵng, Ngô Quyền, Quảng Ninh']);

  const formAddress = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '246 Minh Khai', 'FORM', model);
  assert.equal(formAddress.geminiCalls, 1);
  assert.equal(formAddress.state.city, 'Hải Phòng');
  assert.equal(calls, 3);
});

test('collection resolver uses Rule-based city first and province-only Gemini fallback without checking detail', async () => {
  let calls = 0;
  const direct = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '293 phố Vọng, Hà Nội', 'CHAT', async () => {
    calls++;
    throw new Error('Rule-based city must not invoke Gemini');
  }, undefined, [], { deferTextDetailValidation: true });
  assert.equal(direct.state.city, 'Hà Nội');
  assert.equal(direct.state.detailValidation, undefined);
  assert.equal(direct.geminiCalls, 0);
  assert.equal(calls, 0);

  const fallback = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', 'Ngõ 126 Khuất Duy Tiến', 'CHAT', async (system, input, schema) => {
    calls++;
    assert.equal(system, PROVINCE_EXTRACTION_SYSTEM);
    assert.deepEqual(input, { address: 'Ngõ 126 Khuất Duy Tiến', history: [] });
    assert.deepEqual(schema, PROVINCE_EXTRACTION_SCHEMA);
    return { value: { city: 'hai phong' }, detail: {} };
  }, undefined, [], { deferTextDetailValidation: true });
  assert.equal(fallback.state.city, 'Hải Phòng');
  assert.equal(fallback.state.detailValidation, undefined);
  assert.equal(fallback.geminiCalls, 1);
  assert.equal(calls, 1);
});

test('province fallback null, invalid output, and timeout keep address and do not throw', async t => {
  const cases: Array<[string, ModelCall]> = [
    ['null city', async () => ({ value: { city: null, detailSufficient: true, detailRequirement: '' }, detail: {} })],
    ['unknown province', async () => ({ value: { city: 'Thành phố ABC', detailSufficient: true, detailRequirement: '' }, detail: {} })],
    ['multiple provinces', async () => ({ value: { city: 'Hà Nội hoặc Hải Phòng', detailSufficient: true, detailRequirement: '' }, detail: {} })],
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
      assert.ok(result.state.issue?.code === 'PROVINCE_REQUIRED' || result.state.issue?.code === 'ADDRESS_VALIDATION_ERROR');
      assert.equal(result.geminiCalls, 1);
      assert.ok(result.traceSteps.some((step) => step.node === 'address_gemini_validation'));
    });
  }
});

test('active collection sends detail requirements to GE2 and reuses the other address validation', async () => {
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
        detailValidation: { status: 'VALID', requirement: '', address: '293 phố Vọng, Hà Nội' },
      },
    },
  };
  session.history = Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? 'model' as const : 'user' as const, content: `old-${index}` }));
  let calls = 0;
  let finalInput: any;
  const incomingPickup = 'Đà Nẵng, Ngô Quyền, Hải Phòng';
  const model: ModelCall = async (system, input) => {
    calls++;
    if (system === EXPRESS_BASIC_SYSTEM) return { value: {
      fields: { pickup: incomingPickup, destination: null, items: null, deliveryTime: null, notes: null },
      unresolvedFields: [], spamAssessment: { isSpam: false, reason: 'normal' },
    }, detail: {} };
    if (system === PROVINCE_EXTRACTION_SYSTEM) return { value: { city: 'Hải Phòng' }, detail: {} };
    assert.equal(system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
    finalInput = input;
    return { value: { reply: 'Em đã ghi nhận.', addressValidation: { pickup: true } }, detail: {} };
  };

  const result = await processExpressBasic(session, 'Địa chỉ lấy hàng ở Đà Nẵng, Ngô Quyền, Hải Phòng', model, { channel: 'WEB_TEST' });
  assert.equal(calls, 3);
  assert.ok(finalInput.requirements.pickup);
  assert.equal(finalInput.requirements.destination, undefined);
  assert.equal(finalInput.requirements.pickup.length, 1);
  assert.equal(finalInput.currentDraft.pickup, incomingPickup);
  assert.equal(finalInput.currentDraft.addressResolution, undefined);
  assert.equal(result.draft.pickup, incomingPickup);
  assert.equal(result.draft.destination, '293 phố Vọng, Hà Nội');
  assert.equal(result.draft.addressResolution?.pickup?.detailValidation?.status, 'VALID');
  assert.equal(result.draft.addressResolution?.destination?.detailValidation?.status, 'VALID');
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  clearExpressBasicSessionsForTests();
});
