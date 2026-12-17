import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGeminiFailureReply } from '../src/chatbot/express-basic/failure-reply';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';

function makeSession(): ExpressBasicSession {
  return {
    sessionId: 'dynamic-fallback-test',
    owner: { channel: 'WEB_TEST', experimentId: 'dynamic-fallback-test' },
    formSent: false,
    formToken: null,
    draftVersion: 0,
    status: 'ACTIVE',
    draft: createEmptyDraft(),
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: 0,
    updatedAt: 0,
  };
}

const completeAddresses = (session: ExpressBasicSession) => {
  session.draft.pickup = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  session.draft.destination = '15 Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng';
  session.draft.deliveryTime = 'Sáng mai';
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
};

const fruit = () => ({
  id: 'fruit', name: 'hoa quả', quantity: 1, weight: 10, weightUnit: 'kg' as const, dimensions: null,
});

test('empty Draft shows the four fields as missing and hands over to staff', () => {
  const reply = buildGeminiFailureReply(makeSession());
  assert.match(reply, /^Dạ, em đã ghi nhận/u);
  assert.equal((reply.match(/Cần bổ sung/gu) || []).length, 4);
  assert.match(reply, /1\. Địa chỉ lấy hàng: Cần bổ sung\n\n2\./u);
  assert.match(reply, /Anh\/chị vui lòng bổ sung những thông tin còn thiếu/u);
  assert.match(reply, /Nhân viên Đi Chung sẽ tiếp nhận/u);
});

test('partially collected Draft preserves valid pickup and cargo without asking for them again', () => {
  const session = makeSession();
  session.draft.pickup = '293 phố Vọng, Hà Nội';
  session.draft.items = [fruit()];
  session.draft.addressResolution = { pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } } };
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /1\. Địa chỉ lấy hàng: 293 phố Vọng, Hà Nội\n\n2\./u);
  assert.match(reply, /3\. Hàng hóa: 1 kiện hoa quả, 10 kg\/kiện\n\n4\./u);
  assert.match(reply, /2\. Địa chỉ giao hàng: Cần bổ sung/u);
  assert.match(reply, /4\. Thời gian giao nhận: Cần bổ sung/u);
});

test('complete Draft has no missing markers or request to add information', () => {
  const session = makeSession();
  completeAddresses(session);
  session.draft.items = [fruit()];
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /293 phố Vọng/u);
  assert.match(reply, /15 Lạch Tray/u);
  assert.match(reply, /1 kiện hoa quả, 10 kg\/kiện/u);
  assert.match(reply, /4\. Thời gian giao nhận: Sáng mai/u);
  assert.doesNotMatch(reply, /Cần bổ sung|vui lòng bổ sung/u);
  assert.match(reply, /Nhân viên Đi Chung sẽ tiếp nhận/u);
});

test('invalid stored address is shown unchanged and marked for review', () => {
  const session = makeSession();
  session.draft.pickup = '293 phố Vọng';
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /293 phố Vọng\n    - Cần kiểm tra lại/u);
  assert.doesNotMatch(reply, /Hà Nội/u);
});

test('blocking pending pickup update marks old value for confirmation without deleting it', () => {
  const session = makeSession();
  session.draft.pickup = '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội';
  session.draft.addressResolution = { pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } } };
  session.pendingUpdateIssues.push({ field: 'pickup', code: 'INVALID_REQUESTED_UPDATE', message: 'pending edit' });
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội\n    - Cần xác nhận lại/u);
  assert.equal(session.draft.pickup.startsWith('293 phố Vọng'), true);
});

test('cargo without weight or complete dimensions asks for either pricing input', () => {
  const session = makeSession();
  session.draft.items = [{ ...fruit(), weight: null }];
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /Hàng hóa: 1 kiện hoa quả\n    - Cần bổ sung cân nặng hoặc kích thước/u);
  assert.match(reply, /    - Cần kiểm tra lại/u);
});

test('complete dimensions are displayed without asking for weight', () => {
  const session = makeSession();
  session.draft.items = [{ ...fruit(), weight: null, dimensions: { length: 30, width: 20, height: 15 } }];
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /30 × 20 × 15 cm\/kiện/u);
  assert.doesNotMatch(reply, /Cần bổ sung cân nặng hoặc kích thước/u);
});

test('Google Maps URL and extracted place render on separate lines for either address', () => {
  const session = makeSession();
  const pickupUrl = 'https://maps.app.goo.gl/pickup123';
  const deliveryUrl = 'https://maps.app.goo.gl/delivery456';
  session.draft.pickup = `${pickupUrl} (Điểm lấy hàng, 10 phố Huế, Hà Nội)`;
  session.draft.destination = `${deliveryUrl} (Nhà hát Thành phố Hải Phòng, 28 P. Trần Hưng Đạo, Hồng Bàng)`;
  session.draft.deliveryTime = '10h sáng mai';
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
  session.draft.items = [{ ...fruit(), weight: null, dimensions: { length: 20, width: 10, height: 5 } }];
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, new RegExp(`1\\. Địa chỉ lấy hàng: ${pickupUrl}\\n   \\(Điểm lấy hàng, 10 phố Huế, Hà Nội\\)`, 'u'));
  assert.match(reply, new RegExp(`2\\. Địa chỉ giao hàng: ${deliveryUrl}\\n   \\(Nhà hát Thành phố Hải Phòng, 28 P\\. Trần Hưng Đạo, Hồng Bàng\\)`, 'u'));
  assert.equal((reply.match(/\n\n[234]\. /gu) || []).length, 3);
  assert.doesNotMatch(reply, /\[|\]/u);
});

test('multiple cargo items keep each requirement on its own nonempty line', () => {
  const session = makeSession();
  session.draft.items = [
    { ...fruit(), quantity: null as unknown as number, weight: null },
    { ...fruit(), id: 'clothes', name: 'quần áo', weight: null },
  ];
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /Hàng hóa: hoa quả\n    - Cần bổ sung số kiện\n    - Cần bổ sung cân nặng hoặc kích thước\n1 kiện quần áo\n    - Cần bổ sung cân nặng hoặc kích thước/u);
  assert.doesNotMatch(reply, /\n    -\s*(?:\n|$)/u);
});

test('fallback generation never mutates session or migrates its legacy Draft in place', () => {
  const session = makeSession();
  session.draft.items = [{ ...fruit(), quantity: undefined as unknown as number }];
  const before = structuredClone(session);
  buildGeminiFailureReply(session);
  assert.deepEqual(session, before);
});

test('long multi-item Draft is preserved in full rather than truncated', () => {
  const session = makeSession();
  session.draft.items = Array.from({ length: 20 }, (_, index) => ({
    ...fruit(), id: `item-${index}`, name: `Hàng-${index}-` + 'x'.repeat(180), quantity: 1,
  }));
  const reply = buildGeminiFailureReply(session);
  assert.match(reply, /Hàng-19-/u);
  assert.equal(reply.includes('…'), false);
});
