import {
  detectDeliveryTime,
  isGenericCargoWord,
} from '../../../chatbot/extraction/express';
import { relativeDate } from '../../../chatbot/validation/field-check';
import {
  extractGoogleMapsMetadata,
  parseGoogleMapsLocation,
  resolveProvinceFromAddress,
} from '../../../shared/data/vnAdministrative';
import type {
  ExpressAddressResolutionState,
  ExpressFormDimensions,
  FormValidationIssue,
  FormValidationResult,
  WeightUnit,
} from './types';

const WEIGHT_UNITS = new Set<WeightUnit>(['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn']);
const WEIGHT_FACTORS: Record<WeightUnit, number> = {
  kg: 1,
  g: 0.001,
  'lạng': 0.1,
  'yến': 10,
  'tạ': 100,
  'tấn': 1_000,
};
const MAX_ITEMS = 20;
const MAX_TEXT_LENGTH = 2_000;

type RecordValue = Record<string, unknown>;
export interface ExpressFormValidationOptions {
  /** Keep historical Form requirements unless the Express Basic caller opts in. */
  cargoPolicy?: 'LEGACY' | 'EXPRESS_BASIC';
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function addIssue(
  issues: FormValidationIssue[],
  field: string,
  code: string,
  message: string,
): void {
  if (!issues.some((issue) => issue.field === field && issue.code === code)) {
    issues.push({ field, code, message });
  }
}

function boundedString(value: unknown, maxLength = MAX_TEXT_LENGTH): value is string {
  return typeof value === 'string' && value.length <= maxLength;
}

export function normalizeFormWeight(value: unknown, unit: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    typeof unit !== 'string' ||
    !WEIGHT_UNITS.has(unit as WeightUnit)
  ) {
    return null;
  }

  const kilograms = value * WEIGHT_FACTORS[unit as WeightUnit];
  if (!Number.isFinite(kilograms) || kilograms <= 0) return null;
  const rounded = Math.round(kilograms * 1_000_000) / 1_000_000;
  // Preserve tiny positive weights instead of rounding them down to zero.
  return rounded > 0 ? rounded : kilograms;
}

export function validQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function validDimensions(input: unknown): input is ExpressFormDimensions {
  if (!isRecord(input)) return false;
  return ['length', 'width', 'height'].every((key) => {
    const value = input[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  });
}

const MAPS_HOSTS = new Set([
  'maps.app.goo.gl',
  'goo.gl',
  'maps.google.com',
  'google.com',
  'www.google.com',
]);

function isAllowedMapsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (!MAPS_HOSTS.has(host)) return false;
    return host === 'maps.app.goo.gl' || host === 'goo.gl'
      ? url.pathname.length > 1
      : url.pathname.toLowerCase().startsWith('/maps');
  } catch {
    return false;
  }
}

function looksLikeUrl(text: string): boolean {
  return /(?:https?:\/\/|www\.)/iu.test(text.trim());
}

interface AddressCheck {
  accepted?: RecordValue;
  issue?: FormValidationIssue;
}

function validateAddress(
  rawValue: unknown,
  field: 'pickup' | 'destination',
  resolution?: ExpressAddressResolutionState,
): AddressCheck {
  const label = field === 'pickup' ? 'địa chỉ lấy hàng' : 'địa chỉ giao hàng';
  if (!boundedString(rawValue)) {
    return {
      issue: {
        field,
        code: typeof rawValue === 'string' ? 'VALUE_TOO_LONG' : 'INVALID_TYPE',
        message: `Vui lòng nhập ${label} bằng văn bản hoặc link Google Maps hợp lệ.`,
      },
    };
  }
  const raw = rawValue;
  const cleaned = raw.trim();
  if (!cleaned) {
    return { issue: { field, code: 'REQUIRED', message: `Vui lòng nhập ${label} cụ thể.` } };
  }

  let city = resolution?.status === 'RESOLVED' && typeof resolution.city === 'string'
    ? resolution.city
    : resolveProvinceFromAddress(cleaned).city;
  let source = city ? 'customer_provided_city' : 'unresolved';
  if (looksLikeUrl(cleaned)) {
    if (!isAllowedMapsUrl(cleaned)) {
      return {
        issue: {
          field,
          code: 'ADDRESS_URL_NOT_ALLOWED',
          message: 'Chỉ chấp nhận link HTTPS Google Maps. Hãy dán link Maps hoặc nhập địa chỉ bằng chữ.',
        },
      };
    }

    const parsed = parseGoogleMapsLocation(cleaned);
    const metadata = extractGoogleMapsMetadata(cleaned);
    city = resolveProvinceFromAddress(parsed?.address || metadata.placeName || '').city
      || ((metadata.coordinateSource === 'PLACE' || metadata.coordinateSource === 'QUERY')
        ? resolveProvinceFromAddress(metadata.areaHint || '').city
        : null)
      || city;
    source = city ? 'google_maps_local_data' : 'google_maps_unresolved';
  }

  const issue = city ? undefined : {
    field,
    code: 'PROVINCE_REQUIRED',
    message: `Em đã ghi nhận địa chỉ. Anh/chị vui lòng bổ sung tỉnh/thành phố của ${field === 'pickup' ? 'điểm lấy hàng' : 'điểm giao hàng'} để em tính giá ạ.`,
  };
  return {
    accepted: {
      raw,
      address: raw.trim(),
      city,
      source,
      apiVerified: false,
    },
    ...(issue ? { issue } : {}),
  };
}

function validateItem(
  itemValue: unknown,
  index: number,
  accepted: RecordValue,
  issues: FormValidationIssue[],
  cargoPolicy: ExpressFormValidationOptions['cargoPolicy'] = 'LEGACY',
): void {
  const prefix = `items[${index}]`;
  if (!isRecord(itemValue)) {
    addIssue(issues, prefix, 'INVALID_ITEM', 'Thông tin mặt hàng không đúng cấu trúc.');
    return;
  }

  const nameValue = itemValue.name;
  const name = typeof nameValue === 'string' ? nameValue.trim() : '';
  const expressBasic = cargoPolicy === 'EXPRESS_BASIC';
  const nameValid = expressBasic
    ? typeof nameValue === 'string' && name.length > 0 && name.length <= 200
    : name.length > 0 && name.length <= 200 && !isGenericCargoWord(name);
  if (!expressBasic && typeof nameValue !== 'string') {
    addIssue(issues, `${prefix}.name`, 'INVALID_TYPE', 'Tên hàng hóa phải là văn bản.');
  } else if (!expressBasic && !nameValid) {
    addIssue(
      issues,
      `${prefix}.name`,
      name.length > 200 ? 'VALUE_TOO_LONG' : 'CARGO_NAME_REQUIRED',
      'Vui lòng nhập tên hàng cụ thể (ví dụ: hồ sơ, quần áo hoặc 2 thùng sách).',
    );
  } else {
    accepted[`${prefix}.name`] = name;
  }

  const quantity = itemValue.quantity;
  if (!validQuantity(quantity)) {
    addIssue(issues, `${prefix}.quantity`, quantity === null || quantity === undefined ? 'QUANTITY_REQUIRED' : 'INVALID_QUANTITY', 'Số lượng kiện phải là số nguyên lớn hơn 0.');
  } else {
    accepted[`${prefix}.quantity`] = quantity;
  }

  const weightValue = itemValue.weight;
  const weightUnit = itemValue.weightUnit;
  const unitValid = typeof weightUnit === 'string' && WEIGHT_UNITS.has(weightUnit as WeightUnit);
  const weightWasProvided = weightValue !== null;
  const normalizedWeight = typeof weightValue === 'number' && unitValid
    ? normalizeFormWeight(weightValue, weightUnit)
    : null;

  const dimensionsValue = itemValue.dimensions;
  let dimensions: ExpressFormDimensions | null = null;
  if (dimensionsValue !== null && dimensionsValue !== undefined) {
    if (validDimensions(dimensionsValue)) {
      dimensions = {
        length: dimensionsValue.length,
        width: dimensionsValue.width,
        height: dimensionsValue.height,
      };
    } else if (normalizedWeight === null) {
      addIssue(
        issues,
        `${prefix}.dimensions`,
        'DIMENSIONS_INCOMPLETE',
        'Kích thước cần đủ ba chiều dài, rộng và cao, mỗi chiều là số lớn hơn 0 (cm).',
      );
    }
  }

  // Cargo weight and dimensions are alternative pricing evidence. A malformed
  // optional weight or incomplete size must not invalidate usable dimensions
  // or a valid weight, respectively.
  const hasDimensionsInput = dimensionsValue !== null && dimensionsValue !== undefined;
  if (normalizedWeight === null && !dimensions && !hasDimensionsInput
    && weightValue !== null && weightValue !== undefined) {
    addIssue(
      issues,
      `${prefix}.weight`,
      'INVALID_WEIGHT',
      'Cân nặng phải là số lớn hơn 0 và dùng đúng đơn vị kg, g, lạng, yến, tạ hoặc tấn.',
    );
  }

  if (normalizedWeight === null && !dimensions && !hasDimensionsInput
    && weightValue !== null && weightValue !== undefined
    && typeof weightValue === 'number' && weightValue > 0 && !unitValid) {
    addIssue(issues, `${prefix}.weightUnit`, 'INVALID_WEIGHT_UNIT', 'Đơn vị cân nặng không hợp lệ.');
  }

  if ((expressBasic || nameValid) && normalizedWeight !== null) accepted[`${prefix}.weightKg`] = normalizedWeight;
  if ((expressBasic || nameValid) && validQuantity(quantity) && normalizedWeight !== null) accepted[`${prefix}.totalWeightKg`] = normalizedWeight * quantity;
  if ((expressBasic || nameValid) && dimensions) accepted[`${prefix}.dimensions`] = dimensions;

  const hasAnyEvidence = normalizedWeight !== null || dimensions !== null;
  if ((expressBasic || nameValid) && !hasAnyEvidence && !issues.some((issue) => issue.field === `${prefix}.weight` || issue.field === `${prefix}.dimensions`)) {
    addIssue(
      issues,
      `${prefix}.weight`,
      'CARGO_DETAILS_REQUIRED',
      'Vui lòng bổ sung cân nặng hoặc đủ ba chiều kích thước cho mặt hàng này.',
    );
  }
}

function validateItems(value: unknown, accepted: RecordValue, issues: FormValidationIssue[], cargoPolicy: ExpressFormValidationOptions['cargoPolicy']): void {
  if (!Array.isArray(value)) {
    addIssue(issues, 'items', 'INVALID_ITEMS', 'Danh sách hàng hóa phải là một danh sách.');
    return;
  }
  if (value.length === 0) {
    addIssue(issues, 'items', 'ITEMS_REQUIRED', 'Vui lòng thêm ít nhất một mặt hàng.');
    return;
  }
  if (value.length > MAX_ITEMS) {
    addIssue(issues, 'items', 'ITEM_LIMIT_EXCEEDED', `Form thử nghiệm giới hạn tối đa ${MAX_ITEMS} mặt hàng.`);
    return;
  }
  value.forEach((item, index) => validateItem(item, index, accepted, issues, cargoPolicy));
}

function validateDeliveryTime(value: unknown, accepted: RecordValue, issues: FormValidationIssue[]): void {
  if (!boundedString(value, 300)) {
    addIssue(issues, 'deliveryTime', 'INVALID_TYPE', 'Vui lòng nhập thời gian giao nhận bằng văn bản.');
    return;
  }
  const raw = value.trim();
  if (!raw) {
    addIssue(issues, 'deliveryTime', 'DELIVERY_TIME_REQUIRED', 'Vui lòng cho biết thời gian giao nhận mong muốn.');
    return;
  }
  const detected = detectDeliveryTime(raw);
  const date = relativeDate(raw);
  const vagueOnly = /^(?:gấp|càng sớm càng tốt|sớm nhất có thể|chưa biết|không biết|chưa rõ|tùy|lúc nào cũng được)[.!\s]*$/iu.test(raw);
  if ((!detected && !date) || vagueOnly) {
    addIssue(
      issues,
      'deliveryTime',
      'DELIVERY_TIME_NEED_CLARIFICATION',
      'Thời gian chưa đủ rõ. Vui lòng cho biết ngày và khoảng thời gian mong muốn (ví dụ: chiều mai, khoảng 14h).',
    );
    return;
  }
  accepted.deliveryTime = { raw, normalized: detected ?? raw, date: date ?? null };
}

export function validateExpressForm(
  input: unknown,
  trustedAddressResolution?: Partial<Record<'pickup' | 'destination', ExpressAddressResolutionState>>,
  options: ExpressFormValidationOptions = {},
): FormValidationResult {
  const accepted: RecordValue = {};
  const rejected: FormValidationIssue[] = [];
  if (!isRecord(input)) {
    return {
      status: 'NEED_CLARIFICATION',
      accepted,
      rejected: [{ field: 'form', code: 'INVALID_PAYLOAD', message: 'Dữ liệu gửi lên không đúng cấu trúc form.' }],
    };
  }

  for (const field of ['pickup', 'destination'] as const) {
    const result = validateAddress(input[field], field, trustedAddressResolution?.[field]);
    if (result.accepted) accepted[field] = result.accepted;
    if (result.issue) rejected.push(result.issue);
  }

  validateItems(input.items, accepted, rejected, options.cargoPolicy ?? 'LEGACY');
  validateDeliveryTime(input.deliveryTime, accepted, rejected);

  if (input.notes === undefined || input.notes === null) {
    accepted.notes = '';
  } else if (boundedString(input.notes, 1_000)) {
    accepted.notes = input.notes.trim();
  } else {
    addIssue(rejected, 'notes', 'INVALID_NOTES', 'Ghi chú phải là văn bản và không dài quá 1.000 ký tự.');
  }

  return {
    status: rejected.length === 0 ? 'VALID' : 'NEED_CLARIFICATION',
    accepted,
    rejected,
  };
}
