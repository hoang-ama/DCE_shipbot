import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { processExpressBasic, validateShippingCollectionDraft } from '../src/chatbot/express-basic/service';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { ADDRESS_DETAIL_VALIDATOR_SYSTEM, ADDRESS_COMBINED_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/info/address-validator';
import { validateExpressBasicItems } from '../src/chatbot/express-basic/draft';
import type { ExpressShippingAnalysis } from '../src/chatbot/express-basic/types';

const analysis = (fields: Partial<ExpressShippingAnalysis['fields']> = {}): ExpressShippingAnalysis => ({
  fields: {
    pickup: null, destination: null, items: null, deliveryTime: null, notes: null,
    ...fields,
  },
  unresolvedFields: [], requestQuote: false, stopRequested: false,
  spamAssessment: { isSpam: false, reason: 'ordinary request' },
  replyAction: 'CONTINUE', reply: null,
});

const newItem = (name = 'Quần áo') => ({
  operationId: `add-${name.toLowerCase().replace(/\s+/gu, '-')}`,
  operation: 'ADD' as const, id: null, name, quantity: 1,
  weight: 1, weightUnit: 'kg' as const, dimensions: null,
});

const model = (first: ExpressShippingAnalysis, secondReply = 'Em vui lòng cho em xin thêm thông tin ạ.', calls: string[] = []): ModelCall => async (system, input) => {
  calls.push(system);
  const address = (input as { address?: string } | undefined)?.address || '';
  const requirements = (input as { requirements?: Partial<Record<'pickup' | 'destination', string[]>> }).requirements || {};
  const value = system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? first
    : system === EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM ? { reply: secondReply, addressValidation: Object.fromEntries(Object.keys(requirements).map((field) => [field, true])) }
      : { reply: secondReply, addressValidation: {} };
  return { value, detail: { rawOutput: JSON.stringify(value), metadata: {} } };
};

test('collection completes with four fields, uses one Gemini call, and summary is fixed/backend-owned', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-full');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Tôi cần gửi 2 thùng quần áo từ Hà Nội đến Đà Nẵng vào sáng mai.', model(analysis({
    pickup: 'Số 1 Đại Cồ Việt, Hà Nội', destination: '20 Bạch Đằng, Đà Nẵng',
    items: [{ ...newItem('Quần áo'), quantity: 2 }], deliveryTime: 'sáng mai',
  }), '', calls));

  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.equal(result.stage, 'SUMMARY_PENDING');
  assert.equal(session.flow?.stage, 'SUMMARY_PENDING');
  assert.match(result.reply, /Địa chỉ lấy hàng: Số 1 Đại Cồ Việt, Hà Nội/u);
  assert.match(result.reply, /2 kiện Quần áo/u);
  assert.doesNotMatch(result.reply, /giá|đồng|VNĐ|xác nhận/u);
  assert.equal(session.quoteHistory.length, 0);

  acknowledgeFlowDelivery(session, result.deliveryTransition);
  assert.equal(session.flow?.stage, 'COMPLETED');
  assert.equal(session.status, 'ACTIVE');
  let postCompletionCalls = 0;
  const suppressed = await processExpressBasic(session, 'Tôi còn muốn hỏi thêm.', async () => {
    postCompletionCalls += 1;
    throw new Error('Gemini must not be called');
  });
  assert.notEqual(suppressed.suppressed, true);
  assert.equal(postCompletionCalls, 1);
  assert.notEqual(suppressed.deliveryTransition?.type, 'SUMMARY');
  clearExpressBasicSessionsForTests();
});

test('missing collection data calls only Gemini 1 and Gemini 2 and keeps session collecting', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-incomplete');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Tôi cần gửi hàng từ Hà Nội vào Đà Nẵng.', model(analysis({
    pickup: 'Hà Nội', destination: 'Đà Nẵng',
  }), 'Anh/chị cho em xin thông tin hàng hóa và thời gian giao nhận ạ.', calls));

  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(result.stage, 'COLLECTING_SHIPPING');
  assert.equal(session.flow?.stage, 'COLLECTING_SHIPPING');
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.match(result.reply, /thời gian giao nhận/u);
  assert.equal(session.quoteHistory.length, 0);
  clearExpressBasicSessionsForTests();
});

test('SILENT and ACKNOWLEDGE return directly from GE1 without asking for missing fields or calling GE2', async () => {
  for (const action of [
    { replyAction: 'SILENT' as const, reply: null, expected: '' },
    { replyAction: 'ACKNOWLEDGE' as const, reply: 'Dạ, em ghi nhận ạ.', expected: 'Dạ, em ghi nhận ạ.' },
  ]) {
    clearExpressBasicSessionsForTests();
    const session = getOrCreateSession(`reply-action-${action.replyAction}`);
    const calls: string[] = [];
    const result = await processExpressBasic(session, 'Cảm ơn em nhé.', async (system) => {
      calls.push(system);
      if (system !== EXPRESS_BASIC_GEMINI_1_SYSTEM) throw new Error('GE2 must not be called to write a reply');
      return { value: { ...analysis(), replyAction: action.replyAction, reply: action.reply }, detail: {} };
    });
    assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM]);
    assert.equal(result.reply, action.expected);
    assert.equal(result.geminiFailureCode, undefined);
    assert.equal(session.status, 'ACTIVE');
    assert.equal(session.flow?.stage, 'COLLECTING_SHIPPING');
    assert.deepEqual(session.history.map((entry) => entry.role), action.expected ? ['user', 'model'] : ['user']);
  }
  clearExpressBasicSessionsForTests();
});

test('SILENT stores newly extracted cargo while leaving missing-field questions and workflow decisions untouched', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('reply-action-silent-new-data');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Hàng nặng 10kg, địa chỉ anh báo sau nhé.', async (system) => {
    calls.push(system);
    if (system !== EXPRESS_BASIC_GEMINI_1_SYSTEM) throw new Error('GE2 must not ask a follow-up for SILENT');
    return { value: { ...analysis({ items: [{ ...newItem('Hàng hóa'), weight: 10 }] }), replyAction: 'SILENT', reply: null }, detail: {} };
  });
  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM]);
  assert.equal(session.draft.items.length, 1);
  assert.equal(session.draft.items[0].weight, 10);
  assert.equal(session.draftVersion, 1);
  assert.equal(result.reply, '');
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.quoteHistory.length, 0);
  clearExpressBasicSessionsForTests();
});

test('a customer can continue with normal collection in the turn after SILENT', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('reply-action-resume-after-silent');
  const silent = await processExpressBasic(session, 'Khi nào cân được hàng chị sẽ nhắn lại.', async (system) => {
    assert.equal(system, EXPRESS_BASIC_GEMINI_1_SYSTEM);
    return { value: { ...analysis(), replyAction: 'SILENT', reply: null }, detail: {} };
  });
  assert.equal(silent.reply, '');
  assert.equal(session.status, 'ACTIVE');

  const calls: string[] = [];
  const resumed = await processExpressBasic(session, 'Cảm ơn em, hàng nặng 10kg nhé.', async (system) => {
    calls.push(system);
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: { ...analysis({ items: [{ ...newItem('Hàng hóa'), weight: 10 }] }), replyAction: 'CONTINUE', reply: null }, detail: {} };
    return { value: { reply: 'Vui lòng cho biết địa chỉ giao hàng ạ.', addressValidation: {} }, detail: {} };
  });
  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
  assert.equal(resumed.reply, 'Vui lòng cho biết địa chỉ giao hàng ạ.');
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.draft.items[0].weight, 10);
  clearExpressBasicSessionsForTests();
});

test('invalid GE1 reply action safely follows the existing CONTINUE pipeline without pausing the session', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('reply-action-invalid-fallback');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Chào em.', async (system) => {
    calls.push(system);
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: { ...analysis(), replyAction: 'INVALID', reply: 'Ignored invalid reply' }, detail: {} };
    return { value: { reply: 'Dạ em có thể hỗ trợ gì ạ?', addressValidation: {} }, detail: {} };
  });
  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
  assert.equal(result.reply, 'Dạ em có thể hỗ trợ gì ạ?');
  assert.equal(result.geminiFailureCode, undefined);
  assert.equal(session.status, 'ACTIVE');
  assert.equal(session.flow?.stage, 'COLLECTING_SHIPPING');
  clearExpressBasicSessionsForTests();
});

test('SILENT still runs GE2 address-detail validation when a new address requires it and suppresses GE2 reply text', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('reply-action-silent-address-validation');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Địa chỉ lấy hàng là 123 Phố Vọng, Phường Đồng Tâm, Hà Nội, anh báo thêm sau.', async (system, input) => {
    calls.push(system);
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) {
      return { value: { ...analysis({ pickup: '123 Phố Vọng, Phường Đồng Tâm, Hà Nội' }), replyAction: 'SILENT', reply: null }, detail: {} };
    }
    assert.equal(system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
    return { value: { reply: 'GE2 reply must be suppressed', addressValidation: { pickup: false } }, detail: {} };
  });
  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
  assert.equal(result.reply, '');
  assert.equal(result.geminiFailureCode, undefined);
  assert.equal(session.draft.pickup, '123 Phố Vọng, Phường Đồng Tâm, Hà Nội');
  assert.equal(session.status, 'ACTIVE');
  assert.ok(session.draft.addressResolution?.pickup?.detailValidation);
  assert.ok(session.draft.addressResolution?.pickup?.detailValidation?.status === 'NEEDS_CLARIFICATION');
  clearExpressBasicSessionsForTests();
});

test('GE2 receives alternative address detail requirements and current draft despite an earlier ward request', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-address-detail-policy');
  const address = '29 Cửa Bắc, Hà Nội';
  session.draft.pickup = address;
  session.draft.destination = 'Nhà văn hóa thôn Tràng, Vĩnh Bảo, Hải Phòng';
  session.draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
  session.draft.deliveryTime = 'sáng mai';
  const priorWardRequest = 'Vui lòng bổ sung phường/xã cho địa chỉ lấy hàng.';
  session.history.push({ role: 'model', content: priorWardRequest });
  const gemini2Inputs: Array<{ currentDraft: Record<string, unknown>; history: Array<{ content: string }>; requirements: Record<string, string[]> }> = [];
  const call: ModelCall = async (system, input) => {
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: analysis(), detail: {} };
    assert.equal(system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
    gemini2Inputs.push(input as typeof gemini2Inputs[number]);
    return { value: { reply: '', addressValidation: { pickup: true, destination: true } }, detail: {} };
  };

  await processExpressBasic(session, 'Địa chỉ là 29 Cửa Bắc, Hà Nội.', call);
  assert.equal(gemini2Inputs.length, 1);
  assert.equal(gemini2Inputs[0].currentDraft.pickup, address);
  assert.ok(gemini2Inputs[0].history.some((message) => message.content === priorWardRequest));
  const detailRequirement = gemini2Inputs[0].requirements.pickup[0];
  assert.match(detailRequirement, /phường\/xã, đơn vị hành chính tương đương/u);
  assert.match(detailRequirement, /thôn, xóm, ngõ, số nhà kèm tên đường, tòa nhà hoặc địa điểm cụ thể/u);
  assert.match(detailRequirement, /Không bắt buộc có phường\/xã nếu đã đủ chi tiết/u);
  assert.match(detailRequirement, /Không tự bịa, không xác minh địa danh/u);
  assert.equal(session.draft.pickup, address);
  clearExpressBasicSessionsForTests();
});

test('GE2 prompt delegates address detail policy to requirements and resets prior clarification against current draft', () => {
  assert.match(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /currentDraft theo requirements/u);
  assert.match(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /Không hỏi lại thông tin đã được đáp ứng, kể cả khi history từng yêu cầu/u);
  assert.match(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /không bắt buộc thêm phường\/xã hoặc quận\/huyện/u);
  assert.match(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /Không tự bổ sung hoặc xác minh địa danh/u);
  assert.match(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /không xác định lại tỉnh\/thành phố/u);
  assert.doesNotMatch(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, /Địa chỉ tối thiểu đến phường\/xã/u);
});

test('information accumulates across turns and items need valid weight or full dimensions', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-multi-turn');
  const calls1: string[] = [];
  await processExpressBasic(session, 'Lấy ở Hà Nội.', model(analysis({ pickup: 'Số 1 Đại Cồ Việt, Hà Nội' }), undefined, calls1));
  const calls2: string[] = [];
  const result = await processExpressBasic(session, 'Giao Đà Nẵng, gửi hồ sơ vào sáng mai.', model(analysis({
    destination: '20 Bạch Đằng, Đà Nẵng', items: [{ ...newItem('Hồ sơ'), weight: null, weightUnit: null }], deliveryTime: 'sáng mai',
  }), '', calls2));

  assert.equal(session.draft.pickup, 'Số 1 Đại Cồ Việt, Hà Nội');
  assert.equal(session.draft.destination, '20 Bạch Đằng, Đà Nẵng');
  assert.equal(session.draft.items.length, 1);
  assert.equal(session.draft.items[0].weight, null);
  assert.equal(session.draft.items[0].dimensions, null);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.ok(result.validation?.rejected.some((issue) => issue.code === 'CARGO_DETAILS_REQUIRED'));
  assert.equal(calls1.length, 2); // Gemini 1 and GE2.
  assert.equal(calls2.length, 2); // Gemini 1 and GE2.

  session.draft.items[0].weight = 1.5;
  session.draft.items[0].weightUnit = 'kg';
  assert.equal(validateShippingCollectionDraft(session.draft).status, 'VALID');
  clearExpressBasicSessionsForTests();
});

test('collection validator requires the four core values but not pricing-only cargo measurements', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-validator');
  assert.equal(validateShippingCollectionDraft(session.draft).status, 'NEED_CLARIFICATION');
  session.draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  session.draft.deliveryTime = 'sáng mai';
  session.draft.items = [{ id: 'item-1', name: 'Quần áo', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null }];
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Đà Nẵng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
  assert.equal(validateShippingCollectionDraft(session.draft).status, 'VALID');
  clearExpressBasicSessionsForTests();
});

test('Express Basic item validation accepts generic names with either valid measurement and checks every item', () => {
  const items: import('../src/modules/forms/express/types').ExpressFormItem[] = [
    { id: 'clothes', name: 'Quần áo', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null },
    { id: 'goods', name: 'Hàng hóa', quantity: 1, weight: null, weightUnit: 'kg', dimensions: { length: 20, width: 10, height: 5 } },
  ];
  const draft = {
    pickup: '10.000000, 105.000000', destination: '21.000000, 105.000000', deliveryTime: 'sáng mai',
    items,
  };
  assert.equal(validateShippingCollectionDraft(draft as never).status, 'VALID');
  assert.equal(validateExpressBasicItems(draft.items).length, 0);

  draft.items[1].dimensions = null;
  const validation = validateShippingCollectionDraft(draft as never);
  assert.equal(validation.status, 'NEED_CLARIFICATION');
  assert.ok(validation.rejected.some((issue) => issue.field === 'items[goods].weight' && issue.message.includes('Hàng hóa')));

  draft.items[1].weight = 500;
  draft.items[1].weightUnit = 'g';
  assert.equal(validateShippingCollectionDraft(draft as never).status, 'VALID');
  assert.equal(validateExpressBasicItems(draft.items).length, 0);
});

test('Express Basic validation rejects blank or overlong names and missing measurements, then clears issues when fixed', () => {
  const draft: import('../src/modules/forms/express/types').ExpressFormInput = {
    pickup: '10.000000, 105.000000', destination: '21.000000, 105.000000', deliveryTime: 'sáng mai', notes: '',
    items: [{ id: 'missing-info', name: '   ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: null }],
  };
  const invalid = validateExpressBasicItems(draft.items);
  assert.ok(invalid.some((issue) => issue.field === 'items[missing-info].name' && issue.code === 'CARGO_NAME_REQUIRED'));
  assert.ok(invalid.some((issue) => issue.field === 'items[missing-info].weight' && issue.code === 'CARGO_DETAILS_REQUIRED'));

  draft.items[0].name = 'A'.repeat(201);
  const tooLong = validateExpressBasicItems(draft.items);
  assert.ok(tooLong.some((issue) => issue.code === 'VALUE_TOO_LONG'));
  draft.items[0].name = 'Đồ đạc';
  draft.items[0].dimensions = { length: 1, width: 1, height: 1 };
  assert.equal(validateExpressBasicItems(draft.items).length, 0);
});

test('active collection resolves a Google Maps pickup through Vietmap before creating the fixed summary', async () => {
  clearExpressBasicSessionsForTests();
  const originalKey = process.env.VIETMAP_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  let mapsCalls = 0;
  let vietmapCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.app.goo.gl') {
      mapsCalls++;
      assert.equal(init?.method, 'HEAD');
      return new Response(null, { status: 302, headers: {
        location: 'https://www.google.com/maps/place/Nh%C3%A0+v%C4%83n+ho%C3%A1+T%E1%BB%95+D%C3%A2n+Ph%E1%BB%91+T%E1%BB%B1+L%E1%BA%ADp/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343',
      } });
    }
    if (url.hostname === 'maps.vietmap.vn') {
      vietmapCalls++;
      return new Response(JSON.stringify([{
        display: '7PG8VJ25+MF Phường An Dương,Thành phố Hải Phòng',
        boundaries: [{ type: 0, name: 'Hải Phòng' }],
      }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected outbound request to ${url.hostname}`);
  }) as typeof fetch;

  try {
    const session = getOrCreateSession('collection-maps-vietmap');
    session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
    session.draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }];
    session.draft.deliveryTime = 'sáng mai';
    const shortLink = 'https://maps.app.goo.gl/9m54WZwgPjLnx3BR6';
    const calls: string[] = [];
    const result = await processExpressBasic(session, 'Đây là địa chỉ lấy hàng: ' + shortLink, model(analysis({ pickup: shortLink }), '', calls));

    assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM]);
    assert.equal(mapsCalls, 1);
    assert.equal(vietmapCalls, 1);
    const expectedPickup = `${shortLink} (Nhà văn hoá Tổ Dân Phố Tự Lập, Phường An Dương, Thành phố Hải Phòng)`;
    assert.equal(session.draft.pickup, expectedPickup);
    assert.equal(session.draft.addressResolution?.pickup?.city, 'Hải Phòng');
    assert.equal(session.draft.addressResolution?.pickup?.status, 'RESOLVED');
    assert.equal(session.draft.addressResolution?.pickup?.source, 'VIETMAP_REVERSE_GEOCODING');
    assert.ok(result.reply.includes(expectedPickup));
    assert.doesNotMatch(result.reply, /7PG8VJ25\+MF/u);
    assert.equal(result.deliveryTransition?.type, 'SUMMARY');
    assert.equal(result.validation?.status, 'VALID');
    assert.ok(result.aiTrace?.steps.some((step) => step.node === 'vietmap_reverse_geocoding' && step.reason === 'VIETMAP_ADDRESS_RESOLVED'));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
    clearExpressBasicSessionsForTests();
  }
});
