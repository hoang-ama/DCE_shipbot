import { callGemini, recentHistory, ThinkingLevel, type ModelCall } from '../services/gemini-client';
import { chatbotAI } from '../../config/chatbot-ai';
import { ChainError, errorDetail, safeDetail } from '../chains/trace';
import { cleanPhoneNumber, isNotValidAddress, isValidVNPhone } from '../extraction/express';
import type { AITrace, AITraceStep } from '../../shared/types';
import type { FormValidationIssue, FormValidationResult } from '../../modules/forms/express/types';
import type { ExpressBasicAnalysis, ExpressBasicResponse, ExpressBasicSession, ExpressBasicDraft, ExpressContactAnalysis, ExpressShippingAnalysis } from './types';
import { EXPRESS_BASIC_GEMINI_1_SCHEMA, EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_2_5_SCHEMA, EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_2_COLLECTION_SCHEMA, EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, createExpressBasicGemini2CollectionSchema, EXPRESS_BASIC_GEMINI_2_SCHEMA, EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_3_SCHEMA, EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_4_SCHEMA, EXPRESS_BASIC_GEMINI_4_SYSTEM, getExpressBasicBusinessKnowledge } from './prompt';
import { EXPRESS_REPLIES } from './rules';
import { invalidateFormToken } from './session';
import { sendExpressBasicOpsNotification, type OpsMessageSender } from './ops-notification';
import { createEmptyDraft, clearResolvedPendingUpdateIssues, isCompletenessBlockingIssue, rememberPendingUpdateIssues, updateDraft, validateExpressBasicItems } from './draft';
import { resolveExpressBasicAddress } from './info/address';
import { validateCollectionFinalResponse, validateContactAnalysis, validateFinalResponse, validateShippingAnalysis, validateShippingConfirmation, type IgnoredGeminiField } from './validator';
import { formatVietnamCurrentDateTime, GEMINI_TIME_VALIDATOR_TIMEZONE, validateDeliveryTime } from './time-validator';
import { buildGeminiQuoteContext, getCurrentValidation, getValidCurrentQuote, isPriceInquiry, maybeGenerateQuote, toPublicQuote } from './pricing/service';
import type { QuoteRecord } from './pricing/types';
import { canCollectContacts, ensureFlow, getCurrentRoute, parseExactPriceAcceptance, parseExactShippingConfirmation, resetShippingFlow, setFlowStage } from './flow';
import { normalizeFormWeight } from '../../modules/forms/express/validator';
import { isAllowedGoogleMapsUrl } from '../../shared/data/googleMapsLinks';
import { extractGoogleMapsUrl } from './info/address-display';
import { paymentState } from '../../modules/payment/state';
import { syncExpressBasicPortalLead, type SyncPortalLeadInput } from './portal-lead/service';
import type { PortalLeadSyncResult } from './portal-lead/types';

type GeminiTraceMetrics = Pick<AITrace, 'thinkingLevel' | 'thoughtsTokenCount' | 'promptTokenCount' | 'candidatesTokenCount' | 'totalTokenCount'>;
type TokenTotals = { thoughtsTokenCount: number; promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number };
const CONTACT_FIELDS = ['senderName', 'senderPhone', 'receiverName', 'receiverPhone'] as const;
const ADDRESS_FIELDS = ['pickup', 'destination'] as const;
const ALLOWED_CONTACT_NAME = /^[\p{L}][\p{L}\s.'’-]{0,70}$/u;
const GENERIC_CONTACT_NAME = /^(?:anh|chị|em|tôi|mình|người gửi|người nhận|chưa xác định|tên)$/iu;

function redactFormToken(value: string): string {
  return value.replace(/([?&]t=)[a-f0-9]{64}(?=[&#\s]|$)/giu, '$1[REDACTED]');
}

function traceDetail(value: unknown, privateValues: string[] = [], depth = 0): unknown {
  if (depth > 9) return '[depth limit]';
  if (typeof value === 'string') {
    let text = redactFormToken(value);
    for (const privateValue of privateValues) if (privateValue.length >= 3) text = text.split(privateValue).join('[REDACTED]');
    return safeDetail(text.replace(/\b(?:\+?84|0)(?:[\s().-]*\d){8,10}\b/gu, '[REDACTED_PHONE]'));
  }
  if (Array.isArray(value)) return value.map((entry) => traceDetail(entry, privateValues, depth + 1));
  if (value && typeof value === 'object') {
    const privateKey = /^(?:senderName|senderPhone|receiverName|receiverPhone)$/u;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      privateKey.test(key) && entry ? '[REDACTED]' : traceDetail(entry, privateValues, depth + 1),
    ]));
  }
  return value;
}

function extractedContactValues(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const fields = (value as Record<string, unknown>).fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return [];
  return CONTACT_FIELDS
    .map((field) => (fields as Record<string, unknown>)[field])
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length >= 3);
}

function addUsage(totals: TokenTotals, detail?: Record<string, unknown>): void {
  const metadata = detail?.metadata && typeof detail.metadata === 'object' ? detail.metadata as Record<string, unknown> : {};
  for (const key of ['thoughtsTokenCount', 'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount'] as const) {
    const value = metadata[key];
    if (typeof value === 'number' && Number.isFinite(value)) totals[key] += value;
  }
}

function metrics(totals: TokenTotals): GeminiTraceMetrics {
  return {
    thinkingLevel: ThinkingLevel.MINIMAL,
    thoughtsTokenCount: totals.thoughtsTokenCount,
    promptTokenCount: totals.promptTokenCount,
    candidatesTokenCount: totals.candidatesTokenCount,
    totalTokenCount: totals.totalTokenCount,
  };
}

function makeTrace(startedAt: number, reply: string, steps: AITraceStep[], source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, traceReason?: string, usage?: GeminiTraceMetrics): AITrace {
  const elapsedMs = Date.now() - startedAt;
  steps.push({ node: 'final', status: source === 'error' ? 'error' : 'ok', reason: traceReason || 'EXPRESS_BASIC_RESPONSE', detail: safeDetail({ architecture: 'EXPRESS_BASIC', replySource, reply: redactFormToken(reply), ...usage, elapsedMs }) });
  return { source, reason: traceReason || 'EXPRESS_BASIC_CONVERSATION', architecture: 'EXPRESS_BASIC', replySource, ...usage, elapsedMs, steps };
}

function response(session: ExpressBasicSession, reply: string, startedAt: number, steps: AITraceStep[], source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, validation?: ExpressBasicResponse['validation'], traceReason?: string, usage?: GeminiTraceMetrics, quote?: QuoteRecord | null, spamAssessment?: ExpressBasicResponse['spamAssessment'], newOrder = false): ExpressBasicResponse {
  const flow = ensureFlow(session);
  return {
    architecture: 'EXPRESS_BASIC', intent: null, reply, formPath: null,
    route: getCurrentRoute(session), stage: flow.stage,
    formSent: session.formSent, closed: session.status === 'CLOSED',
    ...(newOrder ? { newOrder: true } : {}), draft: session.draft,
    draftVersion: session.draftVersion, ...(validation ? { validation } : {}),
    ...(quote ? { quoteVersion: quote.quoteVersion, quote: toPublicQuote(quote) } : {}),
    ...(spamAssessment ? { spamAssessment } : {}),
    aiTrace: makeTrace(startedAt, reply, steps, source, replySource, traceReason, usage),
  };
}

export interface ExpressBasicProcessOptions { channel?: 'WEB_TEST' | 'ZALO'; deferTokenRegistry?: boolean; shouldContinue?: () => Promise<boolean> | boolean; opsMessageSender?: OpsMessageSender; receivedAt?: number; portalLeadSync?: (input: SyncPortalLeadInput) => Promise<PortalLeadSyncResult> }

const isEmpty = (value: unknown) => value === null || value === undefined || value === '';
function hasCustomerFields(analysis: ExpressBasicAnalysis): boolean {
  return Object.values(analysis.fields).some((value) => Array.isArray(value) ? value.length > 0 : !isEmpty(value));
}

function applyContacts(draft: ExpressBasicDraft, fields: ExpressBasicAnalysis['fields']): { accepted: Record<string, string>; rejected: Array<{ field: string; value: string; code: string; reason: string }> } {
  const accepted: Record<string, string> = {};
  const rejected: Array<{ field: string; value: string; code: string; reason: string }> = [];
  for (const field of CONTACT_FIELDS) {
    const raw = fields[field];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const value = raw.trim();
    if (field.endsWith('Phone')) {
      const normalized = cleanPhoneNumber(value);
      if (!isValidVNPhone(normalized)) {
        rejected.push({ field, value, code: 'PHONE_INVALID', reason: 'Số điện thoại phải là số Việt Nam hợp lệ gồm 10 chữ số.' });
        continue;
      }
      draft[field] = normalized;
      accepted[field] = normalized;
    } else {
      if (!ALLOWED_CONTACT_NAME.test(value) || GENERIC_CONTACT_NAME.test(value)) {
        rejected.push({ field, value, code: 'NAME_INVALID', reason: 'Tên cần có ít nhất một tên riêng hoặc tên đầy đủ hợp lệ.' });
        continue;
      }
      draft[field] = value;
      accepted[field] = value;
    }
  }
  return { accepted, rejected };
}

function currentMissingContactFields(draft: ExpressBasicDraft): string[] {
  return CONTACT_FIELDS.filter((field) => !draft[field]);
}

function getConfiguredPaymentBank(): { bankName: string; accountNo: string; accountName: string } | null {
  const bankName = String(paymentState.paymentBankId || '').trim();
  const accountNo = String(paymentState.paymentAccountNo || '').trim();
  const accountName = String(paymentState.paymentAccountName || '').trim();
  if (!bankName || !accountNo || !accountName) return null;
  return { bankName, accountNo, accountName };
}

function formatContactAndPaymentConfirmation(
  draft: ExpressBasicDraft,
  acceptedPriceVnd: number,
  bank: { bankName: string; accountNo: string; accountName: string },
): string {
  const acceptedPrice = new Intl.NumberFormat('vi-VN').format(Math.round(acceptedPriceVnd));
  return [
    'Dạ, Đi Chung xác nhận thông tin liên hệ của chuyến hàng:',
    '',
    '📦 Người gửi:',
    `- Họ tên: ${draft.senderName}`,
    `- Số điện thoại: ${draft.senderPhone}`,
    '',
    '📍 Người nhận:',
    `- Họ tên: ${draft.receiverName}`,
    `- Số điện thoại: ${draft.receiverPhone}`,
    '',
    `💰 Cước vận chuyển: ${acceptedPrice} VNĐ`,
    '',
    'Sau khi giao hàng hoàn tất, anh/chị có thể thanh toán bằng tiền mặt hoặc chuyển khoản theo thông tin sau:',
    '',
    `- Ngân hàng: ${bank.bankName}`,
    `- Số tài khoản: ${bank.accountNo}`,
    `- Chủ tài khoản: ${bank.accountName}`,
    '',
    'Cảm ơn anh/chị đã sử dụng dịch vụ Đi Chung!',
  ].join('\n');
}

function labelField(field: string): string {
  const labels: Record<string, string> = {
    pickup: 'địa chỉ lấy hàng', destination: 'địa chỉ giao hàng', items: 'thông tin hàng hóa',
    deliveryTime: 'thời gian giao nhận', senderName: 'tên người gửi', senderPhone: 'số điện thoại người gửi',
    receiverName: 'tên người nhận', receiverPhone: 'số điện thoại người nhận', notes: 'ghi chú',
  };
  return labels[field] || field;
}

function normalizeUnresolved(analysis: ExpressBasicAnalysis, rejected: FormValidationIssue[], draft: ExpressBasicDraft): FormValidationIssue[] {
  const known = new Set(rejected.map((issue) => issue.field));
  return analysis.unresolvedFields
    .filter((field) => !known.has(field))
    .map((field) => ({
      field,
      code: 'NEEDS_CLARIFICATION',
      message: `Cần khách làm rõ ${labelField(field)}.`,
    }))
    // Gemini's unresolved list is advisory; only retain issues that the
    // current draft shows can actually block completeness or a price update.
    .filter((issue) => isCompletenessBlockingIssue(issue, draft));
}

function ignoredRequestedPriceUpdates(
  diagnostics: IgnoredGeminiField[],
  rawOutput: unknown,
  acceptedFields: string[],
): FormValidationIssue[] {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return [];
  const rawFields = (rawOutput as Record<string, unknown>).fields;
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return [];
  const operations = (rawFields as Record<string, unknown>).items;
  if (!Array.isArray(operations)) return [];
  const issues: FormValidationIssue[] = [];
  for (const diagnostic of diagnostics) {
    const match = /^items\[([^\]]+)\]\.(quantity|weight|weightUnit|dimensions)(?:\.|$)/u.exec(diagnostic.field);
    if (!match || diagnostic.code === 'MISSING_FIELD' || diagnostic.code === 'UNSUPPORTED_PROPERTY') continue;
    const [, operationId, field] = match;
    const operation = operations.find((candidate) => candidate && typeof candidate === 'object'
      && !Array.isArray(candidate) && (candidate as Record<string, unknown>).operationId === operationId) as Record<string, unknown> | undefined;
    // A rejected JSON field alone is not proof of intent. Require Gemini to
    // have emitted a targeted UPDATE operation as corroborating semantics.
    if (operation?.operation !== 'UPDATE' || typeof operation.id !== 'string' || !operation.id.trim()) continue;
    const draftField = field === 'weightUnit' ? 'weight' : field;
    if (acceptedFields.includes(`items[${operation.id}].${draftField}`)) continue;
    if (field === 'dimensions' && acceptedFields.includes(`items[${operation.id}].dimensions`)) continue;
    const issueField = `items[${operation.id}].${draftField}`;
    if (!issues.some((issue) => issue.field === issueField)) {
      issues.push({ field: issueField, code: 'INVALID_REQUESTED_UPDATE', message: 'Yêu cầu thay đổi dữ liệu tính giá chưa được áp dụng; cần làm rõ trước khi dùng lại báo giá cũ.' });
    }
  }
  return issues;
}


function collectAcceptedFields(before: ExpressBasicDraft, after: ExpressBasicDraft, patch: ExpressBasicAnalysis['fields'], accepted: string[], changed: string[], acceptedContacts: Record<string, string>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...acceptedContacts };
  for (const field of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
    if (accepted.includes(field)) result[field] = after[field];
  }
  const beforeIds = new Set(before.items.map((item) => item.id));
  const added = after.items.filter((item) => !beforeIds.has(item.id));
  let addIndex = 0;
  const acceptedItems = (patch.items || []).flatMap((operation) => {
    if (operation.operation === 'ADD') {
      if (!changed.includes(`items[${operation.operationId}].created`)) return [];
      const item = added[addIndex++];
      return item ? [{ operationId: operation.operationId, operation: 'ADD', id: item.id, name: item.name, quantity: item.quantity, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions }] : [];
    }
    if (operation.operation === 'REMOVE') return operation.id && accepted.includes(`items[${operation.id}].removed`) ? [{ operationId: operation.operationId, operation: 'REMOVE', id: operation.id }] : [];
    const item = operation.id ? after.items.find((candidate) => candidate.id === operation.id) : after.items.find((candidate) => candidate.name.toLocaleLowerCase('vi-VN') === operation.name?.toLocaleLowerCase('vi-VN'));
    const wasAccepted = item && ['name', 'quantity', 'weight', 'dimensions'].some((field) => accepted.includes(`items[${item.id}].${field}`));
    return item && wasAccepted ? [{ operationId: operation.operationId, operation: 'UPDATE', id: item.id, name: item.name, quantity: item.quantity, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions }] : [];
  });
  if (acceptedItems.length) result.items = acceptedItems;
  return result;
}

function toShippingAnalysis(value: ExpressShippingAnalysis): ExpressBasicAnalysis {
  return {
    fields: { ...value.fields, senderName: null, senderPhone: null, receiverName: null, receiverPhone: null },
    unresolvedFields: value.unresolvedFields, requestQuote: value.requestQuote, stopRequested: value.stopRequested,
    spamAssessment: value.spamAssessment, replyAction: value.replyAction, reply: value.reply, ...(value.ignoredFields ? { ignoredFields: value.ignoredFields } : {}),
  };
}

function formatShippingConfirmation(draft: ExpressBasicDraft): string {
  const lines = ['Dạ, anh/chị kiểm tra giúp em thông tin vận chuyển sau ạ:', `📍 Điểm lấy hàng: ${draft.pickup}`, `📍 Điểm giao hàng: ${draft.destination}`, '📦 Hàng hóa:'];
  let total = 0;
  let allWeighted = draft.items.length > 0;
  for (const item of draft.items) {
    const quantity = (item.quantity || 1) > 1 ? `${item.quantity} kiện ` : '';
    const weight = typeof item.weight === 'number' && item.weightUnit ? `${item.weight} ${item.weightUnit}` : '';
    const dimensions = item.dimensions && [item.dimensions.length, item.dimensions.width, item.dimensions.height].every((v) => typeof v === 'number' && v > 0)
      ? `${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm` : '';
    const unitWeight = normalizeFormWeight(item.weight, item.weightUnit);
    if (unitWeight === null) allWeighted = false;
    else total += unitWeight * (item.quantity || 1);
    lines.push(`• ${quantity}${item.name || 'Hàng hóa'}${weight ? ` — ${weight}` : ''}${dimensions ? `${weight ? ', ' : ' — '}${dimensions}` : ''}`);
  }
  if (allWeighted) lines.push(`• Tổng khối lượng: ${Number(total.toFixed(3))} kg`);
  lines.push(`🕒 Thời gian giao nhận: ${draft.deliveryTime}`);
  if (draft.notes?.trim()) lines.push(`📝 Ghi chú: ${draft.notes.trim()}`);
  lines.push('', 'Thông tin đã chính xác chưa ạ?', '1. Xác nhận', '2. Cần chỉnh sửa');
  return lines.join('\n');
}

function contactFieldsOnly(analysis: ExpressContactAnalysis): ExpressBasicAnalysis['fields'] {
  return { pickup: null, destination: null, items: null, deliveryTime: null, senderName: analysis.fields.senderName, senderPhone: analysis.fields.senderPhone, receiverName: analysis.fields.receiverName, receiverPhone: analysis.fields.receiverPhone, notes: null };
}

export function validateShippingCollectionDraft(draft: ExpressBasicDraft, pendingIssues: FormValidationIssue[] = []): FormValidationResult {
  const rejected: FormValidationIssue[] = [];
  const add = (field: string, code: string, message: string) => rejected.push({ field, code, message });
  for (const field of ['pickup', 'destination'] as const) {
    const value = draft[field];
    const resolution = draft.addressResolution?.[field];
    const resolutionMatchesDraft = Boolean(resolution && resolution.rawAddress.trim() === value?.trim());
    const textAddress = typeof value === 'string' && Boolean(value.trim()) && !extractGoogleMapsUrl(value) && !/^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(value);
    if (resolutionMatchesDraft && resolution?.status !== 'RESOLVED') {
      add(field, resolution?.issue?.code || 'PROVINCE_REQUIRED', resolution?.issue?.message || `Vui lòng bổ sung tỉnh/thành phố của địa chỉ ${field === 'pickup' ? 'lấy hàng' : 'giao hàng'}.`);
    } else if (textAddress && (!resolutionMatchesDraft || (resolution?.status === 'RESOLVED' && !resolution.detailValidation))) {
      add(field, 'ADDRESS_VALIDATION_REQUIRED', 'Địa chỉ đang chờ kiểm tra độ chi tiết.');
    } else if (resolutionMatchesDraft && resolution?.detailValidation?.status === 'NEEDS_CLARIFICATION') {
      add(field, 'ADDRESS_DETAIL_REQUIRED', resolution.detailValidation.requirement);
    } else if (resolutionMatchesDraft && resolution?.detailValidation?.status === 'ERROR') {
      add(field, 'ADDRESS_VALIDATION_ERROR', 'Chưa thể hoàn tất kiểm tra địa chỉ do lỗi kỹ thuật.');
    } else if (typeof value !== 'string' || !value.trim() || (!resolutionMatchesDraft && !textAddress && isNotValidAddress(value))) {
      add(field, 'ADDRESS_NEED_CLARIFICATION', `Vui lòng bổ sung địa chỉ ${field === 'pickup' ? 'lấy hàng' : 'giao hàng'} có thể nhận biết được.`);
    }
  }
  if (typeof draft.deliveryTime !== 'string' || !draft.deliveryTime.trim() || draft.deliveryTime.length > 2_000) {
    add('deliveryTime', 'DELIVERY_TIME_REQUIRED', 'Vui lòng cho biết thời gian giao nhận mong muốn.');
  }
  if (!Array.isArray(draft.items) || draft.items.length === 0) {
    add('items', 'CARGO_REQUIRED', 'Vui lòng cho biết loại hàng hóa cần gửi.');
  } else {
    rejected.push(...validateExpressBasicItems(draft.items));
  }

  // Retain only unresolved customer-requested changes that affect one of the
  // four collection fields. Pricing-only quantity/weight/size issues do not
  // prevent the collection summary.
  for (const issue of pendingIssues) {
    const field = issue.field;
    const itemIssue = /^items\[[^\]]+\](?:\.(?:name|operation|id))?$/u.test(field);
    if (['pickup', 'destination', 'deliveryTime', 'items'].includes(field) || itemIssue
      || ['ITEM_TARGET_UNCLEAR', 'ITEM_NOT_FOUND', 'INVALID_OPERATION', 'INVALID_OPERATION_TARGET', 'INVALID_ITEM'].includes(issue.code)) {
      rejected.push(issue);
    }
  }

  const seen = new Set<string>();
  const unique = rejected.filter((issue) => {
    const key = `${issue.field}:${issue.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    status: unique.length ? 'NEED_CLARIFICATION' : 'VALID',
    accepted: {
      ...(draft.pickup ? { pickup: draft.pickup } : {}),
      ...(draft.destination ? { destination: draft.destination } : {}),
      ...(draft.items.length ? { items: draft.items } : {}),
      ...(draft.deliveryTime ? { deliveryTime: draft.deliveryTime } : {}),
      ...(draft.notes ? { notes: draft.notes } : {}),
    },
    rejected: unique,
  };
}

function formatShippingSummary(draft: ExpressBasicDraft): string {
  const lines = [
    'Dạ, em đã ghi nhận đầy đủ thông tin vận chuyển của anh/chị:',
    '',
    `📍 Địa chỉ lấy hàng: ${draft.pickup}`,
    '',
    `📍 Địa chỉ giao hàng: ${draft.destination}`,
    '',
    '📦 Thông tin hàng hóa:',
  ];
  for (const item of draft.items) {
    const quantity = typeof item.quantity === 'number' && item.quantity > 1 ? `${item.quantity} kiện ` : '';
    const weight = typeof item.weight === 'number' && item.weightUnit ? `${item.weight} ${item.weightUnit}` : '';
    const dimensions = item.dimensions && [item.dimensions.length, item.dimensions.width, item.dimensions.height].every((value) => typeof value === 'number' && value > 0)
      ? `${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm` : '';
    lines.push(`• ${quantity}${item.name}${weight ? ` — ${weight}` : ''}${dimensions ? `${weight ? ', ' : ' — '}${dimensions}` : ''}`);
  }
  lines.push('', `🕒 Thời gian giao nhận: ${draft.deliveryTime}`);
  if (draft.notes.trim()) lines.push('', `📝 Ghi chú: ${draft.notes.trim()}`);
  lines.push(
    '',
    'Thông tin của anh/chị đã được ghi nhận. Nhân viên Đi Chung sẽ tiếp nhận và liên hệ hỗ trợ anh/chị trong thời gian sớm nhất ạ.',
    '',
    'Em cảm ơn anh/chị đã sử dụng dịch vụ Đi Chung!',
  );
  return lines.join('\n');
}

function isCollectionBlockingIssue(issue: FormValidationIssue): boolean {
  return ['pickup', 'destination', 'deliveryTime', 'items'].includes(issue.field)
    || /^items\[[^\]]+\](?:\.(?:name|operation|id))?$/u.test(issue.field)
    || ['ITEM_TARGET_UNCLEAR', 'ITEM_NOT_FOUND', 'INVALID_OPERATION', 'INVALID_OPERATION_TARGET', 'INVALID_ITEM', 'INVALID_PATCH'].includes(issue.code);
}

async function processExpressBasicCollection(
  session: ExpressBasicSession,
  message: string,
  call: ModelCall,
  options: ExpressBasicProcessOptions,
): Promise<ExpressBasicResponse> {
  const startedAt = Date.now();
  const steps: AITraceStep[] = [{ node: 'express_basic', status: 'info', reason: 'EXPRESS_BASIC_SHIPPING_COLLECTION', detail: { architecture: 'EXPRESS_BASIC', sessionId: session.sessionId } }];
  const tokenTotals: TokenTotals = { thoughtsTokenCount: 0, promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  let spamAssessment: ExpressBasicResponse['spamAssessment'] = { isSpam: false, reason: 'NOT_ASSESSED' };
  const currentFlow = ensureFlow(session);
  const suppressed = (reason: string): ExpressBasicResponse => {
    steps.push({ node: 'express_session_control', status: 'skip', reason });
    session.history.push({ role: 'user', content: message });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    return {
      architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null,
      route: 'A', stage: currentFlow.stage, formSent: session.formSent,
      closed: session.status === 'CLOSED', suppressed: true,
      draft: session.draft, draftVersion: session.draftVersion,
      aiTrace: makeTrace(startedAt, '', steps, 'rule', 'RULE_BASE', reason, metrics(tokenTotals)),
    };
  };

  if (session.status === 'CLOSED' && currentFlow.stage === 'COMPLETED') return suppressed('EXPRESS_BASIC_SESSION_COMPLETED');
  if (currentFlow.stage === 'SUMMARY_PENDING') return suppressed('EXPRESS_BASIC_SUMMARY_DELIVERY_PENDING_RECONCILIATION');

  session.quoteHistory ||= [];
  session.pendingUpdateIssues ||= [];
  const oldDraft = session.draft as Partial<ExpressBasicDraft>;
  session.draft = { ...createEmptyDraft(), ...session.draft,
    senderName: oldDraft.senderName ?? null, senderPhone: oldDraft.senderPhone ?? null,
    receiverName: oldDraft.receiverName ?? null, receiverPhone: oldDraft.receiverPhone ?? null };
  currentFlow.stage = 'COLLECTING_SHIPPING';
  currentFlow.confirmationVersion = null;
  currentFlow.confirmedShippingVersion = null;
  currentFlow.acceptedQuoteVersion = null;
  session.lastIntent = undefined;
  const history = recentHistory(session.history, message).slice(-7);
  const privateValues: string[] = [];
  const checkContinue = async (stage: string) => {
    if (options.shouldContinue && !await options.shouldContinue()) throw new Error(`EXPRESS_BASIC_SUPERSEDED:${stage}`);
  };
  const addUsageFrom = (detail?: Record<string, unknown>) => addUsage(tokenTotals, detail);
  const recordGeminiTrace = (
    node: string, component: string, prompt: string, schema: unknown, input: unknown,
    result: { value: unknown; detail: Record<string, unknown> }, parsed: unknown, elapsedMs: number,
  ): AITraceStep => {
    const traceStep: AITraceStep = {
      node, status: 'ok', reason: `${component}_COMPLETED`, elapsedMs,
      detail: traceDetail({ component, input, systemPrompt: prompt, jsonSchema: schema,
        rawOutput: result.detail?.rawOutput ?? JSON.stringify(result.value), parsedOutput: parsed,
        requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs },
        tokenUsage: result.detail?.metadata || null, elapsedMs }, privateValues) as Record<string, unknown>,
    };
    steps.push(traceStep);
    return traceStep;
  };
  const finish = (
    reply: string, validation: FormValidationResult, replySource: NonNullable<AITrace['replySource']>,
    source: AITrace['source'], intent: ExpressBasicResponse['intent'], transition?: ExpressBasicResponse['deliveryTransition'], reason = 'SHIPPING_COLLECTION_RESPONSE',
  ): ExpressBasicResponse => {
    session.history.push({ role: 'user', content: message });
    if (reply.trim()) session.history.push({ role: 'model', content: reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    const elapsedMs = Date.now() - startedAt;
    steps.push({ node: 'final', status: 'ok', reason, detail: safeDetail({ architecture: 'EXPRESS_BASIC', replySource, elapsedMs }) });
    return {
      architecture: 'EXPRESS_BASIC', intent, route: 'A', stage: currentFlow.stage,
      ...(transition ? { deliveryTransition: transition } : {}),
      reply, formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED',
      draft: session.draft, draftVersion: session.draftVersion, validation,
      spamAssessment,
      aiTrace: { source, reason, architecture: 'EXPRESS_BASIC', replySource, ...metrics(tokenTotals), elapsedMs, steps },
    };
  };
  const finishReplyAction = (replyAction: ExpressShippingAnalysis['replyAction'], replyText: string | null, validation: FormValidationResult): ExpressBasicResponse => {
    const acknowledge = replyAction === 'ACKNOWLEDGE';
    const reply = acknowledge ? replyText || '' : '';
    session.lastValidation = validation;
    steps.push({ node: 'ge1_reply_action', status: 'info', reason: replyAction, detail: { replyProduced: Boolean(reply), gemini2ReplySuppressed: true } });
    return finish(reply, validation, acknowledge ? 'GEMINI' : 'RULE_BASE', acknowledge ? 'gemini' : 'rule', null, undefined, `GE1_REPLY_ACTION_${replyAction}`);
  };

  try {
    await checkContinue('BEFORE_GEMINI_1');
    const initialValidation = validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues);
    const firstInput = {
      message, history, businessKnowledge: getExpressBasicBusinessKnowledge(),
      currentDraft: session.draft,
      currentValidation: initialValidation,
    };
    steps.push({ node: 'draft_read', status: 'info', reason: 'COLLECTION_DRAFT_SENT_TO_GEMINI_1', detail: safeDetail({ draftVersion: session.draftVersion, currentDraft: session.draft, currentValidation: initialValidation }) });
    const firstStarted = Date.now();
    const firstCall = await call(EXPRESS_BASIC_GEMINI_1_SYSTEM, firstInput, EXPRESS_BASIC_GEMINI_1_SCHEMA, ThinkingLevel.MINIMAL);
    await checkContinue('AFTER_GEMINI_1');
    addUsageFrom(firstCall.detail);
    let analysis: ExpressShippingAnalysis;
    try { analysis = validateShippingAnalysis(firstCall.value); }
    catch (error) { throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
    spamAssessment = analysis.spamAssessment;
    recordGeminiTrace('gemini_1_shipping_extraction', 'GEMINI_1', EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_1_SCHEMA, firstInput, firstCall, analysis, Date.now() - firstStarted);

    const patch: Record<string, unknown> = {};
    for (const field of ['pickup', 'destination', 'deliveryTime', 'notes'] as const) {
      const value = analysis.fields[field];
      if (value !== null) patch[field] = value;
    }
    if (analysis.fields.items !== null) patch.items = analysis.fields.items;

    // Plain-text collection behavior remains unchanged. Google Maps links get
    // the existing address resolver's Maps-only Vietmap branch before the
    // collected value is persisted.
    const addressUpdates: Partial<Record<'pickup' | 'destination', import('../../modules/forms/express/types').ExpressAddressResolutionState>> = {};
    const mapsProvinceModelCall: ModelCall = async (system, input, schema, callOptions) => {
      await checkContinue('BEFORE_MAPS_PROVINCE_EXTRACTION');
      const result = await call(system, input, schema, callOptions);
      addUsageFrom(result.detail);
      await checkContinue('AFTER_MAPS_PROVINCE_EXTRACTION');
      return result;
    };
    for (const field of ADDRESS_FIELDS) {
      let value = patch[field];
      if ((typeof value !== 'string' || !value.trim()) && session.draft[field].trim()) {
        const saved = session.draft.addressResolution?.[field];
        const savedValue = session.draft[field].trim();
        const savedIsText = !extractGoogleMapsUrl(savedValue) && !/^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(savedValue);
        if (savedIsText && (!saved || saved.rawAddress.trim() !== savedValue || !saved.detailValidation || saved.detailValidation.address !== savedValue || saved.detailValidation.status === 'ERROR')) value = savedValue;
      }
      if (typeof value !== 'string' || !value.trim()) continue;
      const originalUrl = extractGoogleMapsUrl(value);
      const coordinate = /^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(value);
      if (originalUrl ? !isAllowedGoogleMapsUrl(originalUrl) : coordinate) continue;
      await checkContinue(`BEFORE_ADDRESS_VALIDATION_${field.toUpperCase()}`);
      const resolution = await resolveExpressBasicAddress(
        session.draft,
        field,
        value,
        'CHAT',
        mapsProvinceModelCall,
        async () => { await checkContinue(`ADDRESS_VALIDATION_${field.toUpperCase()}`); return true; },
        history,
        { deferTextDetailValidation: true },
      );
      await checkContinue(`AFTER_ADDRESS_VALIDATION_${field.toUpperCase()}`);
      steps.push(...resolution.traceSteps);
      addressUpdates[field] = resolution.state;
      if (resolution.valueToSave) patch[field] = resolution.valueToSave;
      else delete patch[field];
    }

    const update = updateDraft(session, patch, 'CHAT', addressUpdates, { collectionMode: true });
    clearResolvedPendingUpdateIssues(session, update.acceptedFields);
    const rejectedNow = update.rejectedFields.filter(isCollectionBlockingIssue);
    for (const field of analysis.unresolvedFields) {
      const normalized = field.trim();
      if (['pickup', 'destination', 'deliveryTime', 'items'].includes(normalized)
        && !rejectedNow.some((issue) => issue.field === normalized)) {
        rejectedNow.push({ field: normalized, code: 'NEEDS_CLARIFICATION', message: `Cần làm rõ ${normalized === 'pickup' ? 'địa chỉ lấy hàng' : normalized === 'destination' ? 'địa chỉ giao hàng' : normalized === 'deliveryTime' ? 'thời gian giao nhận' : 'thông tin hàng hóa'}.` });
      }
    }
    session.pendingUpdateIssues = (session.pendingUpdateIssues || []).filter(isCollectionBlockingIssue);
    rememberPendingUpdateIssues(session, rejectedNow, session.draft);
    const validation = validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues);
    steps.push({ node: 'shipping_collection_validation', status: validation.status === 'VALID' ? 'ok' : 'info', reason: validation.status === 'VALID' ? 'FOUR_REQUIRED_FIELDS_ACCEPTED' : 'COLLECTION_NEEDS_CLARIFICATION', detail: traceDetail({ acceptedFields: update.acceptedFields, changedFields: update.changedFields, rejected: validation.rejected, missingFields: validation.rejected.map((issue) => issue.field), draftVersionBefore: update.versionBefore, draftVersionAfter: update.versionAfter }) as Record<string, unknown> });
    if (update.changedFields.length) steps.push({ node: 'draft_update', status: 'ok', reason: 'COLLECTION_DRAFT_UPDATED', detail: traceDetail({ acceptedFields: update.acceptedFields, changedFields: update.changedFields, draftVersionBefore: update.versionBefore, draftVersionAfter: update.versionAfter }) as Record<string, unknown> });

    const shippingComplete = validation.status === 'VALID' && validation.rejected.length === 0;
    steps.push({ node: 'shipping_collection_completeness', status: shippingComplete ? 'ok' : 'info', reason: shippingComplete ? 'SHIPPING_COLLECTION_COMPLETE' : 'SHIPPING_COLLECTION_INCOMPLETE', detail: { requiredFields: ['pickup', 'destination', 'items', 'deliveryTime'], optionalFields: ['notes', 'weight', 'dimensions'], missingFields: validation.rejected.map((issue) => issue.field) } });
    if (analysis.spamAssessment) spamAssessment = analysis.spamAssessment;

    if (analysis.replyAction === 'CONTINUE' && analysis.stopRequested) {
      const reply = EXPRESS_REPLIES.closing;
      steps.push({ node: 'rule_base_reply', status: 'ok', reason: 'CUSTOMER_STOP_REQUEST', detail: { replySource: 'RULE_BASE' } });
      return finish(reply, validation, 'RULE_BASE', 'rule', 'STOP', undefined, 'CUSTOMER_STOP_REQUEST');
    }

    if (analysis.replyAction === 'CONTINUE' && shippingComplete && currentFlow.summaryDeliveredVersion !== session.draftVersion) {
      const reply = formatShippingSummary(session.draft);
      currentFlow.stage = 'SUMMARY_PENDING';
      session.lastValidation = validation;
      steps.push({ node: 'express_summary_prepared', status: 'ok', reason: 'SUMMARY_AWAITING_OUTBOUND_ACK', detail: { draftVersion: session.draftVersion } });
      steps.push({ node: 'rule_base_reply', status: 'ok', reason: 'FIXED_SHIPPING_SUMMARY', detail: { replySource: 'RULE_BASE', includesQuote: false } });
      return finish(reply, validation, 'RULE_BASE', 'rule', 'PROVIDE_INFO', { type: 'SUMMARY', draftVersion: session.draftVersion }, 'SUMMARY_PENDING');
    }

    await checkContinue('BEFORE_GEMINI_2');
    const requirements: Partial<Record<'pickup' | 'destination', string[]>> = {};
    const detailRule = 'Địa chỉ đủ chi tiết nếu đáp ứng ít nhất một trong các điều kiện sau: có phường/xã, đơn vị hành chính tương đương (hoặc cấp tương đương); có số nhà kèm tên đường, phố; có ngõ, ngách, hẻm, thôn, xóm, bản, ấp hoặc tổ dân phố có định danh; có tên tòa nhà, chung cư, khu đô thị, nhà máy, kho hàng, trường học, bệnh viện hoặc địa điểm cụ thể có thể nhận biết. Không bắt buộc có phường/xã nếu đã đủ chi tiết theo các điều kiện trên. Ví dụ, thông tin cụ thể có thể là thôn, xóm, ngõ, số nhà kèm tên đường, tòa nhà hoặc địa điểm cụ thể. Địa chỉ chỉ có tỉnh/thành phố, quận/huyện, tên đường hoặc khu vực chung chung mà không có thông tin chi tiết hơn thì chưa đạt. Không yêu cầu khách bổ sung các cấp hành chính khác khi địa chỉ đã đủ chi tiết. Chỉ đánh giá độ chi tiết của địa chỉ hiện tại; không xác minh địa danh, không xác định tỉnh/thành phố, không tự bổ sung thông tin và không sử dụng độ chi tiết của địa chỉ cũ đã bị thay thế. Không tự bịa, không xác minh địa danh.';
    for (const field of ADDRESS_FIELDS) {
      const address = session.draft[field].trim();
      const state = session.draft.addressResolution?.[field];
      const isTextAddress = Boolean(address) && !extractGoogleMapsUrl(address)
        && !/^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(address);
      const alreadyValid = state?.rawAddress.trim() === address
        && state.detailValidation?.address === address
        && state.detailValidation.status === 'VALID';
      if (!isTextAddress || alreadyValid) continue;
      const fieldRequirements = [detailRule];
      if (!state?.city) fieldRequirements.push('Chưa xác định được tỉnh/thành phố.');
      const addressErrors = [
        ...(state?.issue ? [state.issue] : []),
        ...(session.pendingUpdateIssues || []).filter((issue) => issue.field === field),
      ];
      for (const issue of addressErrors) {
        if (issue.code === 'ADDRESS_VALIDATION_REQUIRED' || issue.code === 'ADDRESS_DETAIL_REQUIRED' || issue.code === 'PROVINCE_REQUIRED') continue;
        if (issue.message.trim() && !fieldRequirements.includes(issue.message.trim())) fieldRequirements.push(issue.message.trim());
      }
      requirements[field] = fieldRequirements;
    }
    const requestedAddressFields = ADDRESS_FIELDS.filter((field) => requirements[field]);
    if (analysis.replyAction !== 'CONTINUE' && requestedAddressFields.length === 0) {
      return finishReplyAction(analysis.replyAction, analysis.reply, validation);
    }
    const currentDraftForGemini = structuredClone(session.draft);
    delete currentDraftForGemini.addressResolution;
    const finalInput = {
      message, history, businessKnowledge: getExpressBasicBusinessKnowledge(),
      currentDraft: currentDraftForGemini, acceptedFields: update.acceptedFields,
      rejectedFields: validation.rejected.filter((issue) => !requestedAddressFields.includes(issue.field as 'pickup' | 'destination')),
      missingFields: validation.rejected.filter((issue) => !requestedAddressFields.includes(issue.field as 'pickup' | 'destination')).map((issue) => issue.field),
      requirements, shippingComplete: false,
    };
    const finalStarted = Date.now();
    const collectionSchema = createExpressBasicGemini2CollectionSchema(requestedAddressFields);
    const finalCall = await call(EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM, finalInput, collectionSchema, ThinkingLevel.MINIMAL);
    await checkContinue('AFTER_GEMINI_2');
    addUsageFrom(finalCall.detail);
    const gemini2Trace = recordGeminiTrace(
      'gemini_2_clarification', 'GEMINI_2', EXPRESS_BASIC_GEMINI_2_COLLECTION_SYSTEM,
      collectionSchema, finalInput, finalCall, { validationPending: true }, Date.now() - finalStarted,
    );
    let final: ReturnType<typeof validateCollectionFinalResponse>;
    try {
      final = validateCollectionFinalResponse(finalCall.value, requestedAddressFields);
      gemini2Trace.reason = 'GEMINI_2_COMPLETED';
      gemini2Trace.detail = traceDetail({ ...(gemini2Trace.detail || {}), parsedOutput: final }, privateValues) as Record<string, unknown>;
    } catch (error) {
      gemini2Trace.status = 'error';
      gemini2Trace.reason = 'GEMINI_2_ADDRESS_VALIDATION_FAILED';
      gemini2Trace.detail = traceDetail({ ...(gemini2Trace.detail || {}), validationError: error instanceof Error ? error.message : String(error) }, privateValues) as Record<string, unknown>;
      throw error;
    }
    const detailRequirement = 'Bổ sung phường/xã hoặc địa danh cụ thể hơn.';
    for (const field of requestedAddressFields) {
      const state = session.draft.addressResolution?.[field];
      const address = session.draft[field].trim();
      const detailSufficient = final.addressValidation[field]!;
      if (!state || state.rawAddress.trim() !== address) continue;
      const detailValidation = {
        status: detailSufficient ? 'VALID' as const : 'NEEDS_CLARIFICATION' as const,
        requirement: detailSufficient ? '' : detailRequirement,
        address,
      };
      if (JSON.stringify(state.detailValidation) !== JSON.stringify(detailValidation)) {
        state.detailValidation = detailValidation;
        session.draftVersion += 1;
      }
    }
    const postGeminiValidation = validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues);
    if (analysis.replyAction !== 'CONTINUE') return finishReplyAction(analysis.replyAction, analysis.reply, postGeminiValidation);
    if (postGeminiValidation.status === 'VALID' && postGeminiValidation.rejected.length === 0
      && currentFlow.summaryDeliveredVersion !== session.draftVersion) {
      const summary = formatShippingSummary(session.draft);
      currentFlow.stage = 'SUMMARY_PENDING';
      session.lastValidation = postGeminiValidation;
      steps.push({ node: 'shipping_collection_completeness', status: 'ok', reason: 'SHIPPING_COLLECTION_COMPLETE_AFTER_ADDRESS_VALIDATION', detail: { requiredFields: ['pickup', 'destination', 'items', 'deliveryTime'], missingFields: [] } });
      steps.push({ node: 'express_summary_prepared', status: 'ok', reason: 'SUMMARY_AWAITING_OUTBOUND_ACK', detail: { draftVersion: session.draftVersion } });
      steps.push({ node: 'rule_base_reply', status: 'ok', reason: 'FIXED_SHIPPING_SUMMARY', detail: { replySource: 'RULE_BASE', includesQuote: false } });
      return finish(summary, postGeminiValidation, 'RULE_BASE', 'rule', 'PROVIDE_INFO', { type: 'SUMMARY', draftVersion: session.draftVersion }, 'SUMMARY_PENDING');
    }
    const reply = final.reply || EXPRESS_REPLIES.informationRejected;
    steps.push({ node: 'rule_base_reply', status: final.reply ? 'info' : 'ok', reason: final.reply ? 'GEMINI_2_CLARIFICATION' : 'FIXED_CLARIFICATION_FALLBACK', detail: { replySource: final.reply ? 'GEMINI' : 'RULE_BASE' } });
    session.lastValidation = postGeminiValidation;
    return finish(reply, postGeminiValidation, final.reply ? 'GEMINI' : 'RULE_BASE', final.reply ? 'gemini' : 'rule', 'PROVIDE_INFO', undefined, 'COLLECTION_CLARIFICATION');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('EXPRESS_BASIC_SUPERSEDED')) {
      steps.push({ node: 'express_basic_generation', status: 'skip', reason: 'HUMAN_HANDOVER_SUPERSEDED' });
      return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', suppressed: true, draft: session.draft, draftVersion: session.draftVersion, route: 'A', stage: currentFlow.stage, aiTrace: makeTrace(startedAt, '', steps, 'rule', 'RULE_BASE', 'HUMAN_HANDOVER_SUPERSEDED', metrics(tokenTotals)) };
    }
    const errorCode = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
    steps.push({ node: 'gemini_failure', status: 'error', reason: errorCode, detail: safeDetail({ requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, errorCode, error: error instanceof Error ? error.message : String(error) }) });
    const validation = validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues);
    return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', geminiFailureCode: errorCode, draft: session.draft, draftVersion: session.draftVersion, validation, spamAssessment, route: 'A', stage: currentFlow.stage, aiTrace: makeTrace(startedAt, '', steps, 'error', 'RULE_BASE', errorCode, metrics(tokenTotals)) };
  }
}

async function processExpressBasicRouteB(session: ExpressBasicSession, message: string, call: ModelCall, options: ExpressBasicProcessOptions): Promise<ExpressBasicResponse | undefined> {
  const startedAt = Date.now();
  const flow = ensureFlow(session);
  const steps: AITraceStep[] = [{ node: 'express_route', status: 'info', reason: 'ROUTE_SELECTED', detail: { route: 'B', stage: flow.stage, draftVersion: session.draftVersion } }];
  const totals: TokenTotals = { thoughtsTokenCount: 0, promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const quote = getValidCurrentQuote(session);
  if (!quote || quote.draftVersion !== session.draftVersion || session.quoteDelivery[String(quote.quoteVersion)] !== 'SENT' || flow.confirmedShippingVersion !== session.draftVersion) return undefined;
  const assertCurrent = async () => {
    if (options.shouldContinue && !await options.shouldContinue()) throw new Error('EXPRESS_BASIC_SUPERSEDED');
  };

  const exactAcceptance = flow.stage === 'WAITING_PRICE_ACCEPTANCE' ? parseExactPriceAcceptance(message) : null;
  let analysis: ExpressContactAnalysis;
  if (exactAcceptance) {
    analysis = { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, priceAcceptance: exactAcceptance, shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: 'EXACT_FLOW_ACCEPTANCE_COMMAND' } };
    steps.push({ node: 'price_acceptance', status: 'info', reason: `EXACT_${exactAcceptance}`, detail: { source: 'BACKEND_RULE', quoteVersion: quote.quoteVersion, draftVersion: session.draftVersion } });
  } else {
    const history = recentHistory(session.history, message).slice(-7);
    const input = { message, history, currentDraft: session.draft, currentQuote: quote, quoteHistory: session.quoteHistory.slice(-5), stage: flow.stage, currentContacts: { senderName: session.draft.senderName, senderPhone: session.draft.senderPhone, receiverName: session.draft.receiverName, receiverPhone: session.draft.receiverPhone } };
    const before = Date.now();
    await assertCurrent();
    const result = await call(EXPRESS_BASIC_GEMINI_3_SYSTEM, input, EXPRESS_BASIC_GEMINI_3_SCHEMA, ThinkingLevel.MINIMAL);
    await assertCurrent();
    addUsage(totals, result.detail);
    try { analysis = validateContactAnalysis(result.value); }
    catch (error) { throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
    steps.push({ node: 'gemini_3_contact_extraction', status: 'ok', reason: 'GEMINI_3_COMPLETED', elapsedMs: Date.now() - before, detail: traceDetail({ component: 'GEMINI_3', input, systemPrompt: EXPRESS_BASIC_GEMINI_3_SYSTEM, jsonSchema: EXPRESS_BASIC_GEMINI_3_SCHEMA, rawOutput: result.detail?.rawOutput ?? JSON.stringify(result.value), parsedOutput: analysis, tokenUsage: result.detail?.metadata || null }, extractedContactValues(analysis)) as Record<string, unknown> });
    steps.push({ node: 'price_acceptance', status: 'info', reason: analysis.priceAcceptance, detail: { quoteVersion: quote.quoteVersion, draftVersion: session.draftVersion, stage: flow.stage } });
  }

  if (analysis.shippingUpdateRequested) {
    quote.expiresAt = Date.now();
    flow.stage = 'COLLECTING_SHIPPING';
    flow.confirmationVersion = null;
    flow.confirmedShippingVersion = null;
    flow.acceptedQuoteVersion = null;
    // Keep the existing summary marker so an edit request alone does not restart quote workflow.
    flow.summaryDeliveredVersion = session.draftVersion;
    steps.push({ node: 'route_transition', status: 'ok', reason: 'SHIPPING_UPDATE_REQUESTED', detail: { from: 'B', to: 'A', invalidatedQuoteVersion: quote.quoteVersion, draftVersion: session.draftVersion } });
    const result = await processExpressBasicCollection(session, message, call, options);
    result.aiTrace?.steps.unshift(...steps);
    return result;
  }

  if (analysis.priceAcceptance === 'ACCEPTED' && flow.stage === 'WAITING_PRICE_ACCEPTANCE') {
    flow.acceptedQuoteVersion = quote.quoteVersion;
    flow.stage = 'COLLECTING_CONTACTS';
    steps.push({ node: 'price_acceptance', status: 'ok', reason: 'CURRENT_QUOTE_ACCEPTED', detail: { quoteVersion: quote.quoteVersion, draftVersion: session.draftVersion } });
  } else if (analysis.priceAcceptance === 'REJECTED') {
    flow.acceptedQuoteVersion = null;
    flow.stage = 'WAITING_PRICE_ACCEPTANCE';
    steps.push({ node: 'price_acceptance', status: 'info', reason: 'CURRENT_QUOTE_REJECTED', detail: { quoteVersion: quote.quoteVersion } });
  }

  const allowContacts = canCollectContacts(session);
  const contactUpdate = allowContacts ? applyContacts(session.draft, contactFieldsOnly(analysis)) : { accepted: {}, rejected: [] as Array<{ field: string; value: string; code: string; reason: string }> };
  const missing = allowContacts ? currentMissingContactFields(session.draft) : [];
  steps.push({ node: 'contact_validation', status: contactUpdate.rejected.length ? 'info' : allowContacts ? 'ok' : 'skip', reason: allowContacts ? 'CONTACT_FIELDS_VALIDATED' : 'PRICE_NOT_ACCEPTED', detail: traceDetail({ allowContactCollection: allowContacts, quoteVersion: quote.quoteVersion, accepted: contactUpdate.accepted, rejected: contactUpdate.rejected, missing }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });

  const paymentGuideStatus = session.paymentGuideDelivery?.status;
  const paymentGuideEligible = allowContacts
    && missing.length === 0
    && (!paymentGuideStatus || paymentGuideStatus === 'FAILED');
  const acceptedPriceVnd = quote.services[0]?.customerQuoteVnd;
  const configuredBank = paymentGuideEligible ? getConfiguredPaymentBank() : null;
  if (paymentGuideEligible && typeof acceptedPriceVnd === 'number' && Number.isFinite(acceptedPriceVnd) && acceptedPriceVnd > 0 && configuredBank) {
    const syncPortalLead = options.portalLeadSync ?? syncExpressBasicPortalLead;
    const portalLeadResult = await syncPortalLead({
      session,
      message,
      acceptedPriceVnd,
      quoteCode: (quote as { quoteCode?: string | null }).quoteCode ?? null,
      nowMs: options.receivedAt,
    }).catch((error: unknown): PortalLeadSyncResult => {
      console.error(`[ZALO_PORTAL_LEAD_HOOK_ERROR] sessionId=${session.sessionId} error=${error instanceof Error ? error.message : String(error)}`);
      return {
        outcome: 'FAILED',
        key: `session:${session.sessionId}:v${session.draftVersion}`,
        matchedRawCodes: [],
        olderDuplicateCodes: [],
        receiverWarningCodes: [],
        errorReason: error instanceof Error ? error.message : String(error),
      };
    });
    steps.push({
      node: 'portal_lead_sync',
      status: portalLeadResult.outcome === 'UNCERTAIN' || portalLeadResult.outcome === 'FAILED' ? 'error' : portalLeadResult.outcome === 'CREATED' ? 'ok' : 'info',
      reason: portalLeadResult.outcome,
      detail: safeDetail({
        key: portalLeadResult.key,
        portalLeadCode: portalLeadResult.portalLeadCode ?? null,
        matchKind: portalLeadResult.matchKind ?? null,
        matchedRawCodes: portalLeadResult.matchedRawCodes,
        olderDuplicateCodes: portalLeadResult.olderDuplicateCodes,
        receiverWarningCodes: portalLeadResult.receiverWarningCodes,
      }),
    });
    const reply = formatContactAndPaymentConfirmation(session.draft, acceptedPriceVnd, configuredBank);
    session.history.push({ role: 'user', content: message }, { role: 'model', content: reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    steps.push({ node: 'rule_base_reply', status: 'ok', reason: 'CONTACT_AND_PAYMENT_GUIDE_RULE_BASE', detail: { quoteVersion: quote.quoteVersion, draftVersion: session.draftVersion, gemini4Skipped: true } });
    steps.push({ node: 'express_route', status: 'ok', reason: 'ROUTE_B_COMPLETED', detail: { route: 'B', stage: flow.stage } });
    const validation = getCurrentValidation(session);
    const trace = makeTrace(startedAt, reply, steps, 'rule', 'RULE_BASE', 'CONTACT_AND_PAYMENT_GUIDE_RULE_BASE', metrics(totals));
    const finalStep = trace.steps.at(-1);
    if (finalStep?.detail) {
      finalStep.detail = traceDetail(finalStep.detail, Object.values(contactUpdate.accepted).concat([
        session.draft.senderName || '',
        session.draft.senderPhone || '',
        session.draft.receiverName || '',
        session.draft.receiverPhone || '',
      ])) as Record<string, unknown>;
    }
    return {
      architecture: 'EXPRESS_BASIC',
      intent: null,
      reply,
      formPath: null,
      formSent: session.formSent,
      closed: session.status === 'CLOSED',
      draft: session.draft,
      draftVersion: session.draftVersion,
      route: 'B',
      stage: flow.stage,
      deliveryTransition: { type: 'PAYMENT_GUIDE', draftVersion: session.draftVersion, quoteVersion: quote.quoteVersion },
      quoteVersion: quote.quoteVersion,
      quote: toPublicQuote(quote),
      validation,
      spamAssessment: analysis.spamAssessment,
      aiTrace: trace,
    };
  }
  const input = { message, history: recentHistory(session.history, message).slice(-7), businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedContacts: contactUpdate.accepted, rejectedContacts: contactUpdate.rejected, missingContactFields: missing, currentQuote: quote, quoteHistory: session.quoteHistory.slice(-5), allowContactCollection: allowContacts };
  const before = Date.now();
  await assertCurrent();
  const result = await call(EXPRESS_BASIC_GEMINI_4_SYSTEM, input, EXPRESS_BASIC_GEMINI_4_SCHEMA, ThinkingLevel.MINIMAL);
  await assertCurrent();
  addUsage(totals, result.detail);
  let parsed: { reply: string };
  try { parsed = validateFinalResponse(result.value); }
  catch (error) { throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
  steps.push({ node: 'gemini_4_contact_reply', status: 'ok', reason: 'GEMINI_4_COMPLETED', elapsedMs: Date.now() - before, detail: traceDetail({ component: 'GEMINI_4', input, systemPrompt: EXPRESS_BASIC_GEMINI_4_SYSTEM, jsonSchema: EXPRESS_BASIC_GEMINI_4_SCHEMA, rawOutput: result.detail?.rawOutput ?? JSON.stringify(result.value), parsedOutput: parsed, tokenUsage: result.detail?.metadata || null }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });
  if (analysis.stopRequested) { session.status = 'CLOSED'; invalidateFormToken(session, { register: !options.deferTokenRegistry }); steps.push({ node: 'express_session_closed', status: 'info', reason: 'CUSTOMER_REQUESTED_STOP' }); }
  session.history.push({ role: 'user', content: message }, { role: 'model', content: parsed.reply });
  if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
  session.updatedAt = Date.now();
  steps.push({ node: 'express_route', status: 'ok', reason: 'ROUTE_B_COMPLETED', detail: { route: 'B', stage: flow.stage } });
  const validation = getCurrentValidation(session);
  return { architecture: 'EXPRESS_BASIC', intent: null, reply: parsed.reply || EXPRESS_REPLIES.fallback, formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', draft: session.draft, draftVersion: session.draftVersion, route: 'B', stage: flow.stage, quoteVersion: quote.quoteVersion, quote: toPublicQuote(quote), validation, spamAssessment: analysis.spamAssessment, aiTrace: makeTrace(startedAt, parsed.reply, steps, 'gemini', 'GEMINI', 'ROUTE_B_CONTACT_AND_ACCEPTANCE', metrics(totals)) };
}

export async function processExpressBasic(session: ExpressBasicSession, message: string, call: ModelCall = callGemini, options: ExpressBasicProcessOptions = {}): Promise<ExpressBasicResponse> {
  if (getCurrentRoute(session) === 'B') {
    try {
      const routeB = await processExpressBasicRouteB(session, message, call, options);
      if (routeB) return routeB;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('EXPRESS_BASIC_SUPERSEDED')) {
        const steps: AITraceStep[] = [{ node: 'express_basic_generation', status: 'skip', reason: 'HUMAN_HANDOVER_SUPERSEDED' }];
        return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', suppressed: true, draft: session.draft, draftVersion: session.draftVersion, route: getCurrentRoute(session), stage: ensureFlow(session).stage, aiTrace: makeTrace(Date.now(), '', steps, 'rule', 'RULE_BASE', 'HUMAN_HANDOVER_SUPERSEDED') };
      }
      const code = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
      const trace: AITraceStep[] = [{ node: 'route_b_generation', status: 'error', reason: code, detail: safeDetail({ error: error instanceof Error ? error.message : String(error) }) }];
      return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', geminiFailureCode: code, draft: session.draft, draftVersion: session.draftVersion, route: getCurrentRoute(session), stage: ensureFlow(session).stage, aiTrace: makeTrace(Date.now(), '', trace, 'error', 'RULE_BASE', code) };
    }
  }
  return processExpressBasicCollection(session, message, call, options);
}

async function processExpressBasicLegacy(session: ExpressBasicSession, message: string, call: ModelCall = callGemini, options: ExpressBasicProcessOptions = {}): Promise<ExpressBasicResponse> {
  const receivedAt = options.receivedAt ?? Date.now();
  const startedAt = Date.now();
  const steps: AITraceStep[] = [];
  const tokenTotals: TokenTotals = { thoughtsTokenCount: 0, promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  let geminiFailureCode: string | undefined;
  let geminiFailureStage = 'INITIALIZATION';
  let activeComponent = 'GEMINI_1';
  let startedNewOrder = false;
  let deliveryTransition: ExpressBasicResponse['deliveryTransition'];
  let spamAssessment: ExpressBasicResponse['spamAssessment'] = { isSpam: false, reason: 'BACKEND_DETERMINISTIC_FLOW_OR_NOT_ASSESSED' };
  steps.push({ node: 'express_basic', status: 'info', reason: session.owner.channel === 'ZALO' ? 'ZALO_SHARED_EXPRESS_BASIC' : 'WEB_TEST_EXPRESS_BASIC', detail: safeDetail({ sessionId: session.sessionId, owner: session.owner, status: session.status }) });

  const stillCurrent = async (stage: string): Promise<void> => {
    if (options.shouldContinue && !await options.shouldContinue()) {
      steps.push({ node: 'express_basic_generation', status: 'skip', reason: 'HUMAN_HANDOVER_SUPERSEDED', detail: { stage } });
      throw new Error('EXPRESS_BASIC_SUPERSEDED');
    }
  };
  const guardedCall: ModelCall = async (system, input, schema, callOptions) => {
    const component = activeComponent;
    await stillCurrent(`BEFORE_${component}`);
    geminiFailureStage = component;
    try {
      const result = await call(system, input, schema, callOptions);
      await stillCurrent(`AFTER_${component}`);
      addUsage(tokenTotals, result.detail);
      return result;
    } catch (error) {
      if (!(error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED')) geminiFailureCode = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
      throw error;
    }
  };
  const modelOptions = (component: string) => { activeComponent = component; return ThinkingLevel.MINIMAL; };
  const traceCall = (node: string, component: string, prompt: string, schema: unknown, input: unknown, result: { value: unknown; detail: Record<string, unknown> }, parsed: unknown, elapsedMs: number, privateValues: string[] = []) => {
    steps.push({ node, status: 'ok', reason: `${component}_COMPLETED`, elapsedMs, detail: traceDetail({ component, input, systemPrompt: prompt, jsonSchema: schema, rawOutput: result.detail?.rawOutput ?? JSON.stringify(result.value), parsedOutput: parsed, requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, tokenUsage: result.detail?.metadata || null, elapsedMs }, privateValues) as Record<string, unknown> });
  };
  const appendHistoryAndResponse = (reply: string, source: AITrace['source'], replySource: NonNullable<AITrace['replySource']>, validation?: ExpressBasicResponse['validation'], quote?: QuoteRecord | null, reason?: string): ExpressBasicResponse => {
    session.history.push({ role: 'user', content: message }, { role: 'model', content: reply });
    if (session.history.length > 40) session.history.splice(0, session.history.length - 40);
    session.updatedAt = Date.now();
    const result = response(session, reply, startedAt, steps, source, replySource, validation, reason, metrics(tokenTotals), quote, spamAssessment, startedNewOrder);
    if (deliveryTransition) result.deliveryTransition = deliveryTransition;
    return result;
  };
  const callFinalReply = async (component: 'GEMINI_2' | 'GEMINI_4', prompt: string, schema: unknown, input: unknown): Promise<string> => {
    const node = component === 'GEMINI_2' ? 'gemini_2_shipping_reply' : 'gemini_4_contact_reply';
    const started = Date.now();
    const result = await guardedCall(prompt, input, schema, modelOptions(component));
    let parsed: { reply: string };
    try { parsed = validateFinalResponse(result.value); }
    catch (error) { geminiFailureCode = 'GEMINI_INVALID_RESPONSE'; geminiFailureStage = component; throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
    traceCall(node, component, prompt, schema, input, result, parsed, Date.now() - started, [session.draft.senderName || '', session.draft.receiverName || '']);
    return parsed.reply;
  };
  const quoteAfterConfirmation = async (): Promise<ExpressBasicResponse> => {
    const flow = ensureFlow(session);
    const validation = getCurrentValidation(session);
    if (validation.status !== 'VALID' || validation.rejected.length) {
      resetShippingFlow(session);
      steps.push({ node: 'shipping_confirmation_result', status: 'skip', reason: 'CURRENT_SHIPPING_INVALID' });
      return appendHistoryAndResponse(EXPRESS_REPLIES.informationRejected, 'rule', 'RULE_BASE', validation);
    }
    const wasConfirmed = flow.confirmedShippingVersion === session.draftVersion;
    flow.confirmedShippingVersion = session.draftVersion;
    flow.stage = 'WAITING_QUOTE';
    const quoteResult = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: session.quoteHistory.at(-1)?.draftVersion !== session.draftVersion });
    steps.push(...quoteResult.traceSteps);
    const quote = quoteResult.quote;
    steps.push({ node: 'pricing', status: quote?.status === 'SUCCESS' ? 'ok' : quote?.status === 'ERROR' ? 'error' : 'info', reason: quote ? 'QUOTE_AFTER_CONFIRMED_SHIPPING' : 'QUOTE_NOT_CREATED', detail: { quoteVersion: quote?.quoteVersion ?? null, quoteStatus: quote?.status ?? null, draftVersion: session.draftVersion } });
    if (!wasConfirmed) {
      const notification = await sendExpressBasicOpsNotification(session, quote, options.opsMessageSender);
      steps.push({ node: 'ops_notification', status: notification.status, reason: 'SHIPPING_CONFIRMED', detail: safeDetail({ mode: notification.mode, recipientCount: notification.recipientCount, sentCount: notification.sentCount, failedCount: notification.failedCount, duplicateSuppressed: notification.duplicateSuppressed }) });
    }
    if (quote?.status === 'SUCCESS') {
      const reply = [quote.reply, '', 'Anh/chị có đồng ý với mức giá trên không ạ?', '1. Đồng ý', '2. Không đồng ý'].join('\n');
      deliveryTransition = { type: 'QUOTE', draftVersion: session.draftVersion, quoteVersion: quote.quoteVersion };
      steps.push({ node: 'quote_delivery', status: 'info', reason: 'QUOTE_AWAITING_OUTBOUND_ACK', detail: { quoteVersion: quote.quoteVersion, draftVersion: session.draftVersion } });
      return appendHistoryAndResponse(reply, 'rule', 'RULE_BASE', validation, quote, 'QUOTE_GENERATED_AFTER_SHIPPING_CONFIRMATION');
    }
    flow.stage = 'WAITING_QUOTE';
    return appendHistoryAndResponse(quote?.reply || EXPRESS_REPLIES.fallback, quote?.status === 'ERROR' ? 'error' : 'rule', 'RULE_BASE', validation, quote, 'QUOTE_NOT_AVAILABLE');
  };

  try {
    await stillCurrent('BEFORE_CONVERSATION');
    session.quoteHistory ||= [];
    session.pendingUpdateIssues ||= [];
    const oldDraft = session.draft as Partial<ExpressBasicDraft>;
    session.draft = { ...createEmptyDraft(), ...session.draft,
      senderName: oldDraft.senderName ?? null, senderPhone: oldDraft.senderPhone ?? null,
      receiverName: oldDraft.receiverName ?? null, receiverPhone: oldDraft.receiverPhone ?? null };
    const flow = ensureFlow(session);
    const history = recentHistory(session.history, message).slice(-7);
    const provinceHistory = history;
    let shippingEditNeedsClarification = false;
    steps.push({ node: 'express_route', status: 'info', reason: 'ROUTE_SELECTED', detail: { route: getCurrentRoute(session), stage: flow.stage, draftVersion: session.draftVersion } });

    // Route B: post-quote acceptance and contact collection.
    let routeBHandled = false;
    if (getCurrentRoute(session) === 'B') {
      const validQuote = getValidCurrentQuote(session);
      if (!validQuote) {
        steps.push({ node: 'route_transition', status: 'info', reason: 'QUOTE_EXPIRED_OR_STALE', detail: { from: 'B', to: 'A' } });
        resetShippingFlow(session);
      } else {
        const exactAcceptance = flow.stage === 'WAITING_PRICE_ACCEPTANCE' ? parseExactPriceAcceptance(message) : null;
        let contactAnalysis: ExpressContactAnalysis;
        if (exactAcceptance) {
          contactAnalysis = { fields: { senderName: null, senderPhone: null, receiverName: null, receiverPhone: null }, priceAcceptance: exactAcceptance, shippingUpdateRequested: false, requestQuote: false, stopRequested: false, spamAssessment: { isSpam: false, reason: 'EXACT_FLOW_ACCEPTANCE_COMMAND' } };
          steps.push({ node: 'price_acceptance', status: 'ok', reason: `EXACT_${exactAcceptance}`, detail: { source: 'BACKEND_RULE', quoteVersion: validQuote.quoteVersion } });
        } else {
          const input = { message, history, currentDraft: session.draft, currentQuote: validQuote, quoteHistory: session.quoteHistory.slice(-5), stage: flow.stage, currentContacts: { senderName: session.draft.senderName, senderPhone: session.draft.senderPhone, receiverName: session.draft.receiverName, receiverPhone: session.draft.receiverPhone } };
          const started = Date.now();
          const result = await guardedCall(EXPRESS_BASIC_GEMINI_3_SYSTEM, input, EXPRESS_BASIC_GEMINI_3_SCHEMA, modelOptions('GEMINI_3'));
          try { contactAnalysis = validateContactAnalysis(result.value); }
          catch (error) { geminiFailureCode = 'GEMINI_INVALID_RESPONSE'; geminiFailureStage = 'GEMINI_3'; throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
          spamAssessment = contactAnalysis.spamAssessment;
          traceCall('gemini_3_contact_extraction', 'GEMINI_3', EXPRESS_BASIC_GEMINI_3_SYSTEM, EXPRESS_BASIC_GEMINI_3_SCHEMA, input, result, contactAnalysis, Date.now() - started, [session.draft.senderName || '', session.draft.receiverName || '', contactAnalysis.fields.senderName || '', contactAnalysis.fields.receiverName || '']);
          steps.push({ node: 'price_acceptance', status: 'info', reason: contactAnalysis.priceAcceptance, detail: { quoteVersion: validQuote.quoteVersion, stage: flow.stage } });
        }
        if (contactAnalysis.shippingUpdateRequested) {
          resetShippingFlow(session);
          routeBHandled = false;
          steps.push({ node: 'route_transition', status: 'ok', reason: 'SHIPPING_UPDATE_REQUESTED', detail: { from: 'B', to: 'A', trigger: 'GEMINI_3' } });
        } else {
          if (contactAnalysis.priceAcceptance === 'ACCEPTED' && flow.stage === 'WAITING_PRICE_ACCEPTANCE') {
            flow.acceptedQuoteVersion = validQuote.quoteVersion;
            flow.stage = 'COLLECTING_CONTACTS';
            steps.push({ node: 'price_acceptance', status: 'ok', reason: 'CURRENT_QUOTE_ACCEPTED', detail: { quoteVersion: validQuote.quoteVersion } });
          } else if (contactAnalysis.priceAcceptance === 'REJECTED') {
            flow.acceptedQuoteVersion = null;
            flow.stage = 'WAITING_PRICE_ACCEPTANCE';
            steps.push({ node: 'price_acceptance', status: 'info', reason: 'CURRENT_QUOTE_REJECTED', detail: { quoteVersion: validQuote.quoteVersion } });
          }
          const allowContacts = canCollectContacts(session);
          const contactUpdate = allowContacts ? applyContacts(session.draft, contactFieldsOnly(contactAnalysis)) : { accepted: {}, rejected: [] as Array<{ field: string; value: string; code: string; reason: string }> };
          steps.push({ node: 'contact_validation', status: contactUpdate.rejected.length ? 'info' : allowContacts ? 'ok' : 'skip', reason: allowContacts ? 'CONTACT_FIELDS_VALIDATED' : 'PRICE_NOT_ACCEPTED', detail: traceDetail({ allowContactCollection: allowContacts, accepted: contactUpdate.accepted, rejected: contactUpdate.rejected, missing: currentMissingContactFields(session.draft) }, Object.values(contactUpdate.accepted)) as Record<string, unknown> });
          const finalInput = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedContacts: contactUpdate.accepted, rejectedContacts: contactUpdate.rejected, missingContactFields: allowContacts ? currentMissingContactFields(session.draft) : [], currentQuote: validQuote, quoteHistory: session.quoteHistory.slice(-5), allowContactCollection: allowContacts };
          const reply = await callFinalReply('GEMINI_4', EXPRESS_BASIC_GEMINI_4_SYSTEM, EXPRESS_BASIC_GEMINI_4_SCHEMA, finalInput);
          if (contactAnalysis.stopRequested) { session.status = 'CLOSED'; invalidateFormToken(session, { register: !options.deferTokenRegistry }); steps.push({ node: 'express_session_closed', status: 'info', reason: 'CUSTOMER_REQUESTED_STOP' }); }
          routeBHandled = true;
          steps.push({ node: 'express_route', status: 'ok', reason: 'ROUTE_B_COMPLETED', detail: { route: 'B', stage: flow.stage } });
          return appendHistoryAndResponse(reply || EXPRESS_REPLIES.fallback, 'gemini', 'GEMINI', getCurrentValidation(session), validQuote, 'ROUTE_B_CONTACT_AND_ACCEPTANCE');
        }
      }
    }

    // Exact confirmation is handled without an extraction or reply-model call.
    const confirmation = flow.stage === 'WAITING_SHIPPING_CONFIRMATION' && flow.confirmationVersion === session.draftVersion
      ? parseExactShippingConfirmation(message) : null;
    if (confirmation === 'CONFIRMED') {
      spamAssessment = { isSpam: false, reason: 'EXACT_FLOW_CONFIRMATION_COMMAND' };
      steps.push({ node: 'shipping_confirmation_rule', status: 'ok', reason: 'EXACT_CUSTOMER_CONFIRMATION', detail: { draftVersion: session.draftVersion, source: 'BACKEND_RULE' } });
      steps.push({ node: 'shipping_confirmation_result', status: 'ok', reason: 'CONFIRMED', detail: { draftVersion: session.draftVersion } });
      return await quoteAfterConfirmation();
    }
    if (confirmation === 'EDIT_REQUESTED') {
      resetShippingFlow(session);
      shippingEditNeedsClarification = true;
      steps.push({ node: 'shipping_confirmation_rule', status: 'info', reason: 'EXACT_EDIT_REQUEST', detail: { draftVersion: session.draftVersion } });
    } else if (flow.stage === 'WAITING_SHIPPING_CONFIRMATION' && flow.confirmationVersion === session.draftVersion) {
      const input = { message, history, currentDraft: session.draft, currentValidation: getCurrentValidation(session), confirmationVersion: flow.confirmationVersion, draftVersion: session.draftVersion };
      const started = Date.now();
      const result = await guardedCall(EXPRESS_BASIC_GEMINI_2_5_SYSTEM, input, EXPRESS_BASIC_GEMINI_2_5_SCHEMA, modelOptions('GEMINI_2_5'));
      const decision = validateShippingConfirmation(result.value);
      traceCall('gemini_2_5_confirmation', 'GEMINI_2_5', EXPRESS_BASIC_GEMINI_2_5_SYSTEM, EXPRESS_BASIC_GEMINI_2_5_SCHEMA, input, result, decision, Date.now() - started);
      steps.push({ node: 'shipping_confirmation_result', status: 'info', reason: decision.decision, detail: { confirmationVersion: flow.confirmationVersion, draftVersion: session.draftVersion } });
      if (decision.decision === 'CONFIRMED' && flow.confirmationVersion === session.draftVersion) {
        spamAssessment = { isSpam: false, reason: 'GEMINI_CONFIRMATION_DECISION' };
        return await quoteAfterConfirmation();
      }
      if (decision.decision === 'EDIT_REQUESTED') {
        resetShippingFlow(session);
        shippingEditNeedsClarification = true;
        steps.push({ node: 'route_transition', status: 'ok', reason: 'SHIPPING_EDIT_REQUESTED', detail: { from: 'A', to: 'A', trigger: 'GEMINI_2_5' } });
      }
    }

    session.lastIntent = undefined;
    const firstInput = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, currentValidation: getCurrentValidation(session) };
    steps.push({ node: 'draft_read', status: 'info', reason: 'CURRENT_SHIPPING_DRAFT_SENT_TO_GEMINI_1', detail: traceDetail({ draftVersion: session.draftVersion, currentDraft: session.draft, currentValidation: firstInput.currentValidation }) as Record<string, unknown> });
    const firstStarted = Date.now();
    const firstCall = await guardedCall(EXPRESS_BASIC_GEMINI_1_SYSTEM, firstInput, EXPRESS_BASIC_GEMINI_1_SCHEMA, modelOptions('GEMINI_1'));
    let shippingAnalysis: ExpressShippingAnalysis;
    try { shippingAnalysis = validateShippingAnalysis(firstCall.value); }
    catch (error) { geminiFailureCode = 'GEMINI_INVALID_RESPONSE'; geminiFailureStage = 'GEMINI_1'; throw new ChainError('GEMINI_INVALID_RESPONSE', errorDetail(error)); }
    const analysis = toShippingAnalysis(shippingAnalysis);
    spamAssessment = shippingAnalysis.spamAssessment;
    traceCall('gemini_1_shipping_extraction', 'GEMINI_1', EXPRESS_BASIC_GEMINI_1_SYSTEM, EXPRESS_BASIC_GEMINI_1_SCHEMA, firstInput, firstCall, shippingAnalysis, Date.now() - firstStarted, extractedContactValues(firstCall.value));
    steps.push({ node: 'shipping_validation', status: shippingAnalysis.ignoredFields?.length ? 'info' : 'ok', reason: shippingAnalysis.ignoredFields?.length ? 'PARTIAL_SHIPPING_FIELDS_IGNORED' : 'SHIPPING_SCHEMA_VALID', detail: safeDetail({ ignoredFields: shippingAnalysis.ignoredFields || [], unresolvedFields: shippingAnalysis.unresolvedFields }) });

    const extractedDeliveryTime = analysis.fields.deliveryTime;
    let trustedDeliveryTime = false;
    let deliveryTimeIssue: FormValidationIssue | null = null;
    if (extractedDeliveryTime !== null) {
      const currentDeliveryTimeIssue = getCurrentValidation(session).rejected.some((issue) => issue.field === 'deliveryTime');
      const sameAlreadyValidValue = extractedDeliveryTime === session.draft.deliveryTime && session.validatedDeliveryTime === extractedDeliveryTime && !currentDeliveryTimeIssue;
      if (!sameAlreadyValidValue) {
        const timeInput = { currentDateTime: formatVietnamCurrentDateTime(receivedAt), timezone: GEMINI_TIME_VALIDATOR_TIMEZONE, deliveryTime: extractedDeliveryTime } as const;
        await stillCurrent('BEFORE_TIME_VALIDATION'); geminiFailureStage = 'TIME_VALIDATION';
        try {
          const timeCall: ModelCall = async (system, input, schema) => {
            await stillCurrent('BEFORE_TIME_VALIDATION'); geminiFailureStage = 'TIME_VALIDATION';
            const result = await call(system, input, schema, modelOptions('TIME_VALIDATION'));
            addUsage(tokenTotals, result.detail); await stillCurrent('AFTER_TIME_VALIDATION'); return result;
          };
          const timeResult = await validateDeliveryTime(timeInput, timeCall);
          await stillCurrent('AFTER_TIME_VALIDATION'); steps.push({ ...timeResult.trace, detail: traceDetail(timeResult.trace.detail) as Record<string, unknown> });
          if (timeResult.output.valid) trustedDeliveryTime = true;
          else deliveryTimeIssue = { field: 'deliveryTime', code: 'DELIVERY_TIME_NEED_CLARIFICATION', message: timeResult.output.reply || 'Thời gian giao nhận chưa rõ; vui lòng hỏi lại khách hàng.' };
        } catch (error) {
          if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') throw error;
          const failure = error instanceof ChainError ? error : new ChainError('GEMINI_ERROR', errorDetail(error));
          geminiFailureCode = failure.code; geminiFailureStage = 'TIME_VALIDATION'; throw failure;
        }
      } else trustedDeliveryTime = session.validatedDeliveryTime === extractedDeliveryTime;
    }

    if (session.status === 'CLOSED' && !analysis.stopRequested && hasCustomerFields(analysis)) {
      session.formSent = false; session.formToken = null; session.draftVersion = 0; session.status = 'ACTIVE'; session.draft = createEmptyDraft(); session.history = []; session.quoteHistory = []; session.pendingUpdateIssues = []; session.validatedDeliveryTime = undefined; session.quoteDelivery = {}; session.opsNotification = undefined; session.lastValidation = undefined; session.flow = { stage: 'COLLECTING_SHIPPING', confirmationVersion: null, confirmedShippingVersion: null, acceptedQuoteVersion: null }; startedNewOrder = true;
      steps.push({ node: 'express_session_new_order', status: 'info', reason: 'CUSTOMER_PROVIDED_NEW_REQUEST_AFTER_STOP' });
    }
    const beforeDraft = structuredClone(session.draft);
    const beforeValidation = getCurrentValidation(session);
    const draftPatch: Record<string, unknown> = {};
    for (const field of ['pickup', 'destination', 'notes'] as const) if (analysis.fields[field] !== null) draftPatch[field] = analysis.fields[field];
    if (extractedDeliveryTime !== null && !deliveryTimeIssue) draftPatch.deliveryTime = extractedDeliveryTime;
    if (analysis.fields.items !== null) draftPatch.items = analysis.fields.items;
    const addressUpdates: Partial<Record<'pickup' | 'destination', import('../../modules/forms/express/types').ExpressAddressResolutionState>> = {};
    const provinceModelCall: ModelCall = async (system, input, schema, callOptions) => {
      await stillCurrent('BEFORE_PROVINCE_EXTRACTION');
      activeComponent = 'PROVINCE_EXTRACTION';
      geminiFailureStage = 'PROVINCE_EXTRACTION';
      try {
        const result = await call(system, input, schema, callOptions);
        addUsage(tokenTotals, result.detail);
        await stillCurrent('AFTER_PROVINCE_EXTRACTION');
        return result;
      } catch (error) {
        if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') throw error;
        geminiFailureCode = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
        throw error;
      }
    };
    for (const field of ADDRESS_FIELDS) {
      let rawAddress = analysis.fields[field];
      if ((typeof rawAddress !== 'string' || !rawAddress.trim()) && session.draft[field].trim()) {
        const savedText = session.draft[field].trim();
        const saved = session.draft.addressResolution?.[field];
        const textValue = !extractGoogleMapsUrl(savedText) && !/^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(savedText);
        if (textValue && (!saved || saved.rawAddress.trim() !== savedText || !saved.detailValidation || saved.detailValidation.address !== savedText || saved.detailValidation.status === 'ERROR')) rawAddress = savedText;
      }
      if (typeof rawAddress !== 'string' || !rawAddress.trim()) continue;
      const resolution = await resolveExpressBasicAddress(session.draft, field, rawAddress, 'CHAT', provinceModelCall, () => stillCurrent(`ADDRESS_${field.toUpperCase()}`).then(() => true), provinceHistory);
      await stillCurrent(`AFTER_ADDRESS_${field.toUpperCase()}`); steps.push(...resolution.traceSteps); addressUpdates[field] = resolution.state;
      if (resolution.valueToSave) draftPatch[field] = resolution.valueToSave; else delete draftPatch[field];
    }
    const draftUpdate = updateDraft(session, draftPatch, 'CHAT', addressUpdates, { trustedDeliveryTime });
    clearResolvedPendingUpdateIssues(session, draftUpdate.acceptedFields);
    const ignoredRequired = ignoredRequestedPriceUpdates(shippingAnalysis.ignoredFields || [], firstCall.value, draftUpdate.acceptedFields);
    const unresolvedFields = normalizeUnresolved(analysis, draftUpdate.rejectedFields, session.draft);
    rememberPendingUpdateIssues(session, [...draftUpdate.rejectedFields, ...(deliveryTimeIssue ? [deliveryTimeIssue] : []), ...ignoredRequired, ...unresolvedFields], session.draft);
    const rejectedFields = [
      ...draftUpdate.rejectedFields.map((issue) => ({ field: issue.field, value: null, code: issue.code, reason: issue.message })),
      ...(deliveryTimeIssue ? [{ field: deliveryTimeIssue.field, value: extractedDeliveryTime, code: deliveryTimeIssue.code, reason: deliveryTimeIssue.message }] : []),
      ...unresolvedFields, ...ignoredRequired,
    ];
    const acceptedFields = collectAcceptedFields(beforeDraft as ExpressBasicDraft, session.draft, analysis.fields, draftUpdate.acceptedFields, draftUpdate.changedFields, {});
    const fieldsChanged = Object.keys(acceptedFields).length > 0;
    steps.push({ node: 'shipping_validation', status: rejectedFields.length || shippingAnalysis.ignoredFields?.length ? 'info' : 'ok', reason: rejectedFields.length ? 'PARTIAL_VALIDATION_REQUIRES_CLARIFICATION' : 'PARTIAL_VALIDATION_ACCEPTED_VALID_FIELDS', detail: traceDetail({ acceptedFields, rejectedFields, ignoredFields: shippingAnalysis.ignoredFields || [], missingRequiredFields: getCurrentValidation(session).rejected.map((issue) => issue.field) }) as Record<string, unknown> });
    if (draftUpdate.changedFields.length || Object.keys(addressUpdates).length) steps.push({ node: 'draft_update', status: 'ok', reason: draftUpdate.changedFields.length ? 'ACCEPTED_SHIPPING_FIELDS_UPDATED' : 'ADDRESS_RESOLUTION_STATE_UPDATED', detail: traceDetail({ acceptedFields: draftUpdate.acceptedFields, changedFields: draftUpdate.changedFields, rejectedFields: draftUpdate.rejectedFields, versionBefore: draftUpdate.versionBefore, versionAfter: draftUpdate.versionAfter }) as Record<string, unknown> });
    if (draftUpdate.changedFields.length || Object.keys(addressUpdates).length) resetShippingFlow(session);
    const validation = getCurrentValidation(session);
    const shippingComplete = validation.status === 'VALID' && validation.rejected.length === 0;
    steps.push({ node: 'order_completeness', status: shippingComplete ? 'ok' : 'info', reason: shippingComplete ? 'SHIPPING_INFORMATION_COMPLETE' : 'SHIPPING_INFORMATION_INCOMPLETE', detail: safeDetail({ shippingComplete, missingFields: validation.rejected.map((issue) => issue.field), status: validation.status }) });
    if (analysis.stopRequested && session.status !== 'CLOSED') { session.status = 'CLOSED'; invalidateFormToken(session, { register: !options.deferTokenRegistry }); steps.push({ node: 'express_session_closed', status: 'info', reason: 'CUSTOMER_REQUESTED_STOP' }); }

    let reply = '';
    let replySource: NonNullable<AITrace['replySource']> = 'GEMINI';
    let source: AITrace['source'] = 'gemini';
    let quote: QuoteRecord | null = null;
    if (analysis.stopRequested) {
      const input = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedFields, rejectedFields, missingFields: validation.rejected.map((issue) => issue.field), shippingComplete, currentQuote: null, quoteHistory: session.quoteHistory.slice(-5) };
      reply = await callFinalReply('GEMINI_2', EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_SCHEMA, input);
    } else if (shippingComplete && flow.confirmedShippingVersion === session.draftVersion && analysis.requestQuote) {
      const quoteResult = maybeGenerateQuote(session, { source: 'CHAT', forceRefresh: session.quoteHistory.at(-1)?.draftVersion !== session.draftVersion });
      steps.push(...quoteResult.traceSteps); quote = quoteResult.quote;
      if (quote?.status === 'SUCCESS') { reply = [quote.reply, '', 'Anh/chị có đồng ý với mức giá trên không ạ?', '1. Đồng ý', '2. Không đồng ý'].join('\n'); deliveryTransition = { type: 'QUOTE', draftVersion: session.draftVersion, quoteVersion: quote.quoteVersion }; }
      else reply = quote?.reply || EXPRESS_REPLIES.fallback;
      replySource = 'RULE_BASE'; source = quote?.status === 'ERROR' ? 'error' : 'rule';
      steps.push({ node: 'pricing', status: quote?.status === 'SUCCESS' ? 'ok' : 'info', reason: 'EXPLICIT_REQUOTE_AFTER_CONFIRMATION', detail: { quoteVersion: quote?.quoteVersion ?? null, quoteStatus: quote?.status ?? null } });
    } else if (shippingComplete && shippingEditNeedsClarification && !draftUpdate.changedFields.length && !Object.keys(addressUpdates).length) {
      const quoteContext = buildGeminiQuoteContext(session);
      const input = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedFields, rejectedFields, missingFields: [], shippingComplete: true, currentQuote: quoteContext.currentQuote, quoteHistory: quoteContext.quoteHistory, requestQuote: false, stopRequested: false, clarificationNeeded: 'CUSTOMER_REQUESTED_SHIPPING_EDIT_WITHOUT_DETAILS' };
      steps.push({ node: 'gemini_2_shipping_reply', status: 'info', reason: 'SHIPPING_EDIT_NEEDS_DETAILS', detail: { route: 'A', draftVersion: session.draftVersion } });
      reply = await callFinalReply('GEMINI_2', EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_SCHEMA, input);
    } else if (shippingComplete && flow.stage === 'WAITING_SHIPPING_CONFIRMATION' && flow.confirmationVersion === session.draftVersion && !draftUpdate.changedFields.length && !Object.keys(addressUpdates).length) {
      const quoteContext = buildGeminiQuoteContext(session);
      const input = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedFields, rejectedFields, missingFields: [], shippingComplete: true, currentQuote: quoteContext.currentQuote, quoteHistory: quoteContext.quoteHistory, requestQuote: false, stopRequested: false, clarificationNeeded: 'SHIPPING_CONFIRMATION_UNCLEAR' };
      steps.push({ node: 'gemini_2_shipping_reply', status: 'info', reason: 'SHIPPING_CONFIRMATION_NEEDS_CLARIFICATION', detail: { route: 'A', draftVersion: session.draftVersion } });
      reply = await callFinalReply('GEMINI_2', EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_SCHEMA, input);
    } else if (shippingComplete) {
      reply = formatShippingConfirmation(session.draft);
      deliveryTransition = { type: 'SHIPPING_CONFIRMATION', draftVersion: session.draftVersion };
      replySource = 'RULE_BASE'; source = 'rule';
      steps.push({ node: 'shipping_confirmation_required', status: 'ok', reason: 'SHIPPING_COMPLETE_WAITING_CONFIRMATION', detail: { route: 'A', draftVersion: session.draftVersion } });
    } else {
      const quoteContext = buildGeminiQuoteContext(session);
      const input = { message, history, businessKnowledge: getExpressBasicBusinessKnowledge(), currentDraft: session.draft, acceptedFields, rejectedFields, missingFields: validation.rejected.map((issue) => issue.field), shippingComplete, currentQuote: quoteContext.currentQuote, quoteHistory: quoteContext.quoteHistory, requestQuote: analysis.requestQuote, stopRequested: false };
      steps.push({ node: 'gemini_2_shipping_reply', status: 'info', reason: 'SHIPPING_INCOMPLETE_OR_REQUIRES_CLARIFICATION', detail: { route: 'A', missingFields: validation.rejected.map((issue) => issue.field) } });
      reply = await callFinalReply('GEMINI_2', EXPRESS_BASIC_GEMINI_2_SYSTEM, EXPRESS_BASIC_GEMINI_2_SCHEMA, input);
    }
    if (!reply) reply = analysis.stopRequested ? EXPRESS_REPLIES.closing : EXPRESS_REPLIES.fallback;
    session.lastValidation = validation;
    steps.push({ node: 'route_transition', status: 'info', reason: deliveryTransition?.type === 'SHIPPING_CONFIRMATION' ? 'WAITING_FOR_SHIPPING_CONFIRMATION_DELIVERY_ACK' : deliveryTransition?.type === 'QUOTE' ? 'WAITING_FOR_QUOTE_DELIVERY_ACK' : 'ROUTE_A_REMAINS_ACTIVE', detail: { route: getCurrentRoute(session), stage: flow.stage, deliveryTransition: deliveryTransition?.type ?? null } });
    steps.push({ node: 'rule_base_reply', status: replySource === 'RULE_BASE' ? 'ok' : 'info', reason: replySource === 'RULE_BASE' ? 'BACKEND_FIXED_REPLY' : 'GEMINI_2_REPLY', detail: safeDetail({ architecture: 'EXPRESS_BASIC', replySource, reply: redactFormToken(reply) }) });
    await stillCurrent('BEFORE_SESSION_RESULT');
    return appendHistoryAndResponse(reply, source, replySource, validation, quote, undefined);
  } catch (error) {
    if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') {
      return { architecture: 'EXPRESS_BASIC', intent: null, reply: '', formPath: null, formSent: session.formSent, closed: session.status === 'CLOSED', suppressed: true, draft: session.draft, draftVersion: session.draftVersion, aiTrace: makeTrace(startedAt, '', steps, 'rule', 'RULE_BASE', 'HUMAN_HANDOVER_SUPERSEDED', metrics(tokenTotals)), route: getCurrentRoute(session), stage: ensureFlow(session).stage };
    }
    const errorCode = geminiFailureCode || (error instanceof ChainError ? error.code : error instanceof Error && error.message.startsWith('EXPRESS_BASIC_') ? error.message : 'GEMINI_ERROR');
    const structuredError = error instanceof ChainError ? { code: error.code, detail: error.detail } : errorDetail(error);
    steps.push({ node: geminiFailureStage, status: 'error', reason: errorCode, detail: safeDetail({ component: geminiFailureStage, requestConfig: { model: chatbotAI.gemini.model, thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: chatbotAI.gemini.timeoutMs }, errorCode, error: structuredError }) });
    if (geminiFailureCode || error instanceof ChainError) {
      steps.push({ node: 'gemini_failure', status: 'error', reason: errorCode, detail: { component: geminiFailureStage } });
      session.updatedAt = Date.now();
      return { ...response(session, '', startedAt, steps, 'error', 'RULE_BASE', undefined, errorCode, metrics(tokenTotals)), geminiFailureCode: errorCode };
    }
    session.history.push({ role: 'user', content: message }, { role: 'model', content: EXPRESS_REPLIES.fallback });
    session.updatedAt = Date.now();
    return response(session, EXPRESS_REPLIES.fallback, startedAt, steps, 'error', 'RULE_FALLBACK', undefined, errorCode, metrics(tokenTotals));
  }
}
