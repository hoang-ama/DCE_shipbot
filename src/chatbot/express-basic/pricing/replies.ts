import { formatVnd } from '../../../modules/pricing/engine';
import { weightKg } from '../../validation/field-check';
import { isAllowedGoogleMapsUrl } from '../../../shared/data/googleMapsLinks';
import type { ExpressFormInput } from '../../../modules/forms/express/types';
import type { QuoteRecord, QuoteReplyKind } from './types';

function serviceLines(quote: Pick<QuoteRecord, 'services'>): string {
  return quote.services
    .map((service) => `• ${service.serviceName}: ${formatVnd(service.customerQuoteVnd)}${service.estimatedTransitTime ? ` (dự kiến ${service.estimatedTransitTime})` : ''}`)
    .join('\n');
}

function changedKind(current: Pick<QuoteRecord, 'services'>, previous?: QuoteRecord): QuoteReplyKind {
  if (!previous || previous.status !== 'SUCCESS') return 'FIRST_QUOTE';
  const priorByKey = new Map(previous.services.map((service) => [`${service.routeCode}:${service.serviceCode}`, service]));
  if (current.services.length !== previous.services.length || current.services.some((service) => !priorByKey.has(`${service.routeCode}:${service.serviceCode}`))) return 'SERVICES_CHANGED';
  const differences = current.services.map((service) => service.customerQuoteVnd - (priorByKey.get(`${service.routeCode}:${service.serviceCode}`)?.customerQuoteVnd || 0));
  if (differences.every((difference) => difference === 0)) return 'PRICE_UNCHANGED';
  const totalDifference = differences.reduce((sum, difference) => sum + difference, 0);
  return totalDifference >= 0 ? 'PRICE_INCREASED' : 'PRICE_DECREASED';
}

function formatWeight(value: number | null, unit: string): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return `${value} ${unit}`;
}

function formatDimensions(dimensions: ExpressFormInput['items'][number]['dimensions']): string | null {
  if (!dimensions) return null;
  const values = [dimensions.length, dimensions.width, dimensions.height];
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) return null;
  return `${values.join(' × ')} cm`;
}

function formatAddress(draft: ExpressFormInput, field: 'pickup' | 'destination'): string {
  const address = draft[field]?.trim() || '';
  if (!address || !isAllowedGoogleMapsUrl(address)) return address;

  const resolution = draft.addressResolution?.[field];
  const city = resolution?.rawAddress.trim() === address && resolution.status === 'RESOLVED'
    ? resolution.city?.trim()
    : '';
  return city ? `${address} (${city})` : address;
}

function validPackageQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Formats only the validated snapshot stored with this exact quote version. */
export function formatShippingSummary(draft: ExpressFormInput): string {
  const lines: string[] = ['Dạ, em đã ghi nhận thông tin vận chuyển của anh/chị:'];
  const pickup = formatAddress(draft, 'pickup');
  const destination = formatAddress(draft, 'destination');
  if (pickup) lines.push(`📍 Điểm lấy hàng: ${pickup}.`);
  if (destination) lines.push(`📍 Điểm giao hàng: ${destination}.`);

  const items = Array.isArray(draft.items) ? draft.items : [];
  const itemLines = items.map((item) => {
    const name = item.name?.trim();
    const weight = formatWeight(item.weight, item.weightUnit);
    const dimensions = formatDimensions(item.dimensions);
    if (!name && !weight && !dimensions) return null;
    const quantity = validPackageQuantity(item.quantity) ? item.quantity : item.quantity === undefined ? 1 : null;
    const details = [weight ? `${weight}/kiện` : null, dimensions ? `${dimensions}/kiện` : null].filter(Boolean);
    const quantityLabel = quantity === null ? 'chưa rõ số kiện' : `${quantity} kiện`;
    return `• ${name || 'Hàng hóa'}: ${quantityLabel}${details.length ? ` × ${details.join(', ')}` : ''}.`;
  }).filter((line): line is string => Boolean(line));
  if (itemLines.length) {
    lines.push(`📦 Hàng hóa:\n${itemLines.join('\n')}`);
    const quantityOf = (item: ExpressFormInput['items'][number]) => item.quantity === undefined ? 1 : item.quantity;
    const allHaveQuantity = items.length > 0 && items.every((item) => validPackageQuantity(quantityOf(item)));
    if (allHaveQuantity) lines.push(`• Tổng số kiện: ${items.reduce((sum, item) => sum + quantityOf(item)!, 0)}.`);
    const allHaveWeight = allHaveQuantity && items.every((item) => typeof item.weight === 'number' && Number.isFinite(item.weight) && item.weight > 0);
    if (allHaveWeight) {
      const totalKg = items.reduce((total, item) => total + (weightKg(`${item.weight} ${item.weightUnit}`) || 0) * quantityOf(item)!, 0);
      if (totalKg > 0) lines.push(`• Tổng khối lượng: ${Number(totalKg.toFixed(3))} kg.`);
    }
  }

  const deliveryTime = draft.deliveryTime?.trim();
  if (deliveryTime) lines.push(`🕒 Thời gian giao nhận: ${deliveryTime}.`);
  const notes = draft.notes?.trim();
  if (notes) lines.push(`📝 Ghi chú: ${notes}.`);
  return lines.join('\n\n');
}

export function buildQuoteReply(quote: Pick<QuoteRecord, 'status' | 'services' | 'draftSnapshot'>, previousSuccessful?: QuoteRecord): { kind: QuoteReplyKind; reply: string } {
  if (quote.status === 'ERROR') return { kind: 'PRICING_ERROR', reply: 'Dạ, hiện em chưa thể tính giá do hệ thống báo giá đang gặp lỗi. Anh/chị vui lòng thử lại sau hoặc liên hệ nhân viên hỗ trợ ạ.' };
  if (quote.status === 'UNAVAILABLE' || !quote.services.length) return { kind: 'PRICE_UNAVAILABLE', reply: 'Dạ, hiện chưa có dữ liệu giá phù hợp cho tuyến hoặc thông tin hàng hóa này. Nhân viên sẽ cần kiểm tra thêm trước khi xác nhận chi phí ạ.' };
  const kind = changedKind(quote, previousSuccessful);
  const summary = formatShippingSummary(quote.draftSnapshot);
  const options = serviceLines(quote);
  if (kind === 'FIRST_QUOTE') return { kind, reply: `${summary}\n\n💰 Chi phí vận chuyển dự kiến:\n${options}\n\nAnh/chị có thể kiểm tra và điều chỉnh thông tin nếu cần ạ.` };
  if (kind === 'PRICE_UNCHANGED') return { kind, reply: `${summary}\n\nDạ, em đã cập nhật thông tin. Giá dự kiến vẫn giữ nguyên:\n${options}\n\nAnh/chị có thể kiểm tra và điều chỉnh thông tin nếu cần ạ.` };
  if (kind === 'SERVICES_CHANGED') return { kind, reply: `${summary}\n\nDạ, sau khi cập nhật thông tin, các phương án giá hiện có là:\n${options}\n\nAnh/chị có thể kiểm tra và điều chỉnh thông tin nếu cần ạ.` };
  const phrase = kind === 'PRICE_INCREASED' ? 'tăng' : 'giảm';
  return { kind, reply: `${summary}\n\nDạ, em đã cập nhật thông tin. Giá dự kiến mới đã ${phrase}:\n${options}\n\nAnh/chị có thể kiểm tra và điều chỉnh thông tin nếu cần ạ.` };
}
