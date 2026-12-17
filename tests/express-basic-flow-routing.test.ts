import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import { ADDRESS_DETAIL_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/info/address-validator';
import type { ModelCall } from '../src/chatbot/services/gemini-client';

function extraction(fields: Record<string, unknown> = {}) {
  return {
    fields: { pickup: null, destination: null, items: null, deliveryTime: null, notes: null, ...fields },
    unresolvedFields: [], requestQuote: true, stopRequested: false,
    spamAssessment: { isSpam: false, reason: 'test request' },
  };
}

const fullFields = {
  pickup: 'Số 1 Đại Cồ Việt, Hà Nội',
  destination: '20 Bạch Đằng, Đà Nẵng',
  items: [{ operationId: 'add-files', operation: 'ADD', id: null, name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }],
  deliveryTime: 'Sáng mai',
};

test('complete collection summarizes once without quote, pricing or confirmation stages', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('flow-complete-collection');
  const calledSystems: string[] = [];
  const call: ModelCall = async (system) => {
    calledSystems.push(system);
    return { value: system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? extraction(fullFields) : system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : { reply: 'unexpected extra call' }, detail: {} };
  };
  const result = await processExpressBasic(session, 'Gửi hồ sơ từ Hà Nội tới Đà Nẵng sáng mai.', call);

  assert.deepEqual(calledSystems, [EXPRESS_BASIC_GEMINI_1_SYSTEM, ADDRESS_DETAIL_VALIDATOR_SYSTEM, ADDRESS_DETAIL_VALIDATOR_SYSTEM]);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.equal(result.stage, 'SUMMARY_PENDING');
  assert.equal(session.quoteHistory.length, 0);
  assert.equal(result.quote, undefined);
  assert.match(result.reply, /Địa chỉ lấy hàng/u);
  assert.doesNotMatch(result.reply, /xác nhận|báo giá|đồng ý/u);
  assert.equal(result.aiTrace?.steps.some((step) => step.node.startsWith('gemini_2_5') || step.node.startsWith('gemini_3') || step.node.startsWith('gemini_4')), false);
  acknowledgeFlowDelivery(session, result.deliveryTransition);
  assert.equal(session.flow?.stage, 'COMPLETED');
  assert.equal(session.status, 'CLOSED');
  clearExpressBasicSessionsForTests();
});

test('incomplete collection asks through Gemini 2 and remains open', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('flow-incomplete-collection');
  const calledSystems: string[] = [];
  const call: ModelCall = async (system) => {
    calledSystems.push(system);
    if (system === ADDRESS_DETAIL_VALIDATOR_SYSTEM) return { value: { detailSufficient: true, detailRequirement: '' }, detail: {} };
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) throw new Error('time AI is not part of collection');
    return { value: system === EXPRESS_BASIC_GEMINI_1_SYSTEM
      ? extraction({ pickup: 'Hà Nội', items: fullFields.items })
      : { reply: 'Anh/chị cho em xin thêm địa chỉ giao hàng và thời gian giao nhận ạ.' }, detail: {} };
  };
  const result = await processExpressBasic(session, 'Tôi gửi hồ sơ từ Hà Nội.', call);

  assert.deepEqual(calledSystems, [EXPRESS_BASIC_GEMINI_1_SYSTEM, ADDRESS_DETAIL_VALIDATOR_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM]);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(result.stage, 'COLLECTING_SHIPPING');
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.quoteHistory.length, 0);
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'gemini_2_clarification'));
  clearExpressBasicSessionsForTests();
});

test('requestQuote and price-related draft attributes never invoke Route B or Pricing Engine', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('flow-no-pricing');
  const calledSystems: string[] = [];
  const call: ModelCall = async (system) => {
    calledSystems.push(system);
    return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : extraction(fullFields), detail: {} };
  };
  const result = await processExpressBasic(session, 'Gửi hồ sơ, cho tôi biết giá luôn.', call);

  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.deepEqual(calledSystems, [EXPRESS_BASIC_GEMINI_1_SYSTEM, ADDRESS_DETAIL_VALIDATOR_SYSTEM, ADDRESS_DETAIL_VALIDATOR_SYSTEM]);
  assert.equal(session.quoteHistory.length, 0);
  assert.equal(result.quoteVersion, undefined);
  assert.equal([EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM].some((prompt) => calledSystems.includes(prompt)), false);
  clearExpressBasicSessionsForTests();
});
