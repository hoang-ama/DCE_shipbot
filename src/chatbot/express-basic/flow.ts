import type { ExpressBasicDeliveryTransition, ExpressBasicFlowState, ExpressBasicSession, ExpressBasicStage } from './types';
import { getCurrentValidation, getValidCurrentQuote } from './pricing/service';

export function createInitialFlow(): ExpressBasicFlowState {
  return { stage: 'COLLECTING_SHIPPING', confirmationVersion: null, confirmedShippingVersion: null, acceptedQuoteVersion: null, summaryDeliveredVersion: null };
}

export function ensureFlow(session: ExpressBasicSession): ExpressBasicFlowState {
  session.flow ??= createInitialFlow();
  return session.flow;
}

export function getCurrentRoute(session: ExpressBasicSession): 'A' | 'B' {
  const flow = ensureFlow(session);
  if (session.status !== 'ACTIVE') return 'A';
  const quote = getValidCurrentQuote(session);
  const quoteWasDelivered = Boolean(quote && session.quoteDelivery[String(quote.quoteVersion)] === 'SENT'
    && flow.confirmedShippingVersion === session.draftVersion
    && quote.draftVersion === session.draftVersion);
  return quoteWasDelivered && (flow.stage === 'WAITING_PRICE_ACCEPTANCE' || flow.stage === 'COLLECTING_CONTACTS') ? 'B' : 'A';
}

export function resetShippingFlow(session: ExpressBasicSession): void {
  const flow = ensureFlow(session);
  flow.stage = 'COLLECTING_SHIPPING';
  flow.confirmationVersion = null;
  flow.confirmedShippingVersion = null;
  flow.acceptedQuoteVersion = null;
  flow.summaryDeliveredVersion = null;
}

export function canCollectContacts(session: ExpressBasicSession): boolean {
  const flow = ensureFlow(session);
  const quote = getValidCurrentQuote(session);
  return getCurrentRoute(session) === 'B'
    && flow.stage === 'COLLECTING_CONTACTS'
    && Boolean(quote && session.quoteDelivery[String(quote.quoteVersion)] === 'SENT'
      && flow.acceptedQuoteVersion === quote.quoteVersion
      && quote.draftVersion === session.draftVersion);
}

export function parseExactShippingConfirmation(message: string): 'CONFIRMED' | 'EDIT_REQUESTED' | null {
  const text = message.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().trim().replace(/[.!?]+$/gu, '').replace(/\s+/gu, ' ');
  if (['1', 'xac nhan', 'confirm'].includes(text)) return 'CONFIRMED';
  if (['2', 'chinh sua', 'chinh sua thong tin', 'sua thong tin', 'edit', 'can sua', 'toi muon sua'].includes(text)) return 'EDIT_REQUESTED';
  return null;
}

export function parseExactPriceAcceptance(message: string): 'ACCEPTED' | 'REJECTED' | null {
  const text = message.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().trim().replace(/[.!?]+$/gu, '').replace(/\s+/gu, ' ');
  if (['1', 'dong y', 'toi dong y', 'agree', 'accepted'].includes(text)) return 'ACCEPTED';
  if (['2', 'khong dong y', 'toi khong dong y', 'khong', 'reject', 'decline'].includes(text)) return 'REJECTED';
  return null;
}

export function acknowledgeFlowDelivery(session: ExpressBasicSession, transition?: ExpressBasicDeliveryTransition): void {
  if (!transition || session.status !== 'ACTIVE' || transition.draftVersion !== session.draftVersion) return;
  const flow = ensureFlow(session);
  if (transition.type === 'SUMMARY') {
    if (flow.stage !== 'SUMMARY_PENDING') return;
    flow.stage = 'COMPLETED';
    flow.summaryDeliveredVersion = transition.draftVersion;
    return;
  }
  if (transition.type === 'PAYMENT_GUIDE') {
    const quote = getValidCurrentQuote(session);
    if (!quote || quote.quoteVersion !== transition.quoteVersion || quote.draftVersion !== session.draftVersion
      || flow.confirmedShippingVersion !== session.draftVersion
      || flow.acceptedQuoteVersion !== quote.quoteVersion) return;
    if (session.paymentGuideDelivery?.status === 'SENT') return;
    session.paymentGuideDelivery = {
      status: 'SENT',
      quoteVersion: transition.quoteVersion,
      updatedAt: Date.now(),
    };
    flow.stage = 'COMPLETED';
    session.status = 'CLOSED';
    return;
  }
  const validation = getCurrentValidation(session);
  if (validation.status !== 'VALID' || validation.rejected.length) return;
  if (transition.type === 'SHIPPING_CONFIRMATION') {
    flow.confirmationVersion = transition.draftVersion;
    flow.stage = 'WAITING_SHIPPING_CONFIRMATION';
    return;
  }
  const quote = getValidCurrentQuote(session);
  if (!quote || quote.quoteVersion !== transition.quoteVersion || quote.draftVersion !== session.draftVersion
    || flow.confirmedShippingVersion !== session.draftVersion) return;
  session.quoteDelivery[String(quote.quoteVersion)] = 'SENT';
  flow.acceptedQuoteVersion = null;
  flow.stage = 'WAITING_PRICE_ACCEPTANCE';
}

export function setFlowStage(session: ExpressBasicSession, stage: ExpressBasicStage): void {
  ensureFlow(session).stage = stage;
}
