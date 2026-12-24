import type { ExpressFormDimensions, ExpressFormInput, ExpressFormItem, FormValidationResult, WeightUnit, FormValidationIssue } from '../../modules/forms/express/types';
import type { AITrace } from '../../shared/types';
import type { PublicQuoteRecord, QuoteRecord } from './pricing/types';

/** Legacy response field retained for API compatibility; unified processing never classifies intent. */
export type ExpressBasicIntent = 'GREETING' | 'SERVICE_REQUEST' | 'PROVIDE_INFO' | 'INQUIRY' | 'SUPPORT' | 'STOP' | 'UNKNOWN';
export type ExpressBasicRoute = 'A' | 'B';
export type ExpressBasicStage = 'COLLECTING_SHIPPING' | 'WAITING_SHIPPING_CONFIRMATION' | 'WAITING_QUOTE' | 'WAITING_PRICE_ACCEPTANCE' | 'COLLECTING_CONTACTS' | 'SUMMARY_PENDING' | 'COMPLETED';
export type ShippingConfirmationDecision = 'CONFIRMED' | 'EDIT_REQUESTED' | 'UNCLEAR';
export type PriceAcceptance = 'ACCEPTED' | 'REJECTED' | 'NONE';
export type ExpressBasicReplyAction = 'CONTINUE' | 'SILENT' | 'ACKNOWLEDGE';
export interface ExpressBasicFlowState {
  stage: ExpressBasicStage;
  confirmationVersion: number | null;
  confirmedShippingVersion: number | null;
  acceptedQuoteVersion: number | null;
  summaryDeliveredVersion?: number | null;
}
export type ExpressBasicDeliveryTransition =
  | { type: 'SHIPPING_CONFIRMATION'; draftVersion: number }
  | { type: 'QUOTE'; draftVersion: number; quoteVersion: number }
  | { type: 'PAYMENT_GUIDE'; draftVersion: number; quoteVersion: number }
  | { type: 'SUMMARY'; draftVersion: number };
export type PaymentGuideDeliveryStatus = 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
export interface ExpressBasicPaymentGuideDeliveryState {
  status: PaymentGuideDeliveryStatus;
  quoteVersion: number;
  updatedAt: number;
}
export interface ExpressShippingAnalysis {
  fields: Pick<ExpressBasicAnalysis['fields'], 'pickup' | 'destination' | 'items' | 'deliveryTime' | 'notes'>;
  unresolvedFields: string[];
  requestQuote: boolean;
  stopRequested: boolean;
  spamAssessment: { isSpam: boolean; reason: string };
  replyAction: ExpressBasicReplyAction;
  reply: string | null;
  ignoredFields?: Array<{ field: string; code: string; message: string }>;
}
export interface ExpressContactAnalysis {
  fields: Pick<ExpressBasicAnalysis['fields'], 'senderName' | 'senderPhone' | 'receiverName' | 'receiverPhone'>;
  priceAcceptance: PriceAcceptance;
  shippingUpdateRequested: boolean;
  requestQuote: boolean;
  stopRequested: boolean;
  spamAssessment: { isSpam: boolean; reason: string };
  ignoredFields?: Array<{ field: string; code: string; message: string }>;
}
export interface ExpressBasicDraft extends ExpressFormInput {
  senderName: string | null;
  senderPhone: string | null;
  receiverName: string | null;
  receiverPhone: string | null;
}
export type ExpressBasicExtractedItem = Partial<Omit<ExpressFormItem, 'dimensions'>> & {
  name: string;
  dimensions?: Partial<ExpressFormDimensions> | null;
};
export interface ExpressBasicAnalysis {
  fields: {
    pickup: string | null;
    destination: string | null;
    items: Array<{
      operationId: string;
      operation: 'ADD' | 'UPDATE' | 'REMOVE';
      id: string | null;
      name: string | null;
      quantity: number | null;
      weight: number | null;
      weightUnit: WeightUnit | null;
      dimensions: ExpressFormDimensions | null;
    }> | null;
    deliveryTime: string | null;
    senderName: string | null;
    senderPhone: string | null;
    receiverName: string | null;
    receiverPhone: string | null;
    notes: string | null;
  };
  unresolvedFields: string[];
  requestQuote: boolean;
  stopRequested: boolean;
  spamAssessment: { isSpam: boolean; reason: string };
  replyAction: ExpressBasicReplyAction;
  reply: string | null;
  /** Runtime-only diagnostics. This property is never part of Gemini's JSON schema. */
  ignoredFields?: Array<{ field: string; code: string; message: string }>;
}
export type ExpressSessionOwner =
  | { channel: 'WEB_TEST'; experimentId: string }
  | {
      channel: 'ZALO';
      mode?: 'NORMAL' | 'TEST';
      oaId: string;
      customerId: string;
      recipientUserId: string;
      conversationSessionId: string;
      canonicalCustomerId?: string;
      customerAliases?: string[];
      testExpiresAt?: number;
    };
export type QuoteDeliveryStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'SUPPRESSED' | 'UNKNOWN';
export interface ExpressBasicOpsNotificationState {
  status: 'SENDING' | 'SENT' | 'FAILED';
  updatedAt: number;
  reason?: string;
}
export interface ExpressBasicSession {
  sessionId: string;
  owner: ExpressSessionOwner;
  /** Temporary compatibility field for existing Web Test routes. Never identifies a Zalo customer. */
  experimentId?: string;
  formSent: boolean;
  flow?: ExpressBasicFlowState;
  formToken: string | null;
  draftVersion: number;
  status: 'ACTIVE' | 'CLOSED';
  /** Used by the isolated Web Test playground after a Gemini failure. */
  isPaused?: boolean;
  pauseReason?: import('../conversation/control').PauseReason | null;
  pausedAt?: string | null;
  draft: ExpressBasicDraft;
  history: Array<{ role: 'user' | 'model'; content: string }>;
  quoteHistory: QuoteRecord[];
  pendingUpdateIssues: FormValidationIssue[];
  /** Exact deliveryTime value accepted by the Express Basic time validator or the linked Form path. */
  validatedDeliveryTime?: string;
  quoteDelivery: Record<string, QuoteDeliveryStatus>;
  /** One-time Ops notification for this shipping request. */
  opsNotification?: ExpressBasicOpsNotificationState;
  /** One-time post-quote contact confirmation & payment guide delivery state. */
  paymentGuideDelivery?: ExpressBasicPaymentGuideDeliveryState;
  createdAt: number;
  updatedAt: number;
  lastIntent?: ExpressBasicIntent;
  lastValidation?: FormValidationResult;
}
export interface ExpressBasicResponse {
  architecture: 'EXPRESS_BASIC';
  intent: ExpressBasicIntent | null;
  route?: ExpressBasicRoute;
  stage?: ExpressBasicStage;
  /** Set by backend and acknowledged only after successful delivery. */
  deliveryTransition?: ExpressBasicDeliveryTransition;
  reply: string;
  formPath: string | null;
  formSent: boolean;
  closed: boolean;
  newOrder?: boolean;
  suppressed?: boolean;
  paused?: boolean;
  geminiFailureCode?: string;
  draft: ExpressBasicDraft;
  draftVersion: number;
  validation?: FormValidationResult;
  quoteVersion?: number;
  quote?: PublicQuoteRecord;
  spamAssessment?: { isSpam: boolean; reason: string };
  aiTrace?: AITrace;
}
export type { WeightUnit };
