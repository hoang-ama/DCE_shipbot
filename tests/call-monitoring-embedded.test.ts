import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import express from 'express';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCallMonitoringRouter } from '../src/modules/call-monitoring/routes';
import { getPortalAccessToken, getPortalTokenProviderStatus } from '../src/modules/zalo/portal-token-provider';
import { tokenState } from '../src/modules/zalo/state';
import { loadDotEnv, makeConfig } from '../call-monitoring-service/src/config-core.js';
import { createCallMonitoringService } from '../call-monitoring-service/src/service.js';

let tempRoot: string;
before(() => { tempRoot = mkdtempSync(path.join(os.tmpdir(), 'dce-cm-embedded-')); });
after(() => rmSync(tempRoot, { recursive: true, force: true }));

test('Call Monitoring .env files load into isolated objects without changing Test Bot process.env', () => {
  const cmRoot = path.join(tempRoot, 'cm');
  mkdirSync(path.join(cmRoot, 'runtime'), { recursive: true });
  writeFileSync(path.join(cmRoot, '.env'), 'PORT=3001\nAMI_HOST=127.0.0.1\n');
  writeFileSync(path.join(cmRoot, 'runtime/service.env'), 'AMI_SECRET=cm-secret\nPORT=3002\n');
  const isolated: Record<string, string> = {};
  const originalPort = process.env.PORT;
  loadDotEnv(path.join(cmRoot, '.env'), isolated);
  loadDotEnv(path.join(cmRoot, 'runtime/service.env'), isolated);
  assert.equal(isolated.PORT, '3002');
  assert.equal(isolated.AMI_SECRET, 'cm-secret');
  assert.equal(process.env.PORT, originalPort);
});


test('Call Monitoring setup refuses missing config and ships a credential-free runtime template', () => {
  const example = readFileSync(new URL('../call-monitoring-service/runtime/service.env.example', import.meta.url), 'utf8');
  const setup = readFileSync(new URL('../call-monitoring-service/scripts/setup-docker.sh', import.meta.url), 'utf8');
  const configCore = readFileSync(new URL('../call-monitoring-service/src/config-core.js', import.meta.url), 'utf8');
  const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]);
  assert.ok(names.length > 0);
  for (const name of names) assert.ok(configCore.includes(name), `unused runtime setting: ${name}`);
  assert.match(example, /^AMI_SECRET=$/m);
  assert.match(example, /^PORTAL_COOKIE_TOKEN=$/m);
  assert.match(setup, /! -s runtime\/service\.env/u);
  assert.match(setup, /No configuration files were created or overwritten/u);
  assert.doesNotMatch(setup, /cp runtime\/service\.env\.example runtime\/service\.env/u);
});

test('embedded Call Monitoring service constructs without starting another HTTP server or background work', () => {
  const config = makeConfig({ AMI_ENABLED: 'false', ZBS_TOKEN_MODE: 'sms_service' });
  const service = createCallMonitoringService({ config: {
    ...config,
    sendLedgerFile: path.join(tempRoot, 'data/send-ledger.jsonl'),
    leadLedgerFile: path.join(tempRoot, 'data/lead-ledger.jsonl'),
    logsDir: path.join(tempRoot, 'logs'),
    dchubEnabled: false,
  } });
  assert.equal(service.getHealth().ok, false);
  assert.equal(typeof service.getStatus().ami, 'object');
  assert.deepEqual(service.getEvents(), { events: [] });
  const source = readFileSync(new URL('../call-monitoring-service/src/service.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /createServer|\.listen\(|process\.on\(/u);
});

test('Express router serves embedded API and token-admin can consume the body stream before express.json', async () => {
  let received = '';
  const fake = {
    getHealth: () => ({ ok: false, hotline: '000', ami: false, authenticated: false }),
    getStatus: () => ({ ami: { connected: false }, zbs: { enabled: false } }),
    getEvents: () => ({ events: [] }),
    setZbsEnabled: (enabled: boolean) => ({ enabled }),
    checkZbsStatus: async () => ({ state: 'UNVERIFIED', connected: true }),
    tokenAdmin: {
      publicStatus: () => ({ enabled: true, configured: true }),
      async update(req: NodeJS.ReadableStream & { headers: Record<string, string | string[] | undefined> }) {
        for await (const chunk of req as any) received += Buffer.from(chunk).toString('utf8');
        return { ok: true };
      },
    },
  };
  const app = express();
  app.use('/call-monitoring/api', createCallMonitoringRouter(fake));
  app.use(express.json());
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const base = `http://127.0.0.1:${address.port}/call-monitoring/api`;
    const response = await fetch(`${base}/status`, { signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ami: { connected: false }, zbs: { enabled: false } });
    const zbsCheck = await fetch(`${base}/zbs/status/check`, { method: 'POST', signal: AbortSignal.timeout(1000) });
    assert.equal(zbsCheck.status, 200);
    assert.deepEqual(await zbsCheck.json(), { success: true, status: { state: 'UNVERIFIED', connected: true } });
    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
    assert.equal(health.status, 503);
    const token = await fetch(`${base}/admin/zalo/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ test: 'body' }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(token.status, 200);
    assert.equal(received, '{"test":"body"}');
    const toggle = await fetch(`${base}/zbs/enabled`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(toggle.status, 200);
    assert.deepEqual(await toggle.json(), { success: true, enabled: false });
    const invalidToggle = await fetch(`${base}/zbs/enabled`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'false' }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(invalidToggle.status, 400);
    assert.deepEqual(await invalidToggle.json(), { error: 'INVALID_ENABLED_VALUE' });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('token provider reads only Test Bot local memory and never calls an assumed Portal read API', async () => {
  const previous = tokenState.currentZaloAccessToken;
  tokenState.currentZaloAccessToken = '';
  await assert.rejects(getPortalAccessToken(), /ZALO_ACCESS_TOKEN_UNAVAILABLE/u);
  assert.deepEqual(getPortalTokenProviderStatus(), {
    owner: 'SHIPBOT', available: false, configured: false,
    source: 'LOCAL_TOKEN_STATE', portalSynced: false,
    syncState: 'NOT_INITIALIZED', error: 'ZALO_ACCESS_TOKEN_UNAVAILABLE',
  });
  tokenState.currentZaloAccessToken = 'test-access-token-value';
  assert.equal(await getPortalAccessToken(), 'test-access-token-value');
  assert.equal(getPortalTokenProviderStatus().source, 'LOCAL_TOKEN_STATE');
  tokenState.currentZaloAccessToken = previous;
});


test('embedded Compose reuses Call Monitoring data and log directories from the standalone service', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(compose, /\.\/call-monitoring-service\/data:\/app\/data/u);
  assert.match(compose, /\.\/call-monitoring-service\/logs:\/app\/logs/u);
  assert.doesNotMatch(compose, /call_monitoring_(?:data|logs):/u);
});


test('runtime ZBS control validates configuration and restores saved state across service instances', () => {
  const config = {
    ...makeConfig({ AMI_ENABLED: 'false', ZBS_TOKEN_MODE: 'sms_service' }),
    sendLedgerFile: path.join(tempRoot, 'runtime/send-ledger.jsonl'),
    leadLedgerFile: path.join(tempRoot, 'runtime/lead-ledger.jsonl'),
    logsDir: path.join(tempRoot, 'runtime/logs'),
    dchubEnabled: false,
    zbsTemplateId: 'template-id',
    zbsTemplateDataJson: JSON.stringify({ code: '{{lead_code}}' }),
    smsServiceClientKey: 'test-client-key',
    smsServiceZaloOa: '123456789012345',
  };
  const first = createCallMonitoringService({ config });
  assert.equal(first.setZbsEnabled(true).enabled, true);
  first.setZbsEnabled(false);
  const restarted = createCallMonitoringService({ config });
  assert.equal(restarted.getStatus().zbs.enabled, false);
  restarted.setZbsEnabled(true);
  const nextRestart = createCallMonitoringService({ config });
  assert.equal(nextRestart.getStatus().zbs.enabled, true);
});

test('runtime ZBS cannot restore or enable LIVE when required SMS Service config is missing', () => {
  const config = {
    ...makeConfig({ AMI_ENABLED: 'false', ZBS_TOKEN_MODE: 'sms_service' }),
    sendLedgerFile: path.join(tempRoot, 'invalid/send-ledger.jsonl'),
    leadLedgerFile: path.join(tempRoot, 'invalid/lead-ledger.jsonl'),
    logsDir: path.join(tempRoot, 'invalid/logs'),
    dchubEnabled: false,
    zbsTemplateId: '',
    smsServiceClientKey: '',
    smsServiceZaloOa: '',
  };
  const service = createCallMonitoringService({ config });
  assert.equal(service.getStatus().zbs.enabled, false);
  assert.throws(() => service.setZbsEnabled(true), (error: any) => error.code === 'ZBS_CONFIGURATION_INVALID');
  assert.equal(service.getStatus().zbs.enabled, false);
});
