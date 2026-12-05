import { getLinkedZaloIds, linkZaloIds } from '../zalo/outbound-tracking';
import { normalizeZaloId } from '../zalo/event-classifier';
import { zaloUserSessions } from '../conversation/state';
import { inMemoryCustomers } from '../customer/state';
import { ensureActiveChatSession, saveSessionsCache } from '../conversation/service';
import { logZaloEvent } from '../zalo/events';
import { recordCrmInteraction } from '../customer/service';
import { HUMAN_PAUSE_MS, getHumanPauseUntil, setHumanPauseUntil } from './pause';
import { invalidateConversationGeneration } from './generation';

export interface OAAdminIntervention {
  eventName: string;
  adminId: string;
  recipient?: { id?: unknown; user_id?: unknown };
  userIdByApp?: unknown;
  message?: { msg_id?: unknown; text?: unknown };
  timestamp?: unknown;
  oaId?: unknown;
}

const seenAdminMessages = new Map<string, number>();
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DEDUPE_ENTRIES = 20_000;
function eventTime(value: unknown, now: number): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || number <= 0) return now;
  const ms = number < 100_000_000_000 ? number * 1000 : number;
  return ms < now - 7 * 24 * 60 * 60 * 1000 || ms > now + 5 * 60 * 1000 ? now : ms;
}
function duplicate(event: OAAdminIntervention, customerId: string, timestamp: number): boolean {
  const messageId = normalizeZaloId(event.message?.msg_id);
  if (!messageId) return false;
  const key = `${normalizeZaloId(event.oaId) || 'oa'}:${customerId}:${messageId}`;
  const now = Date.now();
  for (const [storedKey, expiresAt] of seenAdminMessages) if (expiresAt <= now) seenAdminMessages.delete(storedKey);
  const expiresAt = seenAdminMessages.get(key);
  if (expiresAt && expiresAt > now) return true;
  if (seenAdminMessages.size >= MAX_DEDUPE_ENTRIES) {
    const oldestKey = seenAdminMessages.keys().next().value;
    if (oldestKey) seenAdminMessages.delete(oldestKey);
  }
  seenAdminMessages.set(key, Math.max(now, timestamp) + DEDUPE_TTL_MS);
  return false;
}

/** Call only after direct Zalo signature validation or internal relay authentication. */
export async function handleOAIntervention(event: OAAdminIntervention): Promise<void> {
  const adminId = normalizeZaloId(event.adminId);
  if (!adminId || adminId === '0') return;
  const customerId = normalizeZaloId(event.recipient?.id) || normalizeZaloId(event.recipient?.user_id);
  if (!customerId) {
    console.warn(`[HUMAN_HANDOVER_SKIP] reason=MISSING_CUSTOMER_RECIPIENT event=${event.eventName}`);
    return;
  }
  const appUserId = normalizeZaloId(event.userIdByApp);
  if (appUserId) linkZaloIds(customerId, appUserId);
  const ids = getLinkedZaloIds(customerId).filter((id) => id !== adminId);
  if (!ids.includes(customerId)) ids.unshift(customerId);
  const happenedAt = eventTime(event.timestamp, Date.now());
  if (duplicate(event, customerId, happenedAt)) {
    console.info(`[OA_OUTBOUND_DUPLICATE] skipped=true source=OA_ADMIN customer=${customerId}`);
    return;
  }

  // Persist pause before CRM/history work, and invalidate any running AI turn without waiting for its lock.
  invalidateConversationGeneration(ids);
  const existing = await getHumanPauseUntil(ids);
  const until = Math.max(existing || 0, happenedAt + HUMAN_PAUSE_MS);
  if (until > Date.now()) await setHumanPauseUntil(ids, until);
  const { session } = ensureActiveChatSession(customerId, {
    forceHumanTakeover: true,
    humanTakeoverBy: 'Tư vấn viên (Zalo OA)',
    linkedIds: ids,
  });
  const effectiveUntil = Math.max(until, await getHumanPauseUntil(ids) || 0);
  const paused = effectiveUntil > Date.now();
  session.humanTakeover = paused;
  session.humanTakeoverBy = paused ? 'Tư vấn viên (Zalo OA)' : undefined;
  session.humanTakeoverAt = paused ? happenedAt : undefined;
  session.idleFollowUpSent = true;
  session.lastActive = Math.max(session.lastActive || 0, happenedAt);
  const text = typeof event.message?.text === 'string' ? event.message.text : `[Nhân viên gửi ${event.eventName.replace(/^oa_send_/i, '')}]`;
  for (const id of ids) {
    zaloUserSessions.set(id, session);
    const customer = inMemoryCustomers.get(id);
    if (customer) {
      customer.human_takeover = paused;
      customer.current_session_id = session.sessionId;
      customer.human_pause_until = paused ? new Date(effectiveUntil).toISOString() : undefined;
      if (session.sessionStartedAt) customer.session_started_at = new Date(session.sessionStartedAt).toISOString();
    }
  }
  await recordCrmInteraction(customerId, 'agent', text, session.currentInfo, 'Tư vấn viên (Zalo OA)', session.sessionId);
  saveSessionsCache();
  if (paused) {
    console.info(`[HUMAN_PAUSE_STARTED] duration_ms=${HUMAN_PAUSE_MS} customer=${customerId} until=${new Date(effectiveUntil).toISOString()}`);
    logZaloEvent('outgoing_reply', `[Human Handover] OA admin message started pause for customer ${customerId} until ${new Date(effectiveUntil).toISOString()}`);
  } else {
    console.info(`[HUMAN_PAUSE_EXPIRED] ignored_late_admin_event=true customer=${customerId}`);
  }
}
