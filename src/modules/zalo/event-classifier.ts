export type ZaloEventSource = 'CUSTOMER' | 'OA_ADMIN' | 'OA_API_OR_UNKNOWN' | 'STATUS_EVENT' | 'UNKNOWN';

export function normalizeZaloId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return '';
}

export function classifyZaloEvent(payload: any): ZaloEventSource {
  const eventName = typeof payload?.event_name === 'string' ? payload.event_name.trim().toLowerCase() : '';
  if (eventName === 'user_received_message' || eventName === 'user_seen_message') return 'STATUS_EVENT';
  if (/^user_send_(?:text|image|file|sticker|video|gif|audio|voice)$/.test(eventName)) return 'CUSTOMER';
  if (eventName.startsWith('oa_send_')) {
    const adminId = normalizeZaloId(payload?.sender?.admin_id);
    return adminId && adminId !== '0' ? 'OA_ADMIN' : 'OA_API_OR_UNKNOWN';
  }
  return 'UNKNOWN';
}
