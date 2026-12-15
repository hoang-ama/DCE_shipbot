import { sendQuoteCompletionPrompt, sendManualCustomerMessage } from '../zalo/messaging/notifications/customer';
import { Router, Request, Response } from 'express';
import { databaseState } from '../../database/connection';
import { inMemoryCustomers, inMemoryMessages } from './state';
import { zaloUserSessions } from '../../chatbot/conversation/state';
import { ensureActiveChatSession, saveSessionsCache } from '../../chatbot/conversation/service';
import { recordCrmInteraction } from './service';
import { logZaloEvent } from '../zalo/events';
import { getLinkedZaloIds } from '../zalo/messaging/outbound-tracking';
import { clearHumanPause, HUMAN_PAUSE_MS, setHumanPauseUntil } from '../../chatbot/conversation/handover/pause';
import { invalidateConversationGeneration } from '../../chatbot/conversation/locks';
import { getZaloSessionForCrm, isCurrentSession, withSessionLock } from '../../chatbot/express-basic/session';
import { getDraft, getDraftVersion } from '../../chatbot/express-basic/draft';
import { buildPublicQuoteHistory, getCurrentValidation } from '../../chatbot/express-basic/pricing/service';
import { getTestExpressSession } from '../../chatbot/express-basic/session';
import { getCurrentValidation as getTestValidation } from '../../chatbot/express-basic/pricing/service';
import { listActiveTestSessions } from '../../chatbot/conversation/test-session';

export const router = Router();

function redactTestSecrets<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/([?&]t=)[a-f0-9]{64}(?=[&#\s]|$)/giu, '$1[REDACTED]') as T;
  if (Array.isArray(value)) return value.map(redactTestSecrets) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactTestSecrets(item)])) as T;
  }
  return value;
}

router.get('/api/crm/test-sessions', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const now = Date.now();
  return res.json(listActiveTestSessions().map((test) => ({
    id: test.id,
    customerId: test.customerId,
    createdAt: test.createdAt,
    expiresAt: test.expiresAt,
    expiresInMs: Math.max(0, test.expiresAt - now),
    customerMessageCount: test.customerMessageCount,
    consecutiveSpamCount: test.consecutiveSpamCount,
    isPaused: test.isPaused,
    pauseReason: test.pauseReason,
  })));
});

router.get('/api/crm/test-sessions/:testSessionId', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const { testSessionId } = req.params;
  const test = listActiveTestSessions().find((session) => session.id === testSessionId);
  if (!test) return res.status(404).json({ error: 'TEST_SESSION_NOT_FOUND' });
  const expressSession = getTestExpressSession(test.oaId, test.id);
  return res.json(redactTestSecrets({
    id: test.id,
    customerId: test.customerId,
    createdAt: test.createdAt,
    expiresAt: test.expiresAt,
    expiresInMs: Math.max(0, test.expiresAt - Date.now()),
    customerMessageCount: test.customerMessageCount,
    consecutiveSpamCount: test.consecutiveSpamCount,
    isPaused: test.isPaused,
    pauseReason: test.pauseReason,
    messages: test.messages,
    traceEvents: test.traceEvents,
    express: expressSession ? {
      draft: expressSession.draft,
      validation: getTestValidation(expressSession),
      quoteHistory: buildPublicQuoteHistory(expressSession),
      draftVersion: expressSession.draftVersion,
      status: expressSession.status,
    } : null,
  }));
});

router.get('/api/crm/customers', async (req: Request, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

  if (databaseState.dbPool) {
    try {
      let query = `SELECT * FROM crm_customers`;
      const params: any[] = [];
      if (search) {
        query += ` WHERE LOWER(name) LIKE $1 OR phone LIKE $1 OR LOWER(last_message) LIKE $1 OR user_id LIKE $1`;
        params.push(`%${search}%`);
      }
      query += ` ORDER BY last_interaction DESC LIMIT 100`;
      const result = await databaseState.dbPool.query(query, params);
      return res.json(result.rows);
    } catch (e: any) {
      console.error('[CRM API] Error querying customers from DB:', e?.message);
    }
  }

  // Fallback to in-memory customers
  let list = Array.from(inMemoryCustomers.values());
  if (search) {
    list = list.filter(
      (c) =>
        c.name.toLowerCase().includes(search) ||
        c.phone.includes(search) ||
        c.last_message.toLowerCase().includes(search) ||
        c.user_id.includes(search)
    );
  }
  list.sort((a, b) => new Date(b.last_interaction).getTime() - new Date(a.last_interaction).getTime());
  return res.json(list);
});

router.get('/api/crm/customers/:userId/messages', async (req: Request, res: Response) => {
  const { userId } = req.params;
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';

  if (databaseState.dbPool) {
    try {
      const result = sessionId
        ? await databaseState.dbPool.query(
            `SELECT * FROM crm_messages WHERE user_id = $1 AND session_id = $2 ORDER BY created_at ASC LIMIT 500`,
            [userId, sessionId]
          )
        : await databaseState.dbPool.query(
            `SELECT * FROM crm_messages WHERE user_id = $1 ORDER BY created_at ASC LIMIT 500`,
            [userId]
          );
      return res.json(result.rows);
    } catch (e: any) {
      console.error('[CRM API] Error querying messages from DB:', e?.message);
    }
  }

  // Fallback to in-memory messages
  let list = inMemoryMessages.filter((m) => m.user_id === userId);
  if (sessionId) list = list.filter((m) => m.session_id === sessionId);
  return res.json(list);
});

router.get('/api/crm/customers/:userId/express-context', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const userId = req.params.userId.trim();
  const conversationSessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
  if (!userId || !conversationSessionId || userId.length > 100 || conversationSessionId.length > 200) {
    return res.status(400).json({ error: 'INVALID_CONVERSATION_ID' });
  }
  const session = getZaloSessionForCrm(userId, conversationSessionId);
  if (!session) return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
  return withSessionLock(session.sessionId, () => {
    if (!isCurrentSession(session) || getZaloSessionForCrm(userId, conversationSessionId) !== session) {
      return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
    }
    return res.json({
      status: session.status,
      version: getDraftVersion(session),
      draft: getDraft(session),
      formSent: session.formSent,
      closed: session.status === 'CLOSED',
      intent: session.lastIntent || null,
      validation: getCurrentValidation(session),
      quoteHistory: buildPublicQuoteHistory(session),
    });
  });
});

router.post('/api/crm/customers/:userId/quote-complete', async (req: Request, res: Response) => {
  const userId = req.params.userId;
  const customer = inMemoryCustomers.get(userId);
  const session = zaloUserSessions.get(userId)
    || (customer?.current_session_id
      ? Array.from(zaloUserSessions.values()).find((candidate) => candidate.sessionId === customer.current_session_id)
      : undefined);
  const currentInfo = session?.currentInfo || customer?.shipping_info;
  const draft = currentInfo?.serviceDraft;
  const service = currentInfo?.subVertical;
  const canMarkQuote = draft?.confirmationStatus === 'quote_pending';
  const canRetryPrompt = draft?.quoteStatus === 'quoted' && !draft?.afterQuotePromptSent;

  if (!['ride', 'rent', 'truck'].includes(service)) {
    return res.status(400).json({ success: false, error: 'Chỉ hỗ trợ xác nhận báo giá cho Ride, Rental và Truck.' });
  }
  if (!draft || (!canMarkQuote && !canRetryPrompt)) {
    return res.status(409).json({ success: false, error: 'Phiên chat hiện không ở trạng thái chờ Ops báo giá.' });
  }

  const quoteAmountVnd = req.body?.quoteAmountVnd;
  if (quoteAmountVnd !== undefined && (!Number.isSafeInteger(quoteAmountVnd) || quoteAmountVnd <= 0)) {
    return res.status(400).json({ success: false, error: 'quoteAmountVnd phải là số nguyên dương.' });
  }

  const markedAt = draft.quoteMarkedAt || new Date().toISOString();
  const markedBy = String(req.body?.quotedBy || 'DCE Ops').trim().slice(0, 100) || 'DCE Ops';
  const updatedDraft = {
    ...draft,
    quoteStatus: 'quoted' as const,
    quoteMarkedAt: markedAt,
    quoteMarkedBy: draft.quoteMarkedBy || markedBy,
    ...(quoteAmountVnd !== undefined ? { quoteAmountVnd } : {}),
    confirmationStatus: undefined,
    afterQuotePromptSent: Boolean(draft.afterQuotePromptSent),
  };
  const missingContactFields = [
    { key: 'customerName', label: 'tên người liên hệ' },
    { key: 'customerPhone', label: 'số điện thoại' },
  ].filter(({ key }) => !String(draft.fields?.[key] || '').trim());
  const contactPromptSkipped = missingContactFields.length === 0;
  if (contactPromptSkipped) updatedDraft.afterQuotePromptSent = true;
  const contactRequest = missingContactFields.length === 2
    ? 'tên người liên hệ và số điện thoại'
    : missingContactFields[0]?.label;
  const prompt = contactPromptSkipped
    ? ''
    : `Dạ, em đã ghi nhận phần báo giá. Anh/chị cho em xin ${contactRequest} để hoàn tất thông tin dịch vụ ạ?`;
  const updatedInfo = {
    ...currentInfo,
    serviceDraft: updatedDraft,
    nextAction: 'ASK_AFTER_QUOTE_CONTACT',
    nextMissingKey: missingContactFields[0]?.key,
    nextQuestion: prompt || 'Dạ, em đã ghi nhận phần báo giá và thông tin liên hệ của anh/chị ạ.',
  };

  if (session) {
    session.currentInfo = updatedInfo;
    session.lastActive = Date.now();
    // Ops has handed this conversation back to the bot for the post-quote contact step.
    session.humanTakeover = false;
    session.humanTakeoverBy = undefined;
    session.humanTakeoverAt = undefined;
  }
  const linkedIds = getLinkedZaloIds(userId);
  for (const linkedId of linkedIds) {
    const linkedCustomer = inMemoryCustomers.get(linkedId);
    if (linkedCustomer) {
      linkedCustomer.shipping_info = updatedInfo;
      linkedCustomer.human_takeover = false;
      if (session?.sessionId) linkedCustomer.current_session_id = session.sessionId;
    }
  }
  saveSessionsCache();
  if (databaseState.dbPool) {
    await databaseState.dbPool.query(
      `UPDATE crm_customers SET shipping_info = $1, human_takeover = FALSE WHERE user_id = ANY($2::text[])`,
      [JSON.stringify(updatedInfo), linkedIds]
    ).catch((error: any) => console.error('[CRM Quote] Failed to persist quote status:', error?.message));
  }

  let customerPromptSent = false;
  if (!contactPromptSkipped && !updatedDraft.afterQuotePromptSent) {
    customerPromptSent = await sendQuoteCompletionPrompt(userId, prompt);
    updatedDraft.afterQuotePromptSent = customerPromptSent;
    if (customerPromptSent) {
      if (session) session.history.push({ role: 'model', content: prompt });
      if (session) saveSessionsCache();
      await recordCrmInteraction(userId, 'bot', prompt, updatedInfo, 'ShipBot AI · sau báo giá', session?.sessionId);
    } else {
      if (customer) customer.shipping_info = updatedInfo;
      if (session) session.currentInfo = updatedInfo;
      saveSessionsCache();
      if (databaseState.dbPool) {
        await databaseState.dbPool.query(
          `UPDATE crm_customers SET shipping_info = $1 WHERE user_id = $2`,
          [JSON.stringify(updatedInfo), userId]
        ).catch((error: any) => console.error('[CRM Quote] Failed to persist prompt status:', error?.message));
      }
    }
  }

  logZaloEvent('outgoing_reply', `[CRM Quote] Ops xác nhận đã báo giá cho khách ${userId}`, {
    service,
    quoteAmountVnd: quoteAmountVnd || null,
    quotedBy: updatedDraft.quoteMarkedBy,
    customerPromptSent,
  });
  return res.json({
    success: true,
    quoteStatus: 'quoted',
    quotedAt: markedAt,
    customerPromptSent,
    contactPromptSkipped,
    canRetryPrompt: !contactPromptSkipped && !updatedDraft.afterQuotePromptSent,
    shippingInfo: updatedInfo,
  });
});

router.post('/api/crm/customers/:userId/send', async (req: Request, res: Response) => {
  const { userId } = req.params;
  const { text, agentName } = req.body || {};

  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Nội dung tin nhắn không được để trống' });
  }

  const linkedIds = getLinkedZaloIds(userId);
  invalidateConversationGeneration(linkedIds);
  const pauseUntil = await setHumanPauseUntil(linkedIds, Date.now() + HUMAN_PAUSE_MS);
  const success = await sendManualCustomerMessage(userId, text.trim());

  if (success) {
    const { session } = ensureActiveChatSession(userId, {
      forceHumanTakeover: true,
      humanTakeoverBy: agentName || 'Tư vấn viên (Web)',
    });
    session.humanTakeover = true;
    session.humanTakeoverBy = agentName || 'Tư vấn viên (Web)';
    session.humanTakeoverAt = Date.now();
    session.idleFollowUpSent = true;
    session.lastActive = Date.now();
    session.history.push({ role: 'model', content: text.trim() });
    saveSessionsCache();

    for (const id of linkedIds) {
      const cust = inMemoryCustomers.get(id);
      if (cust) {
        cust.human_takeover = true;
        cust.current_session_id = session.sessionId;
      }
    }
    if (databaseState.dbPool) {
      databaseState.dbPool.query(
        `UPDATE crm_customers SET human_takeover = TRUE, current_session_id = $1 WHERE user_id = ANY($2::text[])`,
        [session.sessionId || null, linkedIds]
      ).catch(() => {});
    }

    await recordCrmInteraction(
      userId,
      'agent',
      text.trim(),
      session?.currentInfo,
      agentName || 'Tư vấn viên (Web)',
      session.sessionId
    );
    return res.json({ success: true, humanTakeover: true, humanPauseUntil: new Date(pauseUntil).toISOString(), sessionId: session.sessionId, message: 'Đã gửi tin nhắn và tạm dừng AI 30 phút kể từ hoạt động gần nhất!' });
  } else {
    return res.status(500).json({ success: false, error: 'Không thể gửi tin nhắn qua Zalo OA. Kiểm tra Access Token!' });
  }
});

router.post('/api/crm/customers/:userId/ai-toggle', async (req: Request, res: Response) => {
  const { userId } = req.params;
  const { humanTakeover } = req.body || {};
  const paused = Boolean(humanTakeover);

  const { session } = ensureActiveChatSession(userId);
  session.humanTakeover = paused;
  session.humanTakeoverAt = paused ? Date.now() : undefined;
  saveSessionsCache();

  const linkedIds = getLinkedZaloIds(userId);
  if (paused) {
    const pauseUntil = Date.now() + HUMAN_PAUSE_MS;
    invalidateConversationGeneration(linkedIds);
    await setHumanPauseUntil(linkedIds, pauseUntil);
  } else {
    await clearHumanPause(linkedIds);
  }

  logZaloEvent('token_update', `[CRM] ${paused ? 'Đã tạm dừng AI (Handover)' : 'Đã bật lại Bot AI'} cho khách ${userId} (Session ${session.sessionId})`);
  return res.json({ success: true, userId, sessionId: session.sessionId, humanTakeover: paused });
});

router.put('/api/crm/customers/:userId', async (req: Request, res: Response) => {
  const { userId } = req.params;
  const { name, phone, address } = req.body || {};

  const customer = inMemoryCustomers.get(userId);
  if (customer) {
    if (name) customer.name = name;
    if (phone) customer.phone = phone;
    if (address) customer.address = address;
  }

  if (databaseState.dbPool) {
    try {
      await databaseState.dbPool.query(
        `UPDATE crm_customers SET name = COALESCE($1, name), phone = COALESCE($2, phone), address = COALESCE($3, address) WHERE user_id = $4`,
        [name || null, phone || null, address || null, userId]
      );
    } catch (e: any) {
      console.error('[CRM API] Error updating customer:', e?.message);
    }
  }

  return res.json({ success: true, customer });
});
