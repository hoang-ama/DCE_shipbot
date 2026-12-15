import type { ExpressFormInput } from '../../../modules/forms/express/types';

export interface CustomerServiceQuote {
  routeCode: string;
  serviceCode: string;
  serviceName: string;
  customerQuoteVnd: number;
  estimatedTransitTime: string;
  chargeableWeightKg: number;
}

export interface QuoteRecord {
  quoteVersion: number;
  draftVersion: number;
  status: 'SUCCESS' | 'UNAVAILABLE' | 'ERROR';
  source: 'CHAT' | 'FORM';
  draftSnapshot: ExpressFormInput;
  services: CustomerServiceQuote[];
  surcharges: { code: string; label: string; amountVnd: number }[];
  changedFields: string[];
  reply: string;
  createdAt: number;
  expiresAt: number | null;
  /** Internal fingerprint. Never included in public/Gemini quote context. */
  pricingContextHash: string;
}

export type PublicQuoteRecord = Omit<QuoteRecord, 'draftSnapshot' | 'pricingContextHash'>;

export type QuoteReplyKind =
  | 'FIRST_QUOTE'
  | 'PRICE_INCREASED'
  | 'PRICE_DECREASED'
  | 'PRICE_UNCHANGED'
  | 'SERVICES_CHANGED'
  | 'PRICE_UNAVAILABLE'
  | 'PRICING_ERROR';

export interface QuoteCalculationInput {
  source: 'CHAT' | 'FORM';
  changedFields?: string[];
  versionBefore?: number;
  forceRefresh?: boolean;
}

export interface QuoteCalculationOutcome {
  quote: QuoteRecord | null;
  created: boolean;
  traceSteps: import('../../../shared/types').AITraceStep[];
  validation: import('../../../modules/forms/express/types').FormValidationResult;
}
