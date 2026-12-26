import type { ExpressBasicDraft, ExpressBasicSession } from '../types';
import { createZaloLeadFileLedger } from './ledger';
import {
  DEFAULT_DEDUP_LOOKBACK_HOURS,
  DEFAULT_HOTLINE_NOTE,
  DEFAULT_PORTAL_BASE_URL,
  DEFAULT_PORTAL_TIMEOUT_MS,
  HOTLINE_LEAD_SOURCE,
  LEAD_BOT_USER_ID,
  LEAD_BOT_USERNAME,
  ZALO_LEAD_SOURCE,
  type PortalLeadClientLike,
  type PortalLeadPayload,
  type PortalLeadRecord,
  type PortalLeadSyncResult,
  type ZaloLeadLedgerStore,
} from './types';

export class PortalLeadRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PortalLeadRejectedError';
  }
}

export class PortalLeadUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PortalLeadUncertainError';
  }
}

/** Normalize Vietnamese phone numbers (+84..., 84..., 0...) to canonical +84XXXXXXXXX. */
export function normalizeVnPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d+]/gu, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('84') && digits.length === 11) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0') && digits.length === 10) {
    digits = digits.slice(1);
  } else if (digits.length !== 9) {
    return null;
  }
  if (!/^[1-9]\d{8}$/u.test(digits)) return null;
  return `+84${digits}`;
}

/** Extract the 9-digit local subscriber suffix used for Portal _command=table regex search. */
export function extractPhoneSuffix9(raw: string | null | undefined): string | null {
  const canonical = normalizeVnPhone(raw);
  return canonical ? canonical.slice(3) : null;
}

export function getDedupLookbackHours(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.DEDUP_LOOKBACK_HOURS);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DEDUP_LOOKBACK_HOURS;
  return parsed;
}

/** Format timestamp as ISO-8601 in Asia/Ho_Chi_Minh (+07:00). */
export function formatVietnamIso(ms: number): string {
  const shifted = new Date(ms + 7 * 60 * 60 * 1_000);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
    + `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
    + `.${pad(shifted.getUTCMilliseconds(), 3)}+07:00`;
}

export function buildZaloLeadIdempotencyKey(sessionId: string, draftVersion: number, quoteCode?: string | null): string {
  const trimmedCode = String(quoteCode || '').trim();
  if (trimmedCode) return `quote:${trimmedCode}`;
  return `session:${sessionId}:v${draftVersion}`;
}

function isBlankString(value: unknown): boolean {
  return value === undefined || value === null || String(value).trim() === '';
}

function isZeroOrEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === 0;
}

function hasNonEmptyTypes(types: unknown): boolean {
  if (!Array.isArray(types)) return false;
  return types.some((t) => typeof t === 'string' && t.trim() !== '' || (t !== null && t !== undefined && typeof t !== 'string'));
}

/** Strict predicate: true only for completely untouched raw Hotline leads created by lead_bot. */
export function isUntouchedLeadBotRawLead(lead: PortalLeadRecord): boolean {
  if (!lead || lead.status !== 'lead' || lead.productType !== 'express_lead') return false;
  const express = lead.express;
  if (!express) return false;
  if (express.state !== 'Mới tiếp nhận' || express.transferState !== 'Chưa điều') return false;

  const isBotUser = lead.user?._id === LEAD_BOT_USER_ID || lead.user?.username === LEAD_BOT_USERNAME;
  const isBotSalesman = express.salesman?.username === LEAD_BOT_USERNAME;
  if (!isBotUser || !isBotSalesman) return false;
  if (express.source !== HOTLINE_LEAD_SOURCE) return false;
  if (express.handler?._id) return false;

  if ((lead.__v ?? 0) !== 0) return false;
  if (Array.isArray(express.providers) && express.providers.length > 0) return false;

  if (!isBlankString(lead.bookingUser?.fullName)) return false;
  if (!isBlankString(lead.beneficiary?.fullName)) return false;
  if (!isBlankString(lead.beneficiary?.phone)) return false;
  if (!isBlankString(lead.startPoint?.address)) return false;
  if (!isBlankString(lead.endPoint?.address)) return false;
  if (!isBlankString(express.info)) return false;
  if (!isBlankString(express.timeArises)) return false;
  if (Array.isArray(express.packages) && express.packages.length > 0) return false;
  if (hasNonEmptyTypes(express.types)) return false;
  if (Array.isArray(lead.operatingNotes) && lead.operatingNotes.length > 0) return false;

  if (!isZeroOrEmpty(express.price)) return false;
  if (!isZeroOrEmpty(express.shipFee)) return false;
  if (!isZeroOrEmpty(express.serviceFee)) return false;
  if (!isZeroOrEmpty(express.pricePerKg)) return false;
  if (!isZeroOrEmpty(express.vatFee)) return false;
  if (!isZeroOrEmpty(lead.payment?.totalCost)) return false;

  const note = String(lead.note ?? '').trim();
  if (note !== '' && note !== DEFAULT_HOTLINE_NOTE) return false;

  return true;
}

function formatItemsSummary(draft: ExpressBasicDraft): string {
  if (!Array.isArray(draft.items) || draft.items.length === 0) return '';
  return draft.items.map((item) => {
    const qty = (item.quantity || 1) > 1 ? `${item.quantity}x ` : '';
    const weight = typeof item.weight === 'number' && item.weightUnit ? ` - ${item.weight}${item.weightUnit}` : '';
    return `${qty}${item.name || 'Hàng hóa'}${weight}`;
  }).join(', ');
}

export function buildZaloLeadPayload(
  draft: ExpressBasicDraft,
  acceptedPriceVnd?: number | null,
  noteExtra?: string,
): PortalLeadPayload {
  const itemsText = formatItemsSummary(draft);
  const infoParts = [
    draft.pickup ? `Lấy: ${draft.pickup}` : '',
    draft.destination ? `Giao: ${draft.destination}` : '',
    itemsText ? `Hàng: ${itemsText}` : '',
    draft.deliveryTime ? `Thời gian: ${draft.deliveryTime}` : '',
  ].filter(Boolean);
  const price = typeof acceptedPriceVnd === 'number' && Number.isFinite(acceptedPriceVnd) && acceptedPriceVnd > 0
    ? Math.round(acceptedPriceVnd)
    : 0;
  const baseNote = 'Lead tự động từ Zalo OA (Express Basic)';
  const note = [baseNote, draft.notes?.trim() || '', noteExtra?.trim() || ''].filter(Boolean).join(' | ');

  return {
    source: ZALO_LEAD_SOURCE,
    senderPhone: String(draft.senderPhone || '').trim(),
    senderName: String(draft.senderName || '').trim(),
    receiverPhone: String(draft.receiverPhone || '').trim(),
    receiverName: String(draft.receiverName || '').trim(),
    info: infoParts.join(' | '),
    types: [''],
    customerType: '',
    leadType: '',
    note,
    packages: [],
    payer: 'Người gửi trả',
    paymentMethod: 'cash',
    paymentMode: 'prepaid',
    paymentReceiver: 'company',
    price,
    pricePerKg: 0,
    route: { type: '' },
    sendType: '',
    serviceFee: 0,
    services: [],
    shipFee: 0,
    timeArises: String(draft.deliveryTime || '').trim(),
  };
}

function getLeadPhones(lead: PortalLeadRecord): Set<string> {
  const phones = new Set<string>();
  const add = (value: unknown) => {
    const normalized = typeof value === 'string' ? normalizeVnPhone(value) : null;
    if (normalized) phones.add(normalized);
  };
  add(lead.bookingUser?.phone);
  add(lead.beneficiary?.phone);
  if (Array.isArray(lead.bookingUser?.extraPhones)) {
    for (const extra of lead.bookingUser.extraPhones) add(extra);
  }
  return phones;
}

export class PortalLeadClient implements PortalLeadClientLike {
  private readonly url: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    baseUrl?: string;
    cookieToken: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }) {
    const parsed = new URL(options.baseUrl || DEFAULT_PORTAL_BASE_URL);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/'
      || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))) {
      throw new Error('PORTAL_BASE_URL phải là HTTPS origin hoặc localhost');
    }
    this.url = `${parsed.origin}/api/booking/ui/lead/express`;
    this.token = options.cookieToken;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PORTAL_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(command: string, payload: unknown): Promise<any> {
    if (!this.token || /[\s;<>\r\n]/u.test(this.token) || this.token.startsWith('token=')) {
      throw new PortalLeadRejectedError('Thiếu PORTAL_COOKIE_TOKEN hợp lệ (chỉ giá trị JWT)');
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}?_command=${command}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Cookie: `token=${this.token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: any) {
      throw new PortalLeadUncertainError(`Portal không phản hồi (${error?.name || 'network-error'}); không tự retry`);
    }
    if ([400, 401, 403, 404, 422].includes(response.status)) {
      throw new PortalLeadRejectedError(`Portal HTTP ${response.status}`);
    }
    if (response.status >= 300 && response.status < 400) {
      throw new PortalLeadRejectedError(`Portal redirect HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new PortalLeadUncertainError(`Portal HTTP ${response.status}; kết quả chưa chắc chắn`);
    }
    let result: any;
    try {
      result = await response.json();
    } catch {
      throw new PortalLeadUncertainError('Portal trả response không phải JSON');
    }
    if (result?.success === false || result?.error || result?.status === 'error') {
      throw new PortalLeadRejectedError('Portal trả lỗi ứng dụng');
    }
    return result;
  }

  async create(payload: PortalLeadPayload): Promise<{ id: string; code: string }> {
    const result = await this.request('create', payload);
    const lead = result?.data;
    if (!lead?._id || !lead?.code || lead.status !== 'lead') {
      throw new PortalLeadUncertainError('Response create thiếu data._id/data.code/status=lead');
    }
    return { id: String(lead._id), code: String(lead.code) };
  }

  async searchRecentByPhone(params: {
    suffix9: string;
    createStartTime: string;
    createEndTime: string;
    limit?: number;
  }): Promise<PortalLeadRecord[]> {
    const result = await this.request('table', {
      offset: 0,
      limit: params.limit ?? 50,
      search: params.suffix9,
      state: ['Mới tiếp nhận'],
      createStartTime: params.createStartTime,
      createEndTime: params.createEndTime,
    });
    return Array.isArray(result?.data) ? result.data as PortalLeadRecord[] : [];
  }

  async addOperatingNote(id: string, content: string): Promise<void> {
    await this.request('operating_note_add', { _id: id, content });
  }
}

export interface SyncPortalLeadInput {
  session: ExpressBasicSession;
  message?: string;
  acceptedPriceVnd?: number | null;
  quoteCode?: string | null;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  ledger?: ZaloLeadLedgerStore;
  client?: PortalLeadClientLike;
}

const defaultLedger = createZaloLeadFileLedger();

function isTestContext(session: ExpressBasicSession, message?: string): boolean {
  if (session.owner.channel === 'ZALO' && session.owner.mode === 'TEST') return true;
  if (typeof message === 'string' && /(?:^|\s)#test\b/iu.test(message)) return true;
  return false;
}

export async function syncExpressBasicPortalLead(input: SyncPortalLeadInput): Promise<PortalLeadSyncResult> {
  const { session, message, acceptedPriceVnd, quoteCode } = input;
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const key = buildZaloLeadIdempotencyKey(session.sessionId, session.draftVersion, quoteCode);

  if (isTestContext(session, message)) {
    console.info(`[ZALO_PORTAL_LEAD_DRY_RUN] key=${key} reason=TEST_MODE`);
    return { outcome: 'DRY_RUN', key, matchedRawCodes: [], olderDuplicateCodes: [], receiverWarningCodes: [] };
  }

  let client = input.client;
  if (!client) {
    const token = String(env.PORTAL_COOKIE_TOKEN || '').trim();
    if (!token) {
      return { outcome: 'SKIPPED_NO_CONFIG', key, matchedRawCodes: [], olderDuplicateCodes: [], receiverWarningCodes: [] };
    }
    client = new PortalLeadClient({
      baseUrl: env.PORTAL_BASE_URL || DEFAULT_PORTAL_BASE_URL,
      cookieToken: token,
      timeoutMs: Number(env.PORTAL_TIMEOUT_MS || DEFAULT_PORTAL_TIMEOUT_MS),
    });
  }

  const ledger = input.ledger ?? defaultLedger;
  const existing = ledger.get(key);
  if (existing?.status === 'CREATED') {
    return {
      outcome: 'DUPLICATE_ALREADY_CREATED',
      key,
      portalLeadId: existing.portalLeadId,
      portalLeadCode: existing.portalLeadCode,
      matchKind: existing.matchKind,
      matchedRawCodes: existing.matchedRawCodes,
      olderDuplicateCodes: existing.olderDuplicateCodes ?? [],
      receiverWarningCodes: existing.receiverWarningCodes ?? [],
    };
  }
  if (existing?.status === 'UNCERTAIN') {
    return {
      outcome: 'UNCERTAIN_LOCKED',
      key,
      matchedRawCodes: existing.matchedRawCodes,
      olderDuplicateCodes: existing.olderDuplicateCodes ?? [],
      receiverWarningCodes: existing.receiverWarningCodes ?? [],
      errorReason: existing.errorReason,
    };
  }
  if (existing?.status === 'PENDING') {
    return {
      outcome: 'PENDING_LOCKED',
      key,
      matchedRawCodes: existing.matchedRawCodes,
      olderDuplicateCodes: existing.olderDuplicateCodes ?? [],
      receiverWarningCodes: existing.receiverWarningCodes ?? [],
    };
  }

  ledger.set({
    key,
    sessionId: session.sessionId,
    draftVersion: session.draftVersion,
    quoteCode: quoteCode ?? null,
    status: 'PENDING',
    matchedRawCodes: [],
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  // 1. Always create the new detailed Zalo OA lead (never use express?_command=update).
  let created: { id: string; code: string };
  try {
    const payload = buildZaloLeadPayload(session.draft, acceptedPriceVnd);
    created = await client.create(payload);
  } catch (error: any) {
    if (error instanceof PortalLeadUncertainError) {
      const errorReason = error.message || 'UNCERTAIN';
      ledger.set({
        key,
        sessionId: session.sessionId,
        draftVersion: session.draftVersion,
        quoteCode: quoteCode ?? null,
        status: 'UNCERTAIN',
        matchedRawCodes: [],
        errorReason,
        createdAt: nowMs,
        updatedAt: Date.now(),
      });
      console.error(`[ZALO_PORTAL_LEAD_UNCERTAIN] key=${key} reason=${errorReason}`);
      return {
        outcome: 'UNCERTAIN',
        key,
        matchedRawCodes: [],
        olderDuplicateCodes: [],
        receiverWarningCodes: [],
        errorReason,
      };
    }
    const errorReason = error?.message || 'FAILED';
    ledger.set({
      key,
      sessionId: session.sessionId,
      draftVersion: session.draftVersion,
      quoteCode: quoteCode ?? null,
      status: 'FAILED',
      matchedRawCodes: [],
      errorReason,
      createdAt: nowMs,
      updatedAt: Date.now(),
    });
    console.error(`[ZALO_PORTAL_LEAD_FAILED] key=${key} reason=${errorReason}`);
    return {
      outcome: 'FAILED',
      key,
      matchedRawCodes: [],
      olderDuplicateCodes: [],
      receiverWarningCodes: [],
      errorReason,
    };
  }

  // 2. Query recent leads within lookback window (default 72h, Asia/Ho_Chi_Minh).
  const lookbackHours = getDedupLookbackHours(env);
  const windowStartMs = nowMs - lookbackHours * 60 * 60 * 1_000;
  const createStartTime = formatVietnamIso(windowStartMs);
  const createEndTime = formatVietnamIso(nowMs);

  const senderCanonical = normalizeVnPhone(session.draft.senderPhone);
  const receiverCanonical = normalizeVnPhone(session.draft.receiverPhone);
  const senderSuffix9 = extractPhoneSuffix9(session.draft.senderPhone);
  const receiverSuffix9 = extractPhoneSuffix9(session.draft.receiverPhone);
  const suffixes = Array.from(new Set([senderSuffix9, receiverSuffix9].filter((s): s is string => Boolean(s))));

  const candidateMap = new Map<string, PortalLeadRecord>();
  try {
    const queryResults = await Promise.all(
      suffixes.map((suffix9) => client!.searchRecentByPhone({ suffix9, createStartTime, createEndTime })),
    );
    for (const rows of queryResults) {
      for (const row of rows) {
        if (!row?._id) continue;
        if (String(row._id) === created.id || (row.code && row.code === created.code)) continue;
        const createdAtMs = Date.parse(String(row.createdAt || ''));
        if (!Number.isFinite(createdAtMs) || createdAtMs < windowStartMs || createdAtMs > nowMs) continue;
        candidateMap.set(String(row._id), row);
      }
    }
  } catch (error: any) {
    console.warn(`[ZALO_PORTAL_LEAD_DEDUP_SEARCH_FAILED] key=${key} code=${created.code} error=${error?.message || error}`);
  }

  const senderRawMatches: PortalLeadRecord[] = [];
  const receiverOnlyMatches: PortalLeadRecord[] = [];

  for (const row of candidateMap.values()) {
    const phones = getLeadPhones(row);
    const matchesSender = Boolean(senderCanonical && phones.has(senderCanonical));
    const matchesReceiver = Boolean(receiverCanonical && receiverCanonical !== senderCanonical && phones.has(receiverCanonical));

    if (matchesSender && isUntouchedLeadBotRawLead(row)) {
      senderRawMatches.push(row);
    } else if (!matchesSender && matchesReceiver) {
      receiverOnlyMatches.push(row);
    }
  }

  senderRawMatches.sort((a, b) => Date.parse(String(b.createdAt || '')) - Date.parse(String(a.createdAt || '')));
  receiverOnlyMatches.sort((a, b) => Date.parse(String(b.createdAt || '')) - Date.parse(String(a.createdAt || '')));

  let matchKind: 'NONE' | 'SENDER_RAW' | 'RECEIVER_ONLY' = 'NONE';
  const matchedRawCodes: string[] = [];
  const olderDuplicateCodes: string[] = [];
  const receiverWarningCodes: string[] = [];

  const safeAddNote = async (id: string | undefined, content: string) => {
    if (!id) return;
    try {
      await client!.addOperatingNote(id, content);
    } catch (error: any) {
      console.warn(`[ZALO_PORTAL_LEAD_NOTE_FAILED] key=${key} target=${id} error=${error?.message || error}`);
    }
  };

  if (senderRawMatches.length > 0) {
    matchKind = 'SENDER_RAW';
    const [latest, ...older] = senderRawMatches;
    const latestCode = String(latest.code || latest._id || '');
    matchedRawCodes.push(latestCode);
    for (const dup of older) {
      if (dup.code) olderDuplicateCodes.push(dup.code);
    }

    const dupSuffix = olderDuplicateCodes.length > 0
      ? ` (các mã thô cũ hơn cùng SĐT: ${olderDuplicateCodes.join(', ')})`
      : '';
    await safeAddNote(
      latest._id,
      `Trùng SĐT người gửi với lead Zalo mới ${created.code} — đề nghị Ops đóng/gộp theo ${created.code}.${dupSuffix}`,
    );
    await safeAddNote(
      created.id,
      `Khớp lead hotline thô ${latestCode}${dupSuffix} (cửa sổ ${lookbackHours}h) — Ops kiểm tra gộp/đóng lead thô.`,
    );
  } else if (receiverOnlyMatches.length > 0) {
    matchKind = 'RECEIVER_ONLY';
    for (const row of receiverOnlyMatches) {
      if (row.code) receiverWarningCodes.push(row.code);
    }
    if (receiverWarningCodes.length > 0) {
      await safeAddNote(
        created.id,
        `Cảnh báo trùng SĐT người nhận với lead ${receiverWarningCodes.join(', ')} (khác SĐT người gửi) — Ops đối chiếu tuyến/2 chiều trước khi gộp hoặc hủy.`,
      );
      const firstReceiverRaw = receiverOnlyMatches[0];
      if (firstReceiverRaw && isUntouchedLeadBotRawLead(firstReceiverRaw)) {
        await safeAddNote(
          firstReceiverRaw._id,
          `Cảnh báo: SĐT khớp người nhận của lead Zalo ${created.code} (khác người gửi) — Ops kiểm tra tuyến 2 chiều.`,
        );
      }
    }
  }

  ledger.set({
    key,
    sessionId: session.sessionId,
    draftVersion: session.draftVersion,
    quoteCode: quoteCode ?? null,
    status: 'CREATED',
    portalLeadId: created.id,
    portalLeadCode: created.code,
    matchedRawCodes,
    olderDuplicateCodes,
    receiverWarningCodes,
    matchKind,
    createdAt: nowMs,
    updatedAt: Date.now(),
  });

  return {
    outcome: 'CREATED',
    key,
    portalLeadId: created.id,
    portalLeadCode: created.code,
    matchKind,
    matchedRawCodes,
    olderDuplicateCodes,
    receiverWarningCodes,
  };
}
