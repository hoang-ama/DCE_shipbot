import './setup';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { formsRouter } from '../src/modules/forms/routes';
import {
  normalizeFormWeight,
  validQuantity,
  validDimensions,
  validateExpressForm,
} from '../src/modules/forms/express/validator';

const validBase = {
  pickup: 'Số 1 đường Đại Cồ Việt, Phường Bách Khoa, Quận Hai Bà Trưng, Hà Nội',
  destination: '123 đường Lạch Tray, Phường Lạch Tray, Quận Ngô Quyền, Hải Phòng',
  items: [{ name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
  deliveryTime: 'Chiều mai, khoảng 14h',
  notes: '',
};

let baseUrl = '';
let server: ReturnType<express.Express['listen']>;

before(async () => {
  const app = express();
  app.use(formsRouter);
  app.use(express.json({ limit: '25mb' }));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function issueCodes(input: unknown): string[] {
  return validateExpressForm(input).rejected.map((issue) => issue.code);
}

test('accepts one valid item and preserves normalized fields', () => {
  const result = validateExpressForm(validBase);
  assert.equal(result.status, 'VALID');
  assert.equal(result.accepted['items[0].weightKg'], 5);
  assert.equal((result.accepted.pickup as Record<string, unknown>).raw, validBase.pickup);
  assert.equal((result.accepted.pickup as Record<string, unknown>).apiVerified, false);
});

test('accepts multiple items independently and retains each weight and dimensions', () => {
  const result = validateExpressForm({
    ...validBase,
    items: [
      { name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: 15 } },
      { name: 'Quần áo', quantity: 1, weight: 2000, weightUnit: 'g', dimensions: null },
    ],
  });
  assert.equal(result.status, 'VALID');
  assert.equal(result.accepted['items[0].weightKg'], 5);
  assert.deepEqual(result.accepted['items[0].dimensions'], { length: 30, width: 20, height: 15 });
  assert.equal(result.accepted['items[1].weightKg'], 2);
});

test('accepts item name plus weight or all three dimensions', () => {
  assert.equal(validateExpressForm(validBase).status, 'VALID');
  const dimensionsOnly = validateExpressForm({
    ...validBase,
    items: [{ name: 'Hồ sơ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: { length: 25, width: 18, height: 2 } }],
  });
  assert.equal(dimensionsOnly.status, 'VALID');
});

test('normalizes supported weight units to kilograms, including decimals', () => {
  assert.equal(normalizeFormWeight(500, 'g'), 0.5);
  assert.equal(normalizeFormWeight(2.5, 'kg'), 2.5);
  assert.equal(normalizeFormWeight(3, 'lạng'), 0.3);
});

test('validates package quantities and computes total group weight without overwriting per-package weight', () => {
  assert.equal(validQuantity(1), true);
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'abc', null]) {
    assert.equal(validQuantity(value), false);
  }
  const result = validateExpressForm({
    ...validBase,
    items: [
      { name: 'Ô mai', quantity: 7, weight: 11, weightUnit: 'kg', dimensions: null },
      { name: 'Ô mai', quantity: 1, weight: 3, weightUnit: 'kg', dimensions: null },
    ],
  });
  assert.equal(result.status, 'VALID');
  assert.equal(result.accepted['items[0].quantity'], 7);
  assert.equal(result.accepted['items[0].weightKg'], 11);
  assert.equal(result.accepted['items[0].totalWeightKg'], 77);
  assert.equal(result.accepted['items[1].totalWeightKg'], 3);
  assert.equal((result.accepted['items[0].totalWeightKg'] as number) + (result.accepted['items[1].totalWeightKg'] as number), 80);
});

test('normalizes grouped grams to total kg and rejects missing or non-integer quantity', () => {
  const grouped = validateExpressForm({
    ...validBase,
    items: [{ name: 'Giấy', quantity: 8, weight: 500, weightUnit: 'g', dimensions: null }],
  });
  assert.equal(grouped.status, 'VALID');
  assert.equal(grouped.accepted['items[0].weightKg'], 0.5);
  assert.equal(grouped.accepted['items[0].totalWeightKg'], 4);
  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
    assert.ok(issueCodes({ ...validBase, items: [{ ...validBase.items[0], quantity }] }).includes('INVALID_QUANTITY'));
  }
  assert.ok(issueCodes({ ...validBase, items: [{ ...validBase.items[0], quantity: null }] }).includes('QUANTITY_REQUIRED'));
});

test('rejects zero, negative, non-number weights and unsupported units', () => {
  for (const weight of [0, -1, '5', Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = validateExpressForm({
      ...validBase,
      items: [{ name: 'Hoa quả', quantity: 1, weight, weightUnit: 'kg', dimensions: null }],
    });
    assert.ok(result.rejected.some((issue) => issue.field === 'items[0].weight'));
  }
  assert.equal(normalizeFormWeight(5, 'stone'), null);
});

test('accepts partial optional dimensions when weight is valid and permits null dimensions', () => {
  assert.equal(validDimensions(null), false);
  const partialWithWeight = validateExpressForm({
    ...validBase,
    items: [{ name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: null } }],
  });
  assert.equal(partialWithWeight.status, 'VALID');
  const absent = validateExpressForm({
    ...validBase,
    items: [{ name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
  });
  assert.equal(absent.status, 'VALID');

  const partialWithoutWeight = validateExpressForm({
    ...validBase,
    items: [{ name: 'Hoa quả', quantity: 1, weight: null, weightUnit: 'kg', dimensions: { length: 30, width: 20, height: null } }],
  });
  assert.ok(partialWithoutWeight.rejected.some((issue) => issue.code === 'DIMENSIONS_INCOMPLETE'));
});

test('rejects generic cargo name and requires item-level weight or dimensions', () => {
  const generic = validateExpressForm({
    ...validBase,
    items: [{ name: 'hàng hóa', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null }],
  });
  assert.ok(generic.rejected.some((issue) => issue.field === 'items[0].name'));
  const missing = validateExpressForm({
    ...validBase,
    items: [{ name: 'Hồ sơ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: null }],
  });
  assert.ok(missing.rejected.some((issue) => issue.code === 'CARGO_DETAILS_REQUIRED'));
});

test('Express Basic form cargo policy accepts weight without a descriptive name', () => {
  const accepted = validateExpressForm({
    ...validBase,
    items: [{ name: 'bưu phẩm', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }],
  }, undefined, { cargoPolicy: 'EXPRESS_BASIC' });
  assert.equal(accepted.status, 'VALID');
  assert.equal(accepted.accepted['items[0].weightKg'], 10);

  const noName = validateExpressForm({
    ...validBase,
    items: [{ name: '', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }],
  }, undefined, { cargoPolicy: 'EXPRESS_BASIC' });
  assert.equal(noName.status, 'VALID');
  assert.equal(noName.accepted['items[0].weightKg'], 10);
});

test('asks for city when a text address lacks it and keeps accepted item data', () => {
  const result = validateExpressForm({ ...validBase, pickup: '293 phố Vọng' });
  assert.ok(result.rejected.some((issue) => issue.field === 'pickup'));
  assert.ok(result.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
  assert.equal(result.accepted['items[0].weightKg'], 5);
});

test('does not fetch shortened or arbitrary links and requests clarification for an unresolved Maps URL', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('unexpected fetch');
  }) as typeof fetch;
  try {
    const mapResult = validateExpressForm({ ...validBase, pickup: 'https://maps.app.goo.gl/example' });
    assert.ok(mapResult.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
    const outside = validateExpressForm({ ...validBase, pickup: 'https://example.com/maps/place/address' });
    assert.ok(outside.rejected.some((issue) => issue.code === 'ADDRESS_URL_NOT_ALLOWED'));
    const insecure = validateExpressForm({ ...validBase, pickup: 'http://maps.google.com/maps?q=Hanoi' });
    assert.ok(insecure.rejected.some((issue) => issue.code === 'ADDRESS_URL_NOT_ALLOWED'));
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('requires clear delivery time and retains raw phrase plus Vietnam-relative date', () => {
  assert.ok(issueCodes({ ...validBase, deliveryTime: '' }).includes('DELIVERY_TIME_REQUIRED'));
  assert.ok(issueCodes({ ...validBase, deliveryTime: 'gấp' }).includes('DELIVERY_TIME_NEED_CLARIFICATION'));
  const accepted = validateExpressForm(validBase).accepted.deliveryTime as Record<string, unknown>;
  assert.equal(accepted.raw, 'Chiều mai, khoảng 14h');
  assert.match(String(accepted.date), /^\d{4}-\d{2}-\d{2}$/u);
});

test('rejects malformed payload structure, empty items, and more than twenty items', () => {
  assert.ok(issueCodes(null).includes('INVALID_PAYLOAD'));
  assert.ok(issueCodes({ ...validBase, items: [] }).includes('ITEMS_REQUIRED'));
  assert.ok(issueCodes({ ...validBase, items: Array.from({ length: 21 }, () => validBase.items[0]) }).includes('ITEM_LIMIT_EXCEEDED'));
  assert.ok(issueCodes({ ...validBase, items: 'not-an-array' }).includes('INVALID_ITEMS'));
});

test('one invalid item does not discard valid sibling items', () => {
  const result = validateExpressForm({
    ...validBase,
    items: [
      { name: 'Hoa quả', quantity: 1, weight: 5, weightUnit: 'kg', dimensions: null },
      { name: 'Hồ sơ', quantity: 1, weight: null, weightUnit: 'kg', dimensions: null },
    ],
  });
  assert.equal(result.status, 'NEED_CLARIFICATION');
  assert.equal(result.accepted['items[0].weightKg'], 5);
  assert.equal(result.accepted['items[0].name'], 'Hoa quả');
  assert.ok(result.rejected.some((issue) => issue.field === 'items[1].weight'));
});

test('serves form and static assets with privacy headers', async () => {
  for (const pathname of ['/form/express', '/form/express/style.css', '/form/express/form.js']) {
    const response = await fetch(`${baseUrl}${pathname}`);
    assert.equal(response.status, 200, pathname);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('validation endpoint returns 200 for valid data and 422 with field errors otherwise', async () => {
  const validResponse = await fetch(`${baseUrl}/api/forms/express/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBase),
  });
  assert.equal(validResponse.status, 200);
  assert.equal((await validResponse.json()).status, 'VALID');

  const invalidResponse = await fetch(`${baseUrl}/api/forms/express/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...validBase, pickup: '' }),
  });
  assert.equal(invalidResponse.status, 422);
  assert.equal((await invalidResponse.json()).status, 'NEED_CLARIFICATION');
});

test('endpoint rejects unsupported content type, malformed JSON, and oversized payloads', async () => {
  const unsupported = await fetch(`${baseUrl}/api/forms/express/validate`, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
  });
  assert.equal(unsupported.status, 415);

  const malformed = await fetch(`${baseUrl}/api/forms/express/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'INVALID_JSON');

  const oversized = await fetch(`${baseUrl}/api/forms/express/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ notes: 'x'.repeat(70_000) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, 'PAYLOAD_TOO_LARGE');
});
