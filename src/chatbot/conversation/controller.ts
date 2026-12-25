import { sendSessionLimitNotice, sendPauseNotice, sendChatbotReply } from '../../modules/zalo/messaging/notifications/chatbot';
import { supplierState } from '../../modules/supplier/state';
import { findRegisteredStaffIds } from '../../modules/supplier/supplier-registration';
import { databaseState } from '../../database/connection';
import { getLinkedZaloIds, linkZaloIds, wasRecentlySentByBot } from '../../modules/zalo/messaging/outbound-tracking';
import { classifyZaloEvent, normalizeZaloId } from '../../modules/zalo/event-classifier';
import { ZALO_IMAGE_UNSUPPORTED_REPLY } from '../../modules/zalo/media-rules';
import { handleOAIntervention } from './handover/service';
import { clearExpiredHumanPauseForIds, getHumanPauseUntil, HUMAN_PAUSE_MS, setHumanPauseUntil } from './handover/pause';
import { handleSupplierCommand } from '../../modules/supplier/commands';
import { inMemoryCustomers } from '../../modules/customer/state';
import { ensureActiveChatSession, findExistingConversationSession, persistConversationSession, saveSessionsCache } from './service';
import { handlePartnerZaloMessage } from './orchestrator';
import { logZaloEvent } from '../../modules/zalo/events';
import { recordCrmInteraction, touchCustomerLastInteraction } from '../../modules/customer/service';
import { randomUUID } from 'node:crypto';
import { applySpamAssessment, ensureConversationControl, getPauseReason, MAX_CONSECUTIVE_SPAM, MAX_CUSTOMER_MESSAGES, PAUSE_SUPPORT_REPLY, pauseConversation, pauseForGeminiFailure, recordCustomerMessage, withKeyedSerialLock } from './control';
import { conversationLocks, getConversationGeneration } from './locks';
import { processExpressBasic } from '../express-basic/service';
import { buildGeminiFailureReply } from '../express-basic/failure-reply';
import { commitSessionChanges, getIdempotentResult, getOrCreateZaloSession, replaceClosedSessionWithNewOrder, resetZaloSession, storeIdempotentResult, withSessionLock } from '../express-basic/session';
import type { ExpressSessionOwner } from '../express-basic/types';
import { expressDraftToCrmInfo } from '../express-basic/crm-adapter';
import { acknowledgeFlowDelivery } from '../express-basic/flow';
import { routeTestMessage } from './test-controller';
import type { AITrace } from '../../shared/types';
import { zaloQuoteWorkflow } from '../express-basic/quote-workflow/zalo';
import type { QuoteWorkflowService } from '../express-basic/quote-workflow/service';

const processedInboundZaloMessages = new Map<string, number>();
const INBOUND_ZALO_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PROCESSED_ZALO_MESSAGES = 20_000;

function isDuplicateInboundZaloMessage(userId: string, rawMessageId: unknown): boolean {
  const messageId = String(rawMessageId ?? '').trim();
  if (!messageId) return false;

  const now = Date.now();
  for (const [key, expiresAt] of processedInboundZaloMessages) {
    if (expiresAt > now) break;
    processedInboundZaloMessages.delete(key);
  }

  const key = `${userId}:${messageId}`;
  if (processedInboundZaloMessages.has(key)) return true;
  if (processedInboundZaloMessages.size >= MAX_PROCESSED_ZALO_MESSAGES) {
    const oldestKey = processedInboundZaloMessages.keys().next().value;
    if (oldestKey) processedInboundZaloMessages.delete(oldestKey);
  }
  processedInboundZaloMessages.set(key, now + INBOUND_ZALO_DEDUPE_TTL_MS);
  return false;
}

export async function handleZaloConversationEvent(
  payload: any,
  auth: { authenticated?: boolean } = {},
  dependencies: { processExpressBasic?: typeof processExpressBasic; sendPauseNotice?: typeof sendPauseNotice; sendChatbotReply?: typeof sendChatbotReply; quoteWorkflow?: QuoteWorkflowService } = {},
): Promise<void> {
  const quoteWorkflow = dependencies.quoteWorkflow || zaloQuoteWorkflow;
  const inboundReceivedAt = Date.now();
  const { event_name, user_id_by_app, sender, recipient, message } = payload || {};
  const eventSource = classifyZaloEvent(payload);
  if (eventSource === 'OA_ADMIN') {
    if (!auth.authenticated) {
      console.warn(`[ZALO_EVENT] type=${String(event_name || 'unknown')} source=OA_ADMIN authenticated=false action=ignored`);
      return;
    }
    await handleOAIntervention({
      eventName: String(event_name),
      adminId: normalizeZaloId(sender?.admin_id),
      recipient,
      userIdByApp: user_id_by_app,
      message,
      timestamp: payload?.timestamp,
      oaId: payload?.oa_id || sender?.id,
    });
    return;
  }
  if (eventSource === 'OA_API_OR_UNKNOWN') {
    const customerId = normalizeZaloId(recipient?.id);
    const messageId = normalizeZaloId(message?.msg_id);
    const isKnownBot = customerId ? wasRecentlySentByBot(customerId, String(message?.text || ''), messageId || undefined) : false;
    console.info(`[OA_OUTBOUND] source=${isKnownBot ? 'BOT' : 'API_OR_UNKNOWN'} customer_present=${Boolean(customerId)} message_id_present=${Boolean(messageId)} human_pause=false`);
    return;
  }
  if (eventSource === 'STATUS_EVENT' || eventSource === 'UNKNOWN') {
    console.info(`[ZALO_EVENT] type=${String(event_name || 'unknown')} source=${eventSource} action=ignored`);
    return;
  }

  const userId = normalizeZaloId(user_id_by_app) || normalizeZaloId(sender?.id) || '';
  const rawUserText = message?.text;
  const normalizedEventName = typeof event_name === 'string' ? event_name.trim().toLowerCase() : '';
  const isInboundUserEvent = typeof event_name === 'string' && /^user_send_(?:text|image|file|sticker|video|gif|audio|voice)$/i.test(event_name);
  const isStickerOrGif = normalizedEventName === 'user_send_sticker' || normalizedEventName === 'user_send_gif';
  const isImageOnly = normalizedEventName === 'user_send_image' && !(typeof rawUserText === 'string' && rawUserText.trim());
  const userText = typeof rawUserText === 'string' && rawUserText.trim()
    ? rawUserText
    : isInboundUserEvent && !isImageOnly
      ? '[Khách gửi hình ảnh/tệp đính kèm; hệ thống chưa trích xuất được nội dung]'
      : '';
  const replyToMsgId = message?.reply_to?.msg_id ? String(message.reply_to.msg_id) : undefined;

  if (isInboundUserEvent && userId && (userText || isImageOnly)) {
    if (isDuplicateInboundZaloMessage(userId, message?.msg_id)) {
      console.info(`[Zalo OA] Ignored duplicate inbound message ${String(message?.msg_id)}`);
      return;
    }

    // Track real inbound user_send_* activity before branching into #test/#ops/#supplier/quote/staff handlers.
    void touchCustomerLastInteraction(userId, inboundReceivedAt);

    if (isStickerOrGif) {
      const mediaLabel = normalizedEventName === 'user_send_sticker' ? 'sticker' : 'GIF';
      await recordCrmInteraction(userId, 'user', `[Khách gửi ${mediaLabel}]`);
      return;
    }

    // Test commands and active sandbox messages are routed before any NORMAL
    // 24-hour session, CRM, or alias-linking state is read or mutated.
    const trimmed = userText?.trim() || '';
    const testCommand = trimmed.toLowerCase();
    const oaId = normalizeZaloId(payload?.oa_id) || normalizeZaloId(recipient?.id);
    const authenticatedAliases = [...new Set([
      normalizeZaloId(user_id_by_app),
      normalizeZaloId(sender?.id),
    ].filter(Boolean))];
    if (testCommand === '#test' || testCommand === '#endtest') {
      if (!auth.authenticated || !oaId || !authenticatedAliases.length) return;
    }
    if (auth.authenticated && oaId && authenticatedAliases.length) {
      const testHandled = await routeTestMessage({
        oaId,
        customerId: userId,
        recipientUserId: normalizeZaloId(sender?.id) || userId,
        aliases: authenticatedAliases,
        text: userText || '',
        messageId: String(message?.msg_id || '').trim(),
        receivedAt: inboundReceivedAt,
        ...(isImageOnly ? { mediaType: 'IMAGE' as const } : {}),
      });
      if (testHandled) return;
    }

    // For an inbound customer message, recipient.id is the shared OA identity, not another ID for the customer.
    // Linking it would make every customer appear aliased to a linked Ops/supplier account.
    linkZaloIds(user_id_by_app, sender?.id);
    const allLinkedIds = getLinkedZaloIds(userId);
    await withKeyedSerialLock(conversationLocks, `zalo:${[...allLinkedIds].sort().join('|')}`, async () => {
    const startGeneration = getConversationGeneration(allLinkedIds);
    let activeConversationSessionId: string | null = null;
    const generationStillCurrent = async (stage: string): Promise<boolean> => {
      const currentAliases = Array.from(new Set([...allLinkedIds, ...getLinkedZaloIds(userId)]));
      const pauseUntil = await getHumanPauseUntil(currentAliases);
      const conversationMissing = Boolean(activeConversationSessionId && !findExistingConversationSession(currentAliases, activeConversationSessionId));
      if (getConversationGeneration(currentAliases) !== startGeneration || (pauseUntil && pauseUntil > Date.now()) || conversationMissing) {
        console.info(`[HUMAN_PAUSE_SKIP] stage=${stage} customer=${userId}`);
        if (stage.includes('AFTER') || stage.includes('IN_FLIGHT') || stage === 'BEFORE_SEND') {
          console.info(`[HUMAN_PAUSE_DROP_AI_RESULT] stage=${stage} customer=${userId}`);
        }
        return false;
      }
      return true;
    };
    logZaloEvent('incoming_webhook', `Khách hàng ${userId} gửi tin nhắn`, {
      event_name,
      userId,
      msgId: message?.msg_id,
      replyToMsgId,
    });
    console.log(`[Zalo OA] Incoming message from user ${userId}; event=${event_name || 'unknown'}`);
    try {
      const trimmed = userText?.trim() || '';
      const now = Date.now();
      const messageId = String(message?.msg_id || '').trim();
      const humanTakeoverBeforeSessionRestore = allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover);
      const { session } = ensureActiveChatSession(userId, { linkedIds: allLinkedIds, initialInfo: {} });
      if (isImageOnly && humanTakeoverBeforeSessionRestore) {
        session.humanTakeover = true;
        for (const id of allLinkedIds) {
          const customer = inMemoryCustomers.get(id);
          if (customer) customer.human_takeover = true;
        }
      }
      activeConversationSessionId = session.sessionId || null;
      ensureConversationControl(session);
      const oaId = normalizeZaloId(payload?.oa_id) || normalizeZaloId(recipient?.id) || 'default-oa';
      const conversationSessionId = String(session.sessionId || '');
      const expressOwner: Extract<ExpressSessionOwner, { channel: 'ZALO' }> = {
        channel: 'ZALO', oaId, customerId: userId, recipientUserId: userId, conversationSessionId,
      };
      const expressSessionResult = getOrCreateZaloSession(expressOwner, allLinkedIds);
      let expressSession = expressSessionResult.session;
      if (expressSessionResult.isNewSession && session.history.length) {
        expressSession.history = session.history.slice(-20).map((entry) => ({ role: entry.role, content: entry.content }));
      }
      if (messageId && session.processedCustomerMessageIds.includes(messageId)) {
        console.info(`[Zalo OA] Ignored persisted duplicate customer message ${messageId} for ${userId}`);
        return;
      }

      if (isImageOnly) {
        if (messageId) {
          session.processedCustomerMessageIds.push(messageId);
          if (session.processedCustomerMessageIds.length > 200) session.processedCustomerMessageIds.splice(0, session.processedCustomerMessageIds.length - 200);
        }
        saveSessionsCache();
        // Keep a CRM record of the received media without adding a media marker
        // to the conversation history that can later be supplied to GE1.
        session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
        await recordCrmInteraction(userId, 'user', '[Khách gửi hình ảnh]', session.currentInfo, undefined, session.sessionId);

        const activePauseUntil = await getHumanPauseUntil(allLinkedIds);
        const humanTakeover = Boolean(activePauseUntil && activePauseUntil > now) || humanTakeoverBeforeSessionRestore || session.humanTakeover || allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover);
        if (session.isPaused || humanTakeover) {
          console.info(`[ZALO_IMAGE_RULE] customer=${userId} action=suppressed reason=${session.isPaused ? 'SESSION_PAUSED' : 'HUMAN_HANDOVER'}`);
          return;
        }

        if (!await generationStillCurrent('BEFORE_IMAGE_RULE_REPLY')) return;
        const sent = await (dependencies.sendChatbotReply || sendChatbotReply)(userId, ZALO_IMAGE_UNSUPPORTED_REPLY);
        if (sent && await generationStillCurrent('AFTER_IMAGE_RULE_REPLY')) {
          session.history.push({ role: 'model', content: ZALO_IMAGE_UNSUPPORTED_REPLY });
          session.lastBotMessageAt = Date.now();
          expressSession.history.push({ role: 'model', content: ZALO_IMAGE_UNSUPPORTED_REPLY });
          expressSession.updatedAt = Date.now();
          saveSessionsCache();
          await recordCrmInteraction(userId, 'bot', ZALO_IMAGE_UNSUPPORTED_REPLY, session.currentInfo, 'ShipBot AI (Rule Base)', session.sessionId);
        }
        console.info(`[ZALO_IMAGE_RULE] customer=${userId} action=reply sent=${sent}`);
        return;
      }

      // Handover takes precedence over #test, #endtest, staff routing, spam and
      // session limits. Customer activity renews the rolling 30-minute deadline
      // but cannot trigger an outbound message or AI work.
      const activePauseUntil = await getHumanPauseUntil(allLinkedIds);
      if (activePauseUntil && activePauseUntil > now) {
        await quoteWorkflow.cancel(expressSession.sessionId, 'HUMAN_TAKEOVER');
        if (messageId) {
          session.processedCustomerMessageIds.push(messageId);
          if (session.processedCustomerMessageIds.length > 200) session.processedCustomerMessageIds.splice(0, session.processedCustomerMessageIds.length - 200);
        }
        session.lastActive = now;
        session.lastCustomerMessageAt = now;
        session.idleFollowUpSent = true;
        session.humanTakeover = true;
        session.humanTakeoverBy = session.humanTakeoverBy || 'Tư vấn viên (Zalo OA)';
        session.history.push({ role: 'user', content: userText });
        expressSession.history.push({ role: 'user', content: userText });
        expressSession.updatedAt = now;
        const renewedUntil = await setHumanPauseUntil(allLinkedIds, now + HUMAN_PAUSE_MS);
        session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        console.info(`[HUMAN_PAUSE_EXTENDED] reason=CUSTOMER_ACTIVITY customer=${userId} message_id=${messageId || 'none'} until=${new Date(renewedUntil).toISOString()} outbound=false`);
        return;
      }
      if (session.humanTakeover || allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover)) {
        session.humanTakeover = false;
        session.humanTakeoverBy = undefined;
        session.humanTakeoverAt = undefined;
        await clearExpiredHumanPauseForIds(allLinkedIds, now);
      }

      if (await handleSupplierCommand(userId, trimmed)) return;

      // 1b. RULE-BASE SUPPLIER QUOTE REPLY (BGDDMM-NNN: price) — no AI/LLM
      const supplierQuoteResult = await quoteWorkflow.handleSupplierQuoteReply({
        supplierUserId: userId,
        messageText: trimmed,
        receivedAt: inboundReceivedAt,
      });
      if (supplierQuoteResult.handled) {
        return;
      }

      // 2. ĐỐI TÁC ĐIỀU PHỐI (DCE OPS CẤP 1 HOẶC CSĐT CẤP 2) PHẢN HỒI BÁO GIÁ / HỎI LẠI / TỪ CHỐI / SĐT TÀI XẾ
      const partnerResult = await handlePartnerZaloMessage({
        userIds: allLinkedIds,
        primaryUserId: userId,
        messageText: trimmed,
        replyToMsgId,
      });
      if (partnerResult.handled) {
        return;
      }

      // A linked Ops/supplier account may send free-form messages that are not
      // commands or a reply to a pending order. Never route those messages into
      // the customer chatbot as if the staff member were a customer.
      let registeredStaffIds: Set<string>;
      try {
        registeredStaffIds = await findRegisteredStaffIds(databaseState, allLinkedIds);
      } catch (error: any) {
        console.error(`[STAFF_ROLE_LOOKUP_FAILED] user=${userId} action=fail_closed error=${error?.message || error}`);
        return;
      }
      const compatibilityStaffIds = new Set(
        [supplierState.dceOpsUserId, supplierState.defaultSupplierUserId]
          .map((id) => String(id || '').trim())
          .filter(Boolean),
      );
      if (allLinkedIds.some((id) => registeredStaffIds.has(id) || compatibilityStaffIds.has(id))) {
        console.info(`[Staff Message] Ignored unmatched message from registered Ops/Supplier account ${userId}`);
        return;
      }

      // GEMINI_FAILURE and other terminal session pauses suppress every
      // automated customer response, including partner/order command handlers.
      if (session.isPaused) {
        await quoteWorkflow.cancel(expressSession.sessionId, 'CONVERSATION_PAUSED');
        const pausedMessage = recordCustomerMessage(session, messageId);
        if (pausedMessage.duplicate) return;
        session.lastActive = now;
        session.lastCustomerMessageAt = now;
        session.idleFollowUpSent = true;
        session.history.push({ role: 'user', content: userText });
        expressSession.history.push({ role: 'user', content: userText });
        expressSession.updatedAt = now;
        session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        console.info(`[CHAT_PAUSED_SKIP] customer=${userId} message_id=${messageId || 'none'} reason=${session.pauseReason}`);
        return;
      }

      const isResetOrder = /^(?:tạo\s*đơn\s*mới|đơn\s*mới|làm\s*lại|reset)\b/i.test(trimmed);
      if (isResetOrder && session.expressBasicSummaryStatus) {
        delete session.expressBasicSummaryStatus;
        delete session.expressBasicSummaryAt;
        session.currentInfo = {};
        session.history = [];
        saveSessionsCache();
      }
      // 3. PHIÊN CHAT CỐ ĐỊNH 24H CHO KHÁCH HÀNG ZALO OA; khách chọn nhóm rồi chọn nhánh con
      if (!await generationStillCurrent('BEFORE_AI')) return;
      if (!session.isPaused && session.customerMessageCount >= MAX_CUSTOMER_MESSAGES) {
        await quoteWorkflow.cancel(expressSession.sessionId, 'MESSAGE_LIMIT_REACHED');
        if (messageId) session.processedCustomerMessageIds.push(messageId);
        pauseConversation(session, 'MESSAGE_LIMIT_REACHED');
        session.lastActive = now; session.lastCustomerMessageAt = now;
        session.history.push({ role: 'user', content: userText });
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        saveSessionsCache();
        const sent = await sendSessionLimitNotice(userId, PAUSE_SUPPORT_REPLY);
        if (sent) {
          session.history.push({ role: 'model', content: PAUSE_SUPPORT_REPLY });
          session.lastBotMessageAt = Date.now();
          saveSessionsCache();
          await recordCrmInteraction(userId, 'bot', PAUSE_SUPPORT_REPLY, session.currentInfo, 'ShipBot AI (Phiên đã tạm dừng)', session.sessionId, { source: 'rule', steps: [{ node: 'session_control', status: 'ok', reason: 'MESSAGE_LIMIT_RECOVERY', detail: { messageLimit: { count: session.customerMessageCount, max: MAX_CUSTOMER_MESSAGES }, sessionControl: { isPaused: true, pauseReason: session.pauseReason }, noticeSent: true } }] });
        }
        console.info(`[Chat Pause] customer=${userId} reason=MESSAGE_LIMIT_RECOVERY message_count=${session.customerMessageCount}; notice_sent=${sent}`);
        return;
      }
      const countResult = recordCustomerMessage(session, messageId);
      if (countResult.duplicate) return;
      if (!countResult.counted) return;
      saveSessionsCache();

      if (isResetOrder && !session.humanTakeover) {
        await quoteWorkflow.cancel(expressSession.sessionId, 'CUSTOMER_RESET');
        expressSession = await resetZaloSession(expressOwner, allLinkedIds);
        session.history = [];
        session.currentInfo = {};
      }

      // The pause is independent of the 24-hour chat session. Once its deadline
      // has passed, clear old takeover flags before processing this new message.
      if (session.humanTakeover || allLinkedIds.some((id) => inMemoryCustomers.get(id)?.human_takeover)) {
        session.humanTakeover = false;
        session.humanTakeoverBy = undefined;
        session.humanTakeoverAt = undefined;
        await clearExpiredHumanPauseForIds(allLinkedIds, now);
      }

      session.lastActive = Date.now();
      session.lastCustomerMessageAt = Date.now();
      session.idleFollowUpSent = false;

      let committedWorkflowSession: typeof expressSession | undefined;
      const workflowSessionsToCancel: Array<{ sessionId: string; reason: string }> = [];
      await withSessionLock(expressSession.sessionId, async () => {
        if (!await generationStillCurrent('BEFORE_EXPRESS_BASIC')) return;
        const cached = messageId
          ? getIdempotentResult(expressSession.sessionId, messageId)
          : undefined;
        if (cached) {
          console.info(`[Express Basic Zalo] Idempotent replay ignored session=${expressSession.sessionId} message_id=${messageId}`);
          return;
        }

        const historyLength = expressSession.history.length;
        const working = structuredClone(expressSession);
        const result = await (dependencies.processExpressBasic || processExpressBasic)(working, userText, undefined, {
          channel: 'ZALO',
          deferTokenRegistry: true,
          shouldContinue: () => generationStillCurrent('EXPRESS_BASIC_IN_FLIGHT'),
          receivedAt: inboundReceivedAt,
        });
        // The Ops send is an external side effect. Preserve its one-shot marker
        // even if a generation/handover guard discards the rest of this turn.
        if (working.opsNotification && !expressSession.opsNotification) {
          expressSession.opsNotification = working.opsNotification;
          saveSessionsCache();
        }
        if (result.suppressed || !await generationStillCurrent('AFTER_EXPRESS_BASIC')) {
          console.info(`[Express Basic Zalo] Result discarded session=${expressSession.sessionId} reason=HUMAN_HANDOVER_OR_SESSION_SUPERSEDED`);
          return;
        }

        if (result.geminiFailureCode) {
          if (!await generationStillCurrent('BEFORE_GEMINI_FAILURE_PAUSE')) {
            console.info(`[GEMINI_FAILURE_PAUSE_SKIPPED] customer=${userId} reason=HUMAN_HANDOVER_ACTIVE`);
            return;
          }
          // Commit any fields accepted by Rule Base before Gemini's later response failed.
          working.history = result.newOrder ? [] : working.history.slice(0, historyLength);
          working.history.push({ role: 'user', content: userText });
          working.updatedAt = Date.now();
          if (result.newOrder && expressSession.status === 'CLOSED') {
            workflowSessionsToCancel.push({ sessionId: expressSession.sessionId, reason: 'NEW_ORDER' });
            expressSession = replaceClosedSessionWithNewOrder(expressSession, working);
          } else commitSessionChanges(expressSession, working);
          committedWorkflowSession = expressSession;
          const fallbackReply = buildGeminiFailureReply(expressSession);
          session.history.push({ role: 'user', content: userText });
          session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
          session.lastActive = Date.now();
          session.idleFollowUpSent = true;
          await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);

          const aiTrace: AITrace = result.aiTrace || { source: 'error', reason: 'GEMINI_FAILURE', elapsedMs: 0, steps: [] };
          aiTrace.steps ||= [];
          const delivery = await pauseForGeminiFailure(session, () => {
            aiTrace.steps.push({ node: 'session_pause', status: 'ok', reason: 'GEMINI_FAILURE', detail: { isPaused: session.isPaused, pauseReason: session.pauseReason, pausedAt: session.pausedAt, fallbackAttempted: true, scope: 'FIXED_24H_SESSION' } });
            saveSessionsCache();
          }, async () => {
            if (!await generationStillCurrent('BEFORE_GEMINI_FAILURE_FALLBACK')) return false;
            return (dependencies.sendPauseNotice || sendPauseNotice)(userId, fallbackReply);
          });
          const sent = delivery.sent;
          if (!delivery.pauseCreated) aiTrace.steps.push({ node: 'session_pause', status: 'skip', reason: 'SESSION_ALREADY_PAUSED', detail: { pauseReason: session.pauseReason } });
          aiTrace.steps.push({ node: 'gemini_failure_fallback', status: sent ? 'ok' : 'error', reason: sent ? 'FALLBACK_SENT' : delivery.pauseCreated ? 'FALLBACK_SEND_FAILED_OR_GUARD_BLOCKED' : 'FALLBACK_ALREADY_CLAIMED', detail: { deliveryStatus: sent ? 'SENT' : 'NOT_SENT', pauseReason: session.pauseReason, messageLength: fallbackReply.length } });
          if (sent) {
            expressSession.history.push({ role: 'model', content: fallbackReply });
            if (expressSession.history.length > 40) expressSession.history.splice(0, expressSession.history.length - 40);
            expressSession.updatedAt = Date.now();
            session.history.push({ role: 'model', content: fallbackReply });
            session.lastBotMessageAt = Date.now();
            saveSessionsCache();
            await recordCrmInteraction(userId, 'bot', fallbackReply, session.currentInfo, 'ShipBot AI (Gemini failure handover)', session.sessionId, aiTrace);
          } else {
            logZaloEvent('error', `[GEMINI_FAILURE_FALLBACK] customer=${userId} code=${result.geminiFailureCode} delivery=NOT_SENT; session remains paused`);
          }
          if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, { ...result, reply: sent ? fallbackReply : '', suppressed: !sent });
          console.warn(`[GEMINI_FAILURE_PAUSED] customer=${userId} code=${result.geminiFailureCode} fallback_sent=${sent}`);
          return;
        }

        const spam = applySpamAssessment(session, result.spamAssessment);
        const pauseReason = getPauseReason(session);
        if (!result.aiTrace) result.aiTrace = { source: 'rule', reason: 'EXPRESS_BASIC_SESSION_CONTROL', elapsedMs: 0, steps: [] };
        const aiTrace = result.aiTrace;
        aiTrace.steps ||= [];
        aiTrace.steps.push({
          node: 'session_control',
          status: pauseReason ? 'ok' : spam.valid ? 'info' : 'error',
          reason: pauseReason || (spam.valid ? 'SESSION_CONTINUES' : 'NO_VALID_GEMINI_ASSESSMENT'),
          detail: {
            spamDetection: { isSpam: spam.isSpam, reason: spam.reason, countBefore: spam.countBefore, countAfter: spam.countAfter },
            messageLimit: { count: session.customerMessageCount, max: MAX_CUSTOMER_MESSAGES },
            sessionControl: { isPaused: Boolean(pauseReason), pauseReason: pauseReason || null },
          },
        });

        const committed = pauseReason && spam.isSpam
          ? structuredClone(expressSession)
          : working;
        // Ops delivery is an external side effect performed by Express Basic.
        // Preserve its idempotency marker even if anti-spam discards the draft.
        if (working.opsNotification) committed.opsNotification = working.opsNotification;
        committed.history = result.newOrder ? [] : committed.history.slice(0, historyLength);
        committed.history.push({ role: 'user', content: userText });
        committed.updatedAt = Date.now();
        if (result.newOrder && !(pauseReason && spam.isSpam)) {
          workflowSessionsToCancel.push({ sessionId: expressSession.sessionId, reason: 'NEW_ORDER' });
          expressSession = replaceClosedSessionWithNewOrder(expressSession, committed);
        } else {
          commitSessionChanges(expressSession, committed);
        }
        committedWorkflowSession = expressSession;
        session.history.push({ role: 'user', content: userText });
        session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
        let summaryPendingDurable = true;
        if (result.deliveryTransition?.type === 'SUMMARY') {
          session.expressBasicSummaryStatus = 'PENDING';
          session.expressBasicSummaryAt = Date.now();
          summaryPendingDurable = await persistConversationSession(allLinkedIds);
        }
        await recordCrmInteraction(userId, 'user', userText, session.currentInfo, undefined, session.sessionId);
        session.lastActive = Date.now();
        saveSessionsCache();

        if (pauseReason) {
          pauseConversation(session, pauseReason);
          session.idleFollowUpSent = true;
          if (!await generationStillCurrent('BEFORE_PAUSE_NOTICE')) return;
          const sent = await sendPauseNotice(userId, PAUSE_SUPPORT_REPLY);
          if (sent) {
            expressSession.history.push({ role: 'model', content: PAUSE_SUPPORT_REPLY });
            expressSession.updatedAt = Date.now();
            session.history.push({ role: 'model', content: PAUSE_SUPPORT_REPLY });
            session.lastBotMessageAt = Date.now();
            aiTrace.steps.push({ node: 'session_pause', status: 'ok', reason: pauseReason, detail: { messageSentOnce: true, pausedAt: session.pausedAt, scope: 'FIXED_24H_SESSION' } });
            saveSessionsCache();
            await recordCrmInteraction(userId, 'bot', PAUSE_SUPPORT_REPLY, session.currentInfo, 'ShipBot AI (Phiên đã tạm dừng)', session.sessionId, aiTrace);
          }
          console.info(`[Chat Pause] customer=${userId} reason=${pauseReason} message_count=${session.customerMessageCount} spam_count=${session.consecutiveSpamCount}; notice_sent=${sent}`);
          if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, { ...result, reply: sent ? PAUSE_SUPPORT_REPLY : '', suppressed: !sent });
          return;
        }

        if (result.deliveryTransition?.type === 'SUMMARY' && !summaryPendingDurable) {
          result.aiTrace?.steps.push({ node: 'summary_delivery', status: 'error', reason: 'SUMMARY_LOCK_NOT_DURABLY_PERSISTED', detail: { outboundAttempted: false } });
          if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, { ...result, reply: '', suppressed: true });
          return;
        }

        if (result.reply.trim()) {
          if (!await generationStillCurrent('BEFORE_SEND')) return;
          if (result.deliveryTransition?.type === 'PAYMENT_GUIDE') {
            if (expressSession.paymentGuideDelivery && expressSession.paymentGuideDelivery.status !== 'FAILED') {
              console.info(`[Express Basic Zalo] Payment guide suppressed session=${expressSession.sessionId} status=${expressSession.paymentGuideDelivery.status}`);
              if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, { ...result, reply: '', suppressed: true });
              return;
            }
            expressSession.paymentGuideDelivery = {
              status: 'SENDING',
              quoteVersion: result.deliveryTransition.quoteVersion,
              updatedAt: Date.now(),
            };
            saveSessionsCache();
          }
          const sent = await sendChatbotReply(userId, result.reply);
          if (sent) {
            acknowledgeFlowDelivery(expressSession, result.deliveryTransition);
            if (result.deliveryTransition?.type === 'SUMMARY' && expressSession.flow?.stage === 'COMPLETED') {
              session.expressBasicSummaryStatus = 'COMPLETED';
              session.expressBasicSummaryAt = Date.now();
              await persistConversationSession(allLinkedIds);
            }
            if (!await generationStillCurrent('AFTER_SEND')) return;
            result.route = result.deliveryTransition?.type === 'SUMMARY' ? 'A' : (expressSession.flow?.stage === 'WAITING_PRICE_ACCEPTANCE' || expressSession.flow?.stage === 'COLLECTING_CONTACTS') ? 'B' : 'A';
            result.stage = expressSession.flow?.stage;
            result.closed = expressSession.status === 'CLOSED';
            result.aiTrace?.steps.push({ node: result.deliveryTransition?.type === 'SUMMARY' ? 'summary_delivery' : result.deliveryTransition?.type === 'PAYMENT_GUIDE' ? 'payment_guide_delivery' : 'quote_delivery', status: 'info', reason: result.deliveryTransition ? 'ZALO_OUTBOUND_ACKNOWLEDGED' : 'NO_FLOW_TRANSITION', detail: { route: result.route, stage: result.stage, transition: result.deliveryTransition?.type ?? null } });
            expressSession.history.push({ role: 'model', content: result.reply });
            if (result.formPath) expressSession.formSent = true;
            expressSession.updatedAt = Date.now();
            session.history.push({ role: 'model', content: result.reply });
            session.lastBotMessageAt = Date.now();
            session.currentInfo = expressDraftToCrmInfo(expressSession.draft);
            saveSessionsCache();
            const delivered = { ...result, formSent: expressSession.formSent };
            if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, delivered);
            await recordCrmInteraction(userId, 'bot', result.reply, session.currentInfo, 'ShipBot AI · Express Basic', session.sessionId, aiTrace);
          } else {
            if (result.deliveryTransition?.type === 'SUMMARY') {
              session.expressBasicSummaryStatus = 'UNKNOWN';
              session.expressBasicSummaryAt = Date.now();
              await persistConversationSession(allLinkedIds);
            }
            if (result.deliveryTransition?.type === 'PAYMENT_GUIDE') {
              expressSession.paymentGuideDelivery = {
                status: 'UNKNOWN',
                quoteVersion: result.deliveryTransition.quoteVersion,
                updatedAt: Date.now(),
              };
              saveSessionsCache();
            }
            console.info(`[Express Basic Zalo] Reply not delivered session=${expressSession.sessionId} formSent=false`);
            if (messageId) storeIdempotentResult(expressSession.sessionId, messageId, { ...result, reply: '', formSent: expressSession.formSent, suppressed: true });
          }
        } else if (messageId) {
          storeIdempotentResult(expressSession.sessionId, messageId, result);
        }
      });
      for (const pending of workflowSessionsToCancel) await quoteWorkflow.cancel(pending.sessionId, pending.reason);
      if (committedWorkflowSession) {
        if (session.isPaused || session.humanTakeover) {
          await quoteWorkflow.cancel(committedWorkflowSession.sessionId, session.pauseReason || 'CONVERSATION_PAUSED');
        } else {
          await quoteWorkflow.updateDraft(committedWorkflowSession);
        }
      }
    } catch (err: any) {
      logZaloEvent('error', `Lỗi xử lý tin nhắn của user ${userId}: ${err?.message}`);
      console.error('[Zalo OA] Error processing chat reply:', err?.message);
    }
    });
  }
}
