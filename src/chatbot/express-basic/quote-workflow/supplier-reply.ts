export const TEST_WARNING_LINE = '⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG';

export type SupplierQuoteDecision =
  | 'CODE_NOT_FOUND'
  | 'UNAUTHORIZED_SUPPLIER'
  | 'STALE_DRAFT'
  | 'ALREADY_QUOTED'
  | 'EXPIRED_WINDOW'
  | 'PENDING_CONFIRMATION'
  | 'CHANGE_REQUESTED'
  | 'ACCEPTED';

export interface ParsedSupplierQuote {
  quoteCode: string;
  priceVnd: number;
  rawPrice: string;
}

export type SupplierConfirmationAction = 'CONFIRM' | 'CHANGE' | null;

export const MIN_SUPPLIER_QUOTE_VND = 10_000;
export const MAX_SUPPLIER_QUOTE_VND = 500_000_000;

const NEGATIVE_OR_QUESTION_PATTERN = /(?:\?|？|\b(?:không\s*nhận|ko\s*nhận|k\s*nhận|chưa\s*rõ|hỏi\s*lại|từ\s*chối|không\s*đi|ko\s*đi|chưa\s*biết|chờ\s*xíu|không\s*chắc|bao\s*nhiêu|như\s*thế\s*nào|làm\s*sao)\b)/iu;

const QUOTE_CODE_PREFIX_PATTERN = /^\s*(?:bg\s*)?(\d{4})\s*-?\s*(\d{3,6})(?:\s*[:\-–—]\s*|\s+)(.+?)\s*$/iu;

export function withTestLabel(text: string, isTest: boolean): string {
  if (!isTest) return text;
  if (text.startsWith(TEST_WARNING_LINE)) return text;
  return `${TEST_WARNING_LINE}\n${text}`;
}

export function normalizeQuoteCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/gu, '');
  const match = /^(?:BG)?(\d{4})-?(\d{3,6})$/u.exec(cleaned);
  if (!match) return null;
  const [, ddmm, seq] = match;
  return `BG${ddmm}-${seq.padStart(3, '0')}`;
}

function parseStrictVietnamesePriceVnd(rawPrice: string): number | null {
  let text = rawPrice.trim().toLowerCase();
  if (!text) return null;

  // Strip trailing currency markers only.
  text = text.replace(/\s*(?:vnđ|vnd|đồng|dong|đ|d)$/u, '').trim();
  if (!text) return null;

  let value: number | null = null;

  // 1tr2, 1tr25, 2tr
  const trCompact = /^(\d+)\s*(?:tr|triệu|trieu)\s*(\d+)$/u.exec(text);
  if (trCompact) {
    const whole = Number(trCompact[1]);
    const fracStr = trCompact[2];
    const frac = Number(fracStr) / Math.pow(10, fracStr.length);
    value = Math.round((whole + frac) * 1_000_000);
  }

  // 1.2tr, 1,2 triệu, 2 tr
  if (value === null) {
    const trDecimal = /^(\d+(?:[.,]\d+)?)\s*(?:tr|triệu|trieu)$/u.exec(text);
    if (trDecimal) {
      value = Math.round(Number(trDecimal[1].replace(',', '.')) * 1_000_000);
    }
  }

  // 350k, 350K, 350.5k
  if (value === null) {
    const kMatch = /^(\d+(?:[.,]\d+)?)\s*k$/u.exec(text);
    if (kMatch) {
      value = Math.round(Number(kMatch[1].replace(',', '.')) * 1_000);
    }
  }

  // 450.000, 450,000, 450 000, 450000
  if (value === null) {
    const plain = /^(\d{1,3}(?:[.,\s]\d{3})+|\d+)$/u.exec(text);
    if (plain) {
      value = Number(plain[1].replace(/[.,\s]/gu, ''));
    }
  }

  if (value === null || !Number.isFinite(value) || !Number.isInteger(value)) return null;
  if (value <= MIN_SUPPLIER_QUOTE_VND || value >= MAX_SUPPLIER_QUOTE_VND) return null;
  return value;
}

export function parseSupplierQuoteReply(rawText: string): ParsedSupplierQuote | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (NEGATIVE_OR_QUESTION_PATTERN.test(trimmed)) return null;

  const match = QUOTE_CODE_PREFIX_PATTERN.exec(trimmed);
  if (!match) return null;
  const [, ddmm, seq, pricePart] = match;
  const priceVnd = parseStrictVietnamesePriceVnd(pricePart);
  if (priceVnd === null) return null;

  return {
    quoteCode: `BG${ddmm}-${seq.padStart(3, '0')}`,
    priceVnd,
    rawPrice: pricePart.trim(),
  };
}

export function parseSupplierConfirmationReply(rawText: string): SupplierConfirmationAction {
  if (typeof rawText !== 'string') return null;
  const normalized = rawText
    .trim()
    .toLowerCase()
    .replace(/[.!,]+$/gu, '')
    .replace(/\s+/gu, ' ');
  if (['1', 'xác nhận', 'xac nhan', 'ok', 'chốt', 'chot'].includes(normalized)) return 'CONFIRM';
  if (['2', 'thay đổi', 'thay doi', 'sửa', 'sua'].includes(normalized)) return 'CHANGE';
  return null;
}

export function formatSupplierPriceVnd(priceVnd: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(priceVnd))}đ`;
}

export function formatSupplierPriceSpaceVnd(priceVnd: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(priceVnd))} đ`;
}

export function formatSupplierQuoteFeedback(
  decision: SupplierQuoteDecision,
  params: {
    quoteCode: string;
    latestQuoteCode?: string;
    priceVnd?: number;
    rawPrice?: string;
    isTest?: boolean;
  },
): string {
  let body: string;
  switch (decision) {
    case 'CODE_NOT_FOUND':
      body = `Em chưa tìm thấy mã ${params.quoteCode} trong hệ thống. Anh/chị kiểm tra lại mã giúp em nhé.`;
      break;
    case 'UNAUTHORIZED_SUPPLIER':
      body = `Tài khoản này không nằm trong danh sách nhận yêu cầu báo giá cho mã ${params.quoteCode} ạ.`;
      break;
    case 'STALE_DRAFT':
      body = `Cảm ơn anh/chị đã báo giá. Mã ${params.quoteCode} đã hết hiệu lực do khách vừa cập nhật thông tin đơn. Anh/chị vui lòng báo theo mã mới nhất ${params.latestQuoteCode || params.quoteCode} nhé.`;
      break;
    case 'ALREADY_QUOTED':
      body = `Mã ${params.quoteCode} đã được ghi nhận báo giá trước đó rồi ạ. Cảm ơn anh/chị!`;
      break;
    case 'EXPIRED_WINDOW':
      body = `Cảm ơn anh/chị đã gửi báo giá cho mã ${params.quoteCode}, nhưng do thời gian phản hồi đã quá 5 phút nên hệ thống chưa thể gửi tự động cho khách ạ. Vui lòng liên hệ Ops.`;
      break;
    case 'PENDING_CONFIRMATION':
      body = [
        `Hệ thống ghi nhận với mã: ${params.quoteCode}, giá là: ${formatSupplierPriceSpaceVnd(params.priceVnd || 0)} (${params.rawPrice || ''}).`,
        `Nếu xác nhận hệ thống sẽ gửi cho khách, nếu thay đổi hãy gõ lại cú pháp ${params.quoteCode}: [giá khác]`,
        '',
        '1. Xác nhận',
        '2. Thay đổi',
      ].join('\n');
      break;
    case 'CHANGE_REQUESTED':
      body = `Vui lòng gửi lại giá đúng theo cú pháp: ${params.quoteCode}: [giá khác] (VD: ${params.quoteCode}: 450k).`;
      break;
    case 'ACCEPTED':
      body = `Em đã ghi nhận báo giá ${formatSupplierPriceVnd(params.priceVnd || 0)} cho mã ${params.quoteCode} và gửi thông tin tới khách hàng rồi ạ. Cảm ơn anh/chị!`;
      break;
  }
  return withTestLabel(body, Boolean(params.isTest));
}
