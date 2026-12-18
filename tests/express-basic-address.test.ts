import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { adaptExpressDraftToPricing } from '../src/chatbot/express-basic/pricing/adapter';
import { resolveProvinceFromAddress } from '../src/shared/data/vnAdministrative';
import { calculateDCExpressPriceFromShippingInfo } from '../src/modules/pricing/engine';
import { validateExpressForm } from '../src/modules/forms/express/validator';
import type { ExpressBasicDraft, ExpressBasicSession } from '../src/chatbot/express-basic/types';

const fullDraft = (): ExpressBasicDraft => ({
  pickup: '', destination: '',
  items: [{ id: 'item-1', name: 'Hồ sơ', quantity: 1, weight: 1, weightUnit: 'kg', dimensions: null }],
  deliveryTime: 'Chiều mai', notes: '', senderName: null, senderPhone: null, receiverName: null, receiverPhone: null,
});

const sessionFor = (draft: ExpressBasicDraft): ExpressBasicSession => ({
  sessionId: 'address-test', owner: { channel: 'WEB_TEST', experimentId: 'address-test' },
  experimentId: 'address-test', formSent: false, formToken: null, draftVersion: 0, status: 'ACTIVE', draft,
  history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0,
});

test('preserves Giao Thủy, Nam Định exactly and resolves only its province without Gemini', async () => {
  let calls = 0;
  const raw = 'Giao Thủy, Nam Định';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async (_system, input) => {
    calls++;
    assert.deepEqual(input, { address: raw, history: [] });
    return { value: { detailSufficient: true, detailRequirement: '' }, detail: {} };
  });
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.rawAddress, raw);
  assert.equal(result.state.normalizedAddress, raw);
  assert.equal(result.state.city, 'Nam Định');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 1);
  assert.equal(calls, 1);
  assert.equal(result.state.detailValidation?.status, 'VALID');
});

test('preserves 293 phố Vọng, Hà Nội; ward and district details are not required', async () => {
  const raw = '293 phố Vọng, Hà Nội';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => ({ value: { detailSufficient: true, detailRequirement: '' }, detail: {} }));
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.city, 'Hà Nội');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 1);
});

test('ordinary text address 293 phố Vọng, HN is preserved without Maps display formatting', async () => {
  const raw = '293 phố Vọng, HN';
  const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => ({ value: { detailSufficient: true, detailRequirement: '' }, detail: {} }));
  assert.equal(result.valueToSave, raw);
  assert.equal(result.state.rawAddress, raw);
  assert.equal(result.state.normalizedAddress, raw);
  assert.equal(result.state.city, 'Hà Nội');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 1);
});

test('stores address when province is unknown and asks only for province/city', async () => {
  const raw = '293 phố Vọng';
  const draft = fullDraft();
  const resolution = await resolveExpressBasicAddress(draft, 'pickup', raw, 'CHAT');
  const session = sessionFor(draft);
  const updated = updateDraft(session, { pickup: resolution.valueToSave }, 'CHAT', { pickup: resolution.state });

  assert.equal(updated.draft.pickup, raw);
  assert.equal(updated.draft.items[0].name, 'Hồ sơ');
  assert.equal(updated.draft.addressResolution?.pickup?.city, null);
  assert.ok(updated.validation.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
  assert.equal(validateExpressDraft(updated.draft).status, 'NEED_CLARIFICATION');
});

test('province-only text resolves the city candidate while common road names do not imply one', () => {
  assert.equal(resolveProvinceFromAddress('Hà Nội').city, 'Hà Nội');
  assert.equal(resolveProvinceFromAddress('Hải Phòng').city, 'Hải Phòng');
  assert.equal(resolveProvinceFromAddress('Nam Định').city, 'Nam Định');
  assert.equal(resolveProvinceFromAddress('Nguyễn Trãi').city, null);
  assert.equal(resolveProvinceFromAddress('293 phố Vọng').city, null);
});

test('partial city information does not reject other valid form fields', () => {
  const result = validateExpressForm({
    ...fullDraft(), pickup: '293 phố Vọng', destination: 'Hải Phòng',
  });
  assert.equal(result.accepted.destination && (result.accepted.destination as any).city, 'Hải Phòng');
  assert.equal(result.accepted['items[0].name'], 'Hồ sơ');
  assert.ok(result.rejected.some((issue) => issue.field === 'pickup' && issue.code === 'PROVINCE_REQUIRED'));
});

test('Google Maps place data resolves province without requiring a ward and preserves the original URL', async () => {
  const raw = 'https://www.google.com/maps/place/Phuong+Me+Tri,+Quan+Nam+Tu+Liem,+Ha+Noi';
  const result = await resolveExpressBasicAddress(fullDraft(), 'destination', raw, 'FORM');
  const displayed = `${raw} (Phuong Me Tri, Quan Nam Tu Liem, Ha Noi)`;
  assert.equal(result.valueToSave, displayed);
  assert.equal(result.state.rawAddress, displayed);
  assert.equal(result.state.normalizedAddress, displayed);
  assert.equal(result.state.city, 'Hà Nội');
  assert.equal(result.state.status, 'RESOLVED');
  assert.equal(result.geminiCalls, 0);
});

test('short Maps URLs expand using the current parser, but keep URL as the address', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/address-test';
  const expanded = 'https://www.google.com/maps/place/H%C3%A0+N%E1%BB%99i/@21.018,105.784,17z';
  let requests = 0;
  globalThis.fetch = (async (_input, init) => {
    requests++;
    assert.equal(init?.method, 'HEAD');
    return new Response(null, { status: 302, headers: { location: expanded } });
  }) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => {
      throw new Error('Maps URL resolution must not call Gemini');
    });
    assert.equal(requests, 1);
    const displayed = `${raw} (Hà Nội)`;
    assert.equal(result.valueToSave, displayed);
    assert.equal(result.state.rawAddress, displayed);
    assert.equal(result.state.normalizedAddress, displayed);
    assert.equal(result.state.city, 'Hà Nội');
    assert.equal(result.state.source, 'GOOGLE_MAPS_RULE_BASE');
    assert.equal(result.geminiCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('An Viet short link does not infer Hanoi from coordinates and may use its place text as fallback', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/qg2pbKkZLvYfCabBA';
  const expanded = 'https://www.google.com/maps/place/B%E1%BB%87nh+Vi%E1%BB%87n+%C4%90a+Khoa+An+Vi%E1%BB%87t/@20.9967994,105.8407837,15z/data=!4m6!3m5!1s0x3135ad41926e395b:0xbea94536706a6300!8m2!3d20.997138!4d105.8422992!16s%2Fg%2F11sx4p_gcr';
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: expanded } })) as typeof fetch;
  let calls = 0;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => {
      calls++;
      throw new Error('Google Maps resolution must not call Gemini');
    });
    assert.equal(result.valueToSave, `${raw} (Bệnh Viện Đa Khoa An Việt)`);
    assert.equal(result.state.normalizedAddress, result.valueToSave);
    assert.equal(result.state.city, null);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.state.reason, 'PROVINCE_REQUIRED');
    assert.equal(result.geminiCalls, 1);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Hà Đông Hải Phòng link resolves only the province, never a guessed ward or district', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/TnYSzkWaC3hnKVm98';
  const expanded = 'https://www.google.com/maps/place/H%C3%A0+%C4%91%C3%B4ng+h%E1%BA%A3i+ph%C3%B2ng/@20.821785,106.4641698,15.31z/data=!4m6!3m5!1s0x3135890015f0e279:0x900df5fb444dace!8m2!3d20.8240604!4d106.4665059';
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: expanded } })) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'destination', raw, 'CHAT');
    assert.equal(result.valueToSave, `${raw} (Hà đông hải phòng)`);
    assert.equal(result.state.normalizedAddress, result.valueToSave);
    assert.equal(result.state.city, 'Hải Phòng');
    assert.equal(result.state.status, 'RESOLVED');
    assert.equal(result.state.source, 'GOOGLE_MAPS_RULE_BASE');
    assert.equal(result.geminiCalls, 0);
    assert.doesNotMatch(result.state.normalizedAddress || '', /Đằng Hải|Hải An/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('viewport-only Maps coordinates are not used to infer province', async () => {
  const viewport = await resolveExpressBasicAddress(fullDraft(), 'pickup', 'https://www.google.com/maps/@21.018,105.784,17z', 'FORM');
  assert.equal(viewport.valueToSave, 'https://www.google.com/maps/@21.018,105.784,17z');
  assert.equal(viewport.state.city, null);
  assert.equal(viewport.state.reason, 'PROVINCE_REQUIRED');
  assert.equal(viewport.state.normalizedAddress, viewport.valueToSave);
  assert.equal(viewport.geminiCalls, 0);
});

test('unresolved short Maps link stays unchanged and never falls back to Gemini', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/45z7ciywc5kqX7bm9';
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  let calls = 0;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'pickup', raw, 'CHAT', async () => {
      calls++;
      return { value: { address: '293 phố Vọng, phường Đồng Tâm, Hà Nội' }, detail: {} };
    });
    assert.equal(result.valueToSave, raw);
    assert.equal(result.state.rawAddress, raw);
    assert.equal(result.state.city, null);
    assert.equal(result.state.source, 'GOOGLE_MAPS_UNRESOLVED');
    assert.equal(result.state.reason, 'PROVINCE_REQUIRED');
    assert.equal(result.geminiCalls, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('short Maps expansion timeout preserves URL and requests province without calling Gemini', async () => {
  const originalFetch = globalThis.fetch;
  const raw = 'https://maps.app.goo.gl/timeout';
  globalThis.fetch = (async () => { throw new DOMException('The operation was aborted', 'AbortError'); }) as typeof fetch;
  let calls = 0;
  try {
    const result = await resolveExpressBasicAddress(fullDraft(), 'destination', raw, 'CHAT', async () => {
      calls++;
      throw new Error('Maps expansion failure must not call Gemini');
    });
    assert.equal(result.valueToSave, raw);
    assert.equal(result.state.normalizedAddress, raw);
    assert.equal(result.state.city, null);
    assert.equal(result.state.reason, 'PROVINCE_REQUIRED');
    assert.equal(result.geminiCalls, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('customer can clarify province for a stored Maps URL without replacing it', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  const draft = fullDraft();
  const raw = 'https://maps.app.goo.gl/unknown';
  try {
    const initial = await resolveExpressBasicAddress(draft, 'pickup', raw, 'CHAT');
    const session = sessionFor(draft);
    const first = updateDraft(session, { pickup: initial.valueToSave }, 'CHAT', { pickup: initial.state });
    const clarified = await resolveExpressBasicAddress(first.draft, 'pickup', 'Hà Nội', 'CHAT');
    const second = updateDraft(session, { pickup: clarified.valueToSave }, 'CHAT', { pickup: clarified.state });
    assert.equal(second.draft.pickup, raw);
    assert.equal(second.draft.addressResolution?.pickup?.rawAddress, raw);
    assert.equal(second.draft.addressResolution?.pickup?.city, 'Hà Nội');
    assert.equal(second.draft.addressResolution?.pickup?.status, 'RESOLVED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('changing a Maps URL resolves the new city rather than carrying the prior city', async () => {
  const originalFetch = globalThis.fetch;
  const oldRaw = 'https://maps.app.goo.gl/old';
  const newRaw = 'https://maps.app.goo.gl/new';
  globalThis.fetch = (async (input) => {
    const raw = String(input);
    const location = raw === oldRaw
      ? 'https://www.google.com/maps/place/H%C3%A0+N%E1%BB%99i'
      : 'https://www.google.com/maps/place/H%E1%BA%A3i+Ph%C3%B2ng';
    return new Response(null, { status: 302, headers: { location } });
  }) as typeof fetch;
  try {
    const first = await resolveExpressBasicAddress(fullDraft(), 'pickup', oldRaw, 'CHAT');
    const draft = fullDraft();
    const session = sessionFor(draft);
    updateDraft(session, { pickup: first.valueToSave }, 'CHAT', { pickup: first.state });
    const changed = await resolveExpressBasicAddress(session.draft, 'pickup', newRaw, 'CHAT');
    assert.equal(changed.valueToSave, `${newRaw} (Hải Phòng)`);
    assert.equal(changed.state.rawAddress, changed.valueToSave);
    assert.equal(changed.state.city, 'Hải Phòng');
    assert.equal(changed.state.status, 'RESOLVED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('changing an address replaces its old city; no stale city is reused', async () => {
  const draft = fullDraft();
  const initial = await resolveExpressBasicAddress(draft, 'pickup', '293 phố Vọng, Hà Nội', 'CHAT');
  const first = updateDraft(sessionFor(draft), { pickup: initial.valueToSave }, 'CHAT', { pickup: initial.state });
  const changed = await resolveExpressBasicAddress(first.draft, 'pickup', '293 phố Vọng, Hải Phòng', 'CHAT');
  const session = sessionFor(first.draft);
  const update = updateDraft(session, { pickup: changed.valueToSave }, 'CHAT', { pickup: changed.state });
  assert.equal(update.draft.pickup, '293 phố Vọng, Hải Phòng');
  assert.equal(update.draft.addressResolution?.pickup?.city, 'Hải Phòng');
});

test('adding a city keeps the collected street address and makes the draft priceable', async () => {
  const draft = fullDraft();
  const unknown = await resolveExpressBasicAddress(draft, 'pickup', '293 phố Vọng', 'CHAT', async () => ({ value: { city: null, detailSufficient: false, detailRequirement: 'Bổ sung địa điểm cụ thể.' }, detail: {} }));
  const savedUnknown = updateDraft(sessionFor(draft), { pickup: unknown.valueToSave }, 'CHAT', { pickup: unknown.state });
  const cityAdded = await resolveExpressBasicAddress(savedUnknown.draft, 'pickup', '293 phố Vọng, Hà Nội', 'CHAT', async () => ({ value: { detailSufficient: true, detailRequirement: '' }, detail: {} }));
  const session = sessionFor(savedUnknown.draft);
  const updated = updateDraft(session, { pickup: cityAdded.valueToSave }, 'CHAT', { pickup: cityAdded.state });
  assert.equal(updated.draft.pickup, '293 phố Vọng, Hà Nội');
  assert.equal(updated.draft.addressResolution?.pickup?.city, 'Hà Nội');
  assert.equal(validateExpressDraft(updated.draft).rejected.some((issue) => issue.field === 'pickup'), false);
});

test('a city-only clarification preserves the already-collected street address', async () => {
  const draft = fullDraft();
  draft.pickup = '293 phố Vọng';
  draft.destination = 'Hải Phòng';
  const resolution = await resolveExpressBasicAddress(draft, 'pickup', 'Hà Nội', 'CHAT', async () => ({ value: { detailSufficient: true, detailRequirement: '' }, detail: {} }));
  assert.equal(resolution.valueToSave, '293 phố Vọng');
  assert.equal(resolution.state.rawAddress, '293 phố Vọng');
  assert.equal(resolution.state.city, 'Hà Nội');
  const session = sessionFor(draft);
  updateDraft(session, { pickup: resolution.valueToSave }, 'CHAT', { pickup: resolution.state });
  assert.equal(adaptExpressDraftToPricing(session.draft).ok, true);
});

test('pricing receives only city fields and the three Hanoi address detail levels calculate identically', () => {
  const addresses = [
    '293 phố Vọng, Hà Nội',
    '293 phố Vọng, phường Đồng Tâm, Hà Nội',
    'Hà Nội',
  ];
  const prices = addresses.map((pickup) => {
    const draft = fullDraft();
    draft.pickup = pickup;
    draft.destination = 'Hải Phòng';
    const adapted = adaptExpressDraftToPricing(draft);
    if (!adapted.ok) throw new Error(adapted.reason);
    assert.equal(adapted.shippingInfo.sender.address, pickup);
    assert.equal(adapted.shippingInfo.sender.city, 'Hà Nội');
    assert.equal(adapted.shippingInfo.receiver.city, 'Hải Phòng');
    const quote = calculateDCExpressPriceFromShippingInfo(adapted.shippingInfo);
    assert.equal(quote.hasStandardPrice, true);
    return quote.recommendedServices.map((service) => service.customerQuoteVnd);
  });
  assert.deepEqual(prices[0], prices[1]);
  assert.deepEqual(prices[1], prices[2]);
});

test('pricing adapter refuses an unresolved city without discarding collected address', () => {
  const draft = fullDraft();
  draft.pickup = '293 phố Vọng';
  draft.destination = 'Hải Phòng';
  const result = adaptExpressDraftToPricing(draft);
  assert.deepEqual(result, { ok: false, reason: 'PROVINCE_REQUIRED' });
  assert.equal(draft.pickup, '293 phố Vọng');
});
