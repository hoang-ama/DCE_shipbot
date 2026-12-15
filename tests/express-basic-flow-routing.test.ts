import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import { acknowledgeFlowDelivery, getCurrentRoute } from '../src/chatbot/express-basic/flow';
import { createEmptyDraft, updateDraft } from '../src/chatbot/express-basic/draft';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import { EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { GEMINI_TIME_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/time-validator';
import type { ExpressBasicSession, ExpressShippingAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';

const completeShipping = {
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  items: [{ name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg' as const, dimensions: null }],
  deliveryTime: 'Chiều mai khoảng 14h',
  notes: '',
};

function shipping(overrides: Partial<ExpressShippingAnalysis> = {}): ExpressShippingAnalysis {
  return {
    fields: { pickup: null, destination: null, items: null, deliveryTime: null, notes: null },
    unresolvedFields: [], requestQuote: false, stopRequested: false,
    spamAssessment: { isSpam: false, reason: 'ordinary' },
    ...overrides,
  };
}

function completeSession(id: string): ExpressBasicSession {
  const session = getOrCreateSession(id);
  const result = updateDraft(session, completeShipping, 'FORM');
  assert.equal(result.validation.status, 'VALID');
  session.lastValidation = result.validation;
  return session;
}

function scriptedCall(script: Partial<Record<'GEMINI_1' | 'GEMINI_2' | 'GEMINI_2_5' | 'GEMINI_3' | 'GEMINI_4', unknown>>, calls: string[] = []): ModelCall {
  return async (system) => {
    if (system === GEMINI_TIME_VALIDATOR_SYSTEM) {
      calls.push('TIME_VALIDATION');
      return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
    }
    const component = system === EXPRESS_BASIC_GEMINI_1_SYSTEM ? 'GEMINI_1'
      : system === EXPRESS_BASIC_GEMINI_2_SYSTEM ? 'GEMINI_2'
        : system === EXPRESS_BASIC_GEMINI_2_5_SYSTEM ? 'GEMINI_2_5'
          : system === EXPRESS_BASIC_GEMINI_3_SYSTEM ? 'GEMINI_3'
            : system === EXPRESS_BASIC_GEMINI_4_SYSTEM ? 'GEMINI_4' : 'OTHER';
    calls.push(component);
    const fallback = component === 'GEMINI_1'
      ? shipping()
      : component === 'GEMINI_2_5'
        ? { decision: 'UNCLEAR' }
        : component === 'GEMINI_3'
          ? { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, unresolvedFields: [], shippingUpdateRequested: false, priceAcceptance: 'NONE', requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } }
          : { reply: 'Em đã ghi nhận ạ.' };
    return { value: script[component as keyof typeof script] ?? fallback, detail: { rawOutput: JSON.stringify(script[component as keyof typeof script] ?? fallback), metadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 } } };
  };
}

test('incomplete shipping uses Gemini 1, backend validation, then Gemini 2', async () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('flow-incomplete');
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Gửi 5kg hoa quả', scriptedCall({
    GEMINI_1: shipping({ fields: { pickup: null, destination: null, items: [{ operationId: 'i1', operation: 'ADD', id: null, name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }], deliveryTime: null, notes: null } as any }),
    GEMINI_2: { reply: 'Em cần địa chỉ lấy hàng, địa chỉ giao hàng và thời gian giao nhận ạ.' },
  }, calls));
  assert.deepEqual(calls, ['GEMINI_1', 'GEMINI_2']);
  assert.equal(result.route, 'A');
  assert.equal(result.stage, 'COLLECTING_SHIPPING');
  assert.equal(result.quote, undefined);
  assert.ok(result.aiTrace?.steps.some((step) => step.node === 'shipping_validation'));
  clearExpressBasicSessionsForTests();
});

test('complete shipping waits for delivered confirmation; natural confirmation uses Gemini 2.5 and quote waits for delivery ack', async () => {
  clearExpressBasicSessionsForTests();
  const session = completeSession('flow-confirm-quote');
  const firstCalls: string[] = [];
  const confirmation = await processExpressBasic(session, 'Đây là thông tin gửi hàng', scriptedCall({ GEMINI_1: shipping() }, firstCalls));
  assert.equal(confirmation.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  assert.equal(session.quoteHistory.length, 0);
  assert.deepEqual(firstCalls, ['GEMINI_1']);

  acknowledgeFlowDelivery(session, confirmation.deliveryTransition);
  assert.equal(session.flow?.stage, 'WAITING_SHIPPING_CONFIRMATION');
  const confirmCalls: string[] = [];
  const quote = await processExpressBasic(session, 'Vâng, thông tin chính xác', scriptedCall({ GEMINI_2_5: { decision: 'CONFIRMED' } }, confirmCalls));
  assert.deepEqual(confirmCalls, ['GEMINI_2_5']);
  assert.equal(quote.deliveryTransition?.type, 'QUOTE');
  assert.equal(quote.quote?.status, 'SUCCESS');
  assert.equal(session.quoteHistory.length, 1);
  assert.equal(getCurrentRoute(session), 'A');
  assert.equal(session.quoteDelivery[String(quote.quoteVersion)], undefined);

  acknowledgeFlowDelivery(session, quote.deliveryTransition);
  assert.equal(session.quoteDelivery[String(quote.quoteVersion)], 'SENT');
  assert.equal(session.flow?.stage, 'WAITING_PRICE_ACCEPTANCE');
  assert.equal(getCurrentRoute(session), 'B');
  clearExpressBasicSessionsForTests();
});

test('exact confirmation bypasses Gemini 2.5 and exact quote acceptance enables guarded contacts and Gemini 4', async () => {
  clearExpressBasicSessionsForTests();
  const session = completeSession('flow-exact-accept');
  session.flow = { stage: 'WAITING_SHIPPING_CONFIRMATION', confirmationVersion: session.draftVersion, confirmedShippingVersion: null, acceptedQuoteVersion: null };
  const quote = await processExpressBasic(session, '1', scriptedCall({ GEMINI_2_5: { decision: 'UNCLEAR' } }));
  assert.equal(quote.deliveryTransition?.type, 'QUOTE');
  assert.equal(quote.aiTrace?.steps.some((step) => step.node === 'gemini_2_5_confirmation'), false);
  acknowledgeFlowDelivery(session, quote.deliveryTransition);

  const calls: string[] = [];
  const accepted = await processExpressBasic(session, '1', scriptedCall({ GEMINI_4: { reply: 'Dạ, anh/chị cho em xin tên và số điện thoại người gửi, người nhận ạ.' } }, calls));
  assert.deepEqual(calls, ['GEMINI_4']);
  assert.equal(session.flow?.stage, 'COLLECTING_CONTACTS');
  assert.equal(session.flow?.acceptedQuoteVersion, quote.quoteVersion);
  assert.equal(accepted.route, 'B');
  clearExpressBasicSessionsForTests();
});

test('route B extracts contacts only after accepted quote and returns through route A for shipping edits', async () => {
  clearExpressBasicSessionsForTests();
  const session = completeSession('flow-contact-edit');
  session.flow = { stage: 'COLLECTING_CONTACTS', confirmationVersion: session.draftVersion, confirmedShippingVersion: session.draftVersion, acceptedQuoteVersion: 1 };
  const quote = (await import('../src/chatbot/express-basic/pricing/service')).maybeGenerateQuote(session, { source: 'CHAT' }).quote!;
  session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
  session.flow.acceptedQuoteVersion = quote.quoteVersion;
  const contactCalls: string[] = [];
  const contact = await processExpressBasic(session, 'Số điện thoại người gửi 0912345678', scriptedCall({
    GEMINI_3: { fields: { senderName: null, senderPhone: '0912345678', receiverName: null, receiverPhone: null }, unresolvedFields: [], shippingUpdateRequested: false, priceAcceptance: 'NONE', requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } },
    GEMINI_4: { reply: 'Em đã ghi nhận số điện thoại người gửi.' },
  }, contactCalls));
  assert.equal(session.draft.senderPhone, '0912345678');
  assert.deepEqual(contactCalls, ['GEMINI_3', 'GEMINI_4']);
  assert.equal(contact.route, 'B');

  const editCalls: string[] = [];
  const edited = await processExpressBasic(session, 'Tôi muốn đổi cân nặng hoa quả thành 7kg', scriptedCall({
    GEMINI_3: { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, unresolvedFields: [], shippingUpdateRequested: true, priceAcceptance: 'NONE', requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: '' } },
    GEMINI_1: shipping({ fields: { pickup: null, destination: null, items: [{ operationId: 'update-fruit', operation: 'UPDATE', id: session.draft.items[0].id, name: null, quantity: null, weight: 7, weightUnit: 'kg', dimensions: null }], deliveryTime: null, notes: null } as any }),
  }, editCalls));
  assert.deepEqual(editCalls, ['GEMINI_3', 'GEMINI_1']);
  assert.equal(edited.route, 'A');
  assert.equal(edited.deliveryTransition?.type, 'SHIPPING_CONFIRMATION');
  assert.equal(session.draft.items[0].weight, 7);
  assert.equal(session.draft.senderPhone, '0912345678');
  assert.equal(session.flow?.acceptedQuoteVersion, null);
  clearExpressBasicSessionsForTests();
});

test('unclear confirmation followed by no shipping change asks what needs clarification, rather than repeating confirmation', async () => {
  clearExpressBasicSessionsForTests();
  const session = completeSession('flow-unclear-confirm');
  session.flow = { stage: 'WAITING_SHIPPING_CONFIRMATION', confirmationVersion: session.draftVersion, confirmedShippingVersion: null, acceptedQuoteVersion: null };
  const calls: string[] = [];
  const result = await processExpressBasic(session, 'Ừm, để tôi xem lại', scriptedCall({
    GEMINI_2_5: { decision: 'UNCLEAR' },
    GEMINI_1: shipping(),
    GEMINI_2: { reply: 'Anh/chị muốn xác nhận hay chỉnh sửa thông tin vận chuyển nào ạ?' },
  }, calls));
  assert.deepEqual(calls, ['GEMINI_2_5', 'GEMINI_1', 'GEMINI_2']);
  assert.equal(result.deliveryTransition, undefined);
  assert.match(result.reply, /chỉnh sửa thông tin/u);
  clearExpressBasicSessionsForTests();
});
