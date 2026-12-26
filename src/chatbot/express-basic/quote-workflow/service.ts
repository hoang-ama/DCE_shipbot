import { createHash } from 'node:crypto';
import { maybeGenerateQuote } from '../pricing/service';
import { pricingState } from '../../../modules/pricing/state';
import { validateShippingCollectionDraft } from '../service';
import { acknowledgeFlowDelivery, ensureFlow } from '../flow';
import type { ExpressBasicSession, ExpressSessionOwner } from '../types';
import type { QuoteRecord } from '../pricing/types';
import { buildQuoteReply } from '../pricing/replies';
import {
  formatSupplierQuoteFeedback,
  parseSupplierConfirmationReply,
  parseSupplierQuoteReply,
  TEST_WARNING_LINE,
  withTestLabel,
  type SupplierQuoteDecision,
} from './supplier-reply';
import type {
  QuoteCodeAssignment,
  QuoteCodeCounter,
  QuoteWorkflowDelivery,
  QuoteWorkflowEvent,
  QuoteWorkflowPhase,
  QuoteWorkflowRecipient,
  QuoteWorkflowState,
  QuoteWorkflowStatus,
  QuoteWorkflowStore,
} from './types';

export interface SupplierQuoteReplyOutcome {
  handled: boolean;
  decision?: SupplierQuoteDecision;
  quoteCode?: string;
  priceVnd?: number;
  sessionId?: string;
  replyToSupplier?: string;
  customerMessage?: string;
  customerSent?: boolean;
}

export function isTestWorkflowState(state: Pick<QuoteWorkflowState, 'channel' | 'owner'>): boolean {
  return state.channel === 'WEB_TEST' || (state.owner.channel === 'ZALO' && state.owner.mode === 'TEST');
}

export const QUOTE_WORKFLOW_WAIT_MS = 5 * 60 * 1000;
const QUOTE_UNAVAILABLE_REPLY = 'Hiện chưa có báo giá phù hợp cho thông tin vận chuyển này. Nhân viên Đi Chung sẽ hỗ trợ anh/chị tiếp tục ạ.';
const VIETNAM_OFFSET_MS = 7 * 60 * 60 * 1000;

export function getVietnamDateParts(timestamp: number): { dateKey: string; ddmm: string } {
  const iso = new Date(timestamp + VIETNAM_OFFSET_MS).toISOString();
  const year = iso.slice(0, 4);
  const month = iso.slice(5, 7);
  const day = iso.slice(8, 10);
  return { dateKey: `${year}-${month}-${day}`, ddmm: `${day}${month}` };
}

export function formatQuoteCode(ddmm: string, sequence: number): string {
  return `BG${ddmm}-${String(sequence).padStart(3, '0')}`;
}

export interface QuoteWorkflowDependencies {
  store: QuoteWorkflowStore;
  now?: () => number;
  waitMs?: number;
  sessions: {
    get(sessionId: string): ExpressBasicSession | undefined;
    isCurrent?(session: ExpressBasicSession, owner: ExpressSessionOwner): boolean;
    restore?(state: QuoteWorkflowState): ExpressBasicSession | undefined;
  };
  listOps: () => Promise<string[]>;
  listSuppliers: () => Promise<string[]>;
  /**
   * Outbound adapter. This module never binds a real Zalo/Web sender. WEB_TEST
   * receives the experimentId as recipientId; ZALO receives recipientUserId.
   */
  send: (delivery: QuoteWorkflowDelivery, state: QuoteWorkflowState, recipientId: string) => Promise<boolean>;
  createQuote?: (session: ExpressBasicSession) => { reply: string; quote?: QuoteRecord } | Promise<{ reply: string; quote?: QuoteRecord }>;
  recordEvent?: (event: QuoteWorkflowEvent) => void;
}

function deliveryFingerprint(session: ExpressBasicSession): string {
  const { pickup, destination, items, deliveryTime, addressResolution } = session.draft;
  return JSON.stringify({ pickup, destination, items, deliveryTime, addressResolution });
}

function ownerMatches(left: ExpressSessionOwner, right: ExpressSessionOwner): boolean {
  if (left.channel !== right.channel) return false;
  if (left.channel === 'WEB_TEST' && right.channel === 'WEB_TEST') return left.experimentId === right.experimentId;
  if (left.channel !== 'ZALO' || right.channel !== 'ZALO') return false;
  return left.oaId === right.oaId
    && (left.mode || 'NORMAL') === (right.mode || 'NORMAL')
    && left.conversationSessionId === right.conversationSessionId;
}

function snapshotSession(session: ExpressBasicSession): Omit<ExpressBasicSession, 'formToken'> {
  const snapshot = structuredClone(session);
  delete (snapshot as Partial<ExpressBasicSession>).formToken;
  return snapshot;
}

function draftIsComplete(session: ExpressBasicSession): boolean {
  const result = validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues);
  return result.status === 'VALID' && result.rejected.length === 0;
}

function recipientIdFor(state: QuoteWorkflowState): string {
  return state.owner.channel === 'WEB_TEST' ? state.owner.experimentId : state.owner.recipientUserId;
}

export function formatShippingNotice(state: QuoteWorkflowState, group: 'OPS' | 'SUPPLIER' = 'OPS'): string {
  const items = state.draft.items.map((item) => {
    const count = typeof item.quantity === 'number' && item.quantity > 1 ? `${item.quantity} × ` : '';
    const weight = typeof item.weight === 'number' && item.weightUnit ? ` — ${item.weight} ${item.weightUnit}` : '';
    const dimensions = item.dimensions && [item.dimensions.length, item.dimensions.width, item.dimensions.height].every((value) => typeof value === 'number' && value > 0)
      ? ` (${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm)` : '';
    return `• ${count}${item.name || 'Hàng hóa'}${weight}${dimensions}`;
  }).join('\n');
  const isZaloTestMode = state.owner.channel === 'ZALO' && state.owner.mode === 'TEST';
  const notes = state.draft.notes?.trim();

  if (group === 'SUPPLIER') {
    const quoteCode = state.quoteCode || '';
    return [
      ...(isZaloTestMode ? ['⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG', ''] : []),
      'THÔNG TIN YÊU CẦU VẬN CHUYỂN',
      ...(quoteCode ? [`Mã báo giá: ${quoteCode}`] : []),
      '',
      `- Địa chỉ lấy hàng: ${state.draft.pickup}`,
      `- Địa chỉ giao hàng: ${state.draft.destination}`,
      `- Hàng hóa: ${items}`,
      `- Thời gian giao nhận: ${state.draft.deliveryTime}`,
      ...(notes ? [`- Ghi chú: ${notes}`] : []),
      ...(quoteCode ? [
        '',
        'Anh/chị vui lòng báo giá theo cú pháp:',
        `${quoteCode}: [giá tiền]`,
        `(Ví dụ: ${quoteCode}: 450k)`,
      ] : []),
    ].join('\n');
  }

  return [
    ...(isZaloTestMode ? ['⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG', ''] : []),
    'THÔNG TIN YÊU CẦU VẬN CHUYỂN',
    '',
    `- Địa chỉ lấy hàng: ${state.draft.pickup}`,
    `- Địa chỉ giao hàng: ${state.draft.destination}`,
    `- Hàng hóa: ${items}`,
    `- Thời gian giao nhận: ${state.draft.deliveryTime}`,
    ...(notes ? [`- Ghi chú: ${notes}`] : []),
  ].join('\n');
}

function getCurrentPrice(session: ExpressBasicSession): { reply: string; quote?: QuoteRecord } {
  const outcome = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: true });
  return { reply: outcome.quote?.reply || '', ...(outcome.quote ? { quote: outcome.quote } : {}) };
}

/**
 * Owns workflow timing and idempotency only. Session, recipient lookup,
 * delivery, and event logging are ports so Zalo/Web controllers can connect in
 * a later stage without changing conversation state or completeness rules.
 */
export function createQuoteWorkflowService(dependencies: QuoteWorkflowDependencies) {
  const now = dependencies.now || Date.now;
  const waitMs = dependencies.waitMs ?? QUOTE_WORKFLOW_WAIT_MS;
  const createQuote = dependencies.createQuote || getCurrentPrice;
  const states = new Map<string, QuoteWorkflowState>();
  const locks = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let quoteCodeCounter: QuoteCodeCounter | null = dependencies.store.loadQuoteCodeCounter?.() ?? null;

  const persist = () => dependencies.store.save([...states.values()]);
  const issueQuoteCode = (state: QuoteWorkflowState): string => {
    const timestamp = now();
    const { dateKey, ddmm } = getVietnamDateParts(timestamp);
    const loadedCounter = dependencies.store.loadQuoteCodeCounter?.();
    if (loadedCounter && (!quoteCodeCounter || loadedCounter.dateKey > quoteCodeCounter.dateKey
      || (loadedCounter.dateKey === quoteCodeCounter.dateKey && loadedCounter.lastSequence > quoteCodeCounter.lastSequence))) {
      quoteCodeCounter = loadedCounter;
    }
    const sequence = quoteCodeCounter?.dateKey === dateKey ? quoteCodeCounter.lastSequence + 1 : 1;
    quoteCodeCounter = { dateKey, lastSequence: sequence };
    dependencies.store.saveQuoteCodeCounter?.(quoteCodeCounter);
    const quoteCode = formatQuoteCode(ddmm, sequence);
    state.quoteCode = quoteCode;
    state.quoteCodeHistory = [
      ...(state.quoteCodeHistory || []),
      {
        quoteCode,
        dateKey,
        sequence,
        sessionId: state.sessionId,
        draftVersion: state.draftVersion,
        batch: state.batch,
        createdAt: timestamp,
      },
    ];
    return quoteCode;
  };
  const record = (state: QuoteWorkflowState, name: string, detail?: Record<string, unknown>) => {
    dependencies.recordEvent?.({ name, sessionId: state.sessionId, status: state.status, draftVersion: state.draftVersion, at: now(), ...(detail ? { detail } : {}) });
  };
  const withLock = async <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const previous = locks.get(sessionId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    locks.set(sessionId, current);
    await previous;
    try { return await task(); }
    finally { release(); if (locks.get(sessionId) === current) locks.delete(sessionId); }
  };
  const sessionOwnerIsCurrent = (state: QuoteWorkflowState, session = dependencies.sessions.get(state.sessionId)): session is ExpressBasicSession => Boolean(
    session && session.status === 'ACTIVE' && ownerMatches(session.owner, state.owner)
    && (!dependencies.sessions.isCurrent || dependencies.sessions.isCurrent(session, state.owner)),
  );
  const isCurrentSession = (state: QuoteWorkflowState): ExpressBasicSession | undefined => {
    const session = dependencies.sessions.get(state.sessionId);
    if (!sessionOwnerIsCurrent(state, session)) return undefined;
    if (session.draftVersion !== state.draftVersion || deliveryFingerprint(session) !== deliveryFingerprint({ ...session, draft: state.draft })) return undefined;
    if (!draftIsComplete(session)) return undefined;
    return session;
  };
  const currentWorkflow = (state: QuoteWorkflowState) => states.get(state.sessionId) === state && isCurrentSession(state) !== undefined;
  const phaseOf = (state: QuoteWorkflowState): QuoteWorkflowPhase => state.status === 'WAITING_SUPPLIER' || (state.status === 'PAUSED' && state.resumeStatus === 'WAITING_SUPPLIER') ? 'WAITING_SUPPLIER' : 'WAITING_OPS';

  async function cancelLocked(state: QuoteWorkflowState, reason: string): Promise<void> {
    if (state.status === 'CANCELLED') return;
    state.status = 'CANCELLED';
    state.deadlineAt = null;
    state.updatedAt = now();
    persist();
    record(state, 'WORKFLOW_CANCELLED', { reason });
  }

  async function pauseForInvalidDraft(state: QuoteWorkflowState): Promise<void> {
    state.resumeStatus = phaseOf(state);
    state.status = 'PAUSED';
    state.deadlineAt = null;
    state.updatedAt = now();
    persist();
    record(state, 'WORKFLOW_PAUSED_INVALID_DRAFT', { phase: state.resumeStatus, draftVersion: state.draftVersion });
  }

  async function sendRoleNotice(state: QuoteWorkflowState, group: 'OPS' | 'SUPPLIER'): Promise<void> {
    const current = dependencies.sessions.get(state.sessionId);
    if (!sessionOwnerIsCurrent(state, current)) {
      await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
      return;
    }
    if (current.draftVersion !== state.draftVersion || deliveryFingerprint(current) !== deliveryFingerprint({ ...current, draft: state.draft }) || !draftIsComplete(current)) {
      await pauseForInvalidDraft(state);
      return;
    }
    if (state.deadlineAt === null) {
      state.deadlineAt = now() + waitMs;
      state.updatedAt = now();
      persist();
    }
    let targets: string[];
    try {
      targets = await (group === 'OPS' ? dependencies.listOps() : dependencies.listSuppliers());
    } catch {
      targets = [];
    }
    const uniqueTargets = [...new Set(targets.map((target) => target.trim()).filter(Boolean))];
    const attempted = state.attemptedRecipients[group];
    let sentCount = 0;
    let failedCount = uniqueTargets.length ? 0 : 1;
    for (const target of uniqueTargets) {
      if (!currentWorkflow(state)) {
        if (states.get(state.sessionId) === state && state.status !== 'CANCELLED') {
          const latest = dependencies.sessions.get(state.sessionId);
          if (!sessionOwnerIsCurrent(state, latest)) await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
          else await pauseForInvalidDraft(state);
        }
        return;
      }
      if (attempted.includes(target)) continue;
      attempted.push(target);
      if (group === 'SUPPLIER' && !state.supplierSentAt) {
        state.supplierSentAt = now();
      }
      state.updatedAt = now();
      persist(); // Claim before the outbound side effect to prevent duplicate sends after restart.
      const notice = formatShippingNotice(state, group);
      const delivery: QuoteWorkflowDelivery = {
        recipient: group,
        text: state.channel === 'WEB_TEST'
          ? `[TEST - KHÔNG XỬ LÝ ĐƠN HÀNG] [${group}]\n${notice}`
          : notice,
        isCurrent: () => currentWorkflow(state),
      };
      record(state, `${group}_NOTICE_ATTEMPTED`, {
        recipient: state.channel === 'WEB_TEST' ? 'WEB_TEST_OWNER' : 'ROLE_ACCOUNT',
        ...(group === 'SUPPLIER' && state.quoteCode ? { quoteCode: state.quoteCode } : {}),
      });
      try {
        const sent = await dependencies.send(delivery, state, target);
        if (sent) {
          sentCount++;
          record(state, `${group}_NOTICE_SENT`, { recipient: state.channel === 'WEB_TEST' ? 'WEB_TEST_OWNER' : 'ROLE_ACCOUNT' });
        } else {
          failedCount++;
          record(state, `${group}_NOTICE_FAILED`, { recipient: state.channel === 'WEB_TEST' ? 'WEB_TEST_OWNER' : 'ROLE_ACCOUNT' });
        }
      } catch {
        failedCount++;
        record(state, `${group}_NOTICE_FAILED`, { recipient: state.channel === 'WEB_TEST' ? 'WEB_TEST_OWNER' : 'ROLE_ACCOUNT' });
      }
    }
    if (state.status !== 'WAITING_OPS' && state.status !== 'WAITING_SUPPLIER') return;
    state.lastBatchResult = { group, sentCount, failedCount };
    state.deadlineAt = now() + waitMs;
    state.updatedAt = now();
    persist();
    record(state, `${group}_TIMER_STARTED`, { deadlineAt: state.deadlineAt, durationMs: waitMs, sentCount, failedCount });
  }

  async function begin(session: ExpressBasicSession, generation = 1): Promise<QuoteWorkflowState> {
    const timestamp = now();
    const state: QuoteWorkflowState = {
      sessionId: session.sessionId,
      owner: structuredClone(session.owner),
      channel: session.owner.channel === 'WEB_TEST' ? 'WEB_TEST' : 'PRODUCTION',
      status: 'WAITING_OPS',
      draft: structuredClone(session.draft),
      draftVersion: session.draftVersion,
      sessionSnapshot: snapshotSession(session),
      deadlineAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      generation,
      batch: 1,
      attemptedRecipients: { OPS: [], SUPPLIER: [] },
      quoteAttempted: false,
    };
    issueQuoteCode(state);
    states.set(state.sessionId, state);
    persist();
    record(state, 'WORKFLOW_INITIALIZED', { phase: state.status, draftVersion: state.draftVersion, channel: state.channel, quoteCode: state.quoteCode });
    await sendRoleNotice(state, 'OPS');
    return state;
  }

  async function activate(session: ExpressBasicSession): Promise<QuoteWorkflowState | undefined> {
    return updateDraft(session);
  }

  async function updateDraft(session: ExpressBasicSession): Promise<QuoteWorkflowState | undefined> {
    return withLock(session.sessionId, async () => {
      let state = states.get(session.sessionId);
      const current = dependencies.sessions.get(session.sessionId);
      if (!current || current.status !== 'ACTIVE' || !ownerMatches(current.owner, session.owner)
        || (dependencies.sessions.isCurrent && !dependencies.sessions.isCurrent(current, session.owner))) {
        if (state) await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
        return state;
      }
      if (current !== session && (current.draftVersion !== session.draftVersion || deliveryFingerprint(current) !== deliveryFingerprint({ ...current, draft: session.draft }))) {
        session = current;
      }
      const valid = draftIsComplete(session);
      if (!state) {
        if (!valid) return undefined;
        return begin(session);
      }
      if (state.status === 'CANCELLED') return state;

      const changed = deliveryFingerprint(session) !== deliveryFingerprint({ ...session, draft: state.draft });
      const versionChanged = state.draftVersion !== session.draftVersion;
      const becameValid = state.status === 'PAUSED' && valid;
      const becameInvalid = (state.status === 'WAITING_OPS' || state.status === 'WAITING_SUPPLIER') && !valid;
      if (!changed && !versionChanged && !becameValid && !becameInvalid) {
        // Contacts and route state do not affect quote pricing, but must survive restart.
        const latestSnapshot = JSON.stringify(state.sessionSnapshot);
        const nextSnapshot = JSON.stringify(snapshotSession(session));
        if (latestSnapshot !== nextSnapshot) {
          state.sessionSnapshot = snapshotSession(session);
          state.updatedAt = now();
          persist();
        }
        return state;
      }
      if (!changed && versionChanged && !becameValid && !becameInvalid) {
        state.draft = structuredClone(session.draft);
        state.draftVersion = session.draftVersion;
        state.sessionSnapshot = snapshotSession(session);
        state.updatedAt = now();
        persist();
        return state;
      }

      const previousStatus = state.status;
      const generation = state.generation;
      const phase = previousStatus === 'SYSTEM_QUOTED' ? 'WAITING_OPS' : phaseOf(state);
      state.draft = structuredClone(session.draft);
      state.draftVersion = session.draftVersion;
      state.sessionSnapshot = snapshotSession(session);
      state.updatedAt = now();
      if (!valid) {
        state.batch++;
        await pauseForInvalidDraft(state);
        return state;
      }
      if (previousStatus === 'SYSTEM_QUOTED') {
        state.status = 'CANCELLED';
        state.deadlineAt = null;
        state.updatedAt = now();
        persist();
        record(state, 'WORKFLOW_SUPERSEDED_BY_NEW_DRAFT', { priorGeneration: generation, draftVersion: state.draftVersion });
        const next = await begin(session, generation + 1);
        return next;
      }

      state.status = phase;
      state.resumeStatus = undefined;
      state.batch++;
      if (versionChanged || !state.quoteCode) issueQuoteCode(state);
      state.quoteAttempted = false;
      state.quoteRecord = undefined;
      state.quoteReply = undefined;
      state.customerDeliveryStatus = undefined;
      state.attemptedRecipients[phase === 'WAITING_OPS' ? 'OPS' : 'SUPPLIER'] = [];
      state.supplierSentAt = null;
      state.pendingSupplierQuotes = undefined;
      state.supplierQuote = undefined;
      state.deadlineAt = null;
      persist();
      record(state, becameValid ? 'WORKFLOW_RESUMED' : 'WORKFLOW_RESET', { phase, draftVersion: state.draftVersion, quoteCode: state.quoteCode });
      await sendRoleNotice(state, phase === 'WAITING_OPS' ? 'OPS' : 'SUPPLIER');
      return state;
    });
  }

  async function cancel(sessionId: string, reason = 'EXPLICIT_CANCEL'): Promise<void> {
    await withLock(sessionId, async () => {
      const state = states.get(sessionId);
      if (state) await cancelLocked(state, reason);
    });
  }

  async function finishQuote(state: QuoteWorkflowState): Promise<void> {
    if (states.get(state.sessionId) !== state || state.status !== 'WAITING_SUPPLIER' || state.quoteAttempted) return;
    const session = isCurrentSession(state);
    if (!session) {
      const current = dependencies.sessions.get(state.sessionId);
      if (!sessionOwnerIsCurrent(state, current)) await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
      else await pauseForInvalidDraft(state);
      return;
    }
    state.quoteAttempted = true;
    state.status = 'SYSTEM_QUOTED';
    state.deadlineAt = null;
    state.updatedAt = now();
    persist(); // Claim the only pricing attempt before invoking the pricing engine.
    record(state, 'SYSTEM_QUOTE_STARTED', { draftVersion: state.draftVersion });
    let quote: { reply: string; quote?: QuoteRecord } = { reply: '' };
    let calculationFailed = false;
    try { quote = await createQuote(session); }
    catch { calculationFailed = true; }
    if (!isCurrentSession(state)) {
      const latest = dependencies.sessions.get(state.sessionId);
      if (!sessionOwnerIsCurrent(state, latest)) await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
      else await pauseForInvalidDraft(state);
      return;
    }
    state.quoteRecord = quote.quote ? structuredClone(quote.quote) : undefined;
    state.quoteReply = withTestLabel(
      quote.reply.trim() || QUOTE_UNAVAILABLE_REPLY,
      state.owner.channel === 'ZALO' && state.owner.mode === 'TEST',
    );
    state.sessionSnapshot = snapshotSession(session);
    state.updatedAt = now();
    persist();
    const quoteEvent = calculationFailed || state.quoteRecord?.status === 'ERROR'
      ? 'SYSTEM_QUOTE_FAILED'
      : state.quoteRecord?.status === 'SUCCESS' ? 'SYSTEM_QUOTE_CALCULATED' : 'SYSTEM_QUOTE_UNAVAILABLE';
    record(state, quoteEvent, {
      quoteVersion: state.quoteRecord?.quoteVersion ?? null,
      quoteStatus: state.quoteRecord?.status ?? null,
      ...(calculationFailed ? { reason: 'PRICING_ENGINE_EXCEPTION' } : {}),
    });

    state.customerDeliveryStatus = 'SENDING';
    state.updatedAt = now();
    persist();
    const delivery: QuoteWorkflowDelivery = { recipient: 'CUSTOMER', text: state.quoteReply, isCurrent: () => currentWorkflow(state) && state.status === 'SYSTEM_QUOTED' };
    try {
      const sent = delivery.isCurrent() && await dependencies.send(delivery, state, recipientIdFor(state));
      state.customerDeliveryStatus = sent ? 'SENT' : 'FAILED';
      const latestSession = dependencies.sessions.get(state.sessionId);
      if (sent && latestSession && ownerMatches(latestSession.owner, state.owner) && state.quoteRecord?.status === 'SUCCESS'
        && state.quoteRecord.draftVersion === state.draftVersion && latestSession.draftVersion === state.draftVersion) {
        const flow = ensureFlow(latestSession);
        flow.confirmedShippingVersion = state.draftVersion;
        latestSession.quoteDelivery[String(state.quoteRecord.quoteVersion)] = 'SENT';
        acknowledgeFlowDelivery(latestSession, { type: 'QUOTE', draftVersion: state.draftVersion, quoteVersion: state.quoteRecord.quoteVersion });
        record(state, 'ROUTE_A_TO_B', { quoteVersion: state.quoteRecord.quoteVersion, draftVersion: state.draftVersion });
      }
      if (latestSession && ownerMatches(latestSession.owner, state.owner)) state.sessionSnapshot = snapshotSession(latestSession);
      state.updatedAt = now();
      persist();
      record(state, sent ? 'SYSTEM_QUOTE_SENT' : 'SYSTEM_QUOTE_SEND_FAILED', { deliveryStatus: state.customerDeliveryStatus });
    } catch {
      state.customerDeliveryStatus = 'FAILED';
      const latestSession = dependencies.sessions.get(state.sessionId);
      if (latestSession && ownerMatches(latestSession.owner, state.owner)) state.sessionSnapshot = snapshotSession(latestSession);
      state.updatedAt = now();
      persist();
      record(state, 'SYSTEM_QUOTE_SEND_FAILED', { deliveryStatus: state.customerDeliveryStatus });
    }
  }

  async function runDue(at = now()): Promise<void> {
    for (const candidate of [...states.values()]) {
      if (candidate.status !== 'WAITING_OPS' && candidate.status !== 'WAITING_SUPPLIER') continue;
      if (candidate.deadlineAt === null || candidate.deadlineAt > at) continue;
      await withLock(candidate.sessionId, async () => {
        const state = states.get(candidate.sessionId);
        if (!state || state !== candidate || (state.status !== 'WAITING_OPS' && state.status !== 'WAITING_SUPPLIER')
          || state.deadlineAt === null || state.deadlineAt > at) return;
        if (!isCurrentSession(state)) {
          const current = dependencies.sessions.get(state.sessionId);
          if (!sessionOwnerIsCurrent(state, current)) await cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER');
          else await pauseForInvalidDraft(state);
          return;
        }
        if (state.status === 'WAITING_OPS') {
          record(state, 'OPS_TIMER_EXPIRED', { phase: 'WAITING_SUPPLIER' });
          state.status = 'WAITING_SUPPLIER';
          state.batch++;
          state.attemptedRecipients.SUPPLIER = [];
          state.deadlineAt = null;
          state.updatedAt = now();
          persist();
          await sendRoleNotice(state, 'SUPPLIER');
          return;
        }
        record(state, 'SUPPLIER_TIMER_EXPIRED');
        await finishQuote(state);
      });
    }
  }

  function findAssignmentByQuoteCode(quoteCode: string): { state: QuoteWorkflowState; assignment: QuoteCodeAssignment } | null {
    let bestHistorical: { state: QuoteWorkflowState; assignment: QuoteCodeAssignment } | null = null;
    for (const state of states.values()) {
      for (const assignment of state.quoteCodeHistory || []) {
        if (assignment.quoteCode !== quoteCode) continue;
        if (state.quoteCode === quoteCode && assignment.batch === state.batch) {
          return { state, assignment };
        }
        if (!bestHistorical || assignment.createdAt > bestHistorical.assignment.createdAt) {
          bestHistorical = { state, assignment };
        }
      }
      if (state.quoteCode === quoteCode) {
        return {
          state,
          assignment: {
            quoteCode,
            dateKey: getVietnamDateParts(state.createdAt).dateKey,
            sequence: 0,
            sessionId: state.sessionId,
            draftVersion: state.draftVersion,
            batch: state.batch,
            createdAt: state.createdAt,
          },
        };
      }
    }
    return bestHistorical;
  }

  async function sendSupplierFeedback(state: QuoteWorkflowState | null, supplierUserId: string, text: string): Promise<void> {
    if (!supplierUserId.trim()) return;
    const dummyState: QuoteWorkflowState = state || {
      sessionId: '',
      owner: { channel: 'ZALO', mode: 'NORMAL', oaId: '', customerId: '', recipientUserId: '', conversationSessionId: '' },
      channel: 'PRODUCTION',
      status: 'CANCELLED',
      draft: { pickup: '', destination: '', items: [], deliveryTime: '', notes: '', senderName: null, senderPhone: null, receiverName: null, receiverPhone: null },
      draftVersion: 0,
      deadlineAt: null,
      createdAt: now(),
      updatedAt: now(),
      generation: 0,
      batch: 0,
      attemptedRecipients: { OPS: [], SUPPLIER: [] },
      quoteAttempted: false,
    };
    const delivery: QuoteWorkflowDelivery = {
      recipient: 'SUPPLIER',
      text,
      isCurrent: () => true,
    };
    try {
      await dependencies.send(delivery, dummyState, supplierUserId);
    } catch {
      // Supplier feedback send failures must not break state transitions.
    }
  }

  function findLatestPendingForSupplier(supplierUserId: string): { state: QuoteWorkflowState; pending: NonNullable<QuoteWorkflowState['pendingSupplierQuotes']>[string] } | null {
    let latest: { state: QuoteWorkflowState; pending: NonNullable<QuoteWorkflowState['pendingSupplierQuotes']>[string] } | null = null;
    for (const state of states.values()) {
      const pending = state.pendingSupplierQuotes?.[supplierUserId];
      if (!pending || pending.status !== 'PENDING_CONFIRMATION') continue;
      if (!latest || pending.pendingAt > latest.pending.pendingAt) {
        latest = { state, pending };
      }
    }
    return latest;
  }

  async function finalizeAcceptedSupplierQuote(
    state: QuoteWorkflowState,
    params: { quoteCode: string; priceVnd: number; supplierUserId: string; receivedAt: number },
  ): Promise<SupplierQuoteReplyOutcome> {
    const isTest = isTestWorkflowState(state);
    const latestSession = dependencies.sessions.get(state.sessionId);
    const nextQuoteVersion = ((latestSession?.quoteHistory.at(-1)?.quoteVersion) ?? state.quoteRecord?.quoteVersion ?? 0) + 1;
    const customerQuoteVnd = Math.round((params.priceVnd * 1.3) / 1000) * 1000;
    const { senderName: _sn, senderPhone: _sp, receiverName: _rn, receiverPhone: _rp, ...shippingSnapshot } = structuredClone(state.draft);
    const quoteRecord: QuoteRecord = {
      quoteVersion: nextQuoteVersion,
      draftVersion: state.draftVersion,
      status: 'SUCCESS',
      source: 'CHAT',
      draftSnapshot: shippingSnapshot,
      services: [{
        routeCode: 'SUPPLIER',
        serviceCode: 'SUPPLIER_QUOTE',
        serviceName: 'Đi Chung Express',
        customerQuoteVnd,
        estimatedTransitTime: '',
        chargeableWeightKg: 0,
      }],
      surcharges: [],
      changedFields: [],
      reply: '',
      createdAt: params.receivedAt,
      expiresAt: null,
      pricingContextHash: createHash('sha256').update(JSON.stringify(pricingState.activeStandardRoutes)).digest('hex'),
    };
    const baseCustomerReply = buildQuoteReply(quoteRecord).reply;
    const customerMessage = withTestLabel(baseCustomerReply, isTest);
    quoteRecord.reply = customerMessage;

    state.quoteAttempted = true;
    state.status = 'SYSTEM_QUOTED';
    state.deadlineAt = null;
    state.pendingSupplierQuotes = undefined;
    state.quoteRecord = quoteRecord;
    state.quoteReply = customerMessage;
    state.supplierQuote = {
      quoteCode: params.quoteCode,
      priceVnd: params.priceVnd,
      supplierUserId: params.supplierUserId,
      receivedAt: params.receivedAt,
      draftVersion: state.draftVersion,
      batch: state.batch,
    };
    state.customerDeliveryStatus = 'SENDING';
    if (latestSession) {
      latestSession.quoteHistory.push(structuredClone(quoteRecord));
      state.sessionSnapshot = snapshotSession(latestSession);
    }
    state.updatedAt = now();
    persist();

    const customerDelivery: QuoteWorkflowDelivery = {
      recipient: 'CUSTOMER',
      text: customerMessage,
      isCurrent: () => states.get(state.sessionId) === state && state.status === 'SYSTEM_QUOTED',
    };
    let customerSent = false;
    try {
      customerSent = await dependencies.send(customerDelivery, state, recipientIdFor(state));
    } catch {
      customerSent = false;
    }
    state.customerDeliveryStatus = customerSent ? 'SENT' : 'FAILED';
    if (customerSent && latestSession && ownerMatches(latestSession.owner, state.owner) && latestSession.draftVersion === state.draftVersion) {
      const flow = ensureFlow(latestSession);
      flow.confirmedShippingVersion = state.draftVersion;
      latestSession.quoteDelivery[String(quoteRecord.quoteVersion)] = 'SENT';
      acknowledgeFlowDelivery(latestSession, { type: 'QUOTE', draftVersion: state.draftVersion, quoteVersion: quoteRecord.quoteVersion });
      record(state, 'ROUTE_A_TO_B', { quoteVersion: quoteRecord.quoteVersion, draftVersion: state.draftVersion, quoteCode: params.quoteCode });
    }
    if (latestSession && ownerMatches(latestSession.owner, state.owner)) {
      state.sessionSnapshot = snapshotSession(latestSession);
    }
    state.updatedAt = now();
    persist();
    record(state, 'SUPPLIER_QUOTE_ACCEPTED', {
      quoteCode: params.quoteCode,
      priceVnd: params.priceVnd,
      customerSent,
      isTest,
    });

    const replyToSupplier = formatSupplierQuoteFeedback('ACCEPTED', {
      quoteCode: params.quoteCode,
      priceVnd: params.priceVnd,
      isTest,
    });
    await sendSupplierFeedback(state, params.supplierUserId, replyToSupplier);
    return {
      handled: true,
      decision: 'ACCEPTED',
      quoteCode: params.quoteCode,
      priceVnd: params.priceVnd,
      sessionId: state.sessionId,
      replyToSupplier,
      customerMessage,
      customerSent,
    };
  }

  async function handleSupplierQuoteReply(input: {
    supplierUserId: string;
    messageText: string;
    receivedAt?: number;
  }): Promise<SupplierQuoteReplyOutcome> {
    const receivedAt = input.receivedAt ?? now();
    const supplierUserId = String(input.supplierUserId || '').trim();
    const parsed = parseSupplierQuoteReply(input.messageText);

    if (!parsed) {
      const action = parseSupplierConfirmationReply(input.messageText);
      if (!action || !supplierUserId) return { handled: false };
      const pendingMatch = findLatestPendingForSupplier(supplierUserId);
      if (!pendingMatch) return { handled: false };

      return withLock(pendingMatch.state.sessionId, async () => {
        const state = states.get(pendingMatch.state.sessionId);
        const pending = state?.pendingSupplierQuotes?.[supplierUserId];
        if (!state || !pending || pending.status !== 'PENDING_CONFIRMATION') {
          return { handled: false };
        }
        const isTest = isTestWorkflowState(state);

        if (action === 'CHANGE') {
          const replyToSupplier = formatSupplierQuoteFeedback('CHANGE_REQUESTED', {
            quoteCode: pending.quoteCode,
            isTest,
          });
          record(state, 'SUPPLIER_QUOTE_CHANGE_REQUESTED', { quoteCode: pending.quoteCode });
          await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
          return {
            handled: true,
            decision: 'CHANGE_REQUESTED',
            quoteCode: pending.quoteCode,
            sessionId: state.sessionId,
            replyToSupplier,
          };
        }

        // action === 'CONFIRM': re-run checks under session lock before sending to customer
        const latestSession = dependencies.sessions.get(state.sessionId);
        const currentDraftVersion = latestSession?.draftVersion ?? state.draftVersion;
        if (!state.attemptedRecipients.SUPPLIER.includes(supplierUserId)) {
          delete state.pendingSupplierQuotes![supplierUserId];
          persist();
          const replyToSupplier = formatSupplierQuoteFeedback('UNAUTHORIZED_SUPPLIER', {
            quoteCode: pending.quoteCode,
            isTest,
          });
          record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'UNAUTHORIZED_SUPPLIER', quoteCode: pending.quoteCode });
          await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
          return { handled: true, decision: 'UNAUTHORIZED_SUPPLIER', quoteCode: pending.quoteCode, sessionId: state.sessionId, replyToSupplier };
        }

        if (pending.draftVersion !== currentDraftVersion || (state.quoteCode && state.quoteCode !== pending.quoteCode)) {
          delete state.pendingSupplierQuotes![supplierUserId];
          persist();
          const replyToSupplier = formatSupplierQuoteFeedback('STALE_DRAFT', {
            quoteCode: pending.quoteCode,
            latestQuoteCode: state.quoteCode || pending.quoteCode,
            isTest,
          });
          record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'STALE_DRAFT', quoteCode: pending.quoteCode, latestQuoteCode: state.quoteCode });
          await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
          return { handled: true, decision: 'STALE_DRAFT', quoteCode: pending.quoteCode, sessionId: state.sessionId, replyToSupplier };
        }

        if (state.status === 'CANCELLED' || state.status === 'SYSTEM_QUOTED' || Boolean(state.supplierQuote) || state.quoteAttempted) {
          delete state.pendingSupplierQuotes![supplierUserId];
          persist();
          const replyToSupplier = formatSupplierQuoteFeedback('ALREADY_QUOTED', {
            quoteCode: pending.quoteCode,
            isTest,
          });
          record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'ALREADY_QUOTED', quoteCode: pending.quoteCode });
          await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
          return { handled: true, decision: 'ALREADY_QUOTED', quoteCode: pending.quoteCode, sessionId: state.sessionId, replyToSupplier };
        }

        const sentAt = state.supplierSentAt ?? state.createdAt;
        if (receivedAt - sentAt > waitMs) {
          delete state.pendingSupplierQuotes![supplierUserId];
          persist();
          const replyToSupplier = formatSupplierQuoteFeedback('EXPIRED_WINDOW', {
            quoteCode: pending.quoteCode,
            isTest,
          });
          record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'EXPIRED_WINDOW', quoteCode: pending.quoteCode, elapsedMs: receivedAt - sentAt });
          await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
          return { handled: true, decision: 'EXPIRED_WINDOW', quoteCode: pending.quoteCode, sessionId: state.sessionId, replyToSupplier };
        }

        return finalizeAcceptedSupplierQuote(state, {
          quoteCode: pending.quoteCode,
          priceVnd: pending.pendingPriceVnd,
          supplierUserId,
          receivedAt,
        });
      });
    }

    const found = findAssignmentByQuoteCode(parsed.quoteCode);
    if (!found) {
      const replyToSupplier = formatSupplierQuoteFeedback('CODE_NOT_FOUND', { quoteCode: parsed.quoteCode });
      await sendSupplierFeedback(null, supplierUserId, replyToSupplier);
      return { handled: true, decision: 'CODE_NOT_FOUND', quoteCode: parsed.quoteCode, replyToSupplier };
    }

    return withLock(found.state.sessionId, async () => {
      const state = states.get(found.state.sessionId);
      if (!state) {
        const replyToSupplier = formatSupplierQuoteFeedback('CODE_NOT_FOUND', { quoteCode: parsed.quoteCode });
        await sendSupplierFeedback(null, supplierUserId, replyToSupplier);
        return { handled: true, decision: 'CODE_NOT_FOUND', quoteCode: parsed.quoteCode, replyToSupplier };
      }
      const isTest = isTestWorkflowState(state);
      const latestSession = dependencies.sessions.get(state.sessionId);
      const currentDraftVersion = latestSession?.draftVersion ?? state.draftVersion;

      // Step 2: UNAUTHORIZED_SUPPLIER
      if (!supplierUserId || !state.attemptedRecipients.SUPPLIER.includes(supplierUserId)) {
        const replyToSupplier = formatSupplierQuoteFeedback('UNAUTHORIZED_SUPPLIER', {
          quoteCode: parsed.quoteCode,
          isTest,
        });
        record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'UNAUTHORIZED_SUPPLIER', quoteCode: parsed.quoteCode });
        await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
        return { handled: true, decision: 'UNAUTHORIZED_SUPPLIER', quoteCode: parsed.quoteCode, sessionId: state.sessionId, replyToSupplier };
      }

      // Step 3: STALE_DRAFT
      if (found.assignment.draftVersion !== currentDraftVersion || (state.quoteCode && state.quoteCode !== parsed.quoteCode)) {
        const replyToSupplier = formatSupplierQuoteFeedback('STALE_DRAFT', {
          quoteCode: parsed.quoteCode,
          latestQuoteCode: state.quoteCode || parsed.quoteCode,
          isTest,
        });
        record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'STALE_DRAFT', quoteCode: parsed.quoteCode, latestQuoteCode: state.quoteCode });
        await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
        return { handled: true, decision: 'STALE_DRAFT', quoteCode: parsed.quoteCode, sessionId: state.sessionId, replyToSupplier };
      }

      // Step 4: ALREADY_QUOTED
      if (state.status === 'CANCELLED' || state.status === 'SYSTEM_QUOTED' || Boolean(state.supplierQuote) || state.quoteAttempted) {
        const replyToSupplier = formatSupplierQuoteFeedback('ALREADY_QUOTED', {
          quoteCode: parsed.quoteCode,
          isTest,
        });
        record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'ALREADY_QUOTED', quoteCode: parsed.quoteCode });
        await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
        return { handled: true, decision: 'ALREADY_QUOTED', quoteCode: parsed.quoteCode, sessionId: state.sessionId, replyToSupplier };
      }

      // Step 5: EXPIRED_WINDOW
      const sentAt = state.supplierSentAt ?? state.createdAt;
      if (receivedAt - sentAt > waitMs) {
        const replyToSupplier = formatSupplierQuoteFeedback('EXPIRED_WINDOW', {
          quoteCode: parsed.quoteCode,
          isTest,
        });
        record(state, 'SUPPLIER_QUOTE_REJECTED', { decision: 'EXPIRED_WINDOW', quoteCode: parsed.quoteCode, elapsedMs: receivedAt - sentAt });
        await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
        return { handled: true, decision: 'EXPIRED_WINDOW', quoteCode: parsed.quoteCode, sessionId: state.sessionId, replyToSupplier };
      }

      // Step 5b: Save PENDING_CONFIRMATION and ask supplier to confirm before sending to customer
      state.pendingSupplierQuotes = {
        ...(state.pendingSupplierQuotes || {}),
        [supplierUserId]: {
          status: 'PENDING_CONFIRMATION',
          quoteCode: parsed.quoteCode,
          supplierUserId,
          pendingPriceVnd: parsed.priceVnd,
          pendingPriceRaw: parsed.rawPrice,
          pendingAt: receivedAt,
          draftVersion: state.draftVersion,
          batch: state.batch,
        },
      };
      state.updatedAt = now();
      persist();
      const replyToSupplier = formatSupplierQuoteFeedback('PENDING_CONFIRMATION', {
        quoteCode: parsed.quoteCode,
        priceVnd: parsed.priceVnd,
        rawPrice: parsed.rawPrice,
        isTest,
      });
      record(state, 'SUPPLIER_QUOTE_PENDING_CONFIRMATION', {
        quoteCode: parsed.quoteCode,
        priceVnd: parsed.priceVnd,
        rawPrice: parsed.rawPrice,
        isTest,
      });
      await sendSupplierFeedback(state, supplierUserId, replyToSupplier);
      return {
        handled: true,
        decision: 'PENDING_CONFIRMATION',
        quoteCode: parsed.quoteCode,
        priceVnd: parsed.priceVnd,
        sessionId: state.sessionId,
        replyToSupplier,
        customerSent: false,
      };
    });
  }

  return {
    activate,
    updateDraft,
    cancel,
    handleSupplierQuoteReply,
    async cancelOwner(owner: ExpressSessionOwner, reason = 'OWNER_INVALIDATED') {
      const ids = [...states.values()].filter((state) => ownerMatches(state.owner, owner)).map((state) => state.sessionId);
      await Promise.all(ids.map((sessionId) => cancel(sessionId, reason)));
    },
    async restore(): Promise<void> {
      states.clear();
      const loadedCounter = dependencies.store.loadQuoteCodeCounter?.();
      quoteCodeCounter = loadedCounter ? structuredClone(loadedCounter) : null;
      for (const state of dependencies.store.load()) {
        if (!state?.sessionId || !((state.channel === 'PRODUCTION' && state.owner?.channel === 'ZALO') || (state.channel === 'WEB_TEST' && state.owner?.channel === 'WEB_TEST'))) continue;
        states.set(state.sessionId, state);
        for (const assignment of state.quoteCodeHistory || []) {
          if (!quoteCodeCounter || assignment.dateKey > quoteCodeCounter.dateKey
            || (assignment.dateKey === quoteCodeCounter.dateKey && assignment.sequence > quoteCodeCounter.lastSequence)) {
            quoteCodeCounter = { dateKey: assignment.dateKey, lastSequence: assignment.sequence };
          }
        }
      }
      for (const state of [...states.values()]) {
        if (state.status === 'CANCELLED') continue;
        if (state.status === 'SYSTEM_QUOTED') {
          if (state.customerDeliveryStatus === 'SENDING' || state.customerDeliveryStatus === undefined) {
            state.customerDeliveryStatus = 'UNKNOWN';
            state.updatedAt = now();
            persist();
            record(state, 'SYSTEM_QUOTE_DELIVERY_UNKNOWN_AFTER_RESTART');
          }
          let deliveredSession = dependencies.sessions.get(state.sessionId);
          if (!deliveredSession && dependencies.sessions.restore) deliveredSession = dependencies.sessions.restore(state);
          if (sessionOwnerIsCurrent(state, deliveredSession)) {
            if (state.customerDeliveryStatus === 'SENT' && state.quoteRecord?.status === 'SUCCESS'
              && state.quoteRecord.draftVersion === state.draftVersion && deliveredSession.draftVersion === state.draftVersion) {
              ensureFlow(deliveredSession).confirmedShippingVersion = state.draftVersion;
              deliveredSession.quoteDelivery[String(state.quoteRecord.quoteVersion)] = 'SENT';
              acknowledgeFlowDelivery(deliveredSession, { type: 'QUOTE', draftVersion: state.draftVersion, quoteVersion: state.quoteRecord.quoteVersion });
              record(state, 'ROUTE_B_RESTORED_AFTER_CONFIRMED_QUOTE_DELIVERY', { quoteVersion: state.quoteRecord.quoteVersion });
            }
            state.sessionSnapshot = snapshotSession(deliveredSession);
            state.updatedAt = now();
          }
          persist();
          continue;
        }
        let current = dependencies.sessions.get(state.sessionId);
        if (!current && dependencies.sessions.restore) current = dependencies.sessions.restore(state);
        if (!sessionOwnerIsCurrent(state, current)) {
          await withLock(state.sessionId, () => cancelLocked(state, 'SESSION_NOT_CURRENT_OR_HUMAN_TAKEOVER'));
        } else if ((state.status === 'WAITING_OPS' || state.status === 'WAITING_SUPPLIER') && !isCurrentSession(state)) {
          await withLock(state.sessionId, () => pauseForInvalidDraft(state));
        }
      }
      persist();
    },
    start(intervalMs = 1_000) {
      if (!timer) {
        timer = setInterval(() => { void runDue().catch((error) => console.error('[QUOTE_WORKFLOW_SCHEDULER_FAILED]', error?.message || error)); }, intervalMs);
        timer.unref?.();
      }
    },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
    runDue,
    get(sessionId: string) { const state = states.get(sessionId); return state ? structuredClone(state) : undefined; },
    list() { return [...states.values()].map((state) => structuredClone(state)); },
  };
}

export type QuoteWorkflowService = ReturnType<typeof createQuoteWorkflowService>;
export type { QuoteWorkflowEvent, QuoteWorkflowPhase, QuoteWorkflowRecipient, QuoteWorkflowState, QuoteWorkflowStatus } from './types';
