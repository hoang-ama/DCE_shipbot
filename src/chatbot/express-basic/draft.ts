import { randomUUID } from 'node:crypto';
import {
  normalizeFormWeight,
  validQuantity,
  validDimensions,
  validateExpressForm,
} from '../../modules/forms/express/validator';
import type {
  ExpressAddressResolutionState,
  ExpressFormInput,
  ExpressFormItem,
  FormValidationIssue,
  FormValidationResult,
} from '../../modules/forms/express/types';
import { isGenericCargoWord } from '../extraction/express';
import type { ExpressBasicDraft, ExpressBasicSession } from './types';

export type DraftUpdateSource = 'CHAT' | 'FORM';
export type DraftItemOperation = 'ADD' | 'UPDATE' | 'REMOVE';
export interface DraftItemPatch extends Partial<Omit<ExpressFormItem, 'id'>> {
  id?: string;
  operation?: DraftItemOperation;
  operationId?: string;
}
export interface ExpressDraftPatch extends Partial<Omit<ExpressFormInput, 'items'>> {
  items?: DraftItemPatch[];
  removedItemIds?: string[];
}
export interface DraftPatchResult {
  draft: ExpressBasicDraft;
  validation: FormValidationResult;
  acceptedFields: string[];
  rejectedFields: FormValidationIssue[];
  changedFields: string[];
  versionBefore: number;
  versionAfter: number;
  hasAcceptedFields: boolean;
}

const emptyDraft = (): ExpressBasicDraft => ({ pickup: '', destination: '', items: [], deliveryTime: '', notes: '', senderName: null, senderPhone: null, receiverName: null, receiverPhone: null });
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const normalizedName = (value: string) => value.trim().toLocaleLowerCase('vi-VN').replace(/\s+/gu, ' ');

export function createEmptyDraft(): ExpressBasicDraft { return emptyDraft(); }

/** Express Basic requires a useful name and either normalized weight or complete dimensions. */
export function validateExpressBasicItems(items: ExpressFormItem[]): FormValidationIssue[] {
  const issues: FormValidationIssue[] = [];
  for (const [index, item] of items.entries()) {
    const field = `items[${item.id || index}]`;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) {
      issues.push({ field: `${field}.name`, code: 'CARGO_NAME_REQUIRED', message: `Bổ sung tên của mặt hàng thứ ${index + 1}.` });
    } else if (name.length > 200) {
      issues.push({ field: `${field}.name`, code: 'VALUE_TOO_LONG', message: `Tên mặt hàng thứ ${index + 1} không được dài quá 200 ký tự.` });
    }

    if (normalizeFormWeight(item.weight, item.weightUnit) === null && !validDimensions(item.dimensions)) {
      const description = name ? `mặt hàng “${name}”` : `mặt hàng thứ ${index + 1}`;
      issues.push({
        field: `${field}.weight`,
        code: 'CARGO_DETAILS_REQUIRED',
        message: `Bổ sung cân nặng hợp lệ hoặc kích thước dài, rộng, cao đầy đủ của ${description}.`,
      });
    }
  }
  return issues;
}

export function validateExpressDraft(draft: ExpressFormInput, options: { validatedDeliveryTime?: string } = {}): FormValidationResult {
  // Older in-memory/session payloads predate package quantity. Migrate only
  // absent properties; explicit null remains unresolved and must be validated.
  draft.items = draft.items.map((item) => ({ ...item, quantity: item.quantity === undefined ? 1 : item.quantity }));
  const trustedAddressResolution = Object.fromEntries(
    (['pickup', 'destination'] as const).flatMap((field) => {
      const state = draft.addressResolution?.[field];
      return state && state.rawAddress.trim() === draft[field].trim() ? [[field, state]] : [];
    }),
  ) as ExpressFormInput['addressResolution'];
  const base = validateExpressForm(draft, trustedAddressResolution, { cargoPolicy: 'EXPRESS_BASIC' });
  const itemIssues = validateExpressBasicItems(draft.items);
  const addressIssues = (['pickup', 'destination'] as const).flatMap((field) => {
    const address = draft[field].trim();
    const isText = Boolean(address) && !/https?:\/\//iu.test(address) && !/^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(address);
    const state = draft.addressResolution?.[field];
    if (isText && (!state || state.rawAddress.trim() !== address)) return [{ field, code: 'ADDRESS_VALIDATION_REQUIRED', message: 'Địa chỉ đang chờ kiểm tra độ chi tiết.' }];
    if (!state || state.rawAddress.trim() !== address) return [];
    if (state.status !== 'RESOLVED' && state.issue) return [state.issue];
    if (state.status === 'RESOLVED' && isText && !state.detailValidation) return [{ field, code: 'ADDRESS_VALIDATION_REQUIRED', message: 'Địa chỉ đang chờ kiểm tra độ chi tiết.' }];
    if (state.detailValidation?.status === 'NEEDS_CLARIFICATION') return [{ field, code: 'ADDRESS_DETAIL_REQUIRED', message: state.detailValidation.requirement }];
    if (state.detailValidation?.status === 'ERROR') return [{ field, code: 'ADDRESS_VALIDATION_ERROR', message: 'Chưa thể hoàn tất kiểm tra địa chỉ do lỗi kỹ thuật.' }];
    return [];
  });
  const rejected = [
    ...base.rejected.filter((issue) => !(issue.field === 'deliveryTime' && options.validatedDeliveryTime === draft.deliveryTime)),
    ...itemIssues,
    ...addressIssues,
  ];
  const seen = new Set<string>();
  const unique = rejected.filter((issue) => {
    const key = `${issue.field}:${issue.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { status: unique.length ? 'NEED_CLARIFICATION' : 'VALID', accepted: base.accepted, rejected: unique };
}

export function getDraft(session: ExpressBasicSession): ExpressBasicDraft {
  session.draft.items = session.draft.items.map((item) => ({ ...item, quantity: item.quantity === undefined ? 1 : item.quantity }));
  const mutable = session.draft as ExpressBasicDraft;
  mutable.senderName ??= null;
  mutable.senderPhone ??= null;
  mutable.receiverName ??= null;
  mutable.receiverPhone ??= null;
  return structuredClone(session.draft);
}

export function getDraftVersion(session: ExpressBasicSession): number { return session.draftVersion; }

function fieldWasAccepted(issueField: string, acceptedFields: string[]): boolean {
  return acceptedFields.some((field) => {
    if (field === issueField) return true;
    const removedItem = /^items\[([^\]]+)\]\.removed$/u.exec(field);
    if (removedItem && issueField.startsWith(`items[${removedItem[1]}].`)) return true;
    const issueItem = /^items\[([^\]]+)\]\.([^.]*)$/u.exec(issueField);
    const acceptedItem = /^items\[([^\]]+)\]\.([^.]*)$/u.exec(field);
    if (!issueItem || !acceptedItem || issueItem[1] !== acceptedItem[1]) return false;
    if (issueItem[2] === 'weightUnit') return acceptedItem[2] === 'weight';
    return issueItem[2] === acceptedItem[2];
  });
}

export function clearResolvedPendingUpdateIssues(session: ExpressBasicSession, acceptedFields: string[]): void {
  if (!acceptedFields.length) return;
  const removedIds = new Set(acceptedFields.flatMap((field) => {
    const match = /^items\[([^\]]+)\]\.removed$/u.exec(field);
    return match ? [match[1]] : [];
  }));
  const quantityOrWeightWasAccepted = acceptedFields.some((field) => /^items\[[^\]]+\]\.(?:quantity|weight)$/u.test(field));
  session.pendingUpdateIssues = (session.pendingUpdateIssues || []).filter((issue) => {
    if (fieldWasAccepted(issue.field, acceptedFields)) return false;
    const issueItemId = /^items\[([^\]]+)\]/u.exec(issue.field)?.[1];
    if (issueItemId && removedIds.has(issueItemId)) return false;
    if (issue.code !== 'QUANTITY_REQUIRED') return true;
    if (issue.field === 'items[unresolved].quantity') return !quantityOrWeightWasAccepted;
    const target = /^items\[([^\]]+)\]\.quantity$/u.exec(issue.field)?.[1];
    return !target || !acceptedFields.some((field) => field === `items[${target}].quantity` || field === `items[${target}].weight`);
  });
}

export function isCompletenessBlockingIssue(issue: FormValidationIssue, draft: ExpressBasicDraft): boolean {
  if (issue.field === 'pickup' || issue.field === 'destination' || issue.field === 'deliveryTime') return true;
  const itemMatch = /^items\[([^\]]+)\](?:\.([^.]*)|$)/u.exec(issue.field);
  if (!itemMatch) return false;
  const [, itemId, itemField = ''] = itemMatch;
  if (issue.code === 'ITEM_TARGET_UNCLEAR' || issue.code === 'ITEM_NOT_FOUND') return true;
  if (itemField === 'name') return false;
  const item = draft.items.find((entry) => entry.id === itemId);
  if (issue.code === 'INVALID_REQUESTED_UPDATE') {
    return !item || ['quantity', 'weight', 'weightUnit', 'dimensions', 'operation', 'id'].includes(itemField);
  }
  if (itemField === 'quantity') return !item || !validQuantity(item.quantity);
  if (itemField === 'operation' || itemField === 'id' || itemField === 'removedItemIds') return true;
  if (itemField === 'weight' || itemField === 'weightUnit') {
    return !item || (normalizeFormWeight(item.weight, item.weightUnit) === null && !validDimensions(item.dimensions));
  }
  if (itemField === 'dimensions') {
    return !item || (normalizeFormWeight(item.weight, item.weightUnit) === null && !validDimensions(item.dimensions));
  }
  return issue.code === 'ITEM_TARGET_UNCLEAR' || issue.code === 'ITEM_NOT_FOUND';
}

export function rememberPendingUpdateIssues(session: ExpressBasicSession, issues: FormValidationIssue[], draft: ExpressBasicDraft = session.draft): void {
  const byKey = new Map((session.pendingUpdateIssues || []).map((issue) => [`${issue.field}:${issue.code}`, issue]));
  for (const issue of issues) {
    if (isCompletenessBlockingIssue(issue, draft)) byKey.set(`${issue.field}:${issue.code}`, issue);
  }
  session.pendingUpdateIssues = [...byKey.values()];
}

/** Validate a partial patch without requiring unrelated draft fields to be complete. */
export function validateDraftPatch(
  current: ExpressBasicDraft,
  input: unknown,
  source: DraftUpdateSource,
  pendingIssues: FormValidationIssue[] = [],
  options: { trustedDeliveryTime?: boolean; collectionMode?: boolean } = {},
): Omit<DraftPatchResult, 'versionBefore' | 'versionAfter' | 'hasAcceptedFields'> {
  const draft = structuredClone(current);
  draft.items = draft.items.map((item) => ({ ...item, quantity: item.quantity === undefined ? 1 : item.quantity }));
  const acceptedFields: string[] = [];
  const rejectedFields: FormValidationIssue[] = [];
  const changedFields: string[] = [];
  const originalItemIds = new Set(draft.items.map((item) => item.id));
  const removalSet = new Set<string>();
  const reject = (field: string, code: string, message: string) => rejectedFields.push({ field, code, message });
  if (!isRecord(input)) {
    reject('patch', 'INVALID_PATCH', 'Dữ liệu cập nhật không đúng cấu trúc.');
  } else {
    const allowed = new Set(['pickup', 'destination', 'deliveryTime', 'notes', 'items', 'removedItemIds']);
    for (const key of Object.keys(input)) if (!allowed.has(key)) reject(key, 'UNEXPECTED_FIELD', 'Trường cập nhật không được hỗ trợ.');

    for (const field of ['pickup', 'destination'] as const) {
      if (!(field in input)) continue;
      const value = input[field];
        if (typeof value !== 'string') { reject(field, 'INVALID_TYPE', `Địa chỉ ${field === 'pickup' ? 'lấy hàng' : 'giao hàng'} phải là văn bản.`); continue; }
        if (!value.trim()) continue;
        const check = options.collectionMode ? null : validateExpressForm({ ...draft, [field]: value }, undefined, { cargoPolicy: 'EXPRESS_BASIC' });
        // An address without a known city is still valid collected input. Keep
        // it in the Draft and let completeness ask only for province/city.
        const issue = check?.rejected.find((item) => item.field === field && item.code !== 'PROVINCE_REQUIRED');
      if (issue) reject(field, issue.code, issue.message);
      else {
        const next = value.trim();
        if (!same(draft[field], next)) { draft[field] = next; changedFields.push(field); }
        acceptedFields.push(field);
      }
    }

    if ('deliveryTime' in input) {
      const value = input.deliveryTime;
      if (typeof value === 'string' && value.trim()) {
        const check = options.collectionMode || (options.trustedDeliveryTime && source === 'CHAT')
          ? null
          : validateExpressForm({ ...draft, deliveryTime: value }, undefined, { cargoPolicy: 'EXPRESS_BASIC' });
        const issue = check?.rejected.find((item) => item.field === 'deliveryTime');
        if (issue) reject('deliveryTime', issue.code, issue.message);
        else {
          const next = value.trim();
          if (!same(draft.deliveryTime, next)) { draft.deliveryTime = next; changedFields.push('deliveryTime'); }
          acceptedFields.push('deliveryTime');
        }
      } else if (typeof value !== 'string') reject('deliveryTime', 'INVALID_TYPE', 'Thời gian giao nhận phải là văn bản.');
    }

    if ('notes' in input) {
      const value = input.notes;
      if (typeof value !== 'string') reject('notes', 'INVALID_TYPE', 'Ghi chú phải là văn bản.');
      else if (value.length > 1_000) reject('notes', 'INVALID_NOTES', 'Ghi chú không được dài quá 1.000 ký tự.');
      else if (value.trim()) {
        const next = value.trim();
        if (!same(draft.notes, next)) { draft.notes = next; changedFields.push('notes'); }
        acceptedFields.push('notes');
      }
    }

    if (input.removedItemIds !== undefined) {
      const rawIds = input.removedItemIds;
      if (source !== 'FORM' || !Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string' || !id.trim())) {
        reject('removedItemIds', 'INVALID_REMOVAL', 'Danh sách mặt hàng cần xóa không hợp lệ.');
      } else if (rawIds.length > 0) {
        const ids = new Set<string>(rawIds);
        const existingIds = new Set(draft.items.map((item) => item.id));
        const unknownIds = [...ids].filter((id) => !existingIds.has(id));
        if (unknownIds.length > 0) {
          reject('removedItemIds', 'ITEM_NOT_FOUND', 'Không tìm thấy mặt hàng cần xóa.');
        } else {
          for (const id of ids) removalSet.add(id);
        }
      }
    }

    if (input.items !== undefined) {
      if (!Array.isArray(input.items) || input.items.length > 20) reject('items', 'INVALID_ITEMS', 'Danh sách mặt hàng không hợp lệ hoặc vượt quá 20 mặt hàng.');
      else input.items.forEach((rawItem, rawIndex) => {
        const suppliedOperationId = isRecord(rawItem) && typeof rawItem.operationId === 'string' && rawItem.operationId.trim()
          ? rawItem.operationId.trim()
          : '';
        const operationId = suppliedOperationId || (source === 'FORM' ? String(rawIndex) : 'missing-operation-id');
        const path = `items[${operationId}]`;
        if (!isRecord(rawItem)) { reject(path, 'INVALID_ITEM', 'Thông tin mặt hàng không hợp lệ.'); return; }
        if (source === 'CHAT' && !suppliedOperationId) { reject(`${path}.operationId`, 'INVALID_OPERATION_ID', 'Thao tác mặt hàng cần định danh ổn định.'); return; }
        const allowedItemKeys = new Set(['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions']);
        for (const key of Object.keys(rawItem)) if (!allowedItemKeys.has(key)) reject(`${path}.${key}`, 'UNEXPECTED_FIELD', 'Trường mặt hàng không được hỗ trợ.');
        if (typeof rawItem.operationId === 'string' && rawItem.operationId.length > 100) { reject(`${path}.operationId`, 'INVALID_OPERATION_ID', 'Định danh thao tác mặt hàng không hợp lệ.'); return; }
        const itemOperation = source === 'CHAT' && ['ADD', 'UPDATE', 'REMOVE'].includes(String(rawItem.operation))
          ? rawItem.operation as DraftItemOperation
          : source === 'FORM' && rawItem.operation === undefined ? 'UPDATE' : null;
        if (!itemOperation) { reject(`${path}.operation`, 'INVALID_OPERATION', 'Thao tác mặt hàng phải là ADD, UPDATE hoặc REMOVE.'); return; }
        if (source === 'FORM' && rawItem.operation !== undefined) { reject(`${path}.operation`, 'INVALID_OPERATION', 'Form không được chỉ định operation nội bộ.'); return; }
        let item: ExpressFormItem | undefined;
        let createdItem = false;
        const acceptedBeforeItem = acceptedFields.length;
        if (source === 'FORM') {
          if (typeof rawItem.id === 'string' && removalSet.has(rawItem.id)) {
            reject(`${path}.id`, 'ITEM_REMOVED_IN_PATCH', 'Không thể sửa và xóa cùng một mặt hàng trong một lần lưu.');
            return;
          }
          item = typeof rawItem.id === 'string' ? draft.items.find((entry) => entry.id === rawItem.id) : undefined;
          if (!item && rawItem.id !== undefined && (typeof rawItem.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(rawItem.id))) { reject(`${path}.id`, 'INVALID_ITEM_ID', 'Mã mặt hàng không hợp lệ.'); return; }
          if (!item) {
            const effectiveItemCount = source === 'FORM'
              ? draft.items.filter((entry) => !removalSet.has(entry.id)).length
              : draft.items.length;
            if (effectiveItemCount >= 20) { reject(path, 'ITEM_LIMIT_EXCEEDED', 'Form giới hạn tối đa 20 mặt hàng.'); return; }
            item = { id: typeof rawItem.id === 'string' && rawItem.id ? rawItem.id : randomUUID(), name: '', quantity: null, weight: null, weightUnit: 'kg', dimensions: null };
            draft.items.push(item);
            createdItem = true;
            changedFields.push(`${path}.created`);
          }
        } else if (itemOperation === 'ADD') {
          // An explicit ADD is a new entity, never a name-based update.
          if (draft.items.length >= 20) { reject(path, 'ITEM_LIMIT_EXCEEDED', 'Đã đạt giới hạn 20 mặt hàng của form thử nghiệm.'); return; }
          const requestedId = typeof rawItem.id === 'string' ? rawItem.id : '';
          if (requestedId && (!/^[a-zA-Z0-9_-]{1,100}$/u.test(requestedId) || draft.items.some((entry) => entry.id === requestedId))) {
            reject(`${path}.id`, 'INVALID_ITEM_ID', 'Mã mặt hàng mới không hợp lệ hoặc đã tồn tại.');
            return;
          }
          item = { id: requestedId || randomUUID(), name: '', quantity: null, weight: null, weightUnit: 'kg', dimensions: null };
          draft.items.push(item);
          createdItem = true;
          changedFields.push(`${path}.created`);
        } else {
          if (typeof rawItem.id === 'string') {
            item = draft.items.find((entry) => entry.id === rawItem.id);
            if (!item) { reject(`${path}.id`, 'ITEM_NOT_FOUND', 'Không tìm thấy mặt hàng đang được sửa.'); return; }
          }
          if (item) {
            // Stable IDs are used by REPAIR to address exactly the failed item field.
          } else {
            const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
            const matches = name ? draft.items.filter((entry) => normalizedName(entry.name) === normalizedName(name)) : [];
            if (matches.length > 1) { reject(`${path}.name`, 'ITEM_TARGET_UNCLEAR', 'Không xác định được mặt hàng cần cập nhật.'); return; }
            item = matches[0];
            if (!item) { reject(`${path}.name`, 'ITEM_TARGET_UNCLEAR', 'Không xác định được mặt hàng cần cập nhật; cần ID hoặc tên duy nhất của mặt hàng.'); return; }
          }
        }
        if (itemOperation === 'REMOVE' && source === 'CHAT') {
          if (!item) {
            const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
            const matches = name ? draft.items.filter((entry) => normalizedName(entry.name) === normalizedName(name)) : [];
            if (matches.length === 1) item = matches[0];
            else {
              reject(`${path}.name`, 'ITEM_TARGET_UNCLEAR', 'Không xác định được mặt hàng cần xóa; vui lòng nêu đúng tên mặt hàng.');
              return;
            }
          }
          const removedIndex = draft.items.findIndex((entry) => entry.id === item!.id);
          if (removedIndex < 0) {
            reject(`${path}.id`, 'ITEM_NOT_FOUND', 'Không tìm thấy mặt hàng cần xóa.');
            return;
          }
          draft.items.splice(removedIndex, 1);
          changedFields.push(`items[${item.id}].removed`);
          acceptedFields.push(`items[${item.id}].removed`);
          return;
        }
        const itemPrefix = `items[${item.id}]`;
        if ('name' in rawItem) {
          const name = rawItem.name;
          if (name === null || name === undefined || name === '') {
            // Null is no new value; never erase the accepted name.
          } else if (typeof name !== 'string') reject(`${itemPrefix}.name`, 'INVALID_TYPE', 'Tên hàng phải là văn bản.');
          else if (name.trim() && name.trim().length <= 200) {
            if (item.name !== name.trim()) { item.name = name.trim(); changedFields.push(`${itemPrefix}.name`); }
            acceptedFields.push(`${itemPrefix}.name`);
          } else if (name.trim()) reject(`${itemPrefix}.name`, 'VALUE_TOO_LONG', 'Tên hàng không được dài quá 200 ký tự.');
        }
        if ('quantity' in rawItem) {
          const value = rawItem.quantity;
          if (value === null && source === 'CHAT') {
            // Null means no new quantity information; preserve the draft.
          } else if (!validQuantity(value)) {
            // Ignore invalid quantity as a field-level error; don't discard
            // other valid data in this operation.
          } else {
            if (item.quantity !== value) { item.quantity = value; changedFields.push(`${itemPrefix}.quantity`); }
            acceptedFields.push(`${itemPrefix}.quantity`);
          }
        }
        if ('weight' in rawItem) {
          const value = rawItem.weight;
          if (value === null || value === undefined || value === '') {
            // Null is absence of an update and never erases accepted data.
          } else {
            const unit = 'weightUnit' in rawItem ? rawItem.weightUnit : null;
            // A known number without a customer-provided or previously
            // accepted unit is incomplete, not an invalid value to repair.
            if (unit === null) {
              // Leave the draft unchanged; final completeness asks the customer.
              if (source === 'CHAT' && itemOperation === 'UPDATE' && typeof value === 'number') {
                reject(`${itemPrefix}.weight`, 'INVALID_REQUESTED_UPDATE', 'Cần làm rõ đơn vị của cân nặng mới trước khi cập nhật báo giá.');
              }
            } else {
              const normalized = normalizeFormWeight(value, unit);
              if (normalized === null || typeof value !== 'number' || typeof unit !== 'string') {
                reject(`${itemPrefix}.weight`, source === 'CHAT' && itemOperation === 'UPDATE' ? 'INVALID_REQUESTED_UPDATE' : 'INVALID_WEIGHT', 'Cân nặng phải là số dương với đơn vị hợp lệ.');
              }
              else {
                if (item.weight !== value || item.weightUnit !== unit) { item.weight = value; item.weightUnit = unit as ExpressFormItem['weightUnit']; changedFields.push(`${itemPrefix}.weight`); }
                acceptedFields.push(`${itemPrefix}.weight`);
              }
            }
          }
        }
        if ('dimensions' in rawItem) {
          const value = rawItem.dimensions;
          if (value === null || value === undefined) {
            // Empty dimensions do not erase a previous valid size.
          } else if (isRecord(value)
            && Object.keys(value).every((key) => ['length', 'width', 'height'].includes(key))) {
            // Each axis is an independent value. Keep valid axes and leave
            // invalid or absent axes unchanged; cargo completeness decides
            // whether the remaining dimensions are needed for pricing.
            const dimensions = { length: item.dimensions?.length ?? null, width: item.dimensions?.width ?? null, height: item.dimensions?.height ?? null };
            let hasAcceptedDimension = false;
            for (const key of ['length', 'width', 'height'] as const) {
              const dimension = value[key];
              if (dimension === null || dimension === undefined) continue;
              if (typeof dimension === 'number' && Number.isFinite(dimension) && dimension > 0) {
                hasAcceptedDimension = true;
                if (dimensions[key] !== dimension) dimensions[key] = dimension;
              }
            }
            if (hasAcceptedDimension && !same(item.dimensions, dimensions)) {
              item.dimensions = dimensions;
              changedFields.push(`${itemPrefix}.dimensions`);
            }
            if (hasAcceptedDimension) acceptedFields.push(`${itemPrefix}.dimensions`);
            else if (source === 'CHAT' && itemOperation === 'UPDATE'
              && Object.values(value).some((dimension) => dimension !== null && dimension !== undefined)) {
              reject(`${itemPrefix}.dimensions`, 'INVALID_REQUESTED_UPDATE', 'Kích thước mới chưa có chiều hợp lệ để cập nhật báo giá.');
            }
          } else if (!validDimensions(value)) reject(`${itemPrefix}.dimensions`, 'DIMENSIONS_INCOMPLETE', 'Kích thước cần đủ ba chiều dương (cm).');
          else if (!same(item.dimensions, value)) {
            item.dimensions = { length: value.length, width: value.width, height: value.height };
            changedFields.push(`${itemPrefix}.dimensions`);
            acceptedFields.push(`${itemPrefix}.dimensions`);
          } else acceptedFields.push(`${itemPrefix}.dimensions`);
        }
        if (createdItem && acceptedFields.length === acceptedBeforeItem) {
          draft.items = draft.items.filter((entry) => entry.id !== item?.id);
          const createdMarker = `${path}.created`;
          const markerIndex = changedFields.lastIndexOf(createdMarker);
          if (markerIndex >= 0) changedFields.splice(markerIndex, 1);
        }
      });
    }

    // Process removals only after additions and updates. A valid replacement
    // must be present before the last old item can be removed.
    if (source === 'FORM' && removalSet.size > 0) {
      const remaining = draft.items.filter((item) => !removalSet.has(item.id));
      const removed = draft.items.filter((item) => removalSet.has(item.id));
      if (remaining.length === 0) {
        reject('removedItemIds', 'LAST_ITEM_REQUIRED', 'Cần giữ lại ít nhất một mặt hàng.');
      } else if (
        (!remaining.some((item) => originalItemIds.has(item.id))
          || pendingIssues.some((issue) => issue.field === 'removedItemIds' && issue.code === 'REPLACEMENT_ITEM_INCOMPLETE'))
        && !remaining.some((item) => Boolean(item.name.trim() && !isGenericCargoWord(item.name)
          && (normalizeFormWeight(item.weight, item.weightUnit) !== null || validDimensions(item.dimensions))))
      ) {
        // If the patch replaces every pre-existing item, keep the old data
        // until at least one replacement is complete enough to stand alone.
        reject('removedItemIds', 'REPLACEMENT_ITEM_INCOMPLETE', 'Cần hoàn thiện ít nhất một mặt hàng thay thế trước khi xóa mặt hàng cuối cùng.');
      } else {
        draft.items = remaining;
        for (const item of removed) {
          const field = `items[${item.id}].removed`;
          changedFields.push(field);
          acceptedFields.push(field);
        }
        acceptedFields.push('removedItemIds');
      }
    }
  }

  const rawBaseValidation = validateExpressForm(draft, undefined, { cargoPolicy: 'EXPRESS_BASIC' });
  const baseValidation = options.collectionMode
    ? { ...rawBaseValidation, rejected: [] }
    : options.trustedDeliveryTime && source === 'CHAT'
      ? { ...rawBaseValidation, rejected: rawBaseValidation.rejected.filter((issue) => issue.field !== 'deliveryTime') }
      : rawBaseValidation;
  const issues = [...baseValidation.rejected, ...rejectedFields];
  const seen = new Set<string>();
  const validation: FormValidationResult = {
    status: issues.length === 0 ? 'VALID' : 'NEED_CLARIFICATION',
    accepted: baseValidation.accepted,
    rejected: issues.filter((issue) => {
      const key = `${issue.field}:${issue.code}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
  return { draft, validation, acceptedFields: [...new Set(acceptedFields)], rejectedFields, changedFields: [...new Set(changedFields)] };
}

export function updateDraft(
  session: ExpressBasicSession,
  patch: unknown,
  source: DraftUpdateSource,
  addressUpdates: Partial<Record<'pickup' | 'destination', ExpressAddressResolutionState>> = {},
  options: { trustedDeliveryTime?: boolean; collectionMode?: boolean } = {},
): DraftPatchResult {
  const versionBefore = session.draftVersion;
  const result = validateDraftPatch(session.draft, patch, source, session.pendingUpdateIssues || [], options);
  const draft = result.draft;
  if (result.acceptedFields.includes('deliveryTime')) {
    session.validatedDeliveryTime = draft.deliveryTime;
  } else if (session.validatedDeliveryTime !== draft.deliveryTime) {
    session.validatedDeliveryTime = undefined;
  }
  const changedFields = [...result.changedFields];
  for (const field of ['pickup', 'destination'] as const) {
    const update = addressUpdates[field];
    if (!update) continue;
    draft.addressResolution ??= {};
    if (!same(draft.addressResolution[field], update)) {
      draft.addressResolution[field] = structuredClone(update);
      changedFields.push(`addressResolution.${field}`);
    }
  }
  const baseValidation = validateExpressDraft(draft, { validatedDeliveryTime: session.validatedDeliveryTime });
  const allIssues = [...baseValidation.rejected, ...result.rejectedFields];
  const addressIssues = (['pickup', 'destination'] as const)
    .map((field) => draft.addressResolution?.[field])
    .filter((state): state is ExpressAddressResolutionState => Boolean(state && state.status !== 'RESOLVED' && state.issue))
    .map((state) => state.issue!);
  const seenIssues = new Set<string>();
  const validation: FormValidationResult = {
    status: allIssues.length ? 'NEED_CLARIFICATION' : 'VALID',
    accepted: baseValidation.accepted,
    rejected: allIssues.filter((issue) => {
      const key = `${issue.field}:${issue.code}`;
      if (seenIssues.has(key)) return false;
      seenIssues.add(key);
      return true;
    }),
  };
  const rejectedFields = [...result.rejectedFields, ...addressIssues];
  const finalChangedFields = [...new Set(changedFields)];
  if (finalChangedFields.length) {
    session.draft = draft as ExpressBasicDraft;
    session.draftVersion += 1;
    session.updatedAt = Date.now();
  }
  // Persist only validation of the resulting Draft. Per-patch issues are
  // returned to the current caller and only blocking required changes are
  // retained separately as pendingUpdateIssues.
  session.lastValidation = baseValidation;
  return {
    ...result,
    validation,
    rejectedFields,
    changedFields: finalChangedFields,
    draft: getDraft(session),
    versionBefore,
    versionAfter: session.draftVersion,
    hasAcceptedFields: result.acceptedFields.length > 0,
  };
}
