import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { formatGoogleMapsDisplayAddress, removeLeadingPlusCode } from '../src/chatbot/express-basic/info/address-display';
import { createEmptyDraft, updateDraft, validateExpressDraft } from '../src/chatbot/express-basic/draft';
import { validateExpressForm } from '../src/modules/forms/express/validator';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';

const shortLink = 'https://maps.app.goo.gl/9m54WZwgPjLnx3BR6';
const mapTarget = 'https://www.google.com/maps/place/An+D%C6%B0%C6%A1ng+H%E1%BA%A3i+Ph%C3%B2ng/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343';
const goodVietmap = [{
  display: '7PG8VH5M+6X Phường An Hải,Thành phố Hải Phòng',
  boundaries: [{ type: 0, name: 'Hải Phòng' }],
}];

function mockMapsAndVietmap(options: {
  vietmapStatus?: number;
  vietmapBody?: unknown;
  noMapsRedirect?: boolean;
} = {}) {
  const originalFetch = globalThis.fetch;
  let mapsRequests = 0;
  let vietmapRequests = 0;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.app.goo.gl') {
      mapsRequests++;
      assert.equal(init?.method, 'HEAD');
      if (options.noMapsRedirect) return new Response(null, { status: 404 });
      return new Response(null, { status: 302, headers: { location: mapTarget } });
    }
    if (url.hostname === 'maps.vietmap.vn') {
      vietmapRequests++;
      assert.equal(init?.method, 'GET');
      assert.equal(url.pathname, '/api/reverse/v4');
      assert.equal(url.searchParams.get('lat'), '20.8580682');
      assert.equal(url.searchParams.get('lng'), '106.5849343');
      assert.equal(url.searchParams.get('display_type'), '5');
      assert.equal(url.searchParams.get('apikey'), 'test-vietmap-key');
      return new Response(JSON.stringify(options.vietmapBody ?? goodVietmap), {
        status: options.vietmapStatus ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected outbound request to ${url.hostname}`);
  }) as typeof fetch;
  return {
    counts: () => ({ mapsRequests, vietmapRequests }),
    restore: () => { globalThis.fetch = originalFetch; },
  };
}

function sessionFor() : ExpressBasicSession {
  return {
    sessionId: 'vietmap-test', owner: { channel: 'WEB_TEST', experimentId: 'vietmap-test' },
    experimentId: 'vietmap-test', formSent: false, formToken: null, draftVersion: 0,
    status: 'ACTIVE', draft: createEmptyDraft(), history: [], quoteHistory: [],
    pendingUpdateIssues: [], quoteDelivery: {}, createdAt: 0, updatedAt: 0,
  };
}

test('Google Maps selected PLACE coordinates resolve through Vietmap and preserve original short link', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const fetcher = mockMapsAndVietmap();
  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', shortLink, 'CHAT');
    assert.equal(result.valueToSave, `${shortLink} (An Dương Hải Phòng, Phường An Hải)`);
    assert.equal(result.state.rawAddress, result.valueToSave);
    assert.equal(result.state.normalizedAddress, result.valueToSave);
    assert.equal(result.state.googleMapsUrl, shortLink);
    assert.equal(result.state.placeName, 'An Dương Hải Phòng');
    assert.equal(result.state.vietmapAddress, goodVietmap[0].display);
    assert.equal(result.state.city, 'Hải Phòng');
    assert.equal(result.state.status, 'RESOLVED');
    assert.equal(result.state.source, 'VIETMAP_REVERSE_GEOCODING');
    assert.equal(result.state.apiVerified, true);
    assert.equal(result.geminiCalls, 0);
    assert.deepEqual(fetcher.counts(), { mapsRequests: 1, vietmapRequests: 1 });
  } finally {
    fetcher.restore();
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('missing Vietmap key skips API and uses Google Maps text Rule Base without claiming API verification', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  delete process.env.VIETMAP_API_KEY;
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('Vietmap request must not be made'); }) as typeof fetch;
  const placeUrl = 'https://www.google.com/maps/place/Hai+Phong/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343';
  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', placeUrl, 'CHAT');
    assert.equal(result.valueToSave, `${placeUrl} (Hai Phong)`);
    assert.equal(result.state.city, 'Hải Phòng');
    assert.equal(result.state.status, 'RESOLVED');
    assert.equal(result.state.source, 'GOOGLE_MAPS_RULE_BASE');
    assert.equal(result.state.apiVerified, false);
    assert.equal(result.geminiCalls, 0);
    assert.equal(calls, 0);
    assert.ok(result.traceSteps.some((step) => step.node === 'vietmap_reverse_geocoding' && step.reason === 'VIETMAP_API_KEY_MISSING'));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('Vietmap HTTP failure falls back to a resolvable Google Maps place name without Gemini', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const originalFetch = globalThis.fetch;
  let apiCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.vietmap.vn') {
      apiCalls++;
      return new Response('unavailable', { status: 503 });
    }
    throw new Error(`Unexpected request ${url.href}`);
  }) as typeof fetch;
  const placeUrl = 'https://www.google.com/maps/place/Hai+Phong/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343';
  let geminiCalls = 0;
  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', placeUrl, 'CHAT', async () => {
      geminiCalls++;
      throw new Error('Rule Base resolved the map place name');
    });
    assert.equal(apiCalls, 1);
    assert.equal(geminiCalls, 0);
    assert.equal(result.valueToSave, `${placeUrl} (Hai Phong)`);
    assert.equal(result.state.city, 'Hải Phòng');
    assert.equal(result.state.source, 'GOOGLE_MAPS_RULE_BASE');
    assert.equal(result.state.apiVerified, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('Vietmap failure falls back to Map text Rule Base, then verified Gemini only when Rule Base cannot resolve', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const originalFetch = globalThis.fetch;
  const genericTarget = 'https://www.google.com/maps/place/An+D%C6%B0%C6%A1ng/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343';
  let provinceCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.app.goo.gl') return new Response(null, { status: 302, headers: { location: genericTarget } });
    if (url.hostname === 'maps.vietmap.vn') return new Response('unavailable', { status: 503 });
    throw new Error(`Unexpected request ${init?.method} ${url.href}`);
  }) as typeof fetch;
  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', shortLink, 'CHAT', async (_prompt, input) => {
      provinceCalls++;
      assert.deepEqual(input, { address: 'An Dương', history: [] });
      return { value: { city: 'Hải Phòng' }, detail: {} };
    });
    assert.equal(result.state.city, 'Hải Phòng');
    assert.equal(result.state.source, 'GEMINI_PROVINCE');
    assert.equal(result.state.apiVerified, false);
    assert.equal(result.valueToSave, `${shortLink} (An Dương)`);
    assert.equal(result.geminiCalls, 1);
    assert.equal(provinceCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('viewport-only Google Maps links do not call Vietmap or province Gemini', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('viewport must not be reverse geocoded'); }) as typeof fetch;
  const url = 'https://www.google.com/maps/@21.018,105.784,17z';
  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', url, 'CHAT', async () => {
      throw new Error('viewport coordinates are not an address text fallback');
    });
    assert.equal(result.valueToSave, url);
    assert.equal(result.state.city, null);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.geminiCalls, 0);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('conflicting explicit Maps province and Vietmap province require clarification without model fallback', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  let provinceGeminiCalls = 0;
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.app.goo.gl') {
      return new Response(null, { status: 302, headers: {
        location: 'https://www.google.com/maps/place/Ha+Noi/@20.8580682,106.5849343,17z/data=!3d20.8580682!4d106.5849343',
      } });
    }
    if (url.hostname === 'maps.vietmap.vn') {
      return new Response(JSON.stringify(goodVietmap), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected request ${url.href}`);
  }) as typeof fetch;

  try {
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', shortLink, 'CHAT', async () => {
      provinceGeminiCalls++;
      throw new Error('Conflicting sources should ask the customer, not fall back to Gemini');
    });
    assert.equal(result.state.city, null);
    assert.equal(result.state.status, 'UNRESOLVED');
    assert.equal(result.state.source, 'MAPS_VIETMAP_CONFLICT');
    assert.equal(result.state.apiVerified, true);
    assert.equal(result.state.issue?.code, 'MAPS_PROVINCE_CONFLICT');
    assert.equal(result.geminiCalls, 0);
    assert.equal(provinceGeminiCalls, 0);
    assert.equal(result.valueToSave, `${shortLink} (Ha Noi)`);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('same resolved Google Maps URL reuses its state and does not call maps or Vietmap again', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const fetcher = mockMapsAndVietmap();
  try {
    const session = sessionFor();
    const first = await resolveExpressBasicAddress(session.draft, 'pickup', shortLink, 'CHAT');
    updateDraft(session, { pickup: first.valueToSave }, 'CHAT', { pickup: first.state });
    const before = fetcher.counts();
    const second = await resolveExpressBasicAddress(session.draft, 'pickup', shortLink, 'CHAT');
    assert.equal(second.valueToSave, first.valueToSave);
    assert.equal(second.state.city, 'Hải Phòng');
    assert.equal(second.state.apiVerified, true);
    assert.deepEqual(fetcher.counts(), before);
    assert.ok(second.traceSteps.some((step) => step.node === 'google_maps_cache'));
    assert.equal(validateExpressDraft(session.draft).rejected.some((issue) => issue.field === 'pickup'), false);
    const formValidation = validateExpressForm(
      { ...session.draft, pickup: session.draft.pickup },
      { pickup: session.draft.addressResolution?.pickup },
      { cargoPolicy: 'EXPRESS_BASIC' },
    );
    assert.equal(formValidation.rejected.some((issue) => issue.field === 'pickup'), false);
  } finally {
    fetcher.restore();
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('changing a Maps link invalidates the previous Vietmap province and replaces display metadata', async () => {
  const originalKey = process.env.VIETMAP_API_KEY;
  process.env.VIETMAP_API_KEY = 'test-vietmap-key';
  const originalFetch = globalThis.fetch;
  const oldLink = 'https://maps.app.goo.gl/old-place';
  const newLink = 'https://maps.app.goo.gl/new-place';
  const oldTarget = 'https://www.google.com/maps/place/Hanoi/@21.01,105.81,17z/data=!3d21.01!4d105.81';
  const newTarget = 'https://www.google.com/maps/place/Hai+Phong/@20.85,106.58,17z/data=!3d20.85!4d106.58';
  let vietmapCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'maps.app.goo.gl') {
      const target = url.pathname.includes('old-place') ? oldTarget : newTarget;
      return new Response(null, { status: 302, headers: { location: target } });
    }
    if (url.hostname === 'maps.vietmap.vn') {
      vietmapCalls++;
      const isOld = new URL(String(input)).searchParams.get('lat') === '21.01';
      return new Response(JSON.stringify([{
        display: isOld ? 'Hanoi Vietmap Address' : '7PG8VH5M+6X New HP Address',
        boundaries: [{ type: 0, name: isOld ? 'Hà Nội' : 'Hải Phòng' }],
      }]), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected request ${init?.method} ${url.href}`);
  }) as typeof fetch;
  try {
    const session = sessionFor();
    const first = await resolveExpressBasicAddress(session.draft, 'pickup', oldLink, 'CHAT');
    updateDraft(session, { pickup: first.valueToSave }, 'CHAT', { pickup: first.state });
    assert.equal(session.draft.addressResolution?.pickup?.city, 'Hà Nội');
    const second = await resolveExpressBasicAddress(session.draft, 'pickup', newLink, 'CHAT');
    updateDraft(session, { pickup: second.valueToSave }, 'CHAT', { pickup: second.state });
    assert.equal(vietmapCalls, 2);
    assert.equal(session.draft.pickup, `${newLink} (Hai Phong, New HP Address)`);
    assert.equal(session.draft.addressResolution?.pickup?.googleMapsUrl, newLink);
    assert.equal(session.draft.addressResolution?.pickup?.city, 'Hải Phòng');
    assert.equal(session.draft.addressResolution?.pickup?.apiVerified, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.VIETMAP_API_KEY;
    else process.env.VIETMAP_API_KEY = originalKey;
  }
});

test('Plus Code removal is strict and Maps formatting combines sources without duplicate places', () => {
  assert.equal(removeLeadingPlusCode('7PG8VH5M+6X Phường An Hải,Thành phố Hải Phòng'), 'Phường An Hải, Thành phố Hải Phòng');
  assert.equal(removeLeadingPlusCode('235 Trần Đại Nghĩa, Hà Nội'), '235 Trần Đại Nghĩa, Hà Nội');
  assert.equal(formatGoogleMapsDisplayAddress(shortLink, 'Nhà văn hoá Tổ Dân Phố Tự Lập', '7PG8VJ25+MF Phường An Dương,Thành phố Hải Phòng'), `${shortLink} (Nhà văn hoá Tổ Dân Phố Tự Lập, Phường An Dương, Thành phố Hải Phòng)`);
  assert.equal(formatGoogleMapsDisplayAddress(shortLink, 'An dương hải phòng', '7PG8VH5M+6X Phường An Hải, Thành phố Hải Phòng'), `${shortLink} (An dương hải phòng, Phường An Hải)`);
  assert.equal(formatGoogleMapsDisplayAddress(shortLink, 'Phường An Dương, Thành phố Hải Phòng', 'Phường An Dương,Thành phố Hải Phòng'), `${shortLink} (Phường An Dương, Thành phố Hải Phòng)`);
  assert.equal(formatGoogleMapsDisplayAddress(shortLink, null, '7PG8VH5M+6X Phường An Hải,Thành phố Hải Phòng'), `${shortLink} (Phường An Hải, Thành phố Hải Phòng)`);
  assert.equal(formatGoogleMapsDisplayAddress(shortLink, null, null), shortLink);
});
