import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChainError } from '../src/chatbot/chains/trace';
import { EXPRESS_BASIC_FINAL_SYSTEM } from '../src/chatbot/express-basic/prompt';
import { processExpressBasic } from '../src/chatbot/express-basic/service';
import {
  formatVietnamCurrentDateTime,
  GEMINI_TIME_VALIDATOR_MODEL,
  GEMINI_TIME_VALIDATOR_SCHEMA,
  GEMINI_TIME_VALIDATOR_SYSTEM,
  GEMINI_TIME_VALIDATOR_TIMEOUT_MS,
  GEMINI_TIME_VALIDATOR_TIMEZONE,
  validateDeliveryTime,
} from '../src/chatbot/express-basic/time-validator';
import { getOrCreateSession, clearExpressBasicSessionsForTests } from '../src/chatbot/express-basic/session';
import type { ExpressBasicAnalysis } from '../src/chatbot/express-basic/types';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { ADDRESS_DETAIL_VALIDATOR_SYSTEM } from '../src/chatbot/express-basic/info/address-validator';

const cases: Array<[string, boolean]> = [
  ['Ngày mai', true], ['Sáng mai', true], ['Sáng 12/12', true], ['Ngày 12/12', true],
  ['Trong hôm nay', true], ['Hôm nay hoặc ngày mai', true], ['Chiều mai khoảng 3–4h', true],
  ['Càng sớm càng tốt', true], ['Khi nào cũng được', true], ['Lấy hàng chiều nay, giao sáng mai', true],
  ['Thứ Hai tuần sau', true], ['Ngày 10/12', false], ['Sáng nay', false], ['Ngày 31/11', false],
  ['Ngày mai 15/12', false], ['Chưa biết khi nào gửi', false],
  ['Lấy hàng ngày 13/12, giao ngày 12/12', false],
];

test('time validator sends the minimal input and applies model decision for natural time phrases', async () => {
  const receivedAt = Date.UTC(2026, 11, 11, 10, 9);
  assert.equal(formatVietnamCurrentDateTime(receivedAt), '2026-12-11T17:09:00+07:00');
  for (const [deliveryTime, valid] of cases) {
    let seen: { system: string; input: unknown; schema: unknown; options: unknown } | undefined;
    const result = await validateDeliveryTime({
      currentDateTime: formatVietnamCurrentDateTime(receivedAt),
      timezone: GEMINI_TIME_VALIDATOR_TIMEZONE,
      deliveryTime,
    }, async (system, input, schema, options) => {
      seen = { system, input, schema, options };
      return { value: { valid, reply: valid ? 'Thời gian hợp lệ.' : 'Cần xác nhận lại thời gian.' }, detail: { metadata: { promptTokenCount: 11, candidatesTokenCount: 4, totalTokenCount: 15 }, rawOutput: 'model output' } };
    });
    assert.deepEqual(seen?.input, {
      currentDateTime: '2026-12-11T17:09:00+07:00',
      timezone: 'Asia/Ho_Chi_Minh',
      deliveryTime,
    });
    assert.equal(seen?.system, GEMINI_TIME_VALIDATOR_SYSTEM);
    assert.deepEqual(seen?.schema, GEMINI_TIME_VALIDATOR_SCHEMA);
    assert.deepEqual(seen?.options, { model: GEMINI_TIME_VALIDATOR_MODEL, thinkingLevel: 'MINIMAL', timeoutMs: GEMINI_TIME_VALIDATOR_TIMEOUT_MS });
    assert.equal(result.output.valid, valid, deliveryTime);
    assert.equal(result.trace.node, 'time_validation');
    assert.equal(result.trace.detail.validationResult, valid);
    assert.equal((result.tokenUsage as any)?.totalTokenCount, 15);
  }
});

function analysisWithTime(deliveryTime: string | null): ExpressBasicAnalysis {
  return {
    fields: { pickup: null, destination: null, items: null, deliveryTime, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null },
    unresolvedFields: [], requestQuote: false, stopRequested: false,
    spamAssessment: { isSpam: false, reason: 'test' }, replyAction: 'CONTINUE', reply: null,
  };
}

function validDraftSession(id: string) {
  const session = getOrCreateSession(id);
  session.draft = {
    pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
    destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
    items: [{ id: 'fruit', name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
    deliveryTime: 'Chiều mai khoảng 14h', notes: '', senderName: null, senderPhone: null, receiverName: null, receiverPhone: null,
  };
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
  session.draft.addressResolution = {
    pickup: { rawAddress: session.draft.pickup, normalizedAddress: session.draft.pickup, city: 'Hà Nội', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.pickup } },
    destination: { rawAddress: session.draft.destination, normalizedAddress: session.draft.destination, city: 'Hải Phòng', status: 'RESOLVED', source: 'TEST', detailValidation: { status: 'VALID', requirement: '', address: session.draft.destination } },
  };
  session.validatedDeliveryTime = session.draft.deliveryTime;
  session.pendingUpdateIssues = [];
  return session;
}

test('active collection records a supplied delivery time without a separate time-validation call', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-accepted');
    session.pendingUpdateIssues = [{ field: 'deliveryTime', code: 'DELIVERY_TIME_NEED_CLARIFICATION', message: 'Lỗi thời gian cũ cần được giải quyết.' }];
    const calls: string[] = [];
    const response = await processExpressBasic(session, 'Sáng 12/12', async (system) => {
      calls.push(system);
      return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : analysisWithTime('Sáng 12/12'), detail: {} };
    }, { receivedAt: Date.UTC(2026, 11, 11, 10, 9) });
    assert.equal(calls.length, 1, 'only the single shipping extraction call runs for a complete collection');
    assert.equal(calls.includes(GEMINI_TIME_VALIDATOR_SYSTEM), false);
    assert.equal(session.draft.deliveryTime, 'Sáng 12/12');
    assert.equal(response.deliveryTransition?.type, 'SUMMARY');
    assert.equal(response.aiTrace?.steps.some((step) => step.node === 'time_validation'), false);
  } finally { clearExpressBasicSessionsForTests(); }
});
test('active collection retains the customer time phrase without invoking a second validator', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-rejected');
    let calls = 0;
    const response = await processExpressBasic(session, 'Ngày 10/12', async (system) => {
      calls++;
      return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : analysisWithTime('Ngày 10/12'), detail: {} };
    });
    assert.equal(calls, 1);
    assert.equal(session.draft.deliveryTime, 'Ngày 10/12');
    assert.equal(response.deliveryTransition?.type, 'SUMMARY');
    assert.equal(response.geminiFailureCode, undefined);
    assert.equal(response.aiTrace?.steps.some((step) => step.node === 'time_validation'), false);
  } finally { clearExpressBasicSessionsForTests(); }
});
test('validator is skipped without a new time and when the exact value is already validated', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-skip');
    const calls: string[] = [];
    const call: ModelCall = async (system) => {
      calls.push(system);
      return { value: system === EXPRESS_BASIC_FINAL_SYSTEM ? { reply: 'Đã nhận.' } : analysisWithTime(session.draft.deliveryTime), detail: {} };
    };
    await processExpressBasic(session, 'Cảm ơn', async (system, input, schema, options) => {
      calls.push(system);
      return { value: analysisWithTime(null), detail: {} };
    });
    await processExpressBasic(session, 'Chiều mai khoảng 14h', call);
    assert.equal(calls.filter((system) => system === GEMINI_TIME_VALIDATOR_SYSTEM).length, 0);
  } finally { clearExpressBasicSessionsForTests(); }
});

test('active collection does not enter the removed time-validator failure path', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-timeout');
    const callSystems: string[] = [];
    const response = await processExpressBasic(session, 'Sáng 12/12', async (system) => {
      callSystems.push(system);
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) throw new ChainError('GEMINI_TIMEOUT', { elapsedMs: 30_000 });
      return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM ? { detailSufficient: true, detailRequirement: '' } : analysisWithTime('Sáng 12/12'), detail: {} };
    });
    assert.equal(callSystems.includes(GEMINI_TIME_VALIDATOR_SYSTEM), false);
    assert.equal(response.geminiFailureCode, undefined);
    assert.equal(session.draft.deliveryTime, 'Sáng 12/12');
    assert.equal(response.deliveryTransition?.type, 'SUMMARY');
  } finally { clearExpressBasicSessionsForTests(); }
});
test('generation guard superseding Gemini 1 suppresses the collection turn before draft mutation', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-superseded');
    const originalTime = session.draft.deliveryTime;
    let continueGeneration = true;
    let calls = 0;
    const response = await processExpressBasic(session, 'Sáng 12/12', async () => {
      calls++;
      continueGeneration = false;
      return { value: analysisWithTime('Sáng 12/12'), detail: {} };
    }, { shouldContinue: () => continueGeneration });
    assert.equal(calls, 1);
    assert.equal(response.suppressed, true);
    assert.equal(response.geminiFailureCode, undefined);
    assert.equal(session.draft.deliveryTime, originalTime);
  } finally { clearExpressBasicSessionsForTests(); }
});
