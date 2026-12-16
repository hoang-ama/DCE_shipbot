import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTokenAdmin } from '../call-monitoring-service/src/admin/token-admin.js';

const OA_ID = '1234567890123456';
const ACCESS = 'access-token-for-test-only-123456';
const REFRESH = 'refresh-token-for-test-only-123456';
const ADMIN_KEY = 'sms-service-admin-key-for-test-only';

function config(overrides: Record<string, unknown> = {}) {
  return {
    smsServiceAdminClientKey: ADMIN_KEY,
    smsServiceZaloOa: OA_ID,
    smsServiceAdminUrl: 'https://portal.example/api/sms/v1/zalo/add_token',
    smsServiceUrl: 'https://portal.example/api/sms/v1/messages',
    smsServiceAdminTimeoutMs: 1000,
    ...overrides,
  } as any;
}

function request(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as any;
  req.headers = {
    'content-type': 'application/json',
    host: 'shipbot.example',
    origin: 'https://shipbot.example',
    ...headers,
  };
  return req;
}

function body(overrides: Record<string, unknown> = {}) {
  return {
    oa_id: OA_ID,
    oa_name: 'DCE Test OA',
    access_token: ACCESS,
    refresh_token: REFRESH,
    confirmReplace: true,
    ...overrides,
  };
}

test('manual token update is available without token-admin or token-owner environment flags', async () => {
  let received: unknown;
  const admin = createTokenAdmin({
    config: config(),
    onUpdateTokens: async (pair: unknown) => {
      received = pair;
      return { ok: true, updatedAt: '2026-12-16T00:00:00.000Z', message: 'Synchronized' };
    },
  });

  assert.equal(admin.publicStatus().configured, true);
  assert.equal(Object.hasOwn(admin.publicStatus(), 'enabled'), false);
  const result = await admin.update(request(body()));

  assert.equal(result.ok, true);
  assert.deepEqual(received, {
    oa_id: OA_ID,
    oa_name: 'DCE Test OA',
    access_token: ACCESS,
    refresh_token: REFRESH,
  });
  assert.equal(JSON.stringify(result).includes(ACCESS), false);
  assert.equal(JSON.stringify(result).includes(REFRESH), false);
});

test('missing Portal admin key leaves UI capability configured false and backend returns an explicit error', async () => {
  let called = false;
  const admin = createTokenAdmin({
    config: config({ smsServiceAdminClientKey: '' }),
    onUpdateTokens: async () => { called = true; return { ok: true }; },
  });

  assert.equal(admin.publicStatus().configured, false);
  await assert.rejects(admin.update(request(body())), (error: any) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'TOKEN_ADMIN_NOT_CONFIGURED');
    assert.match(error.message, /SMS_SERVICE_ADMIN_CLIENT_KEY/u);
    return true;
  });
  assert.equal(called, false);
});

test('manual update validates confirmation, same-origin, OA identity and token format before saving', async () => {
  let calls = 0;
  const admin = createTokenAdmin({
    config: config(),
    onUpdateTokens: async () => { calls += 1; return { ok: true }; },
  });

  const checks: Array<[Record<string, unknown>, Record<string, string>, string]> = [
    [body({ confirmReplace: false }), {}, 'TOKEN_REPLACE_NOT_CONFIRMED'],
    [body(), { origin: 'https://attacker.example' }, undefined as any],
    [body({ oa_id: '9999999999999999' }), {}, 'TOKEN_OA_MISMATCH'],
    [body({ access_token: 'short' }), {}, 'TOKEN_PAIR_INVALID'],
  ];

  for (const [payload, headers, code] of checks) {
    await assert.rejects(admin.update(request(payload, headers)), (error: any) => {
      if (code) assert.equal(error.code, code);
      else assert.equal(error.statusCode, 403);
      return true;
    });
  }
  assert.equal(calls, 0);
});

test('Portal rejection and unknown outcome are reported without retrying or leaking token values', async () => {
  let calls = 0;
  const failing = createTokenAdmin({
    config: config(),
    onUpdateTokens: undefined,
    fetchImpl: async () => {
      calls += 1;
      return new Response('private response', { status: 503 });
    },
  });

  await assert.rejects(failing.update(request(body())), (error: any) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, 'PORTAL_WRITE_FAILED');
    assert.equal(error.message.includes(ACCESS), false);
    assert.equal(error.message.includes(REFRESH), false);
    return true;
  });
  assert.equal(calls, 1);

  calls = 0;
  const unknown = createTokenAdmin({
    config: config(),
    onUpdateTokens: undefined,
    fetchImpl: async () => { calls += 1; throw new Error(`network failure ${ACCESS}`); },
  });
  await assert.rejects(unknown.update(request(body())), (error: any) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, 'PORTAL_WRITE_UNKNOWN');
    assert.equal(error.message.includes(ACCESS), false);
    assert.equal(error.message.includes(REFRESH), false);
    return true;
  });
  assert.equal(calls, 1);
});

test('incomplete sync is not represented as success', async () => {
  const admin = createTokenAdmin({
    config: config(),
    onUpdateTokens: async () => ({
      ok: false,
      state: 'UNKNOWN',
      localSaved: true,
      databaseSaved: true,
      portalSaved: false,
      message: 'Token chưa được đồng bộ hoàn tất.',
    }),
  });

  const result = await admin.update(request(body()));
  assert.equal(result.ok, false);
  assert.equal(result.state, 'UNKNOWN');
  assert.equal(result.portalSaved, false);
});

test('token-admin feature switches are removed and the submit button only locks during a request', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const configLoader = readFileSync(new URL('../src/modules/call-monitoring/config.ts', import.meta.url), 'utf8');
  const configCore = readFileSync(new URL('../call-monitoring-service/src/config-core.js', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../call-monitoring-service/.env.example', import.meta.url), 'utf8');
  const admin = readFileSync(new URL('../call-monitoring-service/src/admin/token-admin.js', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../call-monitoring-service/web/app.js', import.meta.url), 'utf8');

  for (const source of [compose, configLoader, configCore, example, admin, ui]) {
    assert.doesNotMatch(source, /CALL_MONITORING_TOKEN_ADMIN_ENABLED|TOKEN_ADMIN_ENABLED|TOKEN_ADMIN_DISABLED/u);
  }
  assert.match(ui, /\$\('tokenSubmit'\)\.disabled = tokenUpdating;/u);
  assert.doesNotMatch(ui, /tokenSubmit'\)\.disabled\s*=\s*tokenUpdating\s*\|\|/u);
  assert.match(admin, /SMS_SERVICE_ADMIN_CLIENT_KEY/u);
});
