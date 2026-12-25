import { applySpamAssessment, getPauseReason, MAX_CUSTOMER_MESSAGES, PAUSE_SUPPORT_REPLY, pauseConversation, pauseForGeminiFailure, withKeyedSerialLock } from './control';
import { getHumanPauseUntil } from './handover/pause';
import { getLinkedZaloIds } from '../../modules/zalo/messaging/outbound-tracking';
import { sendTestScopedReply } from '../../modules/zalo/messaging/notifications/chatbot';
import { processExpressBasic } from '../express-basic/service';
import { buildGeminiFailureReply } from '../express-basic/failure-reply';
import { commitSessionChanges, getIdempotentResult, getOrCreateZaloSession, isCurrentSession, replaceClosedSessionWithNewOrder, storeIdempotentResult, withSessionLock } from '../express-basic/session';
import type { ExpressSessionOwner } from '../express-basic/types';
import { acknowledgeFlowDelivery } from '../express-basic/flow';
import { invalidateConversationGeneration, getConversationGeneration } from './locks';
import { addAuthenticatedAliases, destroyTestSession, findTestSession, isCurrentTestSession, isPublicTestEnabled, recordTestTrace, startTestSession, type TestSandboxSession } from './test-session';
import { ZALO_IMAGE_UNSUPPORTED_REPLY } from '../../modules/zalo/media-rules';
import { zaloQuoteWorkflow } from '../express-basic/quote-workflow/zalo';
import type { QuoteWorkflowService } from '../express-basic/quote-workflow/service';

export interface InboundTestMessage {
  oaId: string;
  customerId: string;
  recipientUserId: string;
  aliases: string[];
  text: string;
  messageId: string;
  receivedAt?: number;
  mediaType?: 'IMAGE';
}

const testLocks = new Map<string, Promise<void>>();

function buildOwner(test: TestSandboxSession): Extract<ExpressSessionOwner, { channel: 'ZALO' }> {
  return {
    channel: 'ZALO', mode: 'TEST', oaId: test.oaId,
    customerId: test.customerId, recipientUserId: test.recipientUserId,
    conversationSessionId: test.id, canonicalCustomerId: test.customerId,
    customerAliases: test.aliases, testExpiresAt: test.expiresAt,
  };
}

function safetyAliases(test: TestSandboxSession): string[] {
  return [...new Set([...test.aliases, ...test.aliases.flatMap(getLinkedZaloIds)])];
}

async function humanPauseActive(test: TestSandboxSession): Promise<boolean> {
  const until = await getHumanPauseUntil(safetyAliases(test));
  return Boolean(until && until > Date.now());
}

function sendContext(test: TestSandboxSession, stillValid?: () => boolean) {
  return { testSessionId: test.id, oaId: test.oaId, stillValid: () => isCurrentTestSession(test) && (!stillValid || stillValid()) };
}

export async function routeTestMessage(
  input: InboundTestMessage,
  dependencies: { processExpressBasic?: typeof processExpressBasic; sendTestScopedReply?: typeof sendTestScopedReply; quoteWorkflow?: QuoteWorkflowService } = {},
): Promise<boolean> {
  const quoteWorkflow = dependencies.quoteWorkflow || zaloQuoteWorkflow;
  const receivedAt = input.receivedAt ?? Date.now();
  const command = input.text.trim().toLowerCase();
  const current = findTestSession(input.oaId, input.aliases);

  if (command === '#endtest') {
    if (current) {
      await quoteWorkflow.cancelOwner(buildOwner(current), 'TEST_SESSION_ENDED');
      invalidateConversationGeneration(safetyAliases(current));
      destroyTestSession(current.id);
    }
    return true;
  }

  if (command === '#test') {
    if (!isPublicTestEnabled()) return true;
    const { session, created } = startTestSession(input);
    const generation = getConversationGeneration(safetyAliases(session));
    if (!await humanPauseActive(session) && isCurrentTestSession(session)) {
      const text = created
        ? 'Đã tạo phiên thử nghiệm riêng trong 30 phút. Anh/chị có thể bắt đầu trò chuyện.'
        : 'Phiên thử nghiệm hiện tại vẫn đang hoạt động.';
      if (!session.isPaused) await sendTestScopedReply(session.recipientUserId, text, 'TEST_CONTROL', sendContext(session, () => getConversationGeneration(safetyAliases(session)) === generation));
    }
    return true;
  }

  if (!current) return false;
  addAuthenticatedAliases(current, input.aliases);
  const test = current;
  await withKeyedSerialLock(testLocks, `test:${test.id}`, async () => {
    if (!isCurrentTestSession(test)) return;
    if (input.mediaType === 'IMAGE') {
      if (input.messageId && test.processedCustomerMessageIds.includes(input.messageId)) return;
      if (input.messageId) {
        test.processedCustomerMessageIds.push(input.messageId);
        if (test.processedCustomerMessageIds.length > 500) test.processedCustomerMessageIds.splice(0, test.processedCustomerMessageIds.length - 500);
      }
      let deliveryStatus: 'SENT' | 'SUPPRESSED' | 'UNKNOWN' = 'SUPPRESSED';
      let detail: unknown = { mediaType: 'IMAGE', aiCalled: false };
      try {
        if (!test.isPaused && !await humanPauseActive(test) && isCurrentTestSession(test)) {
          const sent = await (dependencies.sendTestScopedReply || sendTestScopedReply)(
            test.recipientUserId,
            ZALO_IMAGE_UNSUPPORTED_REPLY,
            'AI_REPLY',
            sendContext(test),
          );
          deliveryStatus = sent ? 'SENT' : 'UNKNOWN';
          detail = { mediaType: 'IMAGE', aiCalled: false, delivery: sent ? 'SENT' : 'NOT_SENT' };
          if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: ZALO_IMAGE_UNSUPPORTED_REPLY, timestamp: Date.now() });
        } else {
          detail = { mediaType: 'IMAGE', aiCalled: false, reason: test.isPaused ? 'SESSION_PAUSED' : 'HUMAN_HANDOVER_ACTIVE' };
        }
      } finally {
        recordTestTrace(test, { source: 'CHAT', customerMessage: '', ...(deliveryStatus === 'SENT' ? { botReply: ZALO_IMAGE_UNSUPPORTED_REPLY } : {}), deliveryStatus, detail });
      }
      return;
    }
    if (test.isPaused) {
      if (input.messageId && test.processedCustomerMessageIds.includes(input.messageId)) return;
      if (input.messageId) {
        test.processedCustomerMessageIds.push(input.messageId);
        if (test.processedCustomerMessageIds.length > 500) test.processedCustomerMessageIds.splice(0, test.processedCustomerMessageIds.length - 500);
      }
      test.messages.push({ role: 'user', content: input.text, timestamp: Date.now() });
      const pausedExpress = getOrCreateZaloSession(buildOwner(test), test.aliases).session;
      pausedExpress.history.push({ role: 'user', content: input.text });
      pausedExpress.updatedAt = Date.now();
      recordTestTrace(test, { source: 'CHAT', customerMessage: input.text, deliveryStatus: 'SUPPRESSED', detail: { reason: 'SESSION_ALREADY_PAUSED', pauseReason: test.pauseReason } });
      return;
    }
    if (input.messageId && test.processedCustomerMessageIds.includes(input.messageId)) return;
    if (input.messageId) {
      test.processedCustomerMessageIds.push(input.messageId);
      if (test.processedCustomerMessageIds.length > 500) test.processedCustomerMessageIds.splice(0, test.processedCustomerMessageIds.length - 500);
    }
    test.customerMessageCount += 1;
    test.messages.push({ role: 'user', content: input.text, timestamp: Date.now() });
    let aiTrace: unknown;
    let botReply: string | undefined;
    let deliveryStatus: 'SENT' | 'NOT_SENT' | 'SUPPRESSED' | 'UNKNOWN' | 'NOT_APPLICABLE' = 'NOT_APPLICABLE';
    let detail: unknown;
    try {
      if (await humanPauseActive(test)) {
        deliveryStatus = 'SUPPRESSED';
        detail = { reason: 'HUMAN_HANDOVER_ACTIVE' };
        return;
      }

      const owner = buildOwner(test);
      let expressSession = getOrCreateZaloSession(owner, test.aliases).session;
      if (input.messageId && getIdempotentResult(expressSession.sessionId, input.messageId)) {
        detail = { reason: 'DUPLICATE_MESSAGE_ID' };
        return;
      }

      if (expressSession.flow?.stage === 'SUMMARY_PENDING') {
        expressSession.history.push({ role: 'user', content: input.text });
        if (expressSession.history.length > 40) expressSession.history.splice(0, expressSession.history.length - 40);
        expressSession.updatedAt = Date.now();
        deliveryStatus = 'SUPPRESSED';
        detail = { reason: 'SUMMARY_DELIVERY_PENDING_RECONCILIATION', aiCalled: false };
        return;
      }

      if (test.customerMessageCount >= MAX_CUSTOMER_MESSAGES) {
        pauseConversation(test, 'MESSAGE_LIMIT_REACHED');
        detail = { reason: 'MESSAGE_LIMIT_REACHED', pauseReason: test.pauseReason };
        if (isCurrentTestSession(test) && !await humanPauseActive(test)) {
          botReply = PAUSE_SUPPORT_REPLY;
          const sent = await sendTestScopedReply(test.recipientUserId, PAUSE_SUPPORT_REPLY, 'AI_PAUSE_NOTICE', sendContext(test));
          deliveryStatus = sent ? 'SENT' : 'UNKNOWN';
          if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: PAUSE_SUPPORT_REPLY, timestamp: Date.now() });
        } else deliveryStatus = 'SUPPRESSED';
        return;
      }

      const generation = getConversationGeneration(safetyAliases(test));
      const canContinue = async () => isCurrentTestSession(test) && isCurrentSession(expressSession) &&
        getConversationGeneration(safetyAliases(test)) === generation && !await humanPauseActive(test);

      let committedWorkflowSession: import('../express-basic/types').ExpressBasicSession | undefined;
      const workflowSessionsToCancel: Array<{ sessionId: string; reason: string }> = [];
      await withSessionLock(expressSession.sessionId, async () => {
        if (!await canContinue()) {
          deliveryStatus = 'SUPPRESSED';
          detail = { reason: 'OUTBOUND_GUARD_OR_HUMAN_HANDOVER' };
          return;
        }
        const working = structuredClone(expressSession);
        const result = await (dependencies.processExpressBasic || processExpressBasic)(working, input.text, undefined, {
          channel: 'ZALO', deferTokenRegistry: true, shouldContinue: canContinue, receivedAt,
        });
        aiTrace = result.aiTrace;
        // Ops notification is a real external side effect; keep its dedupe
        // marker even if the sandbox turn is superseded before customer reply.
        if (working.opsNotification && !expressSession.opsNotification) {
          expressSession.opsNotification = working.opsNotification;
        }
        if (result.suppressed || !await canContinue()) {
          deliveryStatus = 'SUPPRESSED';
          detail = { reason: result.suppressed ? 'AI_PIPELINE_SUPPRESSED' : 'OUTBOUND_GUARD_OR_HUMAN_HANDOVER' };
          return;
        }

        if (result.geminiFailureCode) {
          if (!await canContinue()) {
            deliveryStatus = 'SUPPRESSED';
            detail = { reason: 'HUMAN_HANDOVER_SUPERSEDED_GEMINI_FAILURE' };
            return;
          }
          working.history = result.newOrder ? [] : working.history.slice(0, expressSession.history.length);
          working.history.push({ role: 'user', content: input.text });
          working.updatedAt = Date.now();
          if (result.newOrder && expressSession.status === 'CLOSED') {
            workflowSessionsToCancel.push({ sessionId: expressSession.sessionId, reason: 'NEW_ORDER' });
            expressSession = replaceClosedSessionWithNewOrder(expressSession, working);
          } else commitSessionChanges(expressSession, working);
          workflowSessionsToCancel.push({ sessionId: expressSession.sessionId, reason: 'GEMINI_FAILURE' });
          const fallbackReply = buildGeminiFailureReply(expressSession);

          const delivery = await pauseForGeminiFailure(test, () => {
            result.aiTrace?.steps.push({ node: 'session_pause', status: 'ok', reason: 'GEMINI_FAILURE', detail: { isPaused: test.isPaused, pauseReason: test.pauseReason, pausedAt: test.pausedAt, fallbackAttempted: true, scope: 'TEST_SANDBOX_SESSION' } });
            recordTestTrace(test, { source: 'CHAT', customerMessage: input.text, deliveryStatus: 'SUPPRESSED', aiTrace: result.aiTrace, detail: { reason: 'SESSION_PAUSED', pauseReason: test.pauseReason } });
          }, async () => {
            if (!await canContinue()) return false;
            botReply = fallbackReply;
            return (dependencies.sendTestScopedReply || sendTestScopedReply)(test.recipientUserId, fallbackReply, 'AI_PAUSE_NOTICE', sendContext(test, () => getConversationGeneration(safetyAliases(test)) === generation));
          });
          const sent = delivery.sent;
          deliveryStatus = sent ? 'SENT' : delivery.pauseCreated ? 'NOT_SENT' : 'SUPPRESSED';
          detail = { reason: 'GEMINI_FAILURE', code: result.geminiFailureCode, pauseCreated: delivery.pauseCreated, deliveryStatus };
          if (!delivery.pauseCreated) result.aiTrace?.steps.push({ node: 'session_pause', status: 'skip', reason: 'SESSION_ALREADY_PAUSED', detail: { pauseReason: test.pauseReason } });
          result.aiTrace?.steps.push({ node: 'gemini_failure_fallback', status: sent ? 'ok' : delivery.pauseCreated ? 'error' : 'skip', reason: sent ? 'FALLBACK_SENT' : delivery.pauseCreated ? 'FALLBACK_SEND_FAILED_OR_GUARD_BLOCKED' : 'FALLBACK_ALREADY_CLAIMED', detail: { deliveryStatus, pauseReason: test.pauseReason, messageLength: fallbackReply.length } });
          if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: fallbackReply, timestamp: Date.now(), aiTrace: result.aiTrace });
          if (input.messageId) storeIdempotentResult(expressSession.sessionId, input.messageId, { ...result, reply: deliveryStatus === 'SENT' ? fallbackReply : '', suppressed: deliveryStatus !== 'SENT' });
          console.warn(`[GEMINI_FAILURE_PAUSED] test_session=${test.id} code=${result.geminiFailureCode} delivery=${deliveryStatus}`);
          return;
        }

        applySpamAssessment(test, result.spamAssessment);
        // Keep the one-shot Ops delivery marker even when this test turn is
        // subsequently suppressed by the sandbox's anti-spam control.
        if (working.opsNotification) expressSession.opsNotification = working.opsNotification;
        const pauseReason = getPauseReason(test);
        if (pauseReason) {
          pauseConversation(test, pauseReason);
          botReply = PAUSE_SUPPORT_REPLY;
          detail = { reason: pauseReason, antiSpam: true };
          const sent = await sendTestScopedReply(test.recipientUserId, PAUSE_SUPPORT_REPLY, 'AI_PAUSE_NOTICE', sendContext(test, () => getConversationGeneration(safetyAliases(test)) === generation));
          deliveryStatus = sent ? 'SENT' : 'UNKNOWN';
          if (sent && isCurrentTestSession(test)) test.messages.push({ role: 'model', content: PAUSE_SUPPORT_REPLY, timestamp: Date.now() });
          return;
        }

        working.history = result.newOrder ? [] : working.history.slice(0, expressSession.history.length);
        working.history.push({ role: 'user', content: input.text });
        working.updatedAt = Date.now();
        if (result.newOrder && expressSession.status === 'CLOSED') {
          workflowSessionsToCancel.push({ sessionId: expressSession.sessionId, reason: 'NEW_ORDER' });
          expressSession = replaceClosedSessionWithNewOrder(expressSession, working);
        } else {
          commitSessionChanges(expressSession, working);
        }
        committedWorkflowSession = expressSession;
        if (!isCurrentTestSession(test) || !isCurrentSession(expressSession)) {
          deliveryStatus = 'SUPPRESSED';
          detail = { reason: 'SESSION_EXPIRED_BEFORE_SEND' };
          return;
        }
        if (!result.reply.trim() || !await canContinue()) {
          if (input.messageId) storeIdempotentResult(expressSession.sessionId, input.messageId, result);
          deliveryStatus = result.reply.trim() ? 'SUPPRESSED' : 'NOT_APPLICABLE';
          detail = { reason: result.reply.trim() ? 'OUTBOUND_GUARD_OR_HUMAN_HANDOVER' : 'EMPTY_REPLY' };
          return;
        }

        botReply = result.reply;
        const sent = await sendTestScopedReply(test.recipientUserId, result.reply, 'AI_REPLY', sendContext(test, () => getConversationGeneration(safetyAliases(test)) === generation));
        if (!sent) {
          deliveryStatus = 'UNKNOWN';
          detail = { reason: 'OUTBOUND_SEND_RESULT_UNKNOWN' };
          return;
        }
        acknowledgeFlowDelivery(expressSession, result.deliveryTransition);
        if (!await canContinue()) {
          deliveryStatus = 'SUPPRESSED';
          detail = { reason: 'SESSION_OR_GENERATION_CHANGED_AFTER_SEND' };
          return;
        }
        deliveryStatus = 'SENT';
        result.route = (expressSession.flow?.stage === 'WAITING_PRICE_ACCEPTANCE' || expressSession.flow?.stage === 'COLLECTING_CONTACTS') ? 'B' : 'A';
        result.stage = expressSession.flow?.stage;
        result.closed = expressSession.status === 'CLOSED';
        result.aiTrace?.steps.push({ node: result.deliveryTransition?.type === 'SUMMARY' ? 'summary_delivery' : 'quote_delivery', status: 'info', reason: 'ZALO_TEST_OUTBOUND_ACKNOWLEDGED', detail: { route: result.route, stage: result.stage, transition: result.deliveryTransition?.type ?? null } });
        expressSession.history.push({ role: 'model', content: result.reply });
        if (expressSession.history.length > 40) expressSession.history.splice(0, expressSession.history.length - 40);
        if (result.formPath) expressSession.formSent = true;
        expressSession.updatedAt = Date.now();
        test.messages.push({ role: 'model', content: result.reply, timestamp: Date.now(), aiTrace: result.aiTrace });
        if (input.messageId) storeIdempotentResult(expressSession.sessionId, input.messageId, { ...result, formSent: expressSession.formSent });
      });
      for (const pending of workflowSessionsToCancel) await quoteWorkflow.cancel(pending.sessionId, pending.reason);
      if (committedWorkflowSession) {
        if (test.isPaused || committedWorkflowSession.status !== 'ACTIVE') {
          await quoteWorkflow.cancel(committedWorkflowSession.sessionId, test.pauseReason || 'TEST_SESSION_PAUSED_OR_CLOSED');
        } else {
          await quoteWorkflow.updateDraft(committedWorkflowSession);
        }
      }
    } catch (error) {
      deliveryStatus = 'NOT_SENT';
      detail = { reason: 'GEMINI_OR_PIPELINE_ERROR', error: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      recordTestTrace(test, {
        source: 'CHAT', customerMessage: input.text,
        ...(botReply ? { botReply } : {}), deliveryStatus,
        ...(aiTrace !== undefined ? { aiTrace } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    }
  });
  return true;
}
