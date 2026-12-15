import type {MainVertical,SubVertical,ServiceDraft} from './service-menu';
export interface PersonInfo {
  name?: string;
  phone?: string;
  address: string;
  city?: string;
  hasWardCommune?: boolean;
  addressReady?: boolean; // specific enough to collect/quote, not a verified geocode
  rawAddress?: string;
  resolvedAddress?: string; // lookup or AI candidate, not authoritative
  addressResolution?: 'explicit' | 'legacy_lookup' | 'gemini_inferred' | 'specific' | 'incomplete' | 'dce_maps_parser' | 'dce_lookup' | 'customer_explicit' | 'unresolved';
  addressSource?: 'dce_maps_parser' | 'dce_lookup' | 'customer_explicit' | 'legacy_lookup' | 'gemini_inferred' | 'unresolved';
  addressConfidence?: number;
  addressApiVerified?: boolean;
  addressApiProvider?: string;
  addressCandidate?: string;
}

export interface Dimensions {
  length: number | null;
  width: number | null;
  height: number | null;
  raw: string;
}

export interface CargoItem { name: string; weight: string; weightKg: number; category?: string }
export interface CargoInfo {
  items?: CargoItem[]; // multiple types in one shipment; aggregate fields stay compatible
  /** Total volume across Express Basic cargo groups, in cm³. */
  totalVolumeCm3?: number;
  name: string;
  weight: string;
  weightKg: number | null;
  dimensions: Dimensions;
  category: string;
  specialNotes: string;
  declaredValue?: string;
}

export interface ShippingInfo {
  mainVertical?: MainVertical;
  subVertical?: SubVertical;
  serviceDraft?: ServiceDraft;
  sender: PersonInfo;
  receiver: PersonInfo;
  cargo: CargoInfo;
  deliveryTime: string; // Thời gian giao nhận (text)
  deliveryTimeDate?: string; // derived date for explicit relative-day expressions
  missingFields: string[];
  missingKeys: string[];
  nextMissingKey?: string;
  nextQuestion?: string;
  nextAction?: string;
  nextField?: string;
  completionRate: number;
  isComplete: boolean;
  isConfirmed?: boolean;
  pendingOperation?: 'ADD'; // draft change requiring clarification; not an additional shipment
  selectedService?: 'standard' | 'express' | 'economy';
}

export type AITraceSource = 'rule' | 'gemini' | 'rule_fallback' | 'unknown' | 'error';
export type AITraceStep = {
  node: string;
  status: 'ok' | 'skip' | 'error' | 'info';
  reason?: string;
  elapsedMs?: number;
  detail?: Record<string, unknown>;
};
export interface AITrace {
  source: AITraceSource;
  reason: string;
  elapsedMs: number;
  steps: AITraceStep[];
  architecture?: string;
  intent?: string;
  replySource?: 'RULE_BASE' | 'GEMINI' | 'RULE_FALLBACK' | 'RULE_BASE_AND_GEMINI';
  thinkingLevel?: string;
  thoughtsTokenCount?: number | null;
  promptTokenCount?: number | null;
  candidatesTokenCount?: number | null;
  totalTokenCount?: number | null;
}
export interface LegacyAITrace {
  source: AITraceSource;
  reason: string;
  steps: AITraceStep[];
}

export interface ChatMessage {
  id: string;
  sender: 'user' | 'bot' | 'agent' | 'system';
  text: string;
  timestamp: string;
  extractedSnippet?: string;
  aiTrace?: AITrace;
  replyToId?: string;
  quickReplies?: string[];
  formPath?: string;
}

export interface RoutingConfig {
  opsPhone: string;
  opsUserId?: string | null;
  isOpsLinked?: boolean;
  supplierName: string;
  supplierPhone: string;
  supplierUserId?: string | null;
  isSupplierLinked?: boolean;
}

export interface PaymentConfig {
  bankId: string;
  accountNo: string;
  accountName: string;
}

export interface OrderRecord {
  id: string;
  trackingCode: string;
  createdAt: string;
  status: 'created' | 'quoting' | 'quoted' | 'confirmed' | 'paid' | 'cod_pending' | 'dispatched' | 'picked_up' | 'delivering' | 'delivered';
  shippingInfo: ShippingInfo;
  estimatedPrice?: number;
  baseCostVnd?: number;
  quotedBy?: string;
  quotedAt?: string;
  quoteNote?: string;
  zaloUserId?: string;
  paymentMethod?: 'vietqr' | 'cod';
  paymentStatus?: 'unpaid' | 'pending' | 'paid' | 'cod_pending';
  paidAt?: string;
  paymentRef?: string;
  negotiationUsed?: boolean;
  serviceType?: string;
  source?: 'web' | 'zalo';
  customerName?: string;
  customerPhone?: string;
  opsNotified?: boolean;
  opsNotifiedAt?: string;
}
