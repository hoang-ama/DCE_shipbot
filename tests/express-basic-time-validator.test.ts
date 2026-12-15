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
    spamAssessment: { isSpam: false, reason: 'test' }, reply: 'Đã nhận thông tin.',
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
  session.validatedDeliveryTime = session.draft.deliveryTime;
  session.pendingUpdateIssues = [];
  return session;
}

test('Express Basic validates a new delivery time once and trusted result bypasses legacy Rule Base', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-accepted');
    session.pendingUpdateIssues = [{ field: 'deliveryTime', code: 'DELIVERY_TIME_NEED_CLARIFICATION', message: 'Lỗi thời gian cũ cần được giải quyết.' }];
    const calls: Array<{ system: string; input: any; options: any }> = [];
    const call: ModelCall = async (system, input, _schema, options) => {
      calls.push({ system, input, options });
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: { metadata: { thoughtsTokenCount: 1, promptTokenCount: 11, candidatesTokenCount: 4, totalTokenCount: 16 } } };
      if (system === EXPRESS_BASIC_FINAL_SYSTEM) return { value: { reply: 'Đã cập nhật.' }, detail: {} };
      return { value: analysisWithTime('Sáng 12/12'), detail: {} };
    };
    const response = await processExpressBasic(session, 'Sáng 12/12', call, { receivedAt: Date.UTC(2026, 11, 11, 10, 9) });
    assert.equal(calls.filter((entry) => entry.system === GEMINI_TIME_VALIDATOR_SYSTEM).length, 1);
    const timeCall = calls.find((entry) => entry.system === GEMINI_TIME_VALIDATOR_SYSTEM)!;
    assert.deepEqual(timeCall.input, { currentDateTime: '2026-12-11T17:09:00+07:00', timezone: 'Asia/Ho_Chi_Minh', deliveryTime: 'Sáng 12/12' });
    assert.equal(session.draft.deliveryTime, 'Sáng 12/12');
    assert.equal(session.validatedDeliveryTime, 'Sáng 12/12');
    assert.equal(session.pendingUpdateIssues?.some((issue) => issue.field === 'deliveryTime'), false);
    assert.equal(response.aiTrace?.steps.filter((step) => step.node === 'time_validation').length, 1);
    assert.equal(response.aiTrace?.promptTokenCount, 11);
    assert.equal(response.aiTrace?.totalTokenCount, 16);
    assert.equal(session.lastValidation?.status, 'VALID');
  } finally { clearExpressBasicSessionsForTests(); }
});

test('invalid delivery time preserves prior valid value and passes the validator reason to Gemini Call 2', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-rejected');
    let finalInput: any;
    const call: ModelCall = async (system, input) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) return { value: { valid: false, reply: 'Ngày 10/12 đã qua, vui lòng xác nhận lại.' }, detail: {} };
      if (system === EXPRESS_BASIC_FINAL_SYSTEM) { finalInput = input; return { value: { reply: 'Anh/chị vui lòng xác nhận lại thời gian.' }, detail: {} }; }
      return { value: analysisWithTime('Ngày 10/12'), detail: {} };
    };
    const response = await processExpressBasic(session, 'Ngày 10/12', call);
    assert.equal(session.draft.deliveryTime, 'Chiều mai khoảng 14h');
    assert.equal(session.validatedDeliveryTime, 'Chiều mai khoảng 14h');
    assert.equal(session.pendingUpdateIssues?.filter((issue) => issue.field === 'deliveryTime').length, 1);
    assert.ok(finalInput.rejectedFields.some((issue: any) => issue.field === 'deliveryTime' && issue.reason === 'Ngày 10/12 đã qua, vui lòng xác nhận lại.'));
    assert.ok(finalInput.missingFields.includes('deliveryTime'));
    assert.equal(response.aiTrace?.steps.filter((step) => step.node === 'time_validation').length, 1);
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

test('technical validator failure follows existing Gemini failure path and preserves the draft', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-timeout');
    const oldTime = session.draft.deliveryTime;
    const call: ModelCall = async (system) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) throw new ChainError('GEMINI_TIMEOUT', { elapsedMs: 30_000 });
      return { value: analysisWithTime('Sáng 12/12'), detail: {} };
    };
    const response = await processExpressBasic(session, 'Sáng 12/12', call);
    assert.equal(response.geminiFailureCode, 'GEMINI_TIMEOUT');
    assert.equal(session.draft.deliveryTime, oldTime);
    const trace = response.aiTrace?.steps.find((step) => step.node === 'TIME_VALIDATION');
    assert.equal(trace?.status, 'error');
    assert.equal((trace?.detail as any).errorCode, 'GEMINI_TIMEOUT');
  } finally { clearExpressBasicSessionsForTests(); }
});

test('generation guard superseding the time validation suppresses the turn instead of triggering Gemini failure', async () => {
  clearExpressBasicSessionsForTests();
  try {
    const session = validDraftSession('time-validator-superseded');
    let continueGeneration = true;
    const call: ModelCall = async (system) => {
      if (system === GEMINI_TIME_VALIDATOR_SYSTEM) {
        continueGeneration = false;
        return { value: { valid: true, reply: 'Thời gian hợp lệ.' }, detail: {} };
      }
      return { value: analysisWithTime('Sáng 12/12'), detail: {} };
    };
    const response = await processExpressBasic(session, 'Sáng 12/12', call, {
      shouldContinue: () => continueGeneration,
    });
    assert.equal(response.suppressed, true);
    assert.equal(response.geminiFailureCode, undefined);
    assert.equal(session.draft.deliveryTime, 'Chiều mai khoảng 14h');
  } finally { clearExpressBasicSessionsForTests(); }
});
