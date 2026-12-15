import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProvinceFromAddress } from '../src/shared/data/vnAdministrative';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { EXPRESS_BASIC_FINAL_SYSTEM, EXPRESS_BASIC_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import { PROVINCE_EXTRACTION_SYSTEM } from '../src/chatbot/express-basic/info/province-extractor';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import type { ExpressBasicAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { calculateDCExpressPriceFromShippingInfo } from '../src/modules/pricing/engine';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';

test('Rule Base matches short aliases case-insensitively and respects word boundaries', () => {
  const cases: Array<[string, string | null, string]> = [
    ['HN', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['hn', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['HP', 'Hải Phòng', 'EXPLICIT_PROVINCE'],
    ['hp', 'Hải Phòng', 'EXPLICIT_PROVINCE'],
    ['HCM', 'TP. Hồ Chí Minh', 'EXPLICIT_PROVINCE'],
    ['HCMC', 'TP. Hồ Chí Minh', 'EXPLICIT_PROVINCE'],
    ['Ha Noi', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['Hanoi', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['Haiphong', 'Hải Phòng', 'EXPLICIT_PROVINCE'],
    ['23 Nguyễn Trãi, HN', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['23 Nam Định, Hai Bà Trưng, HN', null, 'AMBIGUOUS'],
    ['17 Đà Nẵng, Ngô Quyền, HP', null, 'AMBIGUOUS'],
    ['17 Đà Nẵng, Ngô Quyền, Hải Phòng', null, 'AMBIGUOUS'],
    ['Hà Nội, HN', 'Hà Nội', 'EXPLICIT_PROVINCE'],
    ['shop', null, 'UNRESOLVED'],
    ['php', null, 'UNRESOLVED'],
    ['246 Minh Khai', null, 'UNRESOLVED'],
  ];
  for (const [address, city, source] of cases) {
    const actual = resolveProvinceFromAddress(address);
    assert.equal(actual.city, city, address);
    assert.equal(actual.source, source, address);
    if (source === 'AMBIGUOUS') assert.ok(actual.candidates.length > 1, address);
  }
});

test('short alias ambiguity falls through Province Extractor and prices Hải Phòng to Hà Nội', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('province-alias-integration');
  const pickup = '17 Đà Nẵng, Ngô Quyền, Hải Phòng';
  const destination = '23 Nam Định, Hai Bà Trưng, HN';
  const customerMessage = 'Lấy tại 17 Đà Nẵng, Ngô Quyền, Hải Phòng; giao 23 Nam Định, Hai Bà Trưng, HN. Tài liệu 0.5 kg, trong hôm nay.';
  const analysis: ExpressBasicAnalysis = {
    fields: {
      pickup,
      destination,
      items: [{ operationId: 'add-docs', operation: 'ADD', id: null, name: 'Tài liệu', quantity: 1, weight: 0.5, weightUnit: 'kg', dimensions: null }],
      deliveryTime: 'trong hôm nay', senderName: null, senderPhone: null,
      receiverName: null, receiverPhone: null, notes: null,
    },
    unresolvedFields: [], requestQuote: false, stopRequested: false,
    spamAssessment: { isSpam: false, reason: 'normal delivery request' }, reply: 'Đã ghi nhận.',
  };
  const callOrder: string[] = [];
  const model: ModelCall = async (system, input) => {
    callOrder.push(system);
    if (system === EXPRESS_BASIC_SYSTEM) return { value: analysis, detail: { metadata: { promptTokenCount: 2, totalTokenCount: 2 } } };
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: '' }, detail: { metadata: { promptTokenCount: 2, totalTokenCount: 2 } } };
    if (system === PROVINCE_EXTRACTION_SYSTEM) {
      const address = (input as { address: string }).address;
      return { value: { city: address === pickup ? 'Hải Phòng' : 'Hà Nội' }, detail: { metadata: { promptTokenCount: 3, totalTokenCount: 3 } } };
    }
    assert.equal(system, EXPRESS_BASIC_FINAL_SYSTEM);
    return { value: { reply: 'Dạ, em đã ghi nhận thông tin.' }, detail: { metadata: { promptTokenCount: 2, totalTokenCount: 2 } } };
  };

  const result = await processExpressBasic(session, customerMessage, model, { channel: 'WEB_TEST' });
  assert.equal(result.draft.pickup, pickup);
  assert.equal(result.draft.destination, destination);
  assert.equal(result.draft.addressResolution?.pickup?.city, 'Hải Phòng');
  assert.equal(result.draft.addressResolution?.destination?.city, 'Hà Nội');
  assert.equal(result.draft.addressResolution?.pickup?.status, 'RESOLVED');
  assert.equal(result.draft.addressResolution?.destination?.status, 'RESOLVED');
  assert.equal(result.validation?.status, 'VALID');
  assert.equal(callOrder.filter((system) => system === PROVINCE_EXTRACTION_SYSTEM).length, 2);

  const adapted = adaptExpressDraftToPricing(result.draft);
  assert.equal(adapted.ok, true);
  if (!adapted.ok) return;
  assert.equal(adapted.shippingInfo.sender.city, 'Hải Phòng');
  assert.equal(adapted.shippingInfo.receiver.city, 'Hà Nội');
  assert.equal(calculateDCExpressPriceFromShippingInfo(adapted.shippingInfo).hasStandardPrice, true);
  assert.equal(result.quoteVersion, undefined, 'complete shipping awaits the customer confirmation before pricing');
  assert.equal(result.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  acknowledgeFlowDelivery(session, result.deliveryTransition);
  const quote = await processExpressBasic(session, '1', model, { channel: 'WEB_TEST' });
  assert.ok(quote.quoteVersion && quote.quoteVersion > 0);
});
