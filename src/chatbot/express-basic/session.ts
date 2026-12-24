import { randomBytes, randomUUID } from 'node:crypto';
import type { ExpressBasicResponse, ExpressBasicSession, ExpressSessionOwner } from './types';
import { createEmptyDraft } from './draft';

const SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
const sessions = new Map<string, ExpressBasicSession>();
const experimentSessions = new Map<string, string>();
const zaloOwnerSessions = new Map<string, string>();
const zaloAliasSessions = new Map<string, string>();
const tokenOwners = new Map<string, string>();
const locks = new Map<string, Promise<void>>();
type IdempotentEntry = { createdAt: number; sessionId: string; result: ExpressBasicResponse };
const idempotency = new Map<string, Map<string, IdempotentEntry>>();

type ZaloOwner = Extract<ExpressSessionOwner, { channel: 'ZALO' }>;
type ZaloMode = 'NORMAL' | 'TEST';
const ownerMode = (owner: ZaloOwner): ZaloMode => owner.mode || 'NORMAL';
const ownerKey = (owner: ZaloOwner) => JSON.stringify([owner.oaId, ownerMode(owner), owner.canonicalCustomerId || owner.customerId, owner.conversationSessionId]);
const aliasKey = (oaId: string, id: string, mode: ZaloMode = 'NORMAL') => JSON.stringify([oaId, mode, id]);

function isTestOwnerExpired(owner: ExpressSessionOwner, now = Date.now()): boolean {
  return owner.channel === 'ZALO' && owner.mode === 'TEST' &&
    (typeof owner.testExpiresAt !== 'number' || !Number.isFinite(owner.testExpiresAt) || owner.testExpiresAt <= now);
}

function newSession(sessionId: string, owner: ExpressSessionOwner, experimentId?: string): ExpressBasicSession {
  const now = Date.now();
  return {
    sessionId,
    owner,
    ...(experimentId ? { experimentId } : {}),
    formSent: false,
    flow: { stage: 'COLLECTING_SHIPPING', confirmationVersion: null, confirmedShippingVersion: null, acceptedQuoteVersion: null },
    formToken: null,
    draftVersion: 0,
    status: 'ACTIVE',
    draft: createEmptyDraft(),
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: now,
    updatedAt: now,
  };
}

function removeIndexes(session: ExpressBasicSession): void {
  if (session.owner.channel === 'WEB_TEST') experimentSessions.delete(session.owner.experimentId);
  else {
    zaloOwnerSessions.delete(ownerKey(session.owner));
    for (const [key, id] of zaloAliasSessions) if (id === session.sessionId) zaloAliasSessions.delete(key);
  }
}

function deleteSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.formToken) tokenOwners.delete(session.formToken);
  removeIndexes(session);
  sessions.delete(sessionId);
  idempotency.delete(sessionId);
}

export function isCurrentSession(session: ExpressBasicSession): boolean {
  return sessions.get(session.sessionId) === session && !isTestOwnerExpired(session.owner);
}

function withRawLock<T>(key: string, operation: () => Promise<T> | T): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, current);
  return previous.then(async () => {
    try { return await operation(); }
    finally { release(); if (locks.get(key) === current) locks.delete(key); }
  });
}

function resolveSessionId(id: string): string | undefined {
  return sessions.has(id) ? id : experimentSessions.get(id) || zaloOwnerSessions.get(id);
}

export function invalidateFormToken(session: ExpressBasicSession, options: { register?: boolean } = {}): void {
  if (options.register !== false && session.formToken) tokenOwners.delete(session.formToken);
  session.formToken = null;
}

export function pruneExpiredSessions(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (isTestOwnerExpired(session.owner, now)) { deleteSession(id); continue; }
    if (now - session.updatedAt > SESSION_TTL_MS && !locks.has(id)) deleteSession(id);
  }
  for (const [sessionId, entries] of idempotency) {
    if (!sessions.has(sessionId)) { idempotency.delete(sessionId); continue; }
    for (const [messageId, entry] of entries) if (now - entry.createdAt > SESSION_TTL_MS) entries.delete(messageId);
    if (!entries.size) idempotency.delete(sessionId);
  }
}

export function getSession(experimentId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = resolveSessionId(experimentId);
  return sessionId ? sessions.get(sessionId) : undefined;
}

/** Web playground access must never resolve a Zalo-owned session ID. */
export function getExperimentSession(experimentId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = experimentSessions.get(experimentId);
  return sessionId ? sessions.get(sessionId) : undefined;
}

/** Read an existing Zalo Express Basic session for the exact customer/chat pair.
 * This deliberately never creates sessions and refuses ambiguous matches. */
export function getZaloSessionForCrm(customerId: string, conversationSessionId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  if (!customerId.trim() || !conversationSessionId.trim()) return undefined;
  const matches = [...sessions.values()].filter((session) => {
    if (session.owner.channel !== 'ZALO' || ownerMode(session.owner) !== 'NORMAL' || session.owner.conversationSessionId !== conversationSessionId) return false;
    const owner = session.owner;
    const customerIds = [owner.customerId, owner.canonicalCustomerId, owner.recipientUserId, ...(owner.customerAliases || [])];
    return customerIds.includes(customerId);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Read-only lookup for one isolated sandbox; does not resolve or create NORMAL sessions. */
export function getTestExpressSession(oaId: string, testSessionId: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const matches = [...sessions.values()].filter((session) => session.owner.channel === 'ZALO' &&
    session.owner.mode === 'TEST' && session.owner.oaId === oaId &&
    session.owner.conversationSessionId === testSessionId && isCurrentSession(session));
  return matches.length === 1 ? matches[0] : undefined;
}

export function getOrCreateSession(experimentId: string): ExpressBasicSession {
  pruneExpiredSessions();
  const existingId = experimentSessions.get(experimentId);
  const existing = existingId ? sessions.get(existingId) : undefined;
  if (existing) return existing;
  const session = newSession(randomUUID(), { channel: 'WEB_TEST', experimentId }, experimentId);
  sessions.set(session.sessionId, session);
  experimentSessions.set(experimentId, session.sessionId);
  return session;
}

/** Create a Zalo-owned session only from already-authenticated webhook identity. */
export function getOrCreateZaloSession(
  owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>,
  linkedCustomerIds: string[] = [],
): { session: ExpressBasicSession; isNewSession: boolean } {
  pruneExpiredSessions();
  const mode = ownerMode(owner);
  if (mode === 'TEST' && isTestOwnerExpired(owner)) throw new Error('TEST_SESSION_EXPIRED');
  const aliases = Array.from(new Set([owner.customerId, owner.recipientUserId, ...linkedCustomerIds]
    .map((id) => String(id || '').trim())
    .filter((id) => id && id !== owner.oaId)));
  const canonicalCustomerId = aliases.slice().sort()[0] || owner.customerId;
  const canonicalOwner: ZaloOwner = { ...owner, customerId: canonicalCustomerId, canonicalCustomerId, customerAliases: aliases };
  const key = ownerKey(canonicalOwner);
  const aliasSessionIds = new Set(aliases.map((id) => zaloAliasSessions.get(aliasKey(owner.oaId, id, mode))).filter((id): id is string => Boolean(id)));
  if (aliasSessionIds.size > 1) {
    console.error('EXPRESS_SESSION_OWNER_CONFLICT');
    throw new Error('EXPRESS_SESSION_OWNER_CONFLICT');
  }
  let existingId = zaloOwnerSessions.get(key) || aliasSessionIds.values().next().value;
  let existing = existingId ? sessions.get(existingId) : undefined;
  if (existing) {
    const existingOwner = existing.owner.channel === 'ZALO' ? existing.owner : undefined;
    if (existingOwner && existingOwner.oaId === owner.oaId && existingOwner.conversationSessionId !== owner.conversationSessionId) {
      // A new 24-hour Zalo conversation starts a fresh order draft for the same customer.
      deleteSession(existing.sessionId);
      existing = undefined;
      existingId = undefined;
    }
  }
  if (existing) {
    const existingOwner = existing.owner.channel === 'ZALO' ? existing.owner : undefined;
    const intersects = Boolean(existingOwner && existingOwner.oaId === owner.oaId && existingOwner.conversationSessionId === owner.conversationSessionId &&
      [existingOwner.customerId, ...(existingOwner.customerAliases || [])].some((id) => aliases.includes(id)));
    if (!intersects) {
      console.error('EXPRESS_SESSION_OWNER_CONFLICT');
      throw new Error('EXPRESS_SESSION_OWNER_CONFLICT');
    }
    if (existingOwner) {
      zaloOwnerSessions.delete(ownerKey(existingOwner));
      existing.owner = { ...canonicalOwner };
      zaloOwnerSessions.set(key, existing.sessionId);
    }
    existing.updatedAt = Date.now();
    for (const id of aliases) {
      if (id) zaloAliasSessions.set(aliasKey(owner.oaId, id, mode), existing.sessionId);
    }
    return { session: existing, isNewSession: false };
  }

  // A linked identifier may point at the previous 24-hour conversation. The
  // conversationSessionId is authoritative; remove that stale draft/token.
  for (const id of aliases) {
    if (!id) continue;
    const previousId = zaloAliasSessions.get(aliasKey(owner.oaId, id, mode));
    if (previousId && previousId !== existingId) deleteSession(previousId);
  }

  const session = newSession(randomUUID(), canonicalOwner);
  sessions.set(session.sessionId, session);
  zaloOwnerSessions.set(key, session.sessionId);
  for (const id of aliases) {
    if (id) zaloAliasSessions.set(aliasKey(owner.oaId, id, mode), session.sessionId);
  }
  return { session, isNewSession: true };
}

/** Restore a production Zalo Express session snapshot owned by quote-workflow. */
export function restoreZaloSessionSnapshot(snapshot: Omit<ExpressBasicSession, 'formToken'>): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const owner = snapshot.owner;
  if (owner.channel !== 'ZALO' || ownerMode(owner) !== 'NORMAL' || snapshot.status !== 'ACTIVE') return undefined;
  const existing = sessions.get(snapshot.sessionId);
  if (existing) return JSON.stringify(existing.owner) === JSON.stringify(owner) ? existing : undefined;

  const aliases = Array.from(new Set([
    owner.customerId,
    owner.recipientUserId,
    owner.canonicalCustomerId || '',
    ...(owner.customerAliases || []),
  ].map((id) => String(id || '').trim()).filter((id) => id && id !== owner.oaId)));
  const matchingOwnerSession = zaloOwnerSessions.get(ownerKey(owner));
  if (matchingOwnerSession && matchingOwnerSession !== snapshot.sessionId) return undefined;
  if (aliases.some((id) => {
    const indexed = zaloAliasSessions.get(aliasKey(owner.oaId, id, ownerMode(owner)));
    return Boolean(indexed && indexed !== snapshot.sessionId);
  })) return undefined;

  const restored: ExpressBasicSession = { ...structuredClone(snapshot), formToken: null };
  sessions.set(restored.sessionId, restored);
  zaloOwnerSessions.set(ownerKey(owner), restored.sessionId);
  for (const id of aliases) zaloAliasSessions.set(aliasKey(owner.oaId, id, ownerMode(owner)), restored.sessionId);
  return restored;
}

/** Restore an active Web Chat Test session owned by the persisted quote workflow. */
export function restoreWebTestSessionSnapshot(snapshot: Omit<ExpressBasicSession, 'formToken'>): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const owner = snapshot.owner;
  if (owner.channel !== 'WEB_TEST' || snapshot.status !== 'ACTIVE' || !owner.experimentId) return undefined;
  const existingId = experimentSessions.get(owner.experimentId);
  if (existingId && existingId !== snapshot.sessionId) return undefined;
  const existing = sessions.get(snapshot.sessionId);
  if (existing) return existing.owner.channel === 'WEB_TEST' && existing.owner.experimentId === owner.experimentId ? existing : undefined;
  const restored: ExpressBasicSession = { ...structuredClone(snapshot), formToken: null };
  sessions.set(restored.sessionId, restored);
  experimentSessions.set(owner.experimentId, restored.sessionId);
  return restored;
}

export async function resetZaloSession(owner: ZaloOwner, linkedCustomerIds: string[] = []): Promise<ExpressBasicSession> {
  const current = getOrCreateZaloSession(owner, linkedCustomerIds).session;
  return withSessionLock(current.sessionId, () => {
    if (isCurrentSession(current)) deleteSession(current.sessionId);
    return getOrCreateZaloSession(owner, linkedCustomerIds).session;
  });
}

export function ensureFormToken(session: ExpressBasicSession, options: { register?: boolean } = {}): string {
  if (!session.formToken) session.formToken = randomBytes(32).toString('hex');
  if (options.register !== false) tokenOwners.set(session.formToken, session.sessionId);
  return session.formToken;
}

/** Apply a completed working copy and update token ownership atomically. */
export function commitSessionChanges(target: ExpressBasicSession, working: ExpressBasicSession): void {
  if (!isCurrentSession(target)) throw new Error('EXPRESS_SESSION_SUPERSEDED');
  if (target.sessionId !== working.sessionId) throw new Error('EXPRESS_SESSION_ID_MISMATCH');
  if (JSON.stringify(target.owner) !== JSON.stringify(working.owner)) throw new Error('EXPRESS_SESSION_OWNER_MISMATCH');
  const previousToken = target.formToken;
  const next = structuredClone(working);
  Object.assign(target, next);
  if (previousToken && previousToken !== target.formToken) tokenOwners.delete(previousToken);
  if (target.formToken && target.status === 'ACTIVE' && isCurrentSession(target)) tokenOwners.set(target.formToken, target.sessionId);
}

/** Replace a closed order draft after an explicit new transport request, preserving its owner but issuing a fresh session ID. */
export function replaceClosedSessionWithNewOrder(target: ExpressBasicSession, working: ExpressBasicSession): ExpressBasicSession {
  if (!isCurrentSession(target)) throw new Error('EXPRESS_SESSION_SUPERSEDED');
  if (target.status !== 'CLOSED' || working.status !== 'ACTIVE') throw new Error('EXPRESS_SESSION_NOT_CLOSED');
  if (JSON.stringify(target.owner) !== JSON.stringify(working.owner)) throw new Error('EXPRESS_SESSION_OWNER_MISMATCH');
  const replacement = structuredClone(working);
  replacement.sessionId = randomUUID();
  replacement.createdAt = Date.now();
  replacement.updatedAt = Date.now();
  if (target.formToken) tokenOwners.delete(target.formToken);
  removeIndexes(target);
  sessions.delete(target.sessionId);
  idempotency.delete(target.sessionId);
  sessions.set(replacement.sessionId, replacement);
  if (replacement.owner.channel === 'WEB_TEST') {
    experimentSessions.set(replacement.owner.experimentId, replacement.sessionId);
  } else {
    zaloOwnerSessions.set(ownerKey(replacement.owner), replacement.sessionId);
    for (const alias of replacement.owner.customerAliases || [replacement.owner.customerId, replacement.owner.recipientUserId]) {
      if (alias) zaloAliasSessions.set(aliasKey(replacement.owner.oaId, alias, ownerMode(replacement.owner)), replacement.sessionId);
    }
  }
  if (replacement.formToken && replacement.status === 'ACTIVE') tokenOwners.set(replacement.formToken, replacement.sessionId);
  return replacement;
}

export function getSessionByFormToken(token: string): ExpressBasicSession | undefined {
  pruneExpiredSessions();
  const sessionId = tokenOwners.get(token);
  if (!sessionId) return undefined;
  const session = sessions.get(sessionId);
  if (!session || session.formToken !== token || session.status !== 'ACTIVE') return undefined;
  return session;
}

export function removeSession(id: string): void {
  const sessionId = resolveSessionId(id);
  if (sessionId) deleteSession(sessionId);
}

export function removeExperimentSession(experimentId: string): void {
  const sessionId = experimentSessions.get(experimentId);
  if (sessionId) deleteSession(sessionId);
}

export async function resetExperimentSession(experimentId: string): Promise<void> {
  const session = getExperimentSession(experimentId);
  if (!session) return;
  await withSessionLock(session.sessionId, () => {
    if (getExperimentSession(experimentId) === session && isCurrentSession(session)) deleteSession(session.sessionId);
  });
}

export function withSessionLock<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
  return withRawLock(sessionId, operation);
}

export async function withExperimentSessionLock<T>(experimentId: string, operation: () => Promise<T> | T): Promise<T> {
  const key = `web-test:${experimentId}`;
  const previous = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, current);
  await previous;
  try { return await operation(); }
  finally { release(); if (locks.get(key) === current) locks.delete(key); }
}

export function getIdempotentResult(sessionId: string, messageId: string): ExpressBasicResponse | undefined {
  const resolvedId = resolveSessionId(sessionId);
  const item = resolvedId ? idempotency.get(resolvedId)?.get(messageId) : undefined;
  return item ? structuredClone(item.result) : undefined;
}

export function getExperimentIdempotentResult(experimentId: string, messageId: string): ExpressBasicResponse | undefined {
  const sessionId = experimentSessions.get(experimentId);
  const item = sessionId ? idempotency.get(sessionId)?.get(messageId) : undefined;
  return item ? structuredClone(item.result) : undefined;
}

export function storeIdempotentResult(sessionId: string, messageId: string, result: ExpressBasicResponse): void {
  const resolvedId = resolveSessionId(sessionId);
  if (!resolvedId) return;
  const entries = idempotency.get(resolvedId) || new Map<string, IdempotentEntry>();
  entries.set(messageId, { createdAt: Date.now(), sessionId: resolvedId, result: structuredClone(result) });
  idempotency.set(resolvedId, entries);
}

/** Removes only Express Basic sessions owned by one isolated Zalo test sandbox. */
export function removeTestExpressSessions(oaId: string, testSessionId: string): void {
  for (const [id, session] of sessions) {
    const owner = session.owner;
    if (owner.channel === 'ZALO' && owner.mode === 'TEST' && owner.oaId === oaId && owner.conversationSessionId === testSessionId) {
      deleteSession(id);
    }
  }
}

export function storeExperimentIdempotentResult(experimentId: string, messageId: string, result: ExpressBasicResponse): void {
  const sessionId = experimentSessions.get(experimentId);
  if (sessionId) storeIdempotentResult(sessionId, messageId, result);
}

export function clearExpressBasicSessionsForTests(): void {
  sessions.clear(); experimentSessions.clear(); zaloOwnerSessions.clear(); zaloAliasSessions.clear();
  tokenOwners.clear(); locks.clear(); idempotency.clear();
}
