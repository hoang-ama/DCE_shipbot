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

test('detail validator sends only address with its dedicated prompt and schema', async () => {
  let seen: unknown;
  const call: ModelCall = async (system, input, schema) => {
    seen = { system, input, schema };
    return { value: { detailSufficient: false, detailRequirement: 'Bổ sung số nhà hoặc tên địa điểm cụ thể.' }, detail: {} };
  };
  const output = await validateAddressDetail('Đường Nguyễn Trãi, Hà Nội', call);
  assert.deepEqual(seen, { system: ADDRESS_DETAIL_VALIDATOR_SYSTEM, input: { address: 'Đường Nguyễn Trãi, Hà Nội' }, schema: ADDRESS_DETAIL_VALIDATOR_SCHEMA });
  assert.deepEqual(output, { detailSufficient: false, detailRequirement: 'Bổ sung số nhà hoặc tên địa điểm cụ thể.', tokenUsage: null });
});

test('combined validator validates canonical province and keeps detail result independent', async () => {
  let seen: unknown;
  const call: ModelCall = async (system, input, schema) => {
    seen = { system, input, schema };
    return { value: { city: 'hai phong', detailSufficient: true, detailRequirement: '' }, detail: {} };
  };
  const output = await validateAddressCombined('18/20 Ngô Quyền', call);
  assert.deepEqual(seen, { system: ADDRESS_COMBINED_VALIDATOR_SYSTEM, input: { address: '18/20 Ngô Quyền' }, schema: ADDRESS_COMBINED_VALIDATOR_SCHEMA });
  assert.equal(output.city, 'Hải Phòng');
  assert.equal(output.detailSufficient, true);
  assert.equal(output.detailRequirement, '');
});

test('combined validator rejects noncanonical city and contradictory detail contracts', () => {
  assert.deepEqual(parseAddressCombinedResult({ city: 'Hà Nội hoặc Hải Phòng', detailSufficient: true, detailRequirement: '' }), { city: null, detailSufficient: true, detailRequirement: '', tokenUsage: null });
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: true, detailRequirement: 'Bổ sung địa điểm.' }));
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: false, detailRequirement: '' }));
  assert.throws(() => parseAddressCombinedResult({ city: null, detailSufficient: 'true', detailRequirement: '' }));
});
