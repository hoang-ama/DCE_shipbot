import path from 'node:path';
import { databaseState } from '../../../database/connection';
import { ROOT_DIR } from '../../../config/paths';
import { liveZalo } from '../../../config/env';
import { listOpsAccounts } from '../../../modules/supplier/ops-registration';
import { listSupplierAccounts } from '../../../modules/supplier/supplier-registration';
import { sendChatbotReply, sendOpsShippingNotice } from '../../../modules/zalo/messaging/notifications/chatbot';
import { inMemoryCustomers } from '../../../modules/customer/state';
import { recordCrmInteraction } from '../../../modules/customer/service';
import { zaloUserSessions } from '../../conversation/state';
import { findExistingConversationSession, isSessionExpired24h, saveSessionsCache } from '../../conversation/service';
import { expressDraftToCrmInfo } from '../crm-adapter';
import { getExperimentSession, getSession, isCurrentSession, restoreWebTestSessionSnapshot, restoreZaloSessionSnapshot, withSessionLock } from '../session';
import { maybeGenerateQuote } from '../pricing/service';
import { validateShippingCollectionDraft } from '../service';
import { createQuoteWorkflowFileStore } from './storage';
import { createQuoteWorkflowService } from './service';
import type { QuoteWorkflowDelivery, QuoteWorkflowState, QuoteWorkflowStore } from './types';
import type { ExpressBasicSession, ExpressSessionOwner } from '../types';
import type { QuoteRecord } from '../pricing/types';

export interface ZaloQuoteWorkflowOverrides {
  store?: QuoteWorkflowStore;
  now?: () => number;
  waitMs?: number;
  getSession?: (sessionId: string) => ExpressBasicSession | undefined;
  restoreSession?: (state: QuoteWorkflowState) => ExpressBasicSession | undefined;
  isCurrent?: (session: ExpressBasicSession, owner: ExpressSessionOwner) => boolean;
  listOps?: () => Promise<string[]>;
  listSuppliers?: () => Promise<string[]>;
  sendOps?: (recipientId: string, text: string) => Promise<boolean>;
  sendCustomer?: (recipientId: string, text: string) => Promise<boolean>;
  liveEnabled?: () => boolean;
  persistCustomerReply?: (state: QuoteWorkflowState, text: string) => Promise<void>;
  createQuote?: (session: ExpressBasicSession) => { reply: string; quote?: QuoteRecord } | Promise<{ reply: string; quote?: QuoteRecord }>;
  log?: (message: string) => void;
}

function ownerIds(owner: Extract<ExpressSessionOwner, { channel: 'ZALO' }>): string[] {
  return [...new Set([owner.recipientUserId, owner.customerId, owner.canonicalCustomerId, ...(owner.customerAliases || [])]
    .map((id) => String(id || '').trim()).filter(Boolean))];
}

function isConversationOwnerCurrent(owner: ExpressSessionOwner): boolean {
  if (owner.channel !== 'ZALO' || owner.mode === 'TEST') return false;
  const ids = ownerIds(owner);
  const conversation = findExistingConversationSession(ids, owner.conversationSessionId);
  if (!conversation || conversation.sessionId !== owner.conversationSessionId || isSessionExpired24h(conversation)) return false;
  if (conversation.isPaused || conversation.humanTakeover) return false;
  return !ids.some((id) => inMemoryCustomers.get(id)?.human_takeover);
}

function isConversationCurrent(session: ExpressBasicSession, owner: ExpressSessionOwner): boolean {
  return isCurrentSession(session) && isConversationOwnerCurrent(owner);
}

function isProductionOwner(owner: ExpressSessionOwner): owner is Extract<ExpressSessionOwner, { channel: 'ZALO' }> {
  return owner.channel === 'ZALO' && (owner.mode || 'NORMAL') === 'NORMAL';
}

function isWebExperimentOwnerCurrent(session: ExpressBasicSession, owner: ExpressSessionOwner): boolean {
  return owner.channel === 'WEB_TEST' && session.owner.channel === 'WEB_TEST'
    && session.owner.experimentId === owner.experimentId && !session.isPaused
    && getExperimentSession(owner.experimentId) === session && isCurrentSession(session);
}

function isSupportedWorkflowOwnerCurrent(session: ExpressBasicSession, owner: ExpressSessionOwner): boolean {
  if (isProductionOwner(owner)) return isConversationCurrent(session, owner);
  return isWebExperimentOwnerCurrent(session, owner);
}

async function deliverCustomerReply(state: QuoteWorkflowState, text: string): Promise<void> {
  const owner = state.owner;
  if (owner.channel !== 'ZALO') return;
  if (state.channel !== 'PRODUCTION') return;
  const session = getSession(state.sessionId);
  if (!session || !isCurrentSession(session) || session.status !== 'ACTIVE'
    || session.draftVersion !== state.draftVersion || session.owner.channel !== 'ZALO'
    || session.owner.conversationSessionId !== owner.conversationSessionId) return;
  const quoteVersion = state.quoteRecord?.quoteVersion;
  const deliveryKey = quoteVersion === undefined
    ? `workflow-${state.generation}-${state.draftVersion}`
    : String(quoteVersion);
  if (session.quoteDelivery[deliveryKey] === 'SENT') return;
  session.quoteDelivery[deliveryKey] = 'SENT';
  session.history.push({ role: 'model', content: text });
  if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
  session.updatedAt = Date.now();

  const ids = ownerIds(owner);
  const conversation = findExistingConversationSession(ids, owner.conversationSessionId);
  if (conversation) {
    conversation.history.push({ role: 'model', content: text });
    if (conversation.history.length > 40) conversation.history.splice(0, conversation.history.length - 40);
    conversation.lastBotMessageAt = Date.now();
    conversation.idleFollowUpSent = true;
    conversation.currentInfo = expressDraftToCrmInfo(session.draft);
  }
  saveSessionsCache();
  try {
    await recordCrmInteraction(
      owner.recipientUserId,
      'bot',
      text,
      expressDraftToCrmInfo(session.draft),
      'ShipBot AI · Báo giá hệ thống',
      owner.conversationSessionId,
    );
  } catch (error: any) {
    console.error(`[QUOTE_WORKFLOW_CRM_WRITE_FAILED] session=${state.sessionId} error=${error?.message || error}`);
  }
}

export function createZaloQuoteWorkflowService(overrides: ZaloQuoteWorkflowOverrides = {}) {
  const dataPath = process.env.EXPRESS_BASIC_QUOTE_WORKFLOW_FILE?.trim()
    || path.join(ROOT_DIR, '.express_basic_quote_workflows.json');
  const getExpressSession = overrides.getSession || getSession;
  const store = overrides.store || createQuoteWorkflowFileStore(dataPath);
  const log = overrides.log || ((message: string) => console.info(message));

  return createQuoteWorkflowService({
    store,
    now: overrides.now,
    waitMs: overrides.waitMs,
    sessions: {
      get: getExpressSession,
      restore: overrides.restoreSession || ((state) => {
        const snapshot = state.sessionSnapshot;
        if (!snapshot) return undefined;
        if (state.owner.channel === 'WEB_TEST') return restoreWebTestSessionSnapshot(snapshot);
        if (!isConversationOwnerCurrent(state.owner)) return undefined;
        return restoreZaloSessionSnapshot(snapshot);
      }),
      isCurrent: (session, owner) => (overrides.isCurrent
        ? owner.channel === 'WEB_TEST'
          ? session.owner.channel === 'WEB_TEST' && session.owner.experimentId === owner.experimentId && overrides.isCurrent(session, owner)
          : isProductionOwner(owner) && overrides.isCurrent(session, owner)
        : isSupportedWorkflowOwnerCurrent(session, owner)),
    },
    listOps: overrides.listOps || (async () => (await listOpsAccounts(databaseState)).map((account) => account.userId)),
    listSuppliers: overrides.listSuppliers || (async () => (await listSupplierAccounts(databaseState)).map((account) => account.userId)),
    send: async (delivery: QuoteWorkflowDelivery, state, recipientId) => {
      if (!delivery.isCurrent()) return false;
      if (state.owner.channel === 'WEB_TEST' && delivery.recipient === 'CUSTOMER') {
        // The quote is made available through the experiment session polling API. Never route it to Zalo.
        return recipientId === state.owner.experimentId && delivery.isCurrent();
      }
      if (!isProductionOwner(state.owner) && state.owner.channel !== 'WEB_TEST') return false;
      if (!(overrides.liveEnabled || (() => liveZalo))()) {
        log(`[QUOTE_WORKFLOW_SEND_SKIPPED] session=${state.sessionId} recipient=${delivery.recipient} reason=LIVE_ZALO_DISABLED`);
        return false;
      }
      if (delivery.recipient === 'OPS' || delivery.recipient === 'SUPPLIER') {
        const send = overrides.sendOps || (async (id: string, text: string) => (await sendOpsShippingNotice(id, text)).success);
        return send(recipientId, delivery.text);
      }

      return withSessionLock(state.sessionId, async () => {
        if (!delivery.isCurrent()) return false;
        const session = getExpressSession(state.sessionId);
        const owner = state.owner;
        if (owner.channel !== 'ZALO') return false;
        if (!session || session.status !== 'ACTIVE' || session.draftVersion !== state.draftVersion
          || session.owner.channel !== 'ZALO' || session.owner.conversationSessionId !== owner.conversationSessionId) return false;
        const deliveryKey = state.quoteRecord ? String(state.quoteRecord.quoteVersion) : `workflow-${state.generation}-${state.draftVersion}`;
        const previousStatus = session.quoteDelivery[deliveryKey];
        if (previousStatus === 'SENT' || previousStatus === 'SENDING') return false;
        session.quoteDelivery[deliveryKey] = 'SENDING';
        session.updatedAt = Date.now();
        const send = overrides.sendCustomer || sendChatbotReply;
        const sent = await send(recipientId, delivery.text);
        session.quoteDelivery[deliveryKey] = sent ? 'SENDING' : 'FAILED';
        session.updatedAt = Date.now();
        if (!sent) return false;
        await (overrides.persistCustomerReply || deliverCustomerReply)(state, delivery.text);
        session.quoteDelivery[deliveryKey] = 'SENT';
        session.updatedAt = Date.now();
        return true;
      });
    },
    createQuote: overrides.createQuote || (async (session) => withSessionLock(session.sessionId, () => {
      const current = getExpressSession(session.sessionId);
      if (!current || current.status !== 'ACTIVE' || current.draftVersion !== session.draftVersion
        || validateShippingCollectionDraft(current.draft, current.pendingUpdateIssues).status !== 'VALID') {
        return { reply: '' };
      }
      const outcome = maybeGenerateQuote(current, { source: 'CHAT', forceRefresh: true });
      if (current.owner.channel === 'ZALO') saveSessionsCache();
      return { reply: outcome.quote?.reply || '', ...(outcome.quote ? { quote: outcome.quote } : {}) };
    })),
    recordEvent: (event) => log(`[QUOTE_WORKFLOW] ${JSON.stringify(event)}`),
  });
}

export const zaloQuoteWorkflow = createZaloQuoteWorkflowService();
