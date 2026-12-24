import { randomUUID } from 'node:crypto';
import { removeTestExpressSessions } from '../express-basic/session';
import { safeDetail } from '../chains/trace';
import type { PauseReason } from './control';

export const TEST_SESSION_TTL_MS = 30 * 60 * 1000;

export interface TestTraceEvent {
  id: string;
  source: 'CHAT' | 'FORM' | 'CONTROL';
  timestamp: number;
  customerMessage?: string;
  botReply?: string;
  deliveryStatus: 'SENT' | 'NOT_SENT' | 'SUPPRESSED' | 'UNKNOWN' | 'NOT_APPLICABLE';
  aiTrace?: unknown;
  detail?: unknown;
}

function redactTestTraceSecrets<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/([?&]t=)[a-f0-9]{64}(?=[&#\s]|$)/giu, '$1[REDACTED]') as T;
  if (Array.isArray(value)) return value.map(redactTestTraceSecrets) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactTestTraceSecrets(item)])) as T;
  return value;
}

export interface TestSandboxSession {
  id: string;
  oaId: string;
  customerId: string;
  recipientUserId: string;
  aliases: string[];
  createdAt: number;
  expiresAt: number;
  customerMessageCount: number;
  consecutiveSpamCount: number;
  processedCustomerMessageIds: string[];
  isPaused: boolean;
  pauseReason: PauseReason | null;
  pausedAt: string | null;
  messages: Array<{ role: 'user' | 'model'; content: string; timestamp: number; aiTrace?: unknown }>;
  traceEvents: TestTraceEvent[];
}

const sessions = new Map<string, TestSandboxSession>();
const aliasIndex = new Map<string, string>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const aliasKey = (oaId: string, customerId: string) => JSON.stringify([oaId, customerId]);

export function isPublicTestEnabled(): boolean {
  return process.env.ZALO_TEST_OPEN !== 'false';
}

export function getTestSessionById(id: string, now = Date.now()): TestSandboxSession | undefined {
  const session = sessions.get(id);
  if (!session) return undefined;
  if (!isPublicTestEnabled() || session.expiresAt <= now) {
    destroyTestSession(id);
    return undefined;
  }
  return session;
}

export function isCurrentTestSession(session: TestSandboxSession): boolean {
  return getTestSessionById(session.id) === session;
}

export function recordTestTrace(
  session: TestSandboxSession,
  event: Omit<TestTraceEvent, 'id' | 'timestamp'>,
): void {
  if (!isCurrentTestSession(session)) return;
  session.traceEvents.push({
    id: randomUUID(),
    timestamp: Date.now(),
    ...redactTestTraceSecrets(safeDetail(event)),
  } as TestTraceEvent);
}

export function findTestSession(oaId: string, customerIds: string[]): TestSandboxSession | undefined {
  const matches = new Set<TestSandboxSession>();
  for (const customerId of customerIds) {
    const id = aliasIndex.get(aliasKey(oaId, customerId));
    if (!id) continue;
    const session = getTestSessionById(id);
    if (session) matches.add(session);
  }
  if (matches.size > 1) throw new Error('TEST_SESSION_OWNER_CONFLICT');
  return matches.values().next().value;
}

export function addAuthenticatedAliases(session: TestSandboxSession, aliases: string[]): void {
  if (!isCurrentTestSession(session)) throw new Error('TEST_SESSION_EXPIRED');
  const normalized = [...new Set(aliases.map((id) => String(id || '').trim()).filter((id) => id && id !== session.oaId))];
  for (const alias of normalized) {
    const existingId = aliasIndex.get(aliasKey(session.oaId, alias));
    if (existingId && existingId !== session.id && getTestSessionById(existingId)) throw new Error('TEST_SESSION_OWNER_CONFLICT');
  }
  for (const alias of normalized) aliasIndex.set(aliasKey(session.oaId, alias), session.id);
  session.aliases = [...new Set([...session.aliases, ...normalized])];
}

export function startTestSession(input: { oaId: string; customerId: string; recipientUserId: string; aliases: string[] }): { session: TestSandboxSession; created: boolean } {
  if (!isPublicTestEnabled()) throw new Error('TEST_DISABLED');
  const aliases = [...new Set([input.customerId, input.recipientUserId, ...input.aliases]
    .map((id) => String(id || '').trim()).filter((id) => id && id !== input.oaId))];
  if (!input.oaId || !input.customerId || !input.recipientUserId || !aliases.length) throw new Error('INVALID_TEST_OWNER');
  const existing = findTestSession(input.oaId, aliases);
  if (existing) {
    if (existing.recipientUserId !== input.recipientUserId) throw new Error('TEST_SESSION_OWNER_CONFLICT');
    addAuthenticatedAliases(existing, aliases);
    return { session: existing, created: false };
  }
  const now = Date.now();
  const session: TestSandboxSession = {
    id: `TEST-${randomUUID()}`, oaId: input.oaId, customerId: input.customerId,
    recipientUserId: input.recipientUserId, aliases, createdAt: now,
    expiresAt: now + TEST_SESSION_TTL_MS, customerMessageCount: 0,
    consecutiveSpamCount: 0, processedCustomerMessageIds: [], isPaused: false,
    pauseReason: null, pausedAt: null, messages: [], traceEvents: [],
  };
  sessions.set(session.id, session);
  for (const alias of aliases) aliasIndex.set(aliasKey(session.oaId, alias), session.id);
  const timer = setTimeout(() => destroyTestSession(session.id), TEST_SESSION_TTL_MS);
  timer.unref?.();
  expiryTimers.set(session.id, timer);
  return { session, created: true };
}

export function destroyTestSession(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  const timer = expiryTimers.get(id);
  if (timer) clearTimeout(timer);
  expiryTimers.delete(id);
  for (const [key, value] of aliasIndex) if (value === id) aliasIndex.delete(key);
  removeTestExpressSessions(session.oaId, session.id);
  session.messages.length = 0;
  session.traceEvents.length = 0;
  session.processedCustomerMessageIds.length = 0;
  console.info('[TEST_SESSION_DESTROYED]');
  return true;
}

export function listActiveTestSessions(): TestSandboxSession[] {
  return [...sessions.keys()].map((id) => getTestSessionById(id)).filter((session): session is TestSandboxSession => Boolean(session));
}

export function hasActiveTestSessionForAliases(customerIds: string[]): boolean {
  for (const test of sessions.values()) {
    if (customerIds.some((id) => aliasIndex.get(aliasKey(test.oaId, id)) === test.id) && isCurrentTestSession(test)) return true;
  }
  return false;
}

export function clearTestSessionsForTests(): void {
  for (const id of [...sessions.keys()]) destroyTestSession(id);
}
