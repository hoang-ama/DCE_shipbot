import type { ExpressBasicDraft, ExpressBasicSession, ExpressSessionOwner } from '../types';
import type { QuoteRecord } from '../pricing/types';

export type QuoteWorkflowPhase = 'WAITING_OPS' | 'WAITING_SUPPLIER';
export type QuoteWorkflowStatus = QuoteWorkflowPhase | 'PAUSED' | 'CANCELLED' | 'SYSTEM_QUOTED';
export type QuoteWorkflowChannel = 'PRODUCTION' | 'WEB_TEST';
export type QuoteWorkflowRecipient = 'OPS' | 'SUPPLIER' | 'CUSTOMER';

export interface QuoteCodeCounter {
  dateKey: string;
  lastSequence: number;
}

export interface QuoteCodeAssignment {
  quoteCode: string;
  dateKey: string;
  sequence: number;
  sessionId: string;
  draftVersion: number;
  batch: number;
  createdAt: number;
}

export interface PendingSupplierQuote {
  status: 'PENDING_CONFIRMATION';
  quoteCode: string;
  supplierUserId: string;
  pendingPriceVnd: number;
  pendingPriceRaw: string;
  pendingAt: number;
  draftVersion: number;
  batch: number;
}

export interface QuoteWorkflowState {
  sessionId: string;
  owner: ExpressSessionOwner;
  channel: QuoteWorkflowChannel;
  status: QuoteWorkflowStatus;
  resumeStatus?: QuoteWorkflowPhase;
  draft: ExpressBasicDraft;
  draftVersion: number;
  quoteCode?: string;
  quoteCodeHistory?: QuoteCodeAssignment[];
  /** Session snapshot needed to restore the existing ZALO session map after process restart. */
  sessionSnapshot?: Omit<ExpressBasicSession, 'formToken'>;
  deadlineAt: number | null;
  createdAt: number;
  updatedAt: number;
  generation: number;
  batch: number;
  /** One attempt per recipient and workflow batch, persisted before the send. */
  attemptedRecipients: { OPS: string[]; SUPPLIER: string[] };
  /** Timestamp when the first supplier quote request for the current batch was sent. */
  supplierSentAt?: number | null;
  pendingSupplierQuotes?: Record<string, PendingSupplierQuote>;
  supplierQuote?: {
    quoteCode: string;
    priceVnd: number;
    supplierUserId: string;
    receivedAt: number;
    draftVersion: number;
    batch: number;
  };
  lastBatchResult?: { group: 'OPS' | 'SUPPLIER'; sentCount: number; failedCount: number };
  quoteAttempted: boolean;
  quoteRecord?: QuoteRecord;
  quoteReply?: string;
  customerDeliveryStatus?: 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
}

export interface QuoteWorkflowDelivery {
  recipient: QuoteWorkflowRecipient;
  text: string;
  /** Called immediately before an outbound side effect to reject stale workflows. */
  isCurrent: () => boolean;
}

export interface QuoteWorkflowEvent {
  name: string;
  sessionId: string;
  status: QuoteWorkflowStatus;
  draftVersion: number;
  at: number;
  detail?: Record<string, unknown>;
}

export interface QuoteWorkflowSessionLookup {
  get(sessionId: string): ExpressBasicSession | undefined;
  isCurrent?(session: ExpressBasicSession, owner: ExpressSessionOwner): boolean;
}

export interface QuoteWorkflowStore {
  load(): QuoteWorkflowState[];
  save(states: QuoteWorkflowState[]): void;
  loadQuoteCodeCounter?(): QuoteCodeCounter | null;
  saveQuoteCodeCounter?(counter: QuoteCodeCounter): void;
}
