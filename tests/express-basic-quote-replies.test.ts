import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQuoteReply, formatShippingSummary } from '../src/chatbot/express-basic/pricing/replies';
import type { QuoteRecord } from '../src/chatbot/express-basic/pricing/types';

const snapshot = {
  pickup: '293 phố Vọng, Hà Nội',
  destination: 'Thôn Tràng, Tam Đa, Vĩnh Bảo, Hải Phòng',
  items: [
    { id: 'a', name: 'Cam', quantity: 1, weight: 10, weightUnit: 'kg' as const, dimensions: null },
    { id: 'b', name: 'Quần áo', quantity: 1, weight: 5000, weightUnit: 'g' as const, dimensions: { length: 30, width: 20, height: 15 } },
  ],
  deliveryTime: 'Chiều mai',
  notes: 'Gọi trước khi đến',
};

function quote(quoteVersion: number, customerQuoteVnd: number, draftSnapshotValue = snapshot): QuoteRecord {
  return {
    quoteVersion, draftVersion: quoteVersion, status: 'SUCCESS', source: 'CHAT', draftSnapshot: draftSnapshotValue,
    services: [{ routeCode: 'HN-HP', serviceCode: 'EXPRESS', serviceName: 'Siêu tốc Cao tốc 5B', customerQuoteVnd, estimatedTransitTime: '2–4 giờ', chargeableWeightKg: 15 }],
    surcharges: [], changedFields: [], reply: '', createdAt: 0, expiresAt: null, pricingContextHash: 'test',
  };
}

test('shipping summary formats quote snapshot fields, item units, dimensions and total normalized weight', () => {
  const summary = formatShippingSummary(snapshot);
  assert.match(summary, /Điểm lấy hàng: 293 phố Vọng, Hà Nội/u);
  assert.match(summary, /Điểm giao hàng: Thôn Tràng, Tam Đa, Vĩnh Bảo, Hải Phòng/u);
  assert.match(summary, /• Cam: 1 kiện × 10 kg\/kiện\./u);
  assert.match(summary, /• Quần áo: 1 kiện × 5000 g\/kiện, 30 × 20 × 15 cm\/kiện\./u);
  assert.match(summary, /Tổng khối lượng: 15 kg/u);
  assert.match(summary, /Thời gian giao nhận: Chiều mai/u);
  assert.match(summary, /Ghi chú: Gọi trước khi đến/u);
});

test('quote reply uses its own draft snapshot and contains a single completed quote response', () => {
  const current = quote(2, 208_000, { ...snapshot, pickup: 'Điểm lấy của phiên bản mới' });
  const result = buildQuoteReply(current, quote(1, 200_000));
  assert.equal(result.kind, 'PRICE_INCREASED');
  assert.match(result.reply, /Điểm lấy của phiên bản mới/u);
  assert.doesNotMatch(result.reply, /293 phố Vọng/u);
  assert.match(result.reply, /giá dự kiến mới đã tăng/iu);
  assert.match(result.reply, /208\.000 đ/u);
  assert.equal(result.reply.split('\n').filter((line) => line.includes('Siêu tốc Cao tốc 5B')).length, 1);
});

test('optional values are omitted and total weight is omitted if any item lacks weight', () => {
  const summary = formatShippingSummary({ ...snapshot, pickup: '', destination: '', deliveryTime: '', notes: '', items: [snapshot.items[0], { ...snapshot.items[1], weight: null }] });
  assert.doesNotMatch(summary, /Điểm lấy hàng|Điểm giao hàng|Thời gian giao nhận|Ghi chú/u);
  assert.doesNotMatch(summary, /Tổng khối lượng/u);
});

test('summary shows package groups and multiplies per-package weight for the quoted snapshot', () => {
  const summary = formatShippingSummary({ ...snapshot, items: [
    { id: '1', name: 'Ô mai', quantity: 7, weight: 11, weightUnit: 'kg', dimensions: null },
    { id: '2', name: 'Ô mai', quantity: 1, weight: 3, weightUnit: 'kg', dimensions: null },
  ] });
  assert.match(summary, /Ô mai: 7 kiện × 11 kg\/kiện/u);
  assert.match(summary, /Ô mai: 1 kiện × 3 kg\/kiện/u);
  assert.match(summary, /Tổng số kiện: 8/u);
  assert.match(summary, /Tổng khối lượng: 80 kg/u);
});

test('Maps quote addresses show only the city resolved for the same original URL', () => {
  const pickup = 'https://maps.app.goo.gl/pickup';
  const destination = 'https://maps.app.goo.gl/destination';
  const draft = {
    ...snapshot,
    pickup,
    destination,
    addressResolution: {
      pickup: { rawAddress: pickup, normalizedAddress: pickup, city: 'Hà Nội', status: 'RESOLVED' as const, source: 'GOOGLE_MAPS_LOCAL_DATA' },
      destination: { rawAddress: destination, normalizedAddress: destination, city: 'Hải Phòng', status: 'RESOLVED' as const, source: 'GOOGLE_MAPS_LOCAL_DATA' },
    },
  };
  const summary = formatShippingSummary(draft);
  assert.match(summary, new RegExp(`${pickup.replaceAll('.', '\\.')} \\(Hà Nội\\)`, 'u'));
  assert.match(summary, new RegExp(`${destination.replaceAll('.', '\\.')} \\(Hải Phòng\\)`, 'u'));
});

test('quote formatting does not attach a stale city or current-draft city to another Maps URL', () => {
  const oldUrl = 'https://maps.app.goo.gl/old';
  const newUrl = 'https://maps.app.goo.gl/new';
  const oldQuoteDraft = {
    ...snapshot,
    pickup: oldUrl,
    addressResolution: {
      pickup: { rawAddress: oldUrl, normalizedAddress: oldUrl, city: 'Hải Phòng', status: 'RESOLVED' as const, source: 'GOOGLE_MAPS_LOCAL_DATA' },
    },
  };
  const currentDraft = {
    ...snapshot,
    pickup: newUrl,
    addressResolution: {
      pickup: { rawAddress: newUrl, normalizedAddress: newUrl, city: 'Hà Nội', status: 'RESOLVED' as const, source: 'GOOGLE_MAPS_LOCAL_DATA' },
    },
  };
  assert.match(formatShippingSummary(oldQuoteDraft), new RegExp(`${oldUrl.replaceAll('.', '\\.')} \\(Hải Phòng\\)`,'u'));
  assert.doesNotMatch(formatShippingSummary({ ...currentDraft, addressResolution: oldQuoteDraft.addressResolution }), /\(Hà Nội\)|\(Hải Phòng\)/u);
});
