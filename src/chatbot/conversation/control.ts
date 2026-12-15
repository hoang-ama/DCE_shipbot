import { chatbotAI } from '../../config/chatbot-ai';

export const MAX_CONSECUTIVE_SPAM = chatbotAI.conversationControl.maxConsecutiveSpam;
export const MAX_CUSTOMER_MESSAGES = chatbotAI.conversationControl.maxCustomerMessages;
export const PAUSE_SUPPORT_REPLY = 'Dạ, hiện em chưa thể tiếp tục hỗ trợ yêu cầu này. Anh/chị vui lòng liên hệ nhân viên hỗ trợ Đi Chung qua số 0934691766 để được hỗ trợ thêm ạ.';

export type SpamAssessment = { isSpam: boolean; reason: string };
export type PauseReason = 'CONSECUTIVE_SPAM_LIMIT' | 'MESSAGE_LIMIT_REACHED' | 'GEMINI_FAILURE';

export function ensureConversationControl(session: any) {
  if (!Number.isFinite(session.customerMessageCount) || session.customerMessageCount < 0) session.customerMessageCount = 0;
  if (!Number.isFinite(session.consecutiveSpamCount) || session.consecutiveSpamCount < 0) session.consecutiveSpamCount = 0;
  if (typeof session.isPaused !== 'boolean') session.isPaused = false;
  if (session.pauseReason === undefined) session.pauseReason = null;
  if (session.pausedAt === undefined) session.pausedAt = null;
  if (!Array.isArray(session.processedCustomerMessageIds)) session.processedCustomerMessageIds = [];
  // Strip obsolete persisted fields from sessions created by the previous release.
  delete session.noProgressCount;
  delete session.noProgressPausedUntil;
  delete session.noProgressPauseNoticeSent;
  return session;
}

export function recordCustomerMessage(session: any, messageId?: string): { duplicate: boolean; counted: boolean } {
  ensureConversationControl(session);
  const id = String(messageId || '').trim();
  if (id && session.processedCustomerMessageIds.includes(id)) return { duplicate: true, counted: false };
  if (id) session.processedCustomerMessageIds.push(id);
  if (session.isPaused) return { duplicate: false, counted: false };
  session.customerMessageCount += 1;
  return { duplicate: false, counted: true };
}

export function applySpamAssessment(session: any, value: unknown): { valid: boolean; isSpam: boolean | null; reason: string; countBefore: number; countAfter: number } {
  ensureConversationControl(session);
  const countBefore = session.consecutiveSpamCount;
  if (!value || typeof value !== 'object' || typeof (value as any).isSpam !== 'boolean') {
    return { valid: false, isSpam: null, reason: 'NO_VALID_GEMINI_ASSESSMENT', countBefore, countAfter: countBefore };
  }
  const assessment = value as SpamAssessment;
  const reason = typeof assessment.reason === 'string' ? assessment.reason.trim().slice(0, 300) : '';
  if (assessment.isSpam) session.consecutiveSpamCount += 1;
  else session.consecutiveSpamCount = 0;
  return { valid: true, isSpam: assessment.isSpam, reason, countBefore, countAfter: session.consecutiveSpamCount };
}

export function getPauseReason(session: any): PauseReason | null {
  ensureConversationControl(session);
  if (session.consecutiveSpamCount >= MAX_CONSECUTIVE_SPAM) return 'CONSECUTIVE_SPAM_LIMIT';
  if (session.customerMessageCount >= MAX_CUSTOMER_MESSAGES) return 'MESSAGE_LIMIT_REACHED';
  return null;
}

export function pauseConversation(session: any, reason: PauseReason, at = new Date().toISOString()): boolean {
  ensureConversationControl(session);
  if (session.isPaused) return false;
  session.isPaused = true;
  session.pauseReason = reason;
  session.pausedAt = at;
  return true;
}

/** Atomically claims the one Gemini-failure notice before persistence and delivery. */
export async function pauseForGeminiFailure(
  session: any,
  persistLocked: () => void | Promise<void>,
  sendNotice: () => Promise<boolean>,
): Promise<{ pauseCreated: boolean; sent: boolean }> {
  const pauseCreated = pauseConversation(session, 'GEMINI_FAILURE');
  if (!pauseCreated) return { pauseCreated: false, sent: false };
  try {
    await persistLocked();
  } catch {
    return { pauseCreated: true, sent: false };
  }
  try {
    return { pauseCreated: true, sent: await sendNotice() };
  } catch {
    return { pauseCreated: true, sent: false };
  }
}

export function withKeyedSerialLock<T>(locks: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, current);
  return previous.then(work).finally(() => {
    release();
    if (locks.get(key) === current) locks.delete(key);
  });
}
