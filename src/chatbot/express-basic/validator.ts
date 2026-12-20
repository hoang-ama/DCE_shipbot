import type { FormValidationIssue, WeightUnit } from '../../modules/forms/express/types';
import type { ExpressBasicAnalysis, ExpressBasicReplyAction, ExpressContactAnalysis, ExpressShippingAnalysis, PriceAcceptance, ShippingConfirmationDecision } from './types';

type JsonRecord = Record<string, unknown>;
export type IgnoredGeminiField = Pick<FormValidationIssue, 'field' | 'code' | 'message'>;

const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const weightUnits = new Set<WeightUnit>(['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn']);
const fieldKeys = ['pickup', 'destination', 'items', 'deliveryTime', 'senderName', 'senderPhone', 'receiverName', 'receiverPhone', 'notes'] as const;
const operationKeys = ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions'];
const dimensionKeys = ['length', 'width', 'height'] as const;

function ignore(ignored: IgnoredGeminiField[], field: string, code: string): void {
  if (!ignored.some((entry) => entry.field === field && entry.code === code)) {
    ignored.push({ field, code, message: 'Giá trị Gemini không đáp ứng hợp đồng dữ liệu và đã được bỏ qua.' });
  }
}

function ignoreUnknownKeys(value: JsonRecord, allowed: readonly string[], path: string, ignored: IgnoredGeminiField[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) ignore(ignored, path ? `${path}.${key}` : key, 'UNSUPPORTED_PROPERTY');
  }
}

function nullableText(value: unknown, field: string, ignored: IgnoredGeminiField[], maxLength = 2_000): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    ignore(ignored, field, typeof value === 'string' && value.length > maxLength ? 'VALUE_TOO_LONG' : 'INVALID_TEXT');
    return null;
  }
  return value;
}

function nullableNumber(value: unknown, field: string, ignored: IgnoredGeminiField[]): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    ignore(ignored, field, 'INVALID_NUMBER');
    return null;
  }
  // Preserve finite numbers for field-level Rule Base checks. Non-positive
  // values are rejected by the corresponding draft operation, not globally.
  return value;
}

function validateOperation(raw: unknown, index: number, ignored: IgnoredGeminiField[]): NonNullable<ExpressBasicAnalysis['fields']['items']>[number] | null {
  const path = `items[${index}]`;
  if (!isRecord(raw)) {
    ignore(ignored, path, 'INVALID_OPERATION_OBJECT');
    return null;
  }
  ignoreUnknownKeys(raw, operationKeys, path, ignored);

  const operationId = raw.operationId;
  const operation = raw.operation;
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 100) {
    ignore(ignored, `${path}.operationId`, 'INVALID_OPERATION_ID');
    return null;
  }
  if (operation !== 'ADD' && operation !== 'UPDATE' && operation !== 'REMOVE') {
    ignore(ignored, `${path}.operation`, 'INVALID_OPERATION');
    return null;
  }

  const itemPath = `items[${operationId.trim()}]`;
  for (const key of operationKeys) if (!(key in raw)) ignore(ignored, `${itemPath}.${key}`, 'MISSING_FIELD');
  const id = raw.id;
  const validId = typeof id === 'string' && Boolean(id.trim()) && id.length <= 100;
  if ((operation === 'ADD' && id !== null) || (operation !== 'ADD' && !validId)) {
    ignore(ignored, `${itemPath}.id`, 'INVALID_OPERATION_TARGET');
    return null;
  }

  const name = nullableText(raw.name, `${itemPath}.name`, ignored, 200);
  const quantity = raw.quantity === null || raw.quantity === undefined
    ? null
    : typeof raw.quantity === 'number' && Number.isSafeInteger(raw.quantity) && raw.quantity > 0
      ? raw.quantity
      : (ignore(ignored, `${itemPath}.quantity`, 'INVALID_QUANTITY'), null);

  const weight = raw.weight === null || raw.weight === undefined
    ? null
    : nullableNumber(raw.weight, `${itemPath}.weight`, ignored);
  const weightUnit = raw.weightUnit === null || raw.weightUnit === undefined
    ? null
    : typeof raw.weightUnit === 'string' && weightUnits.has(raw.weightUnit as WeightUnit)
      ? raw.weightUnit as WeightUnit
      : (ignore(ignored, `${itemPath}.weightUnit`, 'INVALID_WEIGHT_UNIT'), null);

  // Weight and its unit form one patch: accepting only one half can silently
  // change units or reuse a value Gemini did not mean to reuse.
  const hasWeightPatch = raw.weight !== null && raw.weight !== undefined;
  const hasUnitPatch = raw.weightUnit !== null && raw.weightUnit !== undefined;
  if (hasWeightPatch !== hasUnitPatch || (hasWeightPatch && (weight === null || weightUnit === null || weight <= 0))) {
    if (hasWeightPatch && (weight === null || weight <= 0)) ignore(ignored, `${itemPath}.weight`, 'INVALID_WEIGHT');
    if (hasWeightPatch !== hasUnitPatch || (hasWeightPatch && weightUnit === null)) ignore(ignored, `${itemPath}.weightUnit`, 'WEIGHT_UNIT_REQUIRED');
  }
  const acceptedWeight = hasWeightPatch && hasUnitPatch && weight !== null && weight > 0 && weightUnit !== null ? weight : null;
  const acceptedWeightUnit = acceptedWeight === null ? null : weightUnit;

  let dimensions: { length: number | null; width: number | null; height: number | null } | null = null;
  if (raw.dimensions !== null && raw.dimensions !== undefined) {
    if (!isRecord(raw.dimensions)) {
      ignore(ignored, `${itemPath}.dimensions`, 'INVALID_DIMENSIONS_OBJECT');
    } else {
      ignoreUnknownKeys(raw.dimensions, dimensionKeys, `${itemPath}.dimensions`, ignored);
      const normalized = {} as { length: number | null; width: number | null; height: number | null };
      for (const key of dimensionKeys) {
        if (!(key in raw.dimensions)) ignore(ignored, `${itemPath}.dimensions.${key}`, 'MISSING_FIELD');
        const value = raw.dimensions[key];
        if (value === null || value === undefined) normalized[key] = null;
        else if (typeof value === 'number' && Number.isFinite(value)) {
          normalized[key] = value > 0 ? value : null;
          if (value <= 0) ignore(ignored, `${itemPath}.dimensions.${key}`, 'INVALID_DIMENSION');
        } else {
          normalized[key] = null;
          ignore(ignored, `${itemPath}.dimensions.${key}`, 'INVALID_DIMENSION');
        }
      }
      // An empty/invalid dimensions object is not a new patch. Keep only
      // dimension data that passed the field-level checks above.
      if (Object.values(normalized).some((dimension) => dimension !== null)) {
        dimensions = normalized;
      }
    }
  }

  return {
    operationId: operationId.trim(),
    operation,
    id: operation === 'ADD' ? null : (id as string).trim(),
    name,
    quantity,
    weight: acceptedWeight,
    weightUnit: acceptedWeightUnit,
    dimensions,
  };
}

function validateOperations(value: unknown, ignored: IgnoredGeminiField[]): ExpressBasicAnalysis['fields']['items'] {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) {
    ignore(ignored, 'fields.items', 'INVALID_ITEMS');
    return null;
  }
  const operations: NonNullable<ExpressBasicAnalysis['fields']['items']> = [];
  const operationIds = new Set<string>();
  value.slice(0, 20).forEach((raw, index) => {
    const operation = validateOperation(raw, index, ignored);
    if (!operation) return;
    if (operationIds.has(operation.operationId)) {
      ignore(ignored, `items[${operation.operationId}].operationId`, 'DUPLICATE_OPERATION_ID');
      return;
    }
    operationIds.add(operation.operationId);
    operations.push(operation);
  });
  if (value.length > 20) ignore(ignored, 'fields.items', 'OPERATION_LIMIT_EXCEEDED');
  return operations.length ? operations : null;
}

const emptyFields = (): ExpressBasicAnalysis['fields'] => ({
  pickup: null, destination: null, items: null, deliveryTime: null,
  senderName: null, senderPhone: null, receiverName: null, receiverPhone: null, notes: null,
});

/**
 * Parse the usable parts of Gemini's response. Only an unparseable/non-object
 * root is fatal; local field errors are recorded and skipped independently.
 */
export function validateConversationAnalysis(value: unknown): ExpressBasicAnalysis {
  if (!isRecord(value)) throw new Error('EXPRESS_BASIC_RESULT_NOT_OBJECT');

  const ignoredFields: IgnoredGeminiField[] = [];
  ignoreUnknownKeys(value, ['fields', 'unresolvedFields', 'requestQuote', 'stopRequested', 'spamAssessment', 'replyAction', 'reply'], '', ignoredFields);

  const fields = isRecord(value.fields) ? value.fields : {};
  if (!isRecord(value.fields)) ignore(ignoredFields, 'fields', 'INVALID_FIELDS_OBJECT');
  ignoreUnknownKeys(fields, fieldKeys, 'fields', ignoredFields);
  const outputFields = emptyFields();
  for (const field of fieldKeys) {
    if (!(field in fields)) ignore(ignoredFields, `fields.${field}`, 'MISSING_FIELD');
    const input = fields[field];
    if (field === 'items') {
      outputFields.items = validateOperations(input, ignoredFields);
    } else {
      outputFields[field] = nullableText(input, `fields.${field}`, ignoredFields) as never;
    }
  }

  const rawUnresolved = value.unresolvedFields;
  const unresolvedFields = Array.isArray(rawUnresolved)
    ? rawUnresolved.slice(0, 30).flatMap((field, index) => {
      if (typeof field === 'string' && field.length <= 200 && field.trim()) return [field.trim()];
      ignore(ignoredFields, `unresolvedFields[${index}]`, 'INVALID_UNRESOLVED_FIELD');
      return [];
    })
    : (rawUnresolved === undefined ? [] : (ignore(ignoredFields, 'unresolvedFields', 'INVALID_UNRESOLVED_FIELDS'), []));
  if (Array.isArray(rawUnresolved) && rawUnresolved.length > 30) ignore(ignoredFields, 'unresolvedFields', 'UNRESOLVED_FIELD_LIMIT_EXCEEDED');

  const spam = isRecord(value.spamAssessment) ? value.spamAssessment : {};
  if (!isRecord(value.spamAssessment)) ignore(ignoredFields, 'spamAssessment', 'INVALID_SPAM_ASSESSMENT');
  const isSpam = typeof spam.isSpam === 'boolean' ? spam.isSpam : false;
  if (spam.isSpam !== undefined && typeof spam.isSpam !== 'boolean') ignore(ignoredFields, 'spamAssessment.isSpam', 'INVALID_BOOLEAN');
  const spamReason = typeof spam.reason === 'string' && spam.reason.length <= 300 ? spam.reason.trim() : '';
  if (spam.reason !== undefined && (typeof spam.reason !== 'string' || spam.reason.length > 300)) ignore(ignoredFields, 'spamAssessment.reason', 'INVALID_TEXT');
  ignoreUnknownKeys(spam, ['isSpam', 'reason'], 'spamAssessment', ignoredFields);

  const requestQuote = typeof value.requestQuote === 'boolean' ? value.requestQuote : false;
  if (value.requestQuote !== undefined && typeof value.requestQuote !== 'boolean') ignore(ignoredFields, 'requestQuote', 'INVALID_BOOLEAN');
  const stopRequested = typeof value.stopRequested === 'boolean' ? value.stopRequested : false;
  if (value.stopRequested !== undefined && typeof value.stopRequested !== 'boolean') ignore(ignoredFields, 'stopRequested', 'INVALID_BOOLEAN');
  let replyAction: ExpressBasicReplyAction = 'CONTINUE';
  if (value.replyAction !== undefined) {
    if (value.replyAction === 'CONTINUE' || value.replyAction === 'SILENT' || value.replyAction === 'ACKNOWLEDGE') replyAction = value.replyAction;
    else ignore(ignoredFields, 'replyAction', 'INVALID_REPLY_ACTION');
  }
  let reply: string | null = null;
  if (replyAction === 'ACKNOWLEDGE') {
    if (typeof value.reply === 'string' && value.reply.trim() && value.reply.length <= 2_000) reply = value.reply.trim();
    else {
      if (value.reply !== undefined) ignore(ignoredFields, 'reply', 'INVALID_REPLY');
      replyAction = 'CONTINUE';
    }
  } else if (value.reply !== undefined && value.reply !== null) {
    ignore(ignoredFields, 'reply', 'REPLY_REQUIRES_ACKNOWLEDGE');
  }

  return { fields: outputFields, unresolvedFields, requestQuote, stopRequested, spamAssessment: { isSpam, reason: spamReason }, replyAction, reply, ...(ignoredFields.length ? { ignoredFields } : {}) };
}

export function validateFinalResponse(value: unknown): { reply: string } {
  if (!isRecord(value) || typeof value.reply !== 'string' || value.reply.length > 2_000) throw new Error('EXPRESS_BASIC_INVALID_FINAL_RESPONSE');
  return { reply: value.reply.trim() };
}

export function validateShippingAnalysis(value: unknown): ExpressShippingAnalysis {
  if (!isRecord(value)) throw new Error('EXPRESS_BASIC_RESULT_NOT_OBJECT');
  const fields = isRecord(value.fields) ? value.fields : {};
  const allowedFields = ['pickup', 'destination', 'items', 'deliveryTime', 'notes'];
  const ignored: IgnoredGeminiField[] = [];
  ignoreUnknownKeys(value, ['fields', 'unresolvedFields', 'requestQuote', 'stopRequested', 'spamAssessment', 'replyAction', 'reply'], '', ignored);
  ignoreUnknownKeys(fields, allowedFields, 'fields', ignored);
  const normalized = validateConversationAnalysis({
    ...value,
    fields: { pickup: null, destination: null, items: null, deliveryTime: null, notes: null,
      senderName: null, senderPhone: null, receiverName: null, receiverPhone: null,
      ...Object.fromEntries(allowedFields.filter((key) => key in fields).map((key) => [key, fields[key]])),
    },
    replyAction: value.replyAction,
    reply: value.reply,
  });
  const priorIgnored = normalized.ignoredFields || [];
  const ignoredFields = [...ignored, ...priorIgnored.filter((item) => !['fields.senderName', 'fields.senderPhone', 'fields.receiverName', 'fields.receiverPhone'].includes(item.field))];
  return {
    fields: { pickup: normalized.fields.pickup, destination: normalized.fields.destination, items: normalized.fields.items, deliveryTime: normalized.fields.deliveryTime, notes: normalized.fields.notes },
    unresolvedFields: normalized.unresolvedFields,
    requestQuote: normalized.requestQuote,
    stopRequested: normalized.stopRequested,
    spamAssessment: normalized.spamAssessment,
    replyAction: normalized.replyAction,
    reply: normalized.reply,
    ...(ignoredFields.length ? { ignoredFields } : {}),
  };
}

export function validateContactAnalysis(value: unknown): ExpressContactAnalysis {
  if (!isRecord(value)) throw new Error('EXPRESS_BASIC_RESULT_NOT_OBJECT');
  const fields = isRecord(value.fields) ? value.fields : {};
  const contactKeys = ['senderName', 'senderPhone', 'receiverName', 'receiverPhone'] as const;
  const ignored: IgnoredGeminiField[] = [];
  ignoreUnknownKeys(value, ['fields', 'priceAcceptance', 'shippingUpdateRequested', 'requestQuote', 'stopRequested', 'spamAssessment'], '', ignored);
  ignoreUnknownKeys(fields, contactKeys, 'fields', ignored);
  const contactFields = Object.fromEntries(contactKeys.map((key) => [key, nullableText(fields[key], `fields.${key}`, ignored)])) as ExpressContactAnalysis['fields'];
  const rawAcceptance = value.priceAcceptance;
  const priceAcceptance: PriceAcceptance = rawAcceptance === 'ACCEPTED' || rawAcceptance === 'REJECTED' ? rawAcceptance : 'NONE';
  if (rawAcceptance !== undefined && !['ACCEPTED', 'REJECTED', 'NONE'].includes(String(rawAcceptance))) ignore(ignored, 'priceAcceptance', 'INVALID_ENUM');
  const bool = (key: 'shippingUpdateRequested' | 'requestQuote' | 'stopRequested') => {
    const v = value[key];
    if (v === undefined || v === null) return false;
    if (typeof v !== 'boolean') { ignore(ignored, key, 'INVALID_BOOLEAN'); return false; }
    return v;
  };
  const spam = isRecord(value.spamAssessment) ? value.spamAssessment : {};
  const isSpam = typeof spam.isSpam === 'boolean' ? spam.isSpam : false;
  if (spam.isSpam !== undefined && typeof spam.isSpam !== 'boolean') ignore(ignored, 'spamAssessment.isSpam', 'INVALID_BOOLEAN');
  const reason = typeof spam.reason === 'string' && spam.reason.length <= 300 ? spam.reason.trim() : '';
  if (spam.reason !== undefined && (typeof spam.reason !== 'string' || spam.reason.length > 300)) ignore(ignored, 'spamAssessment.reason', 'INVALID_TEXT');
  ignoreUnknownKeys(spam, ['isSpam', 'reason'], 'spamAssessment', ignored);
  return { fields: contactFields, priceAcceptance, shippingUpdateRequested: bool('shippingUpdateRequested'), requestQuote: bool('requestQuote'), stopRequested: bool('stopRequested'), spamAssessment: { isSpam, reason }, ...(ignored.length ? { ignoredFields: ignored } : {}) };
}

export function validateShippingConfirmation(value: unknown): { decision: ShippingConfirmationDecision } {
  if (!isRecord(value) || !['CONFIRMED', 'EDIT_REQUESTED', 'UNCLEAR'].includes(String(value.decision))) return { decision: 'UNCLEAR' };
  return { decision: value.decision as ShippingConfirmationDecision };
}


export type CollectionAddressValidation = Partial<Record<'pickup' | 'destination', boolean>>;

export function validateCollectionFinalResponse(value: unknown, requestedFields: Array<'pickup' | 'destination'>): { reply: string; addressValidation: CollectionAddressValidation } {
  if (!isRecord(value) || typeof value.reply !== 'string' || value.reply.length > 2_000 || !isRecord(value.addressValidation)) {
    throw new Error('EXPRESS_BASIC_INVALID_COLLECTION_FINAL_RESPONSE');
  }
  if (Object.keys(value.addressValidation).some((field) => !requestedFields.includes(field as 'pickup' | 'destination'))) {
    throw new Error('EXPRESS_BASIC_INVALID_ADDRESS_VALIDATION:UNREQUESTED_FIELD');
  }
  const addressValidation: CollectionAddressValidation = {};
  for (const field of requestedFields) {
    const result = value.addressValidation[field];
    if (typeof result !== 'boolean') throw new Error(`EXPRESS_BASIC_INVALID_ADDRESS_VALIDATION:${field}`);
    addressValidation[field] = result;
  }
  return { reply: value.reply.trim(), addressValidation };
}
