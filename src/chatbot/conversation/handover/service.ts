import { getLinkedZaloIds, linkZaloIds } from '../../../modules/zalo/messaging/outbound-tracking';
import { normalizeZaloId } from '../../../modules/zalo/event-classifier';
import { zaloUserSessions } from '../state';
import { inMemoryCustomers } from '../../../modules/customer/state';
import { ensureActiveChatSession, saveSessionsCache } from '../service';
import { logZaloEvent } from '../../../modules/zalo/events';
import { recordCrmInteraction } from '../../../modules/customer/service';
import { HUMAN_PAUSE_MS, getHumanPauseUntil, setHumanPauseUntil } from './pause';
import { invalidateConversationGeneration } from '../locks';
import { getOrCreateZaloSession } from '../../express-basic/session';
import type { ExpressSessionOwner } from '../../express-basic/types';
import { expressDraftToCrmInfo } from '../../express-basic/crm-adapter';
import { zaloQuoteWorkflow } from '../../express-basic/quote-workflow/zalo';

export interface OAAdminIntervention {
  eventName: string;
  adminId: unknown;
  recipient?: { id?: unknown; user_id?: unknown };
  userIdByApp?: unknown;
  message?: { msg_id?: unknown; text?: unknown };
  timestamp?: unknown;
  oaId?: unknown;
}

const seenAdminMessages = new Map<string, number>();
const ADMIN_EVENT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SEEN_ADMIN_MESSAGES = 20_000;

function eventTime(value: unknown, now: number): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || number <= 0) return now;
  const ms = number < 100_000_000_000 ? number * 1000 : number;
  // Preserve valid old timestamps: late webhook retries must not restart an
  // already expired takeover. Reject implausible future/ancient data.
  return ms < now - 30 * 24 * 60 * 60 * 1000 || ms > now + 5 * 60 * 1000 ? NaN : ms;
}

function messageId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return undefined;
}

function isDuplicateAdminEvent(event: OAAdminIntervention, customerId: string, timestamp: number): boolean {
  const msgId = messageId(event.message?.msg_id);
  // Never deduplicate on text alone. If there's no message ID, process the event.
  if (!msgId) return false;
  const oaId = normalizeZaloId(event.oaId) || 'oa';
  const key = `${oaId}:${customerId}:${msgId}`;
  const now = Date.now();
  for (const [existing, expiresAt] of seenAdminMessages) {
    if (expiresAt > now) continue;
    seenAdminMessages.delete(existing);
  }
  const existingExpiry = seenAdminMessages.get(key);
  if (existingExpiry && existingExpiry > now) return true;
  if (seenAdminMessages.size >= MAX_SEEN_ADMIN_MESSAGES) {
    const oldestKey = seenAdminMessages.keys().next().value;
    if (oldestKey) seenAdminMessages.delete(oldestKey);
  }
  seenAdminMessages.set(key, Math.max(now, timestamp) + ADMIN_EVENT_DEDUPE_TTL_MS);
  return false;
}

/** Caller must only invoke this for an authenticated OA webhook/relay event. */
export async function handleOAIntervention(event: OAAdminIntervention): Promise<void> {
  const adminId = normalizeZaloId(event.adminId);
  if (!adminId || adminId === '0') return;

  // sender.id is the OA; it and admin_id must never enter customer aliases.
  const recipientId = normalizeZaloId(event.recipient?.id) || normalizeZaloId(event.recipient?.user_id);
  if (!recipientId) {
    console.warn(`[HUMAN_HANDOVER_SKIP] reason=MISSING_CUSTOMER_RECIPIENT event=${event.eventName}`);
    return;
  }
  const happenedAt = eventTime(event.timestamp, Date.now());
  if (!Number.isFinite(happenedAt) || happenedAt + HUMAN_PAUSE_MS <= Date.now()) {
    console.info(`[HUMAN_HANDOVER_SKIP] reason=STALE_OR_INVALID_EVENT customer=${recipientId}`);
    return;
  }
  if (isDuplicateAdminEvent(event, recipientId, happenedAt)) {
    console.info(`[OA_OUTBOUND_DUPLICATE] skipped=true source=OA_ADMIN customer=${recipientId} message_id=${messageId(event.message?.msg_id) || 'none'}`);
    return;
  }

  // Deduplicate before linking IDs, invalidating generations, writing CRM, or
  // extending the pause. The operation is deliberately process-local.
  const appUserId = normalizeZaloId(event.userIdByApp);
  if (appUserId) linkZaloIds(recipientId, appUserId);
  const customerIds = getLinkedZaloIds(recipientId).filter((id) => id !== adminId);
  if (!customerIds.includes(recipientId)) customerIds.unshift(recipientId);

  // Invalidate in-flight work and publish to RAM synchronously, before the
  // first database await. This path deliberately does not wait for the AI lock.
  invalidateConversationGeneration(customerIds);
  const eventDeadline = happenedAt + HUMAN_PAUSE_MS;
  const now = Date.now();
  const hadActivePauseInMemory = customerIds.some((id) => {
    const deadline = Date.parse(String(inMemoryCustomers.get(id)?.human_pause_until || ''));
    return Number.isFinite(deadline) && deadline > now;
  });
  const pauseWrite = eventDeadline > now ? setHumanPauseUntil(customerIds, eventDeadline) : Promise.resolve(0);
  const requestedDeadline = Math.max(eventDeadline, await pauseWrite, await getHumanPauseUntil(customerIds) || 0);

  const { session } = ensureActiveChatSession(recipientId, {
    forceHumanTakeover: true,
    humanTakeoverBy: 'Tư vấn viên (Zalo OA)',
    linkedIds: customerIds,
  });
  const pausedUntil = Math.max(requestedDeadline, await getHumanPauseUntil(customerIds) || 0);
  const paused = pausedUntil > now;
  session.humanTakeover = paused;
  session.humanTakeoverBy = paused ? 'Tư vấn viên (Zalo OA)' : undefined;
  session.humanTakeoverAt = paused ? happenedAt : undefined;
  session.idleFollowUpSent = true;
  session.lastActive = Math.max(session.lastActive || 0, happenedAt);

  for (const id of customerIds) {
    const aliasSession = zaloUserSessions.get(id);
    if (aliasSession && aliasSession !== session) {
      aliasSession.humanTakeover = paused;
      aliasSession.humanTakeoverBy = paused ? 'Tư vấn viên (Zalo OA)' : undefined;
      aliasSession.humanTakeoverAt = paused ? happenedAt : undefined;
      aliasSession.idleFollowUpSent = true;
      aliasSession.lastActive = Math.max(aliasSession.lastActive || 0, happenedAt);
      aliasSession.sessionId = session.sessionId;
      aliasSession.sessionStartedAt = session.sessionStartedAt;
    }
    const customer = inMemoryCustomers.get(id);
    zaloUserSessions.set(id, session);
    const memoryCustomer = customer || {
      user_id: id,
      name: 'Khách hàng Zalo',
      phone: '',
      address: '',
      avatar: '',
      order_count: 0,
      first_interaction: new Date(happenedAt).toISOString(),
      last_interaction: new Date(happenedAt).toISOString(),
      last_message: '',
      shipping_info: session.currentInfo || {},
    };
    memoryCustomer.human_takeover = paused;
    memoryCustomer.current_session_id = session.sessionId;
    memoryCustomer.human_pause_until = paused ? new Date(pausedUntil).toISOString() : undefined;
    if (session.sessionStartedAt) memoryCustomer.session_started_at = new Date(session.sessionStartedAt).toISOString();
    inMemoryCustomers.set(id, memoryCustomer);
  }

  const text = typeof event.message?.text === 'string' ? event.message.text : `[Nhân viên gửi ${event.eventName.replace(/^oa_send_/i, '')}]`;
  const expressOwner: Extract<ExpressSessionOwner, { channel: 'ZALO' }> = {
    channel: 'ZALO',
    oaId: normalizeZaloId(event.oaId) || 'default-oa',
    customerId: recipientId,
    recipientUserId: recipientId,
    conversationSessionId: String(session.sessionId || ''),
  };
  const expressSessionResult = getOrCreateZaloSession(expressOwner, customerIds);
  const expressSession = expressSessionResult.session;
  await zaloQuoteWorkflow.cancelOwner(expressSession.owner, 'HUMAN_TAKEOVER');
  if (expressSessionResult.isNewSession && session.history.length) {
    expressSession.history = session.history.slice(-20).map((entry) => ({ role: entry.role, content: entry.content }));
  }
  expressSession.history.push({ role: 'model', content: `[Tin nhắn nhân viên/OPS — không phải dữ liệu khách xác nhận] ${text}` });
  if (expressSession.history.length > 40) expressSession.history.splice(0, expressSession.history.length - 40);
  expressSession.updatedAt = Date.now();
  await recordCrmInteraction(recipientId, 'agent', text, expressDraftToCrmInfo(expressSession.draft), 'Tư vấn viên (Zalo OA)', session.sessionId);
  saveSessionsCache();
  if (paused) {
    const action = hadActivePauseInMemory ? 'EXTENDED' : 'STARTED';
    console.info(`[HUMAN_PAUSE_${action}] duration_ms=${HUMAN_PAUSE_MS} customer=${recipientId} message_id=${messageId(event.message?.msg_id) || 'none'} until=${new Date(pausedUntil).toISOString()}`);
    logZaloEvent('outgoing_reply', `[Human Handover] OA admin message started pause for customer ${recipientId} until ${new Date(pausedUntil).toISOString()}`);
  } else {
    console.info(`[HUMAN_PAUSE_EXPIRED] ignored_late_admin_event=true customer=${recipientId} message_id=${messageId(event.message?.msg_id) || 'none'}`);
  }
}
