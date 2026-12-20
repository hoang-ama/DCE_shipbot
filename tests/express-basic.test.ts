import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ThinkingLevel, type ModelCall } from '../src/chatbot/services/gemini-client';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import type { ExpressBasicAnalysis, ExpressBasicSession } from '../src/chatbot/express-basic/types';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM, EXPRESS_BASIC_FINAL_SCHEMA, EXPRESS_BASIC_FINAL_SYSTEM, EXPRESS_BASIC_SCHEMA, EXPRESS_BASIC_SYSTEM, createExpressBasicGemini2CollectionSchema } from '../src/chatbot/express-basic/prompt';
import { validateCollectionFinalResponse, validateConversationAnalysis } from '../src/chatbot/express-basic/validator';
import { clearResolvedPendingUpdateIssues, createEmptyDraft, rememberPendingUpdateIssues, updateDraft } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import { getCurrentValidation, maybeGenerateQuote } from '../src/chatbot/express-basic/pricing/service';
import { ChainError } from '../src/chatbot/chains/trace';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { PROVINCE_EXTRACTION_SYSTEM } from '../src/chatbot/express-basic/info/province-extractor';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import { ADDRESS_DETAIL_VALIDATOR_SYSTEM, ADDRESS_COMBINED_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/info/address-validator';
import { resolveProvinceFromAddress } from '../src/shared/data/vnAdministrative';

const baseAnalysis = (overrides: Partial<ExpressBasicAnalysis> = {}): ExpressBasicAnalysis => ({
  fields: { pickup: null, destination: null, items: null, deliveryTime: null, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null },
  unresolvedFields: [], requestQuote: false, stopRequested: false,
  spamAssessment: { isSpam: false, reason: 'ordinary customer message' }, replyAction: 'CONTINUE', reply: null,
  ...overrides,
});
const modelCall = (first: unknown, final: unknown = { reply: 'Em đã xử lý thông tin vừa cập nhật.' }, calls?: Array<{ system: string; input: any; schema: unknown; level: unknown }>): ModelCall => {
  return async (system, input, schema, level) => {
    calls?.push({ system, input: input as any, schema, level });
    if (system === ADDRESS_DETAIL_VALIDATOR_SYSTEM) return { value: { detailSufficient: true, detailRequirement: '' }, detail: { metadata: {} } };
    if (system === ADDRESS_COMBINED_VALIDATOR_SYSTEM) return { value: { city: resolveProvinceFromAddress((input as { address: string }).address).city, detailSufficient: true, detailRequirement: '' }, detail: { metadata: {} } };
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) {
      const value = { valid: true, reply: 'Thời gian hợp lệ.' };
      return { value, detail: { rawOutput: JSON.stringify(value), metadata: { thoughtsTokenCount: 1, promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 8 } } };
    }
    const value = system === EXPRESS_BASIC_GEMINI_1_SYSTEM || system === EXPRESS_BASIC_GEMINI_3_SYSTEM
      ? first
      : system === EXPRESS_BASIC_GEMINI_2_5_SYSTEM
        ? { decision: 'UNCLEAR' }
        : system === EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM
          ? { ...(final as Record<string, unknown>), addressValidation: Object.fromEntries(Object.keys((input as { requirements?: object }).requirements || {}).map((field) => [field, true])) }
          : system === EXPRESS_BASIC_GEMINI_4_SYSTEM
            ? final
            : first;
    return { value, detail: { rawOutput: JSON.stringify(value), metadata: { thoughtsTokenCount: 2, promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 27 } } };
  };
};
const session = (id = 'unified-test'): ExpressBasicSession => getOrCreateSession(id);
const item = (name: string, weight: number, operationId = `add-${name.toLowerCase().replace(/\s+/gu, '-')}`) => ({
  operationId, operation: 'ADD' as const, id: null, name, quantity: 1, weight, weightUnit: 'kg' as const, dimensions: null,
});
const fullShipping = {
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  items: [{ name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg' as const, dimensions: null }], deliveryTime: 'Chiều mai khoảng 14h', notes: '',
};
const seedFullShipping = (current: ExpressBasicSession) => {
  const state = (field: 'pickup' | 'destination') => ({ rawAddress: fullShipping[field], normalizedAddress: fullShipping[field], city: resolveProvinceFromAddress(fullShipping[field]).city, status: 'RESOLVED' as const, source: 'TEST', detailValidation: { status: 'VALID' as const, requirement: '', address: fullShipping[field] } });
  return updateDraft(current, fullShipping, 'FORM', { pickup: state('pickup'), destination: state('destination') });
};

test('partial response validation keeps valid fields and ignores malformed local fields', () => {
  const output = baseAnalysis();
  assert.deepEqual(validateConversationAnalysis(output), output);
  const partial = validateConversationAnalysis({
    ...output,
    unsupported: 'ignored',
    fields: { ...output.fields, pickup: '293 phố Vọng, Hà Nội', senderPhone: 123 },
    requestQuote: 'yes',
    stopRequested: 'yes',
  });
  assert.equal(partial.fields.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(partial.fields.senderPhone, null);
  assert.equal(partial.requestQuote, false);
  assert.equal(partial.stopRequested, false);
  assert.ok(partial.ignoredFields?.some((field) => field.field === 'fields.senderPhone'));
  assert.ok(partial.ignoredFields?.some((field) => field.field === 'unsupported'));
  assert.throws(() => validateConversationAnalysis('not-json-object'), /RESULT_NOT_OBJECT/u);
});

test('reply action validation is backward-compatible and fails safely to CONTINUE', () => {
  const legacyOutput = { ...baseAnalysis() } as Record<string, unknown>;
  delete legacyOutput.replyAction;
  delete legacyOutput.reply;
  const legacy = validateConversationAnalysis(legacyOutput);
  assert.equal(legacy.replyAction, 'CONTINUE');
  assert.equal(legacy.reply, null);

  const invalid = validateConversationAnalysis({ ...baseAnalysis(), replyAction: 'ASK_AGAIN', reply: 'Invalid action text' });
  assert.equal(invalid.replyAction, 'CONTINUE');
  assert.equal(invalid.reply, null);
  assert.ok(invalid.ignoredFields?.some((field) => field.field === 'replyAction' && field.code === 'INVALID_REPLY_ACTION'));

  const invalidAcknowledgement = validateConversationAnalysis({ ...baseAnalysis(), replyAction: 'ACKNOWLEDGE', reply: '  ' });
  assert.equal(invalidAcknowledgement.replyAction, 'CONTINUE');
  assert.equal(invalidAcknowledgement.reply, null);
  assert.ok(invalidAcknowledgement.ignoredFields?.some((field) => field.field === 'reply' && field.code === 'INVALID_REPLY'));

  const acknowledgement = validateConversationAnalysis({ ...baseAnalysis(), replyAction: 'ACKNOWLEDGE', reply: '  Dạ, em ghi nhận.  ' });
  assert.equal(acknowledgement.replyAction, 'ACKNOWLEDGE');
  assert.equal(acknowledgement.reply, 'Dạ, em ghi nhận.');
  const silent = validateConversationAnalysis({ ...baseAnalysis(), replyAction: 'SILENT', reply: null });
  assert.equal(silent.replyAction, 'SILENT');
  assert.equal(silent.reply, null);
});

test('partial cargo validation retains usable item fields and valid dimensions', () => {
  const result = validateConversationAnalysis(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    items: [
      { operationId: 'valid-add', operation: 'ADD', id: null, name: 'Quần áo', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: { length: 20, width: null, height: -5 } },
      { operationId: 'invalid-operation', operation: 'UPSERT', id: null, name: 'Sách', quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null },
      { operationId: 'bad-id-relation', operation: 'ADD', id: 'existing-id', name: 'Giấy', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null },
      { operationId: 'valid-update', operation: 'UPDATE', id: 'existing-id', name: null, quantity: null, weight: null, weightUnit: null, dimensions: null },
    ] as any,
  } }));
  assert.equal(result.fields.items?.length, 2);
  assert.deepEqual(result.fields.items?.[0].dimensions, { length: 20, width: null, height: null });
  assert.equal(result.fields.items?.[0].weight, 5);
  assert.equal(result.fields.items?.[1].operation, 'UPDATE');
  assert.ok(result.ignoredFields?.some((field) => field.field === 'items[1].operation'));
  assert.ok(result.ignoredFields?.some((field) => field.field === 'items[bad-id-relation].id'));
  assert.ok(result.ignoredFields?.some((field) => field.field === 'items[valid-add].dimensions.height'));
});

test('invalid quantity is ignored locally and an empty dimensions object is not a patch', () => {
  const result = validateConversationAnalysis(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    items: [{ operationId: 'partial', operation: 'ADD', id: null, name: 'bưu phẩm', quantity: -2, weight: 10, weightUnit: 'kg', dimensions: { length: null, width: null, height: null } }],
  } }));
  assert.equal(result.fields.items?.[0].quantity, null);
  assert.equal(result.fields.items?.[0].weight, 10);
  assert.equal(result.fields.items?.[0].dimensions, null);
  assert.ok(result.ignoredFields?.some((field) => field.field === 'items[partial].quantity' && field.code === 'INVALID_QUANTITY'));
});

test('Express Basic accepts generic cargo names but requires a name for every item', () => {
  clearExpressBasicSessionsForTests();
  const current = session('cargo-name-optional');
  seedFullShipping(current);
  const result = updateDraft(current, { items: [
    { operationId: 'add-generic', operation: 'ADD', id: null, name: 'bưu phẩm', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null },
    { operationId: 'add-no-name', operation: 'ADD', id: null, name: null, quantity: 1, weight: 2, weightUnit: 'kg', dimensions: null },
  ] }, 'CHAT');
  assert.equal(result.validation.status, 'NEED_CLARIFICATION');
  assert.equal(getCurrentValidation(current).status, 'NEED_CLARIFICATION');
  assert.deepEqual(current.draft.items.slice(1).map((entry) => entry.name), ['bưu phẩm', '']);
  clearExpressBasicSessionsForTests();
});

test('CHAT can remove the final cargo group and the empty draft cannot be quoted', () => {
  clearExpressBasicSessionsForTests();
  const current = session('remove-final-cargo');
  seedFullShipping(current);
  const itemId = current.draft.items[0].id;
  const versionBefore = current.draftVersion;
  const removed = updateDraft(current, { items: [
    { operationId: 'remove-last', operation: 'REMOVE', id: itemId, name: null, quantity: null, weight: null, weightUnit: null, dimensions: null },
  ] }, 'CHAT');
  assert.equal(removed.rejectedFields.some((issue) => issue.code === 'LAST_ITEM_REQUIRED'), false);
  assert.equal(current.draft.items.length, 0);
  assert.ok(current.draftVersion > versionBefore);
  assert.equal(getCurrentValidation(current).status, 'NEED_CLARIFICATION');
  assert.equal(maybeGenerateQuote(current, { source: 'CHAT' }).quote, null);
  clearExpressBasicSessionsForTests();
});

test('an all-null dimensions update does not change draft version', () => {
  clearExpressBasicSessionsForTests();
  const current = session('null-dimensions-noop');
  seedFullShipping(current);
  const itemId = current.draft.items[0].id;
  const versionBefore = current.draftVersion;
  const result = updateDraft(current, { items: [
    { operationId: 'no-dimensions', operation: 'UPDATE', id: itemId, name: null, quantity: null, weight: null, weightUnit: null, dimensions: { length: null, width: null, height: null } },
  ] }, 'CHAT');
  assert.deepEqual(result.changedFields, []);
  assert.equal(current.draftVersion, versionBefore);
  clearExpressBasicSessionsForTests();
});

test('partial draft updates preserve valid siblings and do not let optional dimensions block a weight quote', () => {
  clearExpressBasicSessionsForTests();
  const current = session('partial-draft-acceptance');
  seedFullShipping(current);
  const itemId = current.draft.items[0].id;
  const parsed = validateConversationAnalysis(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    pickup: 42 as any,
    deliveryTime: 'Sáng mai khoảng 9h',
    notes: 17 as any,
    items: [{ operationId: 'dimension-update', operation: 'UPDATE', id: itemId, name: null, quantity: null, weight: null, weightUnit: null, dimensions: { length: 20, width: null, height: -5 } }],
  } }));
  const result = updateDraft(current, { deliveryTime: parsed.fields.deliveryTime, items: parsed.fields.items }, 'CHAT');
  clearResolvedPendingUpdateIssues(current, result.acceptedFields);
  rememberPendingUpdateIssues(current, result.rejectedFields, current.draft);
  assert.equal(current.draft.items[0].weight, 5);
  assert.deepEqual(current.draft.items[0].dimensions, { length: 20, width: null, height: null });
  assert.equal(current.draft.deliveryTime, 'Sáng mai khoảng 9h');
  assert.equal(getCurrentValidation(current).status, 'VALID');
  assert.equal(maybeGenerateQuote(current, { source: 'CHAT' }).quote?.status, 'SUCCESS');
  clearExpressBasicSessionsForTests();
});

test('optional rejected fields do not persist as pricing blockers, while a corrected required field clears its pending issue', () => {
  clearExpressBasicSessionsForTests();
  const current = session('partial-pending-errors');
  seedFullShipping(current);
  const notesAttempt = updateDraft(current, { notes: 123 as any }, 'CHAT');
  rememberPendingUpdateIssues(current, notesAttempt.rejectedFields, current.draft);
  assert.equal(getCurrentValidation(current).status, 'VALID');

  rememberPendingUpdateIssues(current, [{ field: 'pickup', code: 'INVALID_REQUESTED_UPDATE', message: 'Clarify pickup.' }], current.draft);
  assert.equal(getCurrentValidation(current).status, 'NEED_CLARIFICATION');
  const accepted = updateDraft(current, { pickup: fullShipping.pickup }, 'CHAT');
  clearResolvedPendingUpdateIssues(current, accepted.acceptedFields);
  assert.equal(getCurrentValidation(current).status, 'VALID');
  clearExpressBasicSessionsForTests();
});

test('malformed optional weight update does not block the four-field collection summary', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('partial-invalid-weight-update');
  seedFullShipping(current);
  const itemId = current.draft.items[0].id;
  const result = await processExpressBasic(current, 'Đổi cân nặng thành số liệu mới', modelCall(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    items: [{ operationId: 'weight-change', operation: 'UPDATE', id: itemId, name: null, quantity: null, weight: -5, weightUnit: 'kg', dimensions: null }],
  } }), { reply: 'Anh/chị vui lòng xác nhận lại cân nặng giúp em ạ.' }));
  assert.equal(current.draft.items[0].weight, 5);
  assert.equal(result.validation?.status, 'VALID');
  assert.equal(current.quoteHistory.length, 0);
  assert.equal(result.geminiFailureCode, undefined);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.equal(result.stage, 'SUMMARY_PENDING');
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'shipping_collection_validation' && step.reason === 'FOUR_REQUIRED_FIELDS_ACCEPTED'));
  clearExpressBasicSessionsForTests();
});
test('a greeting uses the reply authored by Gemini 1 without calling Gemini 2', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-greeting');
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const result = await processExpressBasic(current, 'Chào bạn', modelCall(baseAnalysis({ replyAction: 'ACKNOWLEDGE', reply: 'Chào anh/chị, em hỗ trợ gì ạ?' }), { reply: 'Không nên được gọi.' }, calls));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].system, EXPRESS_BASIC_GEMINI_1_SYSTEM);
  assert.deepEqual(calls[0].schema, EXPRESS_BASIC_SCHEMA);
  assert.equal(calls[0].level, ThinkingLevel.MINIMAL);
  assert.equal(result.reply, 'Chào anh/chị, em hỗ trợ gì ạ?');
  assert.equal(result.intent, null);
  assert.equal(result.aiTrace?.architecture, 'EXPRESS_BASIC');
  assert.equal(result.aiTrace?.thinkingLevel, ThinkingLevel.MINIMAL);
  assert.equal(result.aiTrace?.totalTokenCount, 27);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'gemini_1_shipping_extraction'));
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'ge1_reply_action' && step.reason === 'ACKNOWLEDGE'));
  clearExpressBasicSessionsForTests();
});

test('Express Basic prompts separate shipping extraction from customer-facing replies', () => {
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('Không trích xuất tên hoặc số điện thoại người gửi/người nhận.'));
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('Một tin nhắn có thể có nhiều thao tác độc lập.'));
  assert.ok(EXPRESS_BASIC_GEMINI_2_SYSTEM.includes('Backend quyết định dữ liệu nào hợp lệ'));
  assert.ok(!EXPRESS_BASIC_GEMINI_2_SYSTEM.includes('addressValidation'));
  assert.ok(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM.includes('addressValidation'));
  assert.ok(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM.includes('Boolean chỉ phản ánh độ chi tiết'));
  assert.ok(!EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM.includes('detailSufficient'));
  assert.ok(!EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM.includes('Chỉ trả JSON {\"reply\":\"...\"}'));
  assert.ok(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM.includes('không báo giá'));
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('Điều khiển phản hồi'));
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('vừa cung cấp dữ liệu mới vừa nói sẽ báo sau'));
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('CONTINUE/SILENT phải có reply=null'));
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('ACKNOWLEDGE phải có reply là chuỗi phản hồi ngắn'));
  assert.deepEqual((EXPRESS_BASIC_SCHEMA as any).required.slice(-2), ['replyAction', 'reply']);
  assert.deepEqual((EXPRESS_BASIC_SCHEMA as any).properties.replyAction.enum, ['CONTINUE', 'SILENT', 'ACKNOWLEDGE']);
  assert.ok(EXPRESS_BASIC_GEMINI_2_5_SYSTEM.includes('EDIT_REQUESTED'));
  assert.ok(EXPRESS_BASIC_GEMINI_3_SYSTEM.includes('shippingUpdateRequested'));
  assert.ok(EXPRESS_BASIC_GEMINI_4_SYSTEM.includes('allowContactCollection'));
  assert.ok(EXPRESS_BASIC_SYSTEM === EXPRESS_BASIC_GEMINI_1_SYSTEM);
  assert.ok(EXPRESS_BASIC_FINAL_SYSTEM === EXPRESS_BASIC_GEMINI_2_SYSTEM);
});

test('GE2 collection schema and validator enforce requested boolean-only address results', () => {
  const emptySchema = createExpressBasicGemini2CollectionSchema([]) as any;
  assert.deepEqual(emptySchema.properties.addressValidation.required, []);
  assert.deepEqual(emptySchema.properties.addressValidation.properties, {});
  assert.deepEqual(validateCollectionFinalResponse({ reply: 'Xin chào', addressValidation: {} }, []), { reply: 'Xin chào', addressValidation: {} });

  for (const field of ['pickup', 'destination'] as const) {
    const schema = createExpressBasicGemini2CollectionSchema([field]) as any;
    assert.deepEqual(schema.properties.addressValidation.required, [field]);
    assert.deepEqual(Object.keys(schema.properties.addressValidation.properties), [field]);
    assert.deepEqual(validateCollectionFinalResponse({ reply: 'Bổ sung địa chỉ ạ.', addressValidation: { [field]: true } }, [field]).addressValidation, { [field]: true });
    assert.deepEqual(validateCollectionFinalResponse({ reply: 'Bổ sung địa chỉ ạ.', addressValidation: { [field]: false } }, [field]).addressValidation, { [field]: false });
    for (const invalid of [undefined, null, 'true', 1, 0]) {
      assert.throws(() => validateCollectionFinalResponse({ reply: 'Bổ sung địa chỉ ạ.', addressValidation: { [field]: invalid } }, [field]), new RegExp(`EXPRESS_BASIC_INVALID_ADDRESS_VALIDATION:${field}`));
    }
  }

  const bothSchema = createExpressBasicGemini2CollectionSchema(['pickup', 'destination']) as any;
  assert.deepEqual(bothSchema.properties.addressValidation.required, ['pickup', 'destination']);
  for (const [pickup, destination] of [[true, true], [true, false], [false, true], [false, false]]) {
    assert.deepEqual(validateCollectionFinalResponse({ reply: '', addressValidation: { pickup, destination } }, ['pickup', 'destination']).addressValidation, { pickup, destination });
  }
  assert.throws(() => validateCollectionFinalResponse({ reply: '', addressValidation: { pickup: true } }, ['pickup', 'destination']), /EXPRESS_BASIC_INVALID_ADDRESS_VALIDATION:destination/u);
  assert.throws(() => validateCollectionFinalResponse({ reply: '', addressValidation: { pickup: true } }, []), /EXPRESS_BASIC_INVALID_ADDRESS_VALIDATION:UNREQUESTED_FIELD/u);
});

test('first-turn system prompt documents the extraction contract and validator accepts normalized weight examples', () => {
  for (const phrase of [
    'tối đa 2000 ký tự',
    'tối đa 20 thao tác hoặc null',
    'operationId: Định danh riêng của từng thao tác, string không rỗng, tối đa 100 ký tự.',
    'quantity: Số kiện cùng đặc điểm, số nguyên dương hoặc null.',
    'weight: Cân nặng mỗi kiện, số dương hoặc null.',
    'Chuẩn hóa cách gọi tương đương: cân, ký thành kg; gam thành g.',
    'tối đa 30 phần tử, mỗi phần tử tối đa 200 ký tự',
    'tối đa 300 ký tự',
    'tối đa 2000 ký tự.',
  ]) assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes(phrase), `Prompt thiếu: ${phrase}`);

  const normalizedWeights = [
    { text: '10 cân hoa quả', weight: 10, weightUnit: 'kg' as const },
    { text: '5 ký quần áo', weight: 5, weightUnit: 'kg' as const },
    { text: '500 gam giấy', weight: 500, weightUnit: 'g' as const },
    { text: '2 lạng hàng', weight: 2, weightUnit: 'lạng' as const },
    { text: '3 yến gạo', weight: 3, weightUnit: 'yến' as const },
    { text: '2 tạ hàng', weight: 2, weightUnit: 'tạ' as const },
    { text: '1,5 tấn hàng', weight: 1.5, weightUnit: 'tấn' as const },
  ];
  for (const [index, example] of normalizedWeights.entries()) {
    const output = baseAnalysis({ fields: {
      ...baseAnalysis().fields,
      items: [{ operationId: `weight-${index}`, operation: 'ADD', id: null, name: example.text, quantity: 1, weight: example.weight, weightUnit: example.weightUnit, dimensions: null }],
    } });
    const validated = validateConversationAnalysis(output);
    assert.equal(validated.fields.items?.[0].weight, example.weight, example.text);
    assert.equal(validated.fields.items?.[0].weightUnit, example.weightUnit, example.text);
  }

  const packageItem = validateConversationAnalysis(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    items: [{ operationId: 'three-boxes', operation: 'ADD', id: null, name: 'Quần áo', quantity: 3, weight: 5, weightUnit: 'kg', dimensions: null }],
  } }));
  assert.equal(packageItem.fields.items?.[0].quantity, 3);
  assert.equal(packageItem.fields.items?.[0].weight, 5);

  const dimensions = validateConversationAnalysis(baseAnalysis({ fields: {
    ...baseAnalysis().fields,
    items: [{ operationId: 'dimensions', operation: 'ADD', id: null, name: 'Thùng hàng', quantity: 1, weight: null, weightUnit: null, dimensions: { length: 20, width: 30, height: 40 } }],
  } }));
  assert.deepEqual(dimensions.fields.items?.[0].dimensions, { length: 20, width: 30, height: 40 });

  const addressOnly = validateConversationAnalysis(baseAnalysis({ fields: { ...baseAnalysis().fields, pickup: '293 phố Vọng, Hà Nội' } }));
  assert.equal(addressOnly.fields.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(addressOnly.fields.destination, null);
  assert.equal(addressOnly.fields.items, null);
  assert.equal(addressOnly.fields.deliveryTime, null);
  assert.ok(EXPRESS_BASIC_GEMINI_1_SYSTEM.includes('Không tạo hàng trùng khi khách chỉ nhắc lại thông tin cũ.'));
});

test('complete shipping from a combined question returns a fixed summary without quote or confirmation', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-mixed');
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const extraction = baseAnalysis({ fields: { ...baseAnalysis().fields, ...fullShipping, items: [item('Hoa quả', 5)] }, requestQuote: true, reply: 'Khách hỏi thêm về giá.' });
  const result = await processExpressBasic(current, 'Gửi 5kg hoa quả từ Hà Nội đi Hải Phòng, chiều mai. Có tính giá được không?', modelCall(extraction, { reply: 'Dạ, em đã ghi nhận tuyến và đang có phương án giá dự kiến. Anh/chị cho em xin tên và số điện thoại người gửi, người nhận nhé.' }, calls));
  assert.ok(calls.some((call) => call.system === EXPRESS_BASIC_GEMINI_1_SYSTEM));
  assert.equal(calls.some((call) => call.system === EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM), true);
  assert.equal(calls.some((call) => call.system === EXPRESS_BASIC_GEMINI_4_SYSTEM), false);
  assert.equal(result.draft.pickup, fullShipping.pickup);
  assert.equal(result.draft.destination, fullShipping.destination);
  assert.equal(result.draft.items[0].weight, 5);
  assert.equal(result.quoteVersion, undefined);
  assert.equal(result.quote, undefined);
  assert.equal(current.quoteHistory.length, 0);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.match(result.reply, /Địa chỉ lấy hàng/u);
  assert.doesNotMatch(result.reply, /1\. Xác nhận|đồng ý với giá/u);
  assert.equal(result.stage, 'SUMMARY_PENDING');
  clearExpressBasicSessionsForTests();
});

test('GE2 checks both changed text addresses together and only failing detail blocks completeness', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('both-address-ge2-validation');
  updateDraft(current, { items: [item('Hồ sơ', 1)], deliveryTime: 'Chiều mai' }, 'FORM');
  const addresses = {
    pickup: '293 phố Vọng, Hà Nội',
    destination: '123 đường Lạch Tray, Hải Phòng',
  };
  let finalInput: any;
  const result = await processExpressBasic(current, 'Lấy tại Hà Nội, giao ở Hải Phòng', async (system, input) => {
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: baseAnalysis({ fields: { ...baseAnalysis().fields, ...addresses } }), detail: {} };
    assert.equal(system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
    finalInput = input;
    return { value: { reply: 'Anh/chị bổ sung địa chỉ giao cụ thể hơn giúp em ạ.', addressValidation: {
      pickup: true,
      destination: false,
    } }, detail: {} };
  });
  assert.deepEqual(Object.keys(finalInput.requirements).sort(), ['destination', 'pickup']);
  const pickupDetailRequirement = finalInput.requirements.pickup[0] as string;
  assert.match(pickupDetailRequirement, /đáp ứng ít nhất một trong các điều kiện sau/u);
  assert.match(pickupDetailRequirement, /có phường\/xã/u);
  assert.match(pickupDetailRequirement, /số nhà kèm tên đường, phố/u);
  assert.match(pickupDetailRequirement, /ngõ, ngách, hẻm, thôn, xóm, bản, ấp hoặc tổ dân phố có định danh/u);
  assert.match(pickupDetailRequirement, /tên tòa nhà, chung cư, khu đô thị, nhà máy, kho hàng, trường học, bệnh viện/u);
  assert.match(pickupDetailRequirement, /Không bắt buộc có phường\/xã nếu đã đủ chi tiết/u);
  assert.match(pickupDetailRequirement, /tỉnh\/thành phố, quận\/huyện, tên đường hoặc khu vực chung chung/u);
  assert.match(pickupDetailRequirement, /không sử dụng độ chi tiết của địa chỉ cũ đã bị thay thế/u);
  assert.deepEqual(finalInput.rejectedFields.filter((issue: any) => ['pickup', 'destination'].includes(issue.field)), []);
  assert.equal(result.draft.addressResolution?.pickup?.detailValidation?.status, 'VALID');
  assert.equal(result.draft.addressResolution?.destination?.detailValidation?.status, 'NEEDS_CLARIFICATION');
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.equal(result.deliveryTransition, undefined);
  clearExpressBasicSessionsForTests();
});

test('GE2 detail success does not clear a backend missing-city issue', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('ge2-city-still-missing');
  updateDraft(current, { items: [item('Hồ sơ', 1)], deliveryTime: 'Chiều mai' }, 'FORM');
  let requirements: any;
  const result = await processExpressBasic(current, 'Địa chỉ lấy hàng: 246 Minh Khai', async (system, input) => {
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: baseAnalysis({ fields: { ...baseAnalysis().fields, pickup: '246 Minh Khai' } }), detail: {} };
    if (system === PROVINCE_EXTRACTION_SYSTEM) return { value: { city: null }, detail: {} };
    assert.equal(system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
    requirements = (input as any).requirements;
    return { value: { reply: 'Anh/chị vui lòng bổ sung tỉnh/thành phố ạ.', addressValidation: { pickup: true } }, detail: {} };
  });
  assert.equal(requirements.pickup.length, 2);
  const pickupDetailRequirement = requirements.pickup[0] as string;
  assert.match(pickupDetailRequirement, /đáp ứng ít nhất một trong các điều kiện sau/u);
  assert.match(pickupDetailRequirement, /số nhà kèm tên đường, phố/u);
  assert.match(pickupDetailRequirement, /không xác định tỉnh\/thành phố/u);
  assert.equal(requirements.pickup[1], 'Chưa xác định được tỉnh/thành phố.');
  assert.equal(result.draft.addressResolution?.pickup?.detailValidation?.status, 'VALID');
  assert.equal(result.draft.addressResolution?.pickup?.city, null);
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.ok(result.validation?.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
  clearExpressBasicSessionsForTests();
});

test('malformed GE2 address validation leaves text address incomplete', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('invalid-ge2-address-result');
  updateDraft(current, { items: [item('Hồ sơ', 1)], deliveryTime: 'Chiều mai' }, 'FORM');
  const result = await processExpressBasic(current, 'Gửi từ Hà Nội', async (system) => {
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: baseAnalysis({ fields: { ...baseAnalysis().fields, pickup: '293 phố Vọng, Hà Nội' } }), detail: {} };
    return { value: { reply: 'Địa chỉ đã ghi nhận.' }, detail: { rawOutput: '{\"reply\":\"Địa chỉ đã ghi nhận.\"}' } };
  });
  assert.equal(result.geminiFailureCode, 'GEMINI_ERROR');
  assert.notEqual(result.validation?.status, 'VALID');
  assert.equal(result.draft.addressResolution?.pickup?.detailValidation, undefined);
  const validationTrace = result.aiTrace?.steps.find((step) => step.node === 'gemini_2_clarification');
  assert.equal(validationTrace?.status, 'error');
  assert.equal(validationTrace?.reason, 'GEMINI_2_ADDRESS_VALIDATION_FAILED');
  assert.equal((validationTrace?.detail as any)?.rawOutput, '{\"reply\":\"Địa chỉ đã ghi nhận.\"}');
  assert.match(String((validationTrace?.detail as any)?.validationError), /EXPRESS_BASIC_INVALID_COLLECTION_FINAL_RESPONSE/u);
  clearExpressBasicSessionsForTests();
});

test('a partial shipping update gets one final response listing backend missing fields', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-partial');
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const first = baseAnalysis({ fields: { ...baseAnalysis().fields, items: [item('Giấy', 2)] } });
  const result = await processExpressBasic(current, 'Gửi 2 kg giấy', modelCall(first, { reply: 'Em đã ghi nhận 2 kg giấy. Em cần thêm điểm lấy, điểm giao và thời gian giao nhận ạ.' }, calls));
  assert.equal(calls.length, 2);
  assert.equal(result.draft.items[0].name, 'Giấy');
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.ok((calls[1].input as any).missingFields.includes('pickup'));
  assert.ok((calls[1].input as any).missingFields.includes('destination'));
  assert.equal(result.quoteVersion, undefined);
  clearExpressBasicSessionsForTests();
});

test('Gemini 1 ignores contact fields because contact collection belongs to route B', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-contact');
  const seeded = seedFullShipping(current);
  assert.equal(seeded.validation.status, 'VALID');
  const beforeVersion = current.draftVersion;
  const fields = { ...baseAnalysis().fields, senderName: 'Nguyễn Văn An', senderPhone: '0912 345 678' };
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const result = await processExpressBasic(current, 'Người gửi Nguyễn Văn An, số 0912345678', modelCall(baseAnalysis({ fields }), { reply: 'Em đã lưu tên và số điện thoại người gửi, còn thiếu thông tin người nhận ạ.' }, calls));
  assert.equal(result.draft.senderName, null);
  assert.equal(result.draft.senderPhone, null);
  const traceText = JSON.stringify(result.aiTrace);
  assert.equal(calls.length, 1, 'contact collection does not invoke a contact or reply model');
  assert.equal(traceText.includes('0912345678'), false);
  assert.equal(current.draftVersion, beforeVersion);
  assert.equal(current.quoteHistory.length, 0);
  assert.equal(result.quoteVersion, undefined);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'gemini_1_shipping_extraction'));
  assert.ok(!result.aiTrace?.steps.some((step) => step.node === 'gemini_3_contact_extraction'));
  clearExpressBasicSessionsForTests();
});

test('Gemini 1 cannot update contact fields or overwrite shipping data', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-contact-reject');
  const seeded = seedFullShipping(current);
  assert.equal(seeded.validation.status, 'VALID');
  current.draft.senderName = 'Nguyễn Văn An';
  const fields = { ...baseAnalysis().fields, pickup: null, senderPhone: '123' };
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const result = await processExpressBasic(current, 'Số điện thoại là 123', modelCall(baseAnalysis({ fields }), { reply: 'Số điện thoại chưa hợp lệ, anh/chị vui lòng kiểm tra lại ạ.' }, calls));
  assert.equal(current.draft.pickup, fullShipping.pickup);
  assert.equal(current.draft.senderName, 'Nguyễn Văn An');
  assert.equal(current.draft.senderPhone, null);
  assert.ok(calls.some((call) => call.system === EXPRESS_BASIC_GEMINI_1_SYSTEM));
  assert.equal(calls.some((call) => call.system === EXPRESS_BASIC_GEMINI_3_SYSTEM), false);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'gemini_1_shipping_extraction'));
  clearExpressBasicSessionsForTests();
});

test('Gemini 2 clarification receives missing shipping data without quote history', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-quote-history');
  const seeded = seedFullShipping(current);
  assert.equal(seeded.validation.status, 'VALID');
  current.draft.senderPhone = '0912345678';
  for (let i = 0; i < 7; i++) maybeGenerateQuote(current, { source: 'CHAT', forceRefresh: true });
  current.draft.deliveryTime = '';
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  await processExpressBasic(current, 'Anh cho tôi xem lại giá gần nhất', modelCall(baseAnalysis({ requestQuote: true }), { reply: 'Đây là báo giá gần nhất ạ.' }, calls));
  const finalInput = calls.find((call) => call.system === EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM)!.input as any;
  assert.equal(finalInput.quoteHistory, undefined);
  assert.equal(finalInput.currentQuote, undefined);
  assert.ok(finalInput.missingFields.includes('deliveryTime'));
  clearExpressBasicSessionsForTests();
});

test('stop request does not mark the session completed before a summary is delivered', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-stop');
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  const result = await processExpressBasic(current, 'Tôi không gửi nữa', modelCall(baseAnalysis({ stopRequested: true, reply: '' }), { reply: 'Dạ em đã dừng yêu cầu gửi hàng ạ.' }, calls));
  assert.equal(current.status, 'ACTIVE');
  assert.equal(result.closed, false);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(calls.length, 1);
  assert.equal(result.reply, 'Cảm ơn anh/chị đã liên hệ Đi Chung ạ.');
  clearExpressBasicSessionsForTests();
});

test('Human Handover superseding the first call suppresses the result and prevents session mutation', async () => {
  clearExpressBasicSessionsForTests();
  const committed = session('unified-generation-guard');
  const working = structuredClone(committed);
  let continueGeneration = true;
  let release!: (value: { value: ExpressBasicAnalysis; detail: {} }) => void;
  const pending = new Promise<{ value: ExpressBasicAnalysis; detail: {} }>((resolve) => { release = resolve; });
  const turn = processExpressBasic(working, 'Tôi muốn gửi 5kg giấy', async () => pending, { channel: 'ZALO', shouldContinue: () => continueGeneration });
  await new Promise((resolve) => setImmediate(resolve));
  continueGeneration = false;
  release({ value: baseAnalysis({ fields: { ...baseAnalysis().fields, items: [item('Giấy', 5)] } }), detail: {} });
  const result = await turn;
  assert.equal(result.suppressed, true);
  assert.equal(committed.draftVersion, 0);
  assert.equal(committed.history.length, 0);
  clearExpressBasicSessionsForTests();
});

test('Gemini failure on call one returns a failure signal without creating an assistant reply', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('gemini-failure-first-call');
  const result = await processExpressBasic(current, 'Chào bạn', async () => {
    throw new ChainError('GEMINI_TIMEOUT', { timeoutMs: 30_000 });
  });
  assert.equal(result.geminiFailureCode, 'GEMINI_TIMEOUT');
  assert.equal(result.reply, '');
  assert.equal(result.aiTrace?.reason, 'GEMINI_TIMEOUT');
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'gemini_failure' && step.reason === 'GEMINI_TIMEOUT'));
  assert.equal(current.history.length, 0);
  clearExpressBasicSessionsForTests();
});

test('Gemini 2 failure preserves Rule Base accepted shipping changes', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('gemini-failure-second-call');
  const seeded = seedFullShipping(current);
  assert.equal(seeded.validation.status, 'VALID');
  current.draft.deliveryTime = '';
  const originalVersion = current.draftVersion;
  let calls = 0;
  const result = await processExpressBasic(current, 'Thêm 10kg quần áo', async (system) => {
    calls++;
    if (system === EXPRESS_BASIC_GEMINI_1_SYSTEM) return { value: baseAnalysis({ fields: { ...baseAnalysis().fields, items: [item('Quần áo', 10)] } }), detail: {} };
    throw new ChainError('GEMINI_QUOTA_EXCEEDED', { status: 429 });
  });
  assert.ok(calls >= 2);
  assert.equal(result.geminiFailureCode, 'GEMINI_QUOTA_EXCEEDED');
  assert.deepEqual(result.draft.items.map((entry) => [entry.name, entry.weight]), [['Hoa quả', 5], ['Quần áo', 10]]);
  assert.equal(result.draftVersion, originalVersion + 1);
  assert.equal(current.quoteHistory.length, 0);
  assert.equal(current.history.length, 0);
  clearExpressBasicSessionsForTests();
});

test('a rejected Rule Base field does not activate the Gemini failure pause', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('gemini-failure-not-rule-reject');
  const seeded = seedFullShipping(current);
  assert.equal(seeded.validation.status, 'VALID');
  const invalidUpdate = { ...item('Bánh', 2), operation: 'UPDATE' as const, id: 'missing-item' };
  const result = await processExpressBasic(current, 'Cập nhật mặt hàng', modelCall(
    baseAnalysis({ fields: { ...baseAnalysis().fields, items: [invalidUpdate] } }),
    { reply: 'Em chưa xác định được mặt hàng cần cập nhật, anh/chị vui lòng nói rõ hơn ạ.' },
  ));
  assert.equal(result.geminiFailureCode, undefined);
  assert.equal(result.reply, 'Em chưa xác định được mặt hàng cần cập nhật, anh/chị vui lòng nói rõ hơn ạ.');
  assert.equal(current.draft.items.length, 1);
  clearExpressBasicSessionsForTests();
});

test('Express Basic address handling preserves text when address validation times out', async () => {
  let calls = 0;
  const address = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', '123 Đường ABC', 'CHAT', async () => {
    calls++;
    throw new ChainError('GEMINI_TIMEOUT', { timeoutMs: 30_000 });
  });
  assert.equal(address.valueToSave, '123 Đường ABC');
  assert.equal(address.geminiCalls, 1);
  assert.equal(calls, 1);
  assert.equal(address.state.status, 'UNRESOLVED');
  assert.ok(address.traceSteps.some((step) => step.reason === 'ADDRESS_COLLECTED_PROVINCE_REQUIRED'));
  assert.ok(address.traceSteps.some((step) => step.node === 'address_gemini_validation' && step.reason === 'ADDRESS_VALIDATION_TECHNICAL_ERROR'));
});

test('quote context and prompt trace expose the two-call architecture and token totals', async () => {
  clearExpressBasicSessionsForTests();
  const current = session('unified-trace');
  const calls: Array<{ system: string; input: any; schema: unknown; level: unknown }> = [];
  await processExpressBasic(current, 'Hãy gửi 1kg giấy', modelCall(baseAnalysis({ fields: { ...baseAnalysis().fields, items: [item('Giấy', 1)] } }), { reply: 'Đã ghi nhận.' }, calls));
  assert.equal(calls[0].system, EXPRESS_BASIC_SYSTEM);
  assert.equal(calls[1].system, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM);
  const firstTrace = current.history.length;
  assert.equal(firstTrace, 2);
  clearExpressBasicSessionsForTests();
});
