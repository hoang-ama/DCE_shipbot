import { formatVnd } from '../../modules/pricing/engine';
import { databaseState } from '../../database/connection';
import { listOpsAccounts } from '../../modules/supplier/ops-registration';
import { sendOpsShippingNotice } from '../../modules/zalo/messaging/notifications/chatbot';
import type { ExpressBasicSession } from './types';
import type { QuoteRecord } from './pricing/types';

export type OpsNotificationMode = 'PRODUCTION' | 'TEST' | 'WEB_TEST';
export type OpsMessageSender = (userId: string, text: string) => Promise<{ success: boolean }>;

export interface OpsNotificationOutcome {
  mode: OpsNotificationMode;
  orderId: string;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  duplicateSuppressed: boolean;
  status: 'ok' | 'error' | 'skip';
  reason: string;
}

function formatWeight(item: ExpressBasicSession['draft']['items'][number]): string {
  if (typeof item.weight !== 'number' || !item.weightUnit) return '';
  return `${item.weight} ${item.weightUnit}`;
}

function formatDimensions(item: ExpressBasicSession['draft']['items'][number]): string {
  const dimensions = item.dimensions;
  if (!dimensions || ![dimensions.length, dimensions.width, dimensions.height].every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return '';
  return `${dimensions.length} × ${dimensions.width} × ${dimensions.height} cm`;
}

function formatItems(session: ExpressBasicSession): string {
  return session.draft.items.map((item) => {
    const quantity = typeof item.quantity === 'number' && item.quantity > 1 ? `${item.quantity} × ` : '';
    const details = [formatWeight(item), formatDimensions(item)].filter(Boolean).join(', ');
    return `• ${quantity}${item.name}${details ? ` — ${details}` : ''}`;
  }).join('\n');
}

function formatQuote(quote: QuoteRecord | null): string {
  if (!quote || quote.status !== 'SUCCESS' || !quote.services.length) return 'Chưa có báo giá';
  return quote.services.map((service) =>
    `• ${service.serviceName}: ${formatVnd(service.customerQuoteVnd)}${service.estimatedTransitTime ? ` (${service.estimatedTransitTime})` : ''}`
  ).join('\n');
}

export function buildOpsNotificationMessage(
  session: ExpressBasicSession,
  quote: QuoteRecord | null,
  mode: Exclude<OpsNotificationMode, 'WEB_TEST'>,
): string {
  const lines = [
    ...(mode === 'TEST' ? ['⚠️ ĐÂY CHỈ LÀ TEST – KHÔNG XỬ LÝ ĐƠN HÀNG', ''] : []),
    '🔔 YÊU CẦU VẬN CHUYỂN MỚI – ĐI CHUNG EXPRESS',
    '',
    `📍 Địa chỉ lấy hàng: ${session.draft.pickup}`,
    `📍 Địa chỉ giao hàng: ${session.draft.destination}`,
    '📦 Hàng hóa:',
    formatItems(session),
    `🕒 Thời gian giao nhận: ${session.draft.deliveryTime}`,
    `💰 Báo giá: ${formatQuote(quote)}`,
    ...(session.draft.senderName ? [`👤 Khách hàng: ${session.draft.senderName}`] : []),
    ...(session.draft.notes?.trim() ? [`📝 Ghi chú: ${session.draft.notes.trim()}`] : []),
    '',
    'Vui lòng kiểm tra và tiếp nhận yêu cầu.',
  ];
  return lines.join('\n');
}

/**
 * Sends a shipping notification to all registered Ops accounts.
 * The session marker is set before the first await to suppress duplicate batches.
 */
export async function sendExpressBasicOpsNotification(
  session: ExpressBasicSession,
  quote: QuoteRecord | null,
  sender: OpsMessageSender = (userId, text) => sendOpsShippingNotice(userId, text),
): Promise<OpsNotificationOutcome> {
  const mode: OpsNotificationMode = session.owner.channel === 'WEB_TEST'
    ? 'WEB_TEST'
    : session.owner.mode === 'TEST' ? 'TEST' : 'PRODUCTION';
  const orderId = session.sessionId;
  const base = {
    mode,
    orderId,
    recipientCount: 0,
    sentCount: 0,
    failedCount: 0,
    duplicateSuppressed: false,
  };

  if (mode === 'WEB_TEST') {
    return { ...base, status: 'skip', reason: 'WEB_TEST_LOCAL_NO_REAL_OPS_SEND' };
  }

  if (session.opsNotification) {
    return {
      ...base,
      duplicateSuppressed: true,
      status: 'skip',
      reason: `OPS_NOTIFICATION_${session.opsNotification.status}_ALREADY_RECORDED`,
    };
  }

  // Claim before database lookup or sender calls so concurrent replays cannot
  // start a second notification batch for this session.
  session.opsNotification = { status: 'SENDING', updatedAt: Date.now() };

  let recipientIds: string[];
  try {
    const accounts = await listOpsAccounts(databaseState);
    recipientIds = accounts.map((account) => account.userId);
  } catch {
    session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'OPS_ACCOUNT_LOOKUP_FAILED' };
    return { ...base, status: 'error', reason: 'OPS_ACCOUNT_LOOKUP_FAILED' };
  }

  const recipientCount = recipientIds.length;
  if (recipientCount === 0) {
    session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'OPS_ZALO_ACCOUNT_NOT_LINKED' };
    return { ...base, status: 'error', reason: 'OPS_ZALO_ACCOUNT_NOT_LINKED' };
  }

  let message: string;
  try {
    message = buildOpsNotificationMessage(session, quote, mode);
  } catch {
    session.opsNotification = { status: 'FAILED', updatedAt: Date.now(), reason: 'OPS_MESSAGE_BUILD_FAILED' };
    return { ...base, recipientCount, status: 'error', reason: 'OPS_MESSAGE_BUILD_FAILED' };
  }

  let sentCount = 0;
  let failedCount = 0;
  for (const userId of recipientIds) {
    try {
      const result = await sender(userId, message);
      if (result.success) sentCount++;
      else failedCount++;
    } catch {
      failedCount++;
    }
  }

  const success = failedCount === 0;
  const reason = success
    ? 'SHIPPING_INFORMATION_COMPLETE'
    : sentCount > 0 ? 'OPS_PARTIAL_SEND_FAILED' : 'ZALO_SEND_FAILED';

  session.opsNotification = {
    status: success ? 'SENT' : 'FAILED',
    updatedAt: Date.now(),
    ...(success ? {} : { reason }),
  };

  return {
    ...base,
    recipientCount,
    sentCount,
    failedCount,
    status: success ? 'ok' : 'error',
    reason,
  };
}
