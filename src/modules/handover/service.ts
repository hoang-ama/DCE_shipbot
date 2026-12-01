import { getLinkedZaloIds, linkZaloIds, wasRecentlySentByBot } from '../zalo/outbound-tracking';
import { zaloUserSessions } from '../conversation/state';
import { inMemoryCustomers } from '../customer/state';
import { databaseState } from '../../database/connection';
import { ensureActiveChatSession, saveSessionsCache } from '../conversation/service';
import { logZaloEvent } from '../zalo/events';
import { recordCrmInteraction } from '../customer/service';
import { HUMAN_PAUSE_MS, setHumanPauseUntil } from './pause';

export async function handleOAIntervention(event_name: string, recipient: any, user_id_by_app: any, message: any) {
  const normalizeId = (value: unknown): string => {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  };
  const appUserId = normalizeId(user_id_by_app);
  const recipientUserId = normalizeId(recipient?.id);
  const recipientUserIdByApp = normalizeId(recipient?.user_id);
  linkZaloIds(appUserId, recipientUserId, recipientUserIdByApp);
  const rawRecipientIds = Array.from(
    new Set(
      [
        recipientUserId,
        recipientUserIdByApp,
        appUserId,
        ...getLinkedZaloIds(recipientUserId),
        ...getLinkedZaloIds(recipientUserIdByApp),
        ...getLinkedZaloIds(appUserId),
      ].filter(Boolean)
    )
  );
  const recipientId =
    rawRecipientIds.find((id) => zaloUserSessions.has(id) || inMemoryCustomers.has(id)) ||
    appUserId ||
    recipientUserId ||
    recipientUserIdByApp;
  const oaMsgText = message?.text || `[Nhân viên gửi ${event_name.replace('oa_send_', '')}]`;

  const outboundMessageId = message?.msg_id ? String(message.msg_id) : undefined;
  if (!rawRecipientIds.length) {
    console.warn(`[Human Handover] OA outbound event has no customer recipient id; event=${event_name}`);
    return;
  }
  const botEcho = wasRecentlySentByBot(rawRecipientIds, oaMsgText, outboundMessageId);
  if (botEcho) {
    console.info(`[Human Handover] Ignored bot echo; event=${event_name} message_id=${Boolean(outboundMessageId)}`);
    return;
  }
  {
    // Tin nhắn do người thật gửi trên OA bắt đầu cửa sổ im lặng 30 phút.
    const { session: oaSession } = ensureActiveChatSession(recipientId || rawRecipientIds[0], {
      forceHumanTakeover: true,
      humanTakeoverBy: 'Tư vấn viên (Zalo OA)',
      linkedIds: rawRecipientIds,
    });
    oaSession.humanTakeover = true;
    oaSession.humanTakeoverBy = 'Tư vấn viên (Zalo OA)';
    oaSession.humanTakeoverAt = Date.now();
    oaSession.idleFollowUpSent = true;
    oaSession.lastActive = Date.now();

    for (const id of rawRecipientIds) {
      const sess = zaloUserSessions.get(id);
      if (sess && sess !== oaSession) {
        sess.humanTakeover = true;
        sess.humanTakeoverBy = 'Tư vấn viên (Zalo OA)';
        sess.humanTakeoverAt = Date.now();
        sess.idleFollowUpSent = true;
        sess.lastActive = Date.now();
        sess.sessionId = oaSession.sessionId;
        sess.sessionStartedAt = oaSession.sessionStartedAt;
      }
      const cust = inMemoryCustomers.get(id);
      if (cust) {
        cust.human_takeover = true;
        cust.current_session_id = oaSession.sessionId;
        if (oaSession.sessionStartedAt) cust.session_started_at = new Date(oaSession.sessionStartedAt).toISOString();
      }
    }
    if (databaseState.dbPool) {
      databaseState.dbPool.query(
        `UPDATE crm_customers SET human_takeover = TRUE, current_session_id = $1 WHERE user_id = ANY($2::text[])`,
        [oaSession.sessionId || null, rawRecipientIds]
      ).catch(() => {});
    }

    if (recipientId) {
      await recordCrmInteraction(recipientId, 'agent', oaMsgText, oaSession?.currentInfo, 'Tư vấn viên (Zalo OA)', oaSession.sessionId);
    }
    const pauseUntil = Date.now() + HUMAN_PAUSE_MS;
    await setHumanPauseUntil(rawRecipientIds, pauseUntil);
    saveSessionsCache();
    logZaloEvent('outgoing_reply', `[Human Handover - AI PAUSE] OA event=${event_name} khách ${recipientId}; tạm dừng đến ${new Date(pauseUntil).toISOString()} (Session ${oaSession.sessionId}): "${oaMsgText.slice(0, 60)}"`);
  }
}
