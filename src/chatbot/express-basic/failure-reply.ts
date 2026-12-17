import {
  normalizeFormWeight,
  validDimensions,
  validQuantity,
} from '../../modules/forms/express/validator';
import {
  isCompletenessBlockingIssue,
  validateExpressDraft,
} from './draft';
import type { ExpressBasicSession } from './types';

type ShippingField = 'pickup' | 'destination' | 'items' | 'deliveryTime';

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

const belongsTo = (field: ShippingField, issueField: string): boolean =>
  issueField === field || (field === 'items' && issueField.startsWith('items['));

/** Build a deterministic Gemini-failure fallback from the latest accepted draft. */
export function buildGeminiFailureReply(session: ExpressBasicSession): string {
  // Validation migrates legacy quantity fields, so validate an isolated copy.
  const draft = structuredClone(session.draft);
  const invalid = validateExpressDraft(draft, { validatedDeliveryTime: session.validatedDeliveryTime }).rejected;
  const pending = (session.pendingUpdateIssues || []).filter((issue) =>
    isCompletenessBlockingIssue(issue, draft),
  );

  let needsAttention = false;
  let needsReview = false;

  const render = (field: ShippingField, value: string): string => {
    if (!value) {
      needsAttention = true;
      return 'Cần bổ sung';
    }
    const hasInvalid = invalid.some((issue) => belongsTo(field, issue.field));
    const hasPending = pending.some((issue) => belongsTo(field, issue.field));
    if (hasInvalid || hasPending) {
      needsAttention = true;
      needsReview = true;
      return `${value}\n    - ${hasInvalid ? 'Cần kiểm tra lại' : 'Cần xác nhận lại'}`;
    }
    return value;
  };

  const items = draft.items.map((item) => {
    const details: string[] = [];
    const requirements: string[] = [];
    const name = text(item.name) || 'hàng hóa';
    if (validQuantity(item.quantity)) details.push(`${item.quantity} kiện ${name}`);
    else {
      details.push(name);
      requirements.push('Cần bổ sung số kiện');
    }

    const hasWeight = normalizeFormWeight(item.weight, item.weightUnit) !== null;
    if (hasWeight) details.push(`${item.weight} ${item.weightUnit}/kiện`);

    if (item.dimensions && validDimensions(item.dimensions)) {
      details.push(`${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm/kiện`);
    } else if (!hasWeight) requirements.push('Cần bổ sung cân nặng hoặc kích thước');
    return [details.join(', '), ...requirements.map((requirement) => `    - ${requirement}`)].filter(Boolean).join('\n');
  }).join('\n');

  const renderAddress = (field: 'pickup' | 'destination'): string => {
    const value = text(draft[field]);
    const rendered = render(field, value);
    const mapsAddress = draft.addressResolution?.[field]?.rawAddress.trim() === value
      ? draft.addressResolution[field]?.normalizedAddress || value
      : value;
    const urlMatch = /https?:\/\/[^\s]+/iu.exec(mapsAddress);
    const placeMatch = /\(([^()]*)\)\s*$/u.exec(mapsAddress);
    if (!urlMatch || !placeMatch) return rendered;
    const suffix = rendered.slice(value.length);
    return `${urlMatch[0]}${suffix}\n   (${placeMatch[1]})`;
  };

  const lines = [
    `1. Địa chỉ lấy hàng: ${renderAddress('pickup')}`,
    '',
    `2. Địa chỉ giao hàng: ${renderAddress('destination')}`,
    '',
    `3. Hàng hóa: ${render('items', items)}`,
    '',
    `4. Thời gian giao nhận: ${render('deliveryTime', text(draft.deliveryTime))}`,
  ];

  return [
    'Dạ, em đã ghi nhận các thông tin vận chuyển của anh/chị như sau:',
    '',
    ...lines,
    '',
    ...(needsAttention ? [
      needsReview
        ? 'Anh/chị vui lòng bổ sung hoặc xác nhận những thông tin được đánh dấu ở trên.'
        : 'Anh/chị vui lòng bổ sung những thông tin còn thiếu.',
    ] : []),
    'Nhân viên Đi Chung sẽ tiếp nhận và hỗ trợ anh/chị tiếp tục đơn hàng ạ.',
  ].join('\n');
}
