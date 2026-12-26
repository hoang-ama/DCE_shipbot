export const LEAD_BOT_USER_ID = '6af977dee97d43001baf8403';
export const LEAD_BOT_USERNAME = 'lead_bot';
export const HOTLINE_LEAD_SOURCE = 'Hotline 0901778008';
export const ZALO_LEAD_SOURCE = 'Zalo OA';
export const DEFAULT_HOTLINE_NOTE = 'Lead tự động từ hotline Asterisk';
export const DEFAULT_DEDUP_LOOKBACK_HOURS = 72;
export const DEFAULT_PORTAL_BASE_URL = 'https://portal.dichung.vn';
export const DEFAULT_PORTAL_TIMEOUT_MS = 20_000;

export type ZaloLeadLedgerStatus = 'PENDING' | 'CREATED' | 'UNCERTAIN' | 'FAILED';

export interface ZaloLeadLedgerEntry {
  key: string;
  sessionId: string;
  draftVersion: number;
  quoteCode?: string | null;
  status: ZaloLeadLedgerStatus;
  portalLeadId?: string;
  portalLeadCode?: string;
  matchedRawCodes: string[];
  olderDuplicateCodes?: string[];
  receiverWarningCodes?: string[];
  matchKind?: 'NONE' | 'SENDER_RAW' | 'RECEIVER_ONLY';
  errorReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ZaloLeadLedgerStore {
  get(key: string): ZaloLeadLedgerEntry | undefined;
  set(entry: ZaloLeadLedgerEntry): void;
  list(): ZaloLeadLedgerEntry[];
}

export interface PortalLeadRecord {
  _id?: string;
  code?: string;
  status?: string;
  productType?: string;
  createdAt?: string;
  __v?: number;
  note?: string;
  user?: { _id?: string; username?: string; email?: string } | null;
  bookingUser?: {
    phone?: string;
    fullName?: string;
    extraPhones?: string[];
  } | null;
  beneficiary?: {
    phone?: string;
    fullName?: string;
  } | null;
  startPoint?: { address?: string } | null;
  endPoint?: { address?: string } | null;
  operatingNotes?: unknown[] | null;
  payment?: {
    totalCost?: number | null;
    status?: string;
    method?: string;
    receiver?: string;
    mode?: string;
    payer?: { username?: string } | null;
  } | null;
  express?: {
    state?: string;
    transferState?: string;
    source?: string;
    info?: string;
    types?: unknown[] | null;
    timeArises?: string;
    packages?: unknown[] | null;
    providers?: unknown[] | null;
    price?: number | null;
    shipFee?: number | null;
    serviceFee?: number | null;
    pricePerKg?: number | null;
    vatFee?: number | null;
    handler?: { _id?: string; username?: string } | null;
    salesman?: { _id?: string; username?: string } | null;
  } | null;
}

export interface PortalLeadPayload {
  source: string;
  senderPhone: string;
  senderName: string;
  receiverPhone: string;
  receiverName: string;
  info: string;
  types: string[];
  customerType: string;
  leadType: string;
  note: string;
  packages: unknown[];
  payer: string;
  paymentMethod: string;
  paymentMode: string;
  paymentReceiver: string;
  price: number;
  pricePerKg: number;
  route: { type: string };
  sendType: string;
  serviceFee: number;
  services: unknown[];
  shipFee: number;
  timeArises: string;
}

export interface PortalLeadClientLike {
  create(payload: PortalLeadPayload): Promise<{ id: string; code: string }>;
  searchRecentByPhone(params: {
    suffix9: string;
    createStartTime: string;
    createEndTime: string;
    limit?: number;
  }): Promise<PortalLeadRecord[]>;
  addOperatingNote(id: string, content: string): Promise<void>;
}

export type PortalLeadSyncOutcome =
  | 'CREATED'
  | 'DRY_RUN'
  | 'SKIPPED_NO_CONFIG'
  | 'DUPLICATE_ALREADY_CREATED'
  | 'UNCERTAIN_LOCKED'
  | 'PENDING_LOCKED'
  | 'UNCERTAIN'
  | 'FAILED';

export interface PortalLeadSyncResult {
  outcome: PortalLeadSyncOutcome;
  key: string;
  portalLeadId?: string;
  portalLeadCode?: string;
  matchKind?: 'NONE' | 'SENDER_RAW' | 'RECEIVER_ONLY';
  matchedRawCodes: string[];
  olderDuplicateCodes: string[];
  receiverWarningCodes: string[];
  errorReason?: string;
}
