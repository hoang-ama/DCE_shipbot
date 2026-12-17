import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { clearResolvedPendingUpdateIssues, rememberPendingUpdateIssues, updateDraft } from '../src/chatbot/express-basic/draft';
import { getCurrentValidation, maybeGenerateQuote } from '../src/chatbot/express-basic/pricing/service';
import { clearExpressBasicSessionsForTests, getOrCreateSession } from '../src/chatbot/express-basic/session';
import type { FormValidationIssue } from '../src/modules/forms/express/types';

const completePatch = (id = 'form-fruit') => ({
  pickup: '293 phố Vọng, Phường Đồng Tâm, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  deliveryTime: '10h sáng mai',
  notes: '',
  removedItemIds: [],
  items: [{ id, name: 'Hoa quả', quantity: 1, weight: 7, weightUnit: 'kg', dimensions: null }],
});
const validatedAddresses = (patch: ReturnType<typeof completePatch>) => ({
  pickup: { rawAddress: patch.pickup, normalizedAddress: patch.pickup, city: 'Hà Nội', status: 'RESOLVED' as const, source: 'TEST', detailValidation: { status: 'VALID' as const, requirement: '', address: patch.pickup } },
  destination: { rawAddress: patch.destination, normalizedAddress: patch.destination, city: 'Hải Phòng', status: 'RESOLVED' as const, source: 'TEST', detailValidation: { status: 'VALID' as const, requirement: '', address: patch.destination } },
});

test('first Form save with empty removedItemIds validates and can create quote', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-first-save-empty-removals');
  const result = updateDraft(session, completePatch(), 'FORM', validatedAddresses(completePatch()));
  clearResolvedPendingUpdateIssues(session, result.acceptedFields);
  rememberPendingUpdateIssues(session, result.rejectedFields);
  assert.equal(session.draft.items.length, 1);
  assert.equal(session.draft.items[0].weight, 7);
  assert.equal(result.rejectedFields.length, 0);
  assert.equal(session.pendingUpdateIssues.length, 0);
  assert.equal(getCurrentValidation(session).status, 'VALID');
  const quote = maybeGenerateQuote(session, { source: 'FORM', changedFields: result.changedFields });
  assert.equal(quote.created, true);
  assert.equal(quote.quote?.status, 'SUCCESS');
  assert.equal(quote.quote?.quoteVersion, 1);
  clearExpressBasicSessionsForTests();
});

test('empty removal on empty draft is a no-op and does not increment draft version', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('empty-removal-noop');
  const versionBefore = session.draftVersion;
  const result = updateDraft(session, { removedItemIds: [] }, 'FORM');
  assert.equal(result.rejectedFields.length, 0);
  assert.equal(result.changedFields.length, 0);
  assert.equal(session.draftVersion, versionBefore);
  clearExpressBasicSessionsForTests();
});

test('Form cannot remove the last item unless a valid replacement is accepted in the same patch', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-remove-last');
  const first = updateDraft(session, completePatch('existing-fruit'), 'FORM', validatedAddresses(completePatch('existing-fruit')));
  assert.equal(first.rejectedFields.length, 0);
  const rejected = updateDraft(session, { removedItemIds: ['existing-fruit'] }, 'FORM');
  assert.ok(rejected.rejectedFields.some((issue) => issue.code === 'LAST_ITEM_REQUIRED'));
  assert.deepEqual(session.draft.items.map((item) => item.id), ['existing-fruit']);

  const partialReplacement = updateDraft(session, {
    removedItemIds: ['existing-fruit'],
    items: [{ id: 'partial-replacement', name: 'Quần áo' }],
  }, 'FORM');
  assert.ok(partialReplacement.rejectedFields.some((issue) => issue.code === 'REPLACEMENT_ITEM_INCOMPLETE'));
  assert.ok(session.draft.items.some((item) => item.id === 'existing-fruit'));
  rememberPendingUpdateIssues(session, partialReplacement.rejectedFields);

  const replace = updateDraft(session, {
    removedItemIds: ['existing-fruit'],
    items: [{ id: 'partial-replacement', weight: 8, weightUnit: 'kg', dimensions: null }],
  }, 'FORM');
  clearResolvedPendingUpdateIssues(session, replace.acceptedFields);
  assert.equal(replace.rejectedFields.some((issue) => issue.code === 'LAST_ITEM_REQUIRED'), false);
  assert.deepEqual(session.draft.items.map((item) => ({ id: item.id, weight: item.weight })), [{ id: 'partial-replacement', weight: 8 }]);
  clearExpressBasicSessionsForTests();
});

test('successful Form removal clears only the removed item pending issues and removal issue', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-removal-clears-pending');
  updateDraft(session, { ...completePatch('remove-me'), items: [
    { id: 'remove-me', name: 'Hoa quả', quantity: 1, weight: 7, weightUnit: 'kg', dimensions: null },
    { id: 'keep-me', name: 'Giấy tờ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null },
  ] }, 'FORM');
  const pending: FormValidationIssue[] = [
    { field: 'removedItemIds', code: 'LAST_ITEM_REQUIRED', message: 'legacy false removal issue' },
    { field: 'items[remove-me].weight', code: 'INVALID_WEIGHT', message: 'Item will be removed' },
    { field: 'items[keep-me].name', code: 'CARGO_NAME_REQUIRED', message: 'Keep this issue' },
    { field: 'destination', code: 'ADDRESS_INCOMPLETE', message: 'Keep destination issue' },
  ];
  rememberPendingUpdateIssues(session, pending);
  const result = updateDraft(session, { removedItemIds: ['remove-me'] }, 'FORM');
  clearResolvedPendingUpdateIssues(session, result.acceptedFields);
  assert.deepEqual(session.pendingUpdateIssues.map((issue) => issue.field).sort(), ['destination']);
  assert.deepEqual(session.draft.items.map((item) => item.id), ['keep-me']);
  assert.equal(getCurrentValidation(session).status, 'NEED_CLARIFICATION');
  clearExpressBasicSessionsForTests();
});

test('valid item with weight does not require dimensions', () => {
  clearExpressBasicSessionsForTests();
  const session = getOrCreateSession('form-weight-no-dimensions');
  const result = updateDraft(session, completePatch(), 'FORM', validatedAddresses(completePatch()));
  assert.equal(result.rejectedFields.length, 0);
  assert.equal(session.draft.items[0].dimensions, null);
  assert.equal(getCurrentValidation(session).status, 'VALID');
  clearExpressBasicSessionsForTests();
});
