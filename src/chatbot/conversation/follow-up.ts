import { sendIdleFollowUp } from '../../modules/zalo/messaging/notifications/chatbot';
import { supplierState } from '../../modules/supplier/state';
import { zaloUserSessions } from './state';
import { inMemoryCustomers } from '../../modules/customer/state';
import { isSessionExpired24h, saveSessionsCache } from './service';
import { logZaloEvent } from '../../modules/zalo/events';
import { recordCrmInteraction } from '../../modules/customer/service';
import { isValidVNPhone } from '../extraction/express';
import { getHumanPauseUntil } from './handover/pause';
import { getLinkedZaloIds } from '../../modules/zalo/messaging/outbound-tracking';
import { hasActiveTestSessionForAliases } from './test-session';
import { databaseState } from '../../database/connection';
import { findRegisteredStaffIds } from '../../modules/supplier/supplier-registration';

export function startIdleFollowUp() {
setInterval(async () => {
  const now = Date.now();
  const IDLE_MS = 5 * 60 * 1000;
  const MAX_AGE_MS = 30 * 60 * 1000;

  const linkedIdsBySession = new Map(
    [...zaloUserSessions.keys()].map((uid) => [uid, [...new Set([uid, ...getLinkedZaloIds(uid)])]]),
  );
  const sessionIds = [...new Set([...linkedIdsBySession.values()].flat())];
  let registeredStaffIds: Set<string>;
  try {
    registeredStaffIds = await findRegisteredStaffIds(databaseState, sessionIds);
  } catch (error: any) {
    console.error(`[STAFF_ROLE_LOOKUP_FAILED] follow_up=skipped error=${error?.message || error}`);
    return;
  }
  const compatibilityStaffIds = new Set(
    [supplierState.dceOpsUserId, supplierState.defaultSupplierUserId]
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );

  for (const [uid, sess] of zaloUserSessions.entries()) {
    const relatedIds = linkedIdsBySession.get(uid) || [uid];
    if (sess.expressBasicSummaryStatus) continue;
    if (relatedIds.some((id) => registeredStaffIds.has(id) || compatibilityStaffIds.has(id))) continue;
    if (hasActiveTestSessionForAliases([...new Set([uid, ...getLinkedZaloIds(uid)])])) continue;
    if (sess.isPaused || sess.idleFollowUpSent || sess.currentInfo?.isComplete) continue;
    const pauseUntil = await getHumanPauseUntil(getLinkedZaloIds(uid));
    if (sess.humanTakeover || (pauseUntil && pauseUntil > now)) continue;
    if (isSessionExpired24h(sess, now)) continue;
    if (!sess.history || sess.history.length === 0) continue;

    const lastMsg = sess.history[sess.history.length - 1];
    if (lastMsg.role !== 'model') continue;

    const refTime = sess.lastBotMessageAt || sess.lastActive;
    const elapsed = now - refTime;
    if (elapsed >= IDLE_MS && elapsed <= MAX_AGE_MS) {
      const cust = inMemoryCustomers.get(uid);
      const knownPhone = sess.currentInfo?.sender?.phone || cust?.phone || '';
      const followUpText = isValidVNPhone(knownPhone)
        ? `Anh/chị ơi, khi nào tiện anh/chị nhắn thêm thông tin giúp em nhé, hoặc bên em sẽ liên hệ qua số ${knownPhone} để tư vấn trực tiếp cho mình ạ!`
        : 'Anh/chị ơi, nếu mình đang bận chưa tiện nhắn tin, anh/chị cho em xin số điện thoại để bên em liên hệ lại tư vấn và báo giá trực tiếp nhé!';

      const latestPause = await getHumanPauseUntil(getLinkedZaloIds(uid));
      if (latestPause && latestPause > Date.now()) continue;
      const sent = await sendIdleFollowUp(uid, followUpText);
      if (sent) {
        sess.idleFollowUpSent = true;
        sess.history.push({ role: 'model', content: followUpText });
        sess.lastBotMessageAt = Date.now();
        saveSessionsCache();
        await recordCrmInteraction(uid, 'bot', followUpText, sess.currentInfo, 'ShipBot (Nhắc sau 5 phút)');
        logZaloEvent('outgoing_reply', `Đã gửi tin nhắn xin SĐT sau 5 phút không phản hồi tới ${uid}`);
      }
    }
  }
}, 30 * 1000);
}

