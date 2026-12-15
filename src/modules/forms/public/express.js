(() => {
  'use strict';

  const MAX_ITEMS = 20;
  const form = document.getElementById('express-form');
  const itemsList = document.getElementById('items-list');
  const template = document.getElementById('item-template');
  const addButton = document.getElementById('add-item');
  const submitButton = document.getElementById('submit-button');
  const resultBox = document.getElementById('form-result');
  const token = new URLSearchParams(window.location.search).get('t');
  const dirty = new Set();
  const editRevision = new Map();
  const locallyRemoved = new Set();
  const fieldStatuses = new Map();
  let serverDraft = null;
  let version = 0;
  let itemSequence = 0;
  let closed = false;
  let lastDisplayedQuoteVersion = 0;
  let revisionSequence = 0;

  const topFields = ['pickup', 'destination', 'deliveryTime', 'notes'];
  const statusPresentation = {
    neutral: { icon: '', className: 'neutral', message: '' },
    dirty: { icon: '●', className: 'dirty', message: 'Chưa lưu thay đổi.' },
    pending: { icon: '…', className: 'pending', message: 'Đang lưu và xác thực…' },
    accepted: { icon: '✓', className: 'accepted', message: 'Đã lưu.' },
    rejected: { icon: '✕', className: 'rejected', message: 'Cần kiểm tra lại.' },
  };
  function fieldParts(fieldKey) {
    if (topFields.includes(fieldKey)) return { key: fieldKey, controls: [document.getElementById(fieldKey)], feedback: form.querySelector(`[data-feedback-for="${CSS.escape(fieldKey)}"]`) };
    if (fieldKey === 'items') return { key: fieldKey, controls: [], feedback: form.querySelector('[data-feedback-for="items"]') };
    const match = /^items\[([^\]]+)\]\.([a-zA-Z.]+)$/u.exec(fieldKey);
    if (!match) return null;
    const [, itemId, rawPart] = match;
    const part = rawPart === 'weightUnit' || rawPart === 'weightKg' ? 'weight'
      : rawPart.startsWith('dimensions') ? 'dimensions' : rawPart;
    const card = [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === itemId);
    if (!card) return { key: `items[${itemId}].${part}`, controls: [], feedback: null };
    const controls = part === 'weight'
      ? [...card.querySelectorAll('[data-field="weight"], [data-field="weightUnit"]')]
      : part === 'dimensions'
        ? [...card.querySelectorAll('[data-dimension]')]
        : [card.querySelector(`[data-field="${CSS.escape(part)}"]`)].filter(Boolean);
    const feedback = card.querySelector(`[data-subfeedback="${CSS.escape(part)}"]`);
    if (feedback && !feedback.id) feedback.id = `feedback-${itemId}-${part}`;
    return { key: `items[${itemId}].${part}`, controls, feedback };
  }
  function setFieldStatus(fieldKey, state, message) {
    const parts = fieldParts(fieldKey);
    if (!parts) return;
    const presentation = statusPresentation[state] || statusPresentation.neutral;
    const detail = message || presentation.message;
    fieldStatuses.set(parts.key, { state, message: detail });
    for (const control of parts.controls) {
      control.classList.remove('field-neutral', 'field-dirty', 'field-pending', 'field-accepted', 'field-rejected');
      if (state !== 'neutral') control.classList.add(`field-${state}`);
      if (state === 'rejected') control.setAttribute('aria-invalid', 'true');
      else control.removeAttribute('aria-invalid');
      if (parts.feedback?.id && detail) control.setAttribute('aria-describedby', parts.feedback.id);
      else control.removeAttribute('aria-describedby');
    }
    if (parts.feedback) {
      parts.feedback.className = `field-feedback ${presentation.className}${detail ? ' is-visible' : ''}`;
      const icon = parts.feedback.querySelector('.field-status-icon');
      const text = parts.feedback.querySelector('.field-feedback-text');
      if (icon) icon.textContent = presentation.icon;
      if (text) text.textContent = detail;
    }
  }
  function canonicalFieldKey(rawField, itemIds = []) {
    if (topFields.includes(rawField)) return rawField;
    if (rawField === 'items' || rawField === 'form') return 'items';
    const match = /^items\[([^\]]+)\](?:\.(.*))?$/u.exec(String(rawField || ''));
    if (!match) return null;
    let itemId = match[1];
    if (/^\d+$/u.test(itemId)) itemId = itemIds[Number(itemId)] || itemId;
    const rawPart = match[2] || 'name';
    if (rawPart === 'removed' || rawPart === 'created' || rawPart === 'id') return null;
    const part = rawPart === 'weightUnit' || rawPart === 'weightKg' || rawPart === 'weight'
      ? 'weight' : rawPart.startsWith('dimensions') ? 'dimensions' : rawPart.split('.')[0];
    if (!['name', 'quantity', 'weight', 'dimensions'].includes(part)) return 'items';
    return `items[${itemId}].${part}`;
  }
  function validationAcceptedKeys(validation, itemIds = []) {
    const accepted = validation?.accepted;
    if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted)) return new Set();
    const keys = new Set();
    for (const [rawField, value] of Object.entries(accepted)) {
      const field = canonicalFieldKey(rawField, itemIds);
      if (!field || field === 'items') continue;
      if (field === 'notes' && typeof value === 'string' && !value.trim()) continue;
      keys.add(field);
    }
    return keys;
  }
  function issueFieldKey(issue, itemIds = []) {
    return canonicalFieldKey(issue?.field, itemIds);
  }
  function markPending(fields) {
    const previous = new Map();
    for (const key of fields) {
      previous.set(key, fieldStatuses.get(key) || { state: 'dirty', message: statusPresentation.dirty.message });
      setFieldStatus(key, 'pending');
    }
    return previous;
  }
  function restorePending(fields, previous, submittedRevisions = null) {
    for (const key of fields) {
      if (submittedRevisions && editRevision.get(key) !== submittedRevisions.get(key)) continue;
      const prior = previous.get(key);
      const state = submittedRevisions ? 'dirty' : prior?.state || 'neutral';
      setFieldStatus(key, state, state === 'dirty' ? statusPresentation.dirty.message : prior?.message);
    }
  }
  function setPendingFieldsFromPatch(patch) {
    const fields = new Set();
    for (const field of topFields) if (Object.hasOwn(patch, field)) fields.add(field);
    for (const item of patch.items || []) {
      if (Object.hasOwn(item, 'name')) fields.add(`items[${item.id}].name`);
      if (Object.hasOwn(item, 'quantity')) fields.add(`items[${item.id}].quantity`);
      if (Object.hasOwn(item, 'weight') || Object.hasOwn(item, 'weightUnit')) fields.add(`items[${item.id}].weight`);
      if (Object.hasOwn(item, 'dimensions')) fields.add(`items[${item.id}].dimensions`);
    }
    return fields;
  }
  function applyValidationState(validation, itemIds = [], options = {}) {
    const rejected = Array.isArray(validation?.rejected) ? validation.rejected : [];
    const rejectedByField = new Map();
    for (const issue of rejected) {
      const field = issueFieldKey(issue, itemIds);
      if (field) rejectedByField.set(field, issue.message);
    }
    const accepted = validationAcceptedKeys(validation, itemIds);
    if (options.clearStale) {
      for (const [fieldKey, previous] of fieldStatuses) {
        if (dirty.has(fieldKey) || previous.state === 'pending') continue;
        if (!accepted.has(fieldKey) && !rejectedByField.has(fieldKey)) setFieldStatus(fieldKey, 'neutral');
      }
    }
    for (const [fieldKey, message] of rejectedByField) {
      if ((dirty.has(fieldKey) && !(options.canApply && options.canApply(fieldKey))) || (options.canApply && !options.canApply(fieldKey))) continue;
      setFieldStatus(fieldKey, 'rejected', message);
    }
    for (const fieldKey of accepted) {
      if (rejectedByField.has(fieldKey) || (dirty.has(fieldKey) && !(options.canApply && options.canApply(fieldKey))) || (options.canApply && !options.canApply(fieldKey))) continue;
      setFieldStatus(fieldKey, 'accepted', 'Đã lưu và hợp lệ.');
    }
    return { accepted, rejectedByField };
  }
  function markDirty(key) {
    dirty.add(key);
    editRevision.set(key, ++revisionSequence);
    setFieldStatus(key, 'dirty');
  }
  function newItemId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    itemSequence += 1;
    return `cargo-${Date.now()}-${itemSequence}`;
  }
  function status(message, kind = '') {
    let box = document.getElementById('form-sync-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'form-sync-status';
      box.className = 'form-result';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      form.prepend(box);
    }
    box.textContent = message;
    box.hidden = !message;
    box.className = `form-result ${kind}`;
  }
  function updateCargoNumbers() {
    const cards = [...itemsList.querySelectorAll('.item-card')];
    cards.forEach((card, index) => {
      card.querySelector('.item-title').textContent = `Hàng hóa số ${index + 1}`;
      const remove = card.querySelector('[data-action="remove"]');
      remove.disabled = cards.length === 1;
      remove.setAttribute('aria-label', `Xóa hàng hóa số ${index + 1}`);
    });
    addButton.disabled = cards.length >= MAX_ITEMS || closed;
    addButton.setAttribute('aria-disabled', String(cards.length >= MAX_ITEMS || closed));
  }
  function bindCard(card) {
    const id = card.dataset.itemId;
    card.querySelectorAll('[data-field], [data-dimension]').forEach((input) => {
      const key = input.dataset.field || input.dataset.dimension;
      const inputId = `${id}-${key}`;
      input.id = inputId;
      const label = card.querySelector(`[data-label="${key}"]`);
      if (label) label.htmlFor = inputId;
    });
    card.querySelector('[data-action="remove"]').addEventListener('click', () => removeCargoItem(id));
    card.querySelectorAll('[data-field], [data-dimension]').forEach((input) => {
      const markFieldDirty = () => {
        const key = input.dataset.field;
        markDirty(key === 'weight' || key === 'weightUnit' ? `items[${id}].weight` : key ? `items[${id}].${key}` : `items[${id}].dimensions`);
      };
      input.addEventListener('input', markFieldDirty);
      input.addEventListener('change', markFieldDirty);
    });
  }
  function addCargoItem(initial = null, markUserCreated = true) {
    if (itemsList.children.length >= MAX_ITEMS) return null;
    const fragment = template.content.cloneNode(true);
    const card = fragment.querySelector('.item-card');
    card.dataset.itemId = initial?.id || newItemId();
    itemsList.append(fragment);
    const created = itemsList.lastElementChild;
    bindCard(created);
    if (initial) writeItem(created, initial);
    else if (token && markUserCreated) markDirty(`items[${created.dataset.itemId}].created`);
    updateCargoNumbers();
    return created;
  }
  function removeCargoItem(itemId) {
    if (itemsList.children.length <= 1) return;
    const card = [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === itemId);
    if (!card) return;
    if (token && serverDraft?.items.some((item) => item.id === itemId)) {
      locallyRemoved.add(itemId);
      markDirty(`items[${itemId}].removed`);
    } else if (token) {
      for (const key of [...dirty]) {
        if (key.startsWith(`items[${itemId}].`)) {
          dirty.delete(key);
          editRevision.delete(key);
        }
      }
    }
    card.remove();
    updateCargoNumbers();
  }
  function parseDecimal(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    if (!/^\d+(?:[.,]\d+)?$/u.test(value)) return Number.NaN;
    const parsed = Number(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  function collectFormData() {
    const items = [...itemsList.querySelectorAll('.item-card')].map((card) => {
      const weightRaw = card.querySelector('[data-field="weight"]').value;
      const dimensionInputs = [...card.querySelectorAll('[data-dimension]')];
      const dimensionsRaw = dimensionInputs.map((input) => input.value.trim());
      const dimensionsCount = dimensionsRaw.filter(Boolean).length;
      let dimensions = null;
      if (dimensionsCount > 0) {
        const parsed = dimensionsRaw.map(parseDecimal);
        dimensions = {
          length: Number.isNaN(parsed[0]) ? dimensionsRaw[0] : parsed[0],
          width: Number.isNaN(parsed[1]) ? dimensionsRaw[1] : parsed[1],
          height: Number.isNaN(parsed[2]) ? dimensionsRaw[2] : parsed[2],
        };
      }
      const parsedWeight = parseDecimal(weightRaw);
      const quantityRaw = card.querySelector('[data-field="quantity"]').value.trim();
      const parsedQuantity = /^\d+$/u.test(quantityRaw) ? Number(quantityRaw) : quantityRaw;
      return {
        id: card.dataset.itemId,
        name: card.querySelector('[data-field="name"]').value.trim(),
        quantity: parsedQuantity,
        weight: Number.isNaN(parsedWeight) ? weightRaw : parsedWeight,
        weightUnit: card.querySelector('[data-field="weightUnit"]').value,
        dimensions,
      };
    });
    return {
      pickup: document.getElementById('pickup').value.trim(),
      destination: document.getElementById('destination').value.trim(),
      items,
      deliveryTime: document.getElementById('deliveryTime').value.trim(),
      notes: document.getElementById('notes').value.trim(),
    };
  }
  function clearValidationErrors() {
    if (!resultBox.classList.contains('error')) return;
    resultBox.textContent = '';
    resultBox.hidden = true;
    resultBox.className = 'form-result';
  }
  function displayValidationErrors(errors, itemIds = [], canApply = () => true) {
    let firstError = null;
    for (const issue of errors || []) {
      const key = issueFieldKey(issue, itemIds);
      const resolvedKey = key || 'items';
      if (!canApply(resolvedKey)) continue;
      setFieldStatus(resolvedKey, 'rejected', issue.message || statusPresentation.rejected.message);
      if (!firstError && resolvedKey !== 'items') firstError = fieldParts(resolvedKey)?.feedback;
      if (resolvedKey === 'items' && !firstError) firstError = fieldParts('items')?.feedback;
    }
    if (firstError) {
      firstError.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const key = firstError.dataset.feedbackFor ? firstError.dataset.feedbackFor : null;
      const controls = key ? [document.getElementById(key)] : [...itemsList.querySelectorAll('.item-card')].flatMap((card) => [...card.querySelectorAll('input, textarea, select')]);
      controls.find(Boolean)?.focus({ preventScroll: true });
    }
  }
  function showSuccess(message) { resultBox.textContent = message; resultBox.classList.add('success'); resultBox.hidden = false; resultBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  function showError(message) { resultBox.textContent = message; resultBox.classList.add('error'); resultBox.hidden = false; resultBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  function showLinkedQuote(quote) {
    if (!quote || !Number.isInteger(quote.quoteVersion) || quote.quoteVersion <= lastDisplayedQuoteVersion || typeof quote.reply !== 'string' || !quote.reply) return;
    lastDisplayedQuoteVersion = quote.quoteVersion;
    showSuccess(quote.reply);
  }
  function fieldsForCompleteValidation(data) {
    const fields = new Set(['pickup', 'destination', 'deliveryTime']);
    if (data.notes) fields.add('notes');
    for (const item of data.items || []) {
      fields.add(`items[${item.id}].name`);
      fields.add(`items[${item.id}].quantity`);
      fields.add(`items[${item.id}].weight`);
      fields.add(`items[${item.id}].dimensions`);
    }
    return fields;
  }
  function writeItem(card, item) {
    if (!dirty.has(`items[${item.id}].name`)) card.querySelector('[data-field="name"]').value = item.name || '';
    if (!dirty.has(`items[${item.id}].quantity`)) card.querySelector('[data-field="quantity"]').value = item.quantity === undefined ? 1 : item.quantity ?? '';
    if (!dirty.has(`items[${item.id}].weight`)) {
      card.querySelector('[data-field="weight"]').value = item.weight ?? '';
      card.querySelector('[data-field="weightUnit"]').value = item.weightUnit || 'kg';
    }
    if (!dirty.has(`items[${item.id}].dimensions`)) {
      for (const key of ['length', 'width', 'height']) card.querySelector(`[data-dimension="${key}"]`).value = item.dimensions?.[key] ?? '';
    }
  }
  function applyServerDraft(draft, nextVersion, initial = false) {
    if (!initial && nextVersion < version) return false;
    serverDraft = structuredClone(draft);
    version = nextVersion;
    for (const field of topFields) {
      if (!initial && dirty.has(field)) continue;
      const resolution = draft.addressResolution?.[field];
      document.getElementById(field).value =
        resolution && resolution.status !== 'RESOLVED'
          ? resolution.rawAddress || ''
          : draft[field] || '';
    }
    const serverIds = new Set((draft.items || []).map((item) => item.id));
    for (const card of [...itemsList.querySelectorAll('.item-card')]) {
      const id = card.dataset.itemId;
      if (serverIds.has(id)) continue;
      if (!dirty.has(`items[${id}].created`) && ![...dirty].some((key) => key.startsWith(`items[${id}].`))) card.remove();
    }
    for (const item of draft.items || []) {
      if (locallyRemoved.has(item.id)) continue;
      let card = [...itemsList.querySelectorAll('.item-card')].find((node) => node.dataset.itemId === item.id);
      if (!card) card = addCargoItem(item);
      else writeItem(card, item);
    }
    if (itemsList.children.length === 0) addCargoItem(null, false);
    updateCargoNumbers();
    return true;
  }
  function buildPatch() {
    const current = collectFormData();
    const patch = {};
    for (const field of topFields) {
      if (dirty.has(field) && current[field] !== (serverDraft?.[field] || '')) patch[field] = current[field];
    }
    const prior = new Map((serverDraft?.items || []).map((item) => [item.id, item]));
    if (locallyRemoved.size > 0) patch.removedItemIds = [...locallyRemoved];
    patch.items = current.items.filter((item) => !locallyRemoved.has(item.id)).flatMap((item) => {
      const old = prior.get(item.id);
      const entry = { id: item.id };
      if (dirty.has(`items[${item.id}].created`)) { entry.name = item.name; entry.quantity = item.quantity; }
      if (dirty.has(`items[${item.id}].name`) && item.name !== (old?.name || '')) entry.name = item.name;
      if (dirty.has(`items[${item.id}].quantity`) && item.quantity !== (old?.quantity === undefined ? 1 : old.quantity)) entry.quantity = item.quantity;
      if (dirty.has(`items[${item.id}].weight`) && (item.weight !== old?.weight || item.weightUnit !== old?.weightUnit)) {
        entry.weight = item.weight;
        entry.weightUnit = item.weightUnit;
      }
      if (dirty.has(`items[${item.id}].dimensions`) && JSON.stringify(item.dimensions) !== JSON.stringify(old?.dimensions ?? null)) entry.dimensions = item.dimensions;
      return Object.keys(entry).length > 1 ? [entry] : [];
    });
    if (patch.items.length === 0) delete patch.items;
    return patch;
  }
  function snapshotDirtyRevisions() {
    return new Map([...dirty].map((key) => [key, editRevision.get(key)]));
  }
  function clearAcceptedDirty(acceptedFields, submittedRevisions) {
    const accepted = new Set(acceptedFields || []);
    for (const field of accepted) {
      if (editRevision.get(field) !== submittedRevisions.get(field)) continue;
      dirty.delete(field);
      editRevision.delete(field);
    }
    for (const id of [...locallyRemoved]) {
      const key = `items[${id}].removed`;
      if (accepted.has(key) && editRevision.get(key) === submittedRevisions.get(key)) {
        locallyRemoved.delete(id);
        dirty.delete(key);
        editRevision.delete(key);
      }
    }
    for (const key of [...dirty]) {
      const createdMatch = /^items\[([^\]]+)\]\.created$/u.exec(key);
      if (!createdMatch || ![...accepted].some((field) => field.startsWith(`items[${createdMatch[1]}].`) && field !== key)) continue;
      if (editRevision.get(key) === submittedRevisions.get(key)) {
        dirty.delete(key);
        editRevision.delete(key);
      }
    }
  }
  async function loadLinkedDraft(initial = false) {
    const response = await fetch(`/api/forms/express/session/${encodeURIComponent(token)}`, { cache: 'no-store' });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.status !== 'ACTIVE') throw new Error(result.error || 'FORM_SESSION_EXPIRED');
    const applied = applyServerDraft(result.draft, result.version, initial);
    if (applied) applyValidationState(result.validation, (result.draft?.items || []).map((item) => item.id), { clearStale: true });
    if (Array.isArray(result.quoteHistory)) {
      const latest = result.quoteHistory.at(-1);
      if (latest?.draftVersion === result.version) showLinkedQuote(latest);
    }
    return { ...result, applied };
  }
  async function pollLinkedDraft() {
    if (!token || closed || document.visibilityState !== 'visible') return;
    try {
      const result = await loadLinkedDraft(false);
      if (result.status === 'ACTIVE') status('Đã đồng bộ với phiên chat.', 'success');
    } catch { closed = true; submitButton.disabled = true; status('Liên kết form đã hết hạn hoặc phiên chat đã kết thúc. Vui lòng xin một form mới.', 'error'); }
  }
  async function submitLinkedForm() {
    const patch = buildPatch();
    const hasTopLevelChanges = Object.keys(patch).some((key) => key === 'pickup' || key === 'destination' || key === 'deliveryTime' || key === 'notes');
    const hasItemChanges = Array.isArray(patch.items) && patch.items.length > 0;
    const hasRemovals = Array.isArray(patch.removedItemIds) && patch.removedItemIds.length > 0;
    if (!hasTopLevelChanges && !hasItemChanges && !hasRemovals) {
      status('Chưa có thay đổi mới để lưu.', '');
      return;
    }
    const submittedRevisions = snapshotDirtyRevisions();
    const submittedFields = setPendingFieldsFromPatch(patch);
    const previousStatuses = markPending(submittedFields);
    let response;
    let result;
    try {
      response = await fetch(`/api/forms/express/session/${encodeURIComponent(token)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version, patch }),
      });
      result = await response.json().catch(() => ({}));
    } catch {
      restorePending(submittedFields, previousStatuses, submittedRevisions);
      status('Chưa thể xác nhận kết quả lưu do lỗi kết nối. Nội dung của bạn vẫn được giữ lại; vui lòng thử lại.', 'error');
      return;
    }
    if (response.status === 409) {
      applyServerDraft(result.draft, result.version, false);
      restorePending(submittedFields, previousStatuses, submittedRevisions);
      status('Draft đã được cập nhật ở phiên chat. Nội dung bạn đang sửa được giữ lại; hãy kiểm tra và nhấn lưu lại.', 'error');
      return;
    }
    if (response.status === 410) {
      restorePending(submittedFields, previousStatuses, submittedRevisions);
      closed = true;
      submitButton.disabled = true;
      showError('Liên kết form đã hết hạn hoặc phiên chat đã kết thúc.');
      return;
    }
    if (!response.ok) {
      restorePending(submittedFields, previousStatuses, submittedRevisions);
      throw new Error('FORM_PATCH_FAILED');
    }
    const applied = applyServerDraft(result.draft, result.version, false);
    if (!applied) {
      restorePending(submittedFields, previousStatuses, submittedRevisions);
      status('Phiên chat đã có dữ liệu mới hơn. Nội dung bạn đang sửa vẫn được giữ lại; hãy kiểm tra rồi lưu lại.', 'error');
      return;
    }
    const patchItemIds = (patch.items || []).map((item) => item.id);
    const serverItemIds = (result.draft?.items || []).map((item) => item.id);
    const rejected = new Map();
    for (const issue of result.rejected || []) {
      const key = issueFieldKey(issue, patchItemIds);
      if (key) rejected.set(key, issue.message);
    }
    for (const issue of result.validation?.rejected || []) {
      const key = issueFieldKey(issue, serverItemIds);
      if (key) rejected.set(key, issue.message);
    }
    const unchanged = (key) => editRevision.get(key) === submittedRevisions.get(key);
    const acceptedOnSave = new Set((result.acceptedFields || [])
      .map((field) => canonicalFieldKey(field, patchItemIds))
      .filter((field) => field && !rejected.has(field)));
    const acceptedForValidation = validationAcceptedKeys(result.validation, serverItemIds);
    const safeAcceptedFields = (result.acceptedFields || []).filter((field) => {
      const key = canonicalFieldKey(field, patchItemIds);
      return !key || !rejected.has(key);
    });
    clearAcceptedDirty(safeAcceptedFields, submittedRevisions);
    applyServerDraft(result.draft, result.version, false);
    applyValidationState(result.validation, serverItemIds, { clearStale: true, canApply: unchanged });
    displayValidationErrors(result.rejected || [], patchItemIds, unchanged);
    displayValidationErrors(result.validation?.rejected || [], serverItemIds, unchanged);
    for (const fieldKey of submittedFields) {
      if (!unchanged(fieldKey)) continue;
      if (rejected.has(fieldKey)) {
        setFieldStatus(fieldKey, 'rejected', rejected.get(fieldKey));
      } else if (acceptedOnSave.has(fieldKey)) {
        setFieldStatus(fieldKey, 'accepted', acceptedForValidation.has(fieldKey)
          ? 'Đã lưu và hợp lệ.'
          : 'Đã lưu dữ liệu; chưa có xác nhận hợp lệ cho trường này.');
      } else if (dirty.has(fieldKey)) {
        setFieldStatus(fieldKey, 'dirty');
      } else {
        setFieldStatus(fieldKey, 'neutral');
      }
    }
    showLinkedQuote(result.quote);
    if (!result.quote && Array.isArray(result.quoteHistory)) {
      const latest = result.quoteHistory.at(-1);
      if (latest?.draftVersion === result.version) showLinkedQuote(latest);
    }
    const savedCount = [...submittedFields].filter((field) => acceptedOnSave.has(field) && !rejected.has(field) && unchanged(field)).length;
    const rejectedCount = rejected.size;
    if (result.validation?.status === 'VALID' && rejectedCount === 0) {
      let summary = token
        ? 'Thông tin đã được lưu. Anh/chị quay lại hội thoại để xác nhận thông tin vận chuyển trước khi nhận báo giá.'
        : 'Thông tin vận chuyển đã đầy đủ và hợp lệ.';
      if (result.quote?.status === 'SUCCESS') {
        summary += result.quoteDelivery === 'SENT'
          ? ' Báo giá đã được gửi qua Zalo.'
          : result.quoteDelivery === 'WEB_POLLING'
            ? ' Backend đã tạo báo giá; báo giá sẽ hiển thị trong form.'
            : ' Backend đã tạo báo giá; trạng thái gửi qua Zalo chưa được xác nhận.';
      }
      status(summary, 'success');
    } else {
      const savedMessage = `Đã lưu thành công ${savedCount} trường.`;
      const rejectedMessage = rejectedCount
        ? ` ${rejectedCount} trường cần chỉnh sửa theo hướng dẫn bên dưới.`
        : ' Vẫn còn thông tin cần bổ sung hoặc xác thực.';
      status(savedMessage + rejectedMessage, rejectedCount ? 'error' : 'success');
    }
  }
  async function submitForm(event) {
    event.preventDefault();
    if (closed) return;
    clearValidationErrors();
    submitButton.disabled = true;
    submitButton.textContent = token ? 'Đang đồng bộ...' : 'Đang kiểm tra...';
    try {
      if (token) { await submitLinkedForm(); return; }
      const data = collectFormData();
      const itemIds = data.items.map((item) => item.id);
      const pendingFields = fieldsForCompleteValidation(data);
      const previousStatuses = markPending(pendingFields);
      const submittedRevisions = snapshotDirtyRevisions();
      const unchanged = (key) => editRevision.get(key) === submittedRevisions.get(key);
      let response;
      let result;
      try {
        response = await fetch('/api/forms/express/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        result = await response.json().catch(() => ({}));
      } catch {
        restorePending(pendingFields, previousStatuses);
        showError('Chưa thể xác nhận kết quả do lỗi kết nối. Dữ liệu vẫn còn trên form; vui lòng thử lại.');
        return;
      }
      if (response.status === 413) {
        restorePending(pendingFields, previousStatuses);
        showError('Dữ liệu gửi lên quá lớn. Vui lòng rút gọn nội dung rồi thử lại.');
        return;
      }
      if (!response.ok && response.status !== 422) {
        restorePending(pendingFields, previousStatuses);
        throw new Error('FORM_REQUEST_FAILED');
      }
      const validation = { accepted: result.accepted, rejected: result.rejected || [], status: result.status };
      const applied = applyValidationState(validation, itemIds, { clearStale: true, canApply: unchanged });
      displayValidationErrors(result.rejected || [], itemIds, unchanged);
      for (const field of pendingFields) {
        if (!unchanged(field)) continue;
        if (applied.rejectedByField.has(field)) continue;
        if (applied.accepted.has(field)) setFieldStatus(field, 'accepted', 'Đã xác thực hợp lệ. Bản thử nghiệm chưa lưu thông tin.');
        else restorePending(new Set([field]), previousStatuses);
      }
      const acceptedCount = [...pendingFields].filter((field) => applied.accepted.has(field) && !applied.rejectedByField.has(field) && unchanged(field)).length;
      const rejectedCount = applied.rejectedByField.size;
      if (result.status === 'VALID' && rejectedCount === 0) {
        showSuccess('Thông tin vận chuyển đã đầy đủ và hợp lệ. Đây là bản kiểm tra, chưa lưu hoặc tạo đơn hàng.');
      } else {
        status(`Đã xác thực hợp lệ ${acceptedCount} trường. ${rejectedCount} trường cần chỉnh sửa theo hướng dẫn bên dưới.`, 'error');
      }
    } catch {
      showError('Không thể lưu hoặc kiểm tra thông tin. Vui lòng thử lại.');
    }
    finally { if (!closed) { submitButton.disabled = false; submitButton.textContent = token ? 'Lưu thông tin' : 'Gửi yêu cầu'; } }
  }

  for (const field of topFields) {
    const input = document.getElementById(field);
    input.addEventListener('input', () => markDirty(field));
    input.addEventListener('change', () => markDirty(field));
  }
  addButton.addEventListener('click', () => addCargoItem());
  form.addEventListener('submit', submitForm);
  if (token) {
    submitButton.textContent = 'Lưu thông tin';
    loadLinkedDraft(true).then(() => {
      status('Form đã nối với phiên chat. Thông tin được đồng bộ khi bạn lưu.', 'success');
      const pollTimer = window.setInterval(pollLinkedDraft, 3_000);
      window.addEventListener('pagehide', () => window.clearInterval(pollTimer), { once: true });
    }).catch(() => { closed = true; submitButton.disabled = true; status('Liên kết form không hợp lệ hoặc phiên chat đã kết thúc. Vui lòng xin một form mới.', 'error'); });
  } else addCargoItem();
})();
