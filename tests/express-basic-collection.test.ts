import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { processExpressBasic, validateShippingCollectionDraft } from '../src/chatbot/express-basic/service';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import { acknowledgeFlowDelivery } from '../src/chatbot/express-basic/flow';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM } from '../src/chatbot/express-basic/prompt';
import type { ExpressShippingAnalysis } from '../src/chatbot/express-basic/types';

const analysis = (fields: Partial<ExpressShippingAnalysis['fields']> = {}): ExpressShippingAnalysis => ({
  fields: {
    pickup: null, destination: null, items: null, deliveryTime: null, notes: null,
    ...fields,
  },
  unresolvedFields: [], requestQuote: false, stopRequested: false,
  spamAssessment: { isSpam: false, reason: 'ordinary request' },
});

const newItem = (name = 'Quần áo') => ({
  operationId: `add-${name.toLowerCase().replace(/\s+/gu, '-')}`,
  operation: 'ADD' as const, id: null, name, quantity: 1,
  weight: null, weightUnit: null, dimensions: null,
});

const model = (first: ExpressShippingAnalysis, secondReply = 'Em vui lòng cho em xin thêm thông tin ạ.', calls: string[] = []): ModelCall => async (system) => {
  calls.push(system);
  const value = system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? first : { reply: secondReply };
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

  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM]);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.equal(result.stage, 'SUMMARY_PENDING');
  assert.equal(session.flow?.stage, 'SUMMARY_PENDING');
  assert.match(result.reply, /Địa chỉ lấy hàng: Số 1 Đại Cồ Việt, Hà Nội/u);
  assert.match(result.reply, /2 kiện Quần áo/u);
  assert.doesNotMatch(result.reply, /giá|đồng|VNĐ|xác nhận/u);
  assert.equal(session.quoteHistory.length, 0);

  acknowledgeFlowDelivery(session, result.deliveryTransition);
  assert.equal(session.flow?.stage, 'COMPLETED');
  assert.equal(session.status, 'CLOSED');
  let postCompletionCalls = 0;
  const suppressed = await processExpressBasic(session, 'Tôi còn muốn hỏi thêm.', async () => {
    postCompletionCalls += 1;
    throw new Error('Gemini must not be called');
  });
  assert.equal(suppressed.suppressed, true);
  assert.equal(postCompletionCalls, 0);
  clearExpressBasicSessionsForTests();
});

test('missing collection data calls only Gemini 1 and Gemini 2 and keeps session collecting', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-incomplete');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Tôi cần gửi hàng từ Hà Nội vào Đà Nẵng.', model(analysis({
    pickup: 'Hà Nội', destination: 'Đà Nẵng',
  }), 'Anh/chị cho em xin thông tin hàng hóa và thời gian giao nhận ạ.', calls));

  assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM]);
  assert.equal(result.deliveryTransition, undefined);
  assert.equal(result.stage, 'COLLECTING_SHIPPING');
  assert.equal(session.flow?.stage, 'COLLECTING_SHIPPING');
  assert.equal(result.validation?.status, 'NEED_CLARIFICATION');
  assert.match(result.reply, /thời gian giao nhận/u);
  assert.equal(session.quoteHistory.length, 0);
  clearExpressBasicSessionsForTests();
});

test('information accumulates across turns and weight/dimensions are optional', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-multi-turn');
  const calls1: string[] = [];
  await processExpressBasic(session, 'Lấy ở Hà Nội.', model(analysis({ pickup: 'Số 1 Đại Cồ Việt, Hà Nội' }), undefined, calls1));
  const calls2: string[] = [];
  const result = await processExpressBasic(session, 'Giao Đà Nẵng, gửi hồ sơ vào sáng mai.', model(analysis({
    destination: '20 Bạch Đằng, Đà Nẵng', items: [newItem('Hồ sơ')], deliveryTime: 'sáng mai',
  }), '', calls2));

  assert.equal(session.draft.pickup, 'Số 1 Đại Cồ Việt, Hà Nội');
  assert.equal(session.draft.destination, '20 Bạch Đằng, Đà Nẵng');
  assert.equal(session.draft.items.length, 1);
  assert.equal(session.draft.items[0].weight, null);
  assert.equal(session.draft.items[0].dimensions, null);
  assert.equal(result.deliveryTransition?.type, 'SUMMARY');
  assert.equal(calls1.length, 2);
  assert.equal(calls2.length, 1);
  clearExpressBasicSessionsForTests();
});

test('collection validator requires the four core values but not pricing-only cargo measurements', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('collection-validator');
  assert.equal(validateShippingCollectionDraft(session.draft).status, 'NEED_CLARIFICATION');
  session.draft.pickup = 'Số 1 Đại Cồ Việt, Hà Nội';
  session.draft.destination = '20 Bạch Đằng, Đà Nẵng';
  session.draft.deliveryTime = 'sáng mai';
  session.draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: null }];
  assert.equal(validateShippingCollectionDraft(session.draft).status, 'VALID');
  clearExpressBasicSessionsForTests();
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
    session.draft.items = [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: null }];
    session.draft.deliveryTime = 'sáng mai';
    const shortLink = 'https://maps.app.goo.gl/9m54WZwgPjLnx3BR6';
    const calls: string[] = [];
    const result = await processExpressBasic(session, 'Đây là địa chỉ lấy hàng: ' + shortLink, model(analysis({ pickup: shortLink }), '', calls));

    assert.deepEqual(calls, [EXPRESS_BASIC_GEMINI_1_SYSTEM]);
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
