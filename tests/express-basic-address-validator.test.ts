import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ADDRESS_COMBINED_VALIDATOR_SCHEMA,
  ADDRESS_COMBINED_VALIDATOR_SYSTEM,
  ADDRESS_DETAIL_VALIDATOR_SCHEMA,
  ADDRESS_DETAIL_VALIDATOR_SYSTEM,
  parseAddressCombinedResult,
  validateAddressCombined,
  validateAddressDetail,
} from '../src/chatbot/express-basic/info/address-validator';
import type { ModelCall } from '../src/chatbot/services/gemini-client';
import { resolveExpressBasicAddress } from '../src/chatbot/express-basic/info/address';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';

test('detail validator sends address and an empty history with its dedicated prompt and schema', async () => {
  let seen: unknown;
  const call: ModelCall = async (system, input, schema) => {
    seen = { system, input, schema };
    return { value: { detailSufficient: false, detailRequirement: 'Bổ sung số nhà hoặc tên địa điểm cụ thể.' }, detail: {} };
  };
  const output = await validateAddressDetail('Đường Nguyễn Trãi, Hà Nội', call);
  assert.deepEqual(seen, { system: ADDRESS_DETAIL_VALIDATOR_SYSTEM, input: { address: 'Đường Nguyễn Trãi, Hà Nội', history: [] }, schema: ADDRESS_DETAIL_VALIDATOR_SCHEMA });
  assert.deepEqual(output, { detailSufficient: false, detailRequirement: 'Bổ sung số nhà hoặc tên địa điểm cụ thể.', tokenUsage: null });
});

test('combined validator validates canonical province and keeps detail result independent', async () => {
  let seen: unknown;
  const call: ModelCall = async (system, input, schema) => {
    seen = { system, input, schema };
    return { value: { city: 'hai phong', detailSufficient: true, detailRequirement: '' }, detail: {} };
  };
  const output = await validateAddressCombined('18/20 Ngô Quyền', call);
  assert.deepEqual(seen, { system: ADDRESS_COMBINED_VALIDATOR_SYSTEM, input: { address: '18/20 Ngô Quyền', history: [] }, schema: ADDRESS_COMBINED_VALIDATOR_SCHEMA });
  assert.equal(output.city, 'Hải Phòng');
  assert.equal(output.detailSufficient, true);
  assert.equal(output.detailRequirement, '');
});

test('both address validators keep the latest three messages in order and redact phone numbers', async () => {
  const history = [
    { role: 'user' as const, content: 'oldest message' },
    { role: 'model' as const, content: 'bot message' },
    { role: 'user' as const, content: 'address 0912345678' },
    { role: 'model' as const, content: 'latest bot message' },
  ];
  const seen: unknown[] = [];
  const call: ModelCall = async (system, input) => {
    seen.push({ system, input });
    return { value: system === ADDRESS_DETAIL_VALIDATOR_SYSTEM
      ? { detailSufficient: true, detailRequirement: '' }
      : { city: null, detailSufficient: true, detailRequirement: '' }, detail: {} };
  };
  await validateAddressDetail('Phường Yên Hòa, Hà Nội', call, history);
  await validateAddressCombined('Ngõ 126 Khuất Duy Tiến', call, history);
  for (const item of seen as Array<{ input: { address: string; history: Array<{ role: string; content: string }> } }>) {
    assert.equal(item.input.history.length, 3);
    assert.deepEqual(item.input.history.map(({ role }) => role), ['model', 'user', 'model']);
    assert.equal(item.input.history[1].content, 'address [REDACTED_PHONE]');
    assert.doesNotMatch(JSON.stringify(item.input), /oldest message|0912345678/u);
  }
  assert.match(ADDRESS_DETAIL_VALIDATOR_SYSTEM, /không coi địa chỉ hoặc gợi ý do model nói là thông tin khách hàng đã cung cấp/u);
  assert.match(ADDRESS_COMBINED_VALIDATOR_SYSTEM, /không coi địa chỉ hoặc gợi ý do model nói là thông tin khách hàng đã cung cấp/u);
});

test('backend accepts ward and specific place addresses without requiring a house number', async () => {
  const cases = [
    { address: 'Phường Yên Hòa, Hà Nội', city: 'Hà Nội' },
    { address: 'Ngõ 126 Khuất Duy Tiến, Hà Nội', city: 'Hà Nội' },
    { address: 'Thôn X, xã Y, Hà Nội', city: 'Hà Nội' },
    { address: 'CT12A Kim Văn – Kim Lũ, Hà Nội', city: 'Hà Nội' },
  ];
  for (const entry of cases) {
    let usedSystem = '';
    const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', entry.address, 'CHAT', async (system) => {
      usedSystem = system;
      return { value: { detailSufficient: true, detailRequirement: '' }, detail: {} };
    });
    assert.equal(usedSystem, ADDRESS_DETAIL_VALIDATOR_SYSTEM, entry.address);
    assert.equal(result.state.city, entry.city, entry.address);
    assert.equal(result.state.detailValidation?.status, 'VALID', entry.address);
    assert.equal(result.state.issue, undefined, entry.address);
  }
});

test('backend rejects a province-only address even if Gemini incorrectly marks it sufficient', async () => {
  const result = await resolveExpressBasicAddress(createEmptyDraft(), 'destination', 'Hà Nội', 'CHAT', async () => ({
    value: { detailSufficient: true, detailRequirement: '' }, detail: {},
  }));
  assert.equal(result.state.city, 'Hà Nội');
  assert.equal(result.state.detailValidation?.status, 'NEEDS_CLARIFICATION');
  assert.match(result.state.detailValidation?.requirement || '', /phường\/xã hoặc địa danh cụ thể hơn/u);
  assert.equal(result.state.issue?.code, 'ADDRESS_DETAIL_REQUIRED');
});

test('CITY+DETAIL keeps a null city unresolved even if its detail result is sufficient', async () => {
  const result = await resolveExpressBasicAddress(createEmptyDraft(), 'pickup', 'Ngõ không rõ tỉnh', 'CHAT', async (system) => {
    assert.equal(system, ADDRESS_COMBINED_VALIDATOR_SYSTEM);
    return { value: { city: null, detailSufficient: true, detailRequirement: '' }, detail: {} };
  });
  assert.equal(result.state.city, null);
  assert.equal(result.state.status, 'UNRESOLVED');
  assert.equal(result.state.detailValidation?.status, 'VALID');
  assert.equal(result.state.issue?.code, 'PROVINCE_REQUIRED');
});

test('combined validator rejects noncanonical city and contradictory detail contracts', () => {
  assert.deepEqual(parseAddressCombinedResult({ city: 'Hà Nội hoặc Hải Phòng', detailSufficient: true, detailRequirement: '' }), { city: null, detailSufficient: true, detailRequirement: '', tokenUsage: null });
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: true, detailRequirement: 'Bổ sung địa điểm.' }));
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: false, detailRequirement: '' }));
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: 'true', detailRequirement: '' }));
});
