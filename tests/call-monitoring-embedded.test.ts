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
import { SmsServiceMonitor } from '../call-monitoring-service/src/sms-service-monitor.js';
import { createAmiProcessingState } from '../call-monitoring-service/src/state/ami-processing-state.js';
import { MissedCallMonitor } from '../call-monitoring-service/src/ami/missed-monitor.js';
import { CallOrchestrator } from '../call-monitoring-service/src/workflow/call-orchestrator.js';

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
  let amiProcessingEnabled = true;
  const fake = {
    getHealth: () => ({ ok: false, hotline: '000', ami: false, authenticated: false }),
    getStatus: () => ({ ami: { connected: false, processingEnabled: amiProcessingEnabled }, zbs: { enabled: false } }),
    getEvents: () => ({ events: [] }),
    setZbsEnabled: (enabled: boolean) => ({ enabled }),
    async setAmiProcessingEnabled(enabled: boolean) { amiProcessingEnabled = enabled; return { enabled }; },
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
    assert.deepEqual(await response.json(), { ami: { connected: false, processingEnabled: true }, zbs: { enabled: false } });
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

    const amiToggle = await fetch(`${base}/ami/processing`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(amiToggle.status, 200);
    assert.deepEqual(await amiToggle.json(), { success: true, enabled: false });
    const invalidAmiToggle = await fetch(`${base}/ami/processing`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: 'false' }), signal: AbortSignal.timeout(1000),
    });
    assert.equal(invalidAmiToggle.status, 400);
    assert.deepEqual(await invalidAmiToggle.json(), { error: 'INVALID_ENABLED_VALUE' });
    assert.equal(amiProcessingEnabled, false);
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

test('AMI processing state defaults from AMI config, persists across restart, and fails closed on corrupted state', () => {
  const file = path.join(tempRoot, 'ami-state/ami-processing-state.json');
  const defaultOn = createAmiProcessingState({ file, defaultEnabled: true });
  assert.equal(defaultOn.getEnabled(), true);
  defaultOn.setEnabled(false);
  assert.equal(createAmiProcessingState({ file, defaultEnabled: true }).getEnabled(), false);
  createAmiProcessingState({ file, defaultEnabled: true }).setEnabled(true);
  assert.equal(createAmiProcessingState({ file, defaultEnabled: false }).getEnabled(), true);
  writeFileSync(file, '{broken');
  const events: string[] = [];
  const corrupted = createAmiProcessingState({ file, defaultEnabled: true, emit: (_type: string, message: string) => { events.push(message); } } as any);
  assert.equal(corrupted.getEnabled(), false);
  assert.match(events[0], /tạm dừng xử lý/u);
});

test('pausing AMI discards active call state without MISSED classification or deferred ZBS send', async () => {
  let resolveLead!: (value: { id: string; code: string }) => void;
  const sends: unknown[] = [];
  const leadPromise = new Promise<{ id: string; code: string }>(resolve => { resolveLead = resolve; });
  const orchestrator = new CallOrchestrator({
    leads: { getOrCreate: () => leadPromise },
    zbs: { sendMissed: async (call: any) => { sends.push(call); return { status: 'sent' }; } },
  } as any);
  const finished: unknown[] = [];
  const missed = new MissedCallMonitor({
    hotline: '1234', decisionMs: 60_000,
    onIncoming: (call: any) => orchestrator.onIncoming(call),
    onFinished: async (call: any) => { finished.push(call); return orchestrator.onFinished(call); },
  } as any);
  missed.onEvent({ Event: 'Newchannel', Exten: '1234', Context: 'trunk-in', Uniqueid: 'active-call-1', CallerIDNum: '0901234567' });
  await Promise.resolve();
  const lateFinish = orchestrator.onFinished({ uniqueid: 'active-call-1', phone: '0901234567', status: 'MISSED' });
  orchestrator.setProcessingEnabled(false);
  missed.pauseProcessing();
  resolveLead({ id: 'lead-1', code: 'LEAD-1' });
  await lateFinish;
  await Promise.resolve();
  assert.equal(missed.status.missed, 0);
  assert.equal(missed.status.currentlyActive, 0);
  assert.equal(finished.length, 0);
  assert.equal(sends.length, 0);
  orchestrator.setProcessingEnabled(true);
  assert.equal(missed.status.currentlyActive, 0, 'events cleared during OFF are not replayed after ON');
});

test('AMI processing toggle persists without changing AMI connection or reconnect status', async () => {
  const config = {
    ...makeConfig({ AMI_ENABLED: 'true', AMI_USER: '', AMI_SECRET: '', ZBS_TOKEN_MODE: 'sms_service' }),
    sendLedgerFile: path.join(tempRoot, 'ami-runtime/send-ledger.jsonl'),
    leadLedgerFile: path.join(tempRoot, 'ami-runtime/lead-ledger.jsonl'),
    logsDir: path.join(tempRoot, 'ami-runtime/logs'),
    dchubEnabled: false,
  };
  const first = createCallMonitoringService({ config });
  const before = first.getStatus().ami as Record<string, unknown>;
  assert.equal(before.processingEnabled, true);
  await first.setAmiProcessingEnabled(false);
  const afterOff = first.getStatus().ami as Record<string, unknown>;
  assert.equal(afterOff.processingEnabled, false);
  assert.equal(afterOff.connected, before.connected);
  assert.equal(afterOff.authenticated, before.authenticated);
  assert.equal(afterOff.reconnects, before.reconnects);

  const restarted = createCallMonitoringService({ config });
  const restored = restarted.getStatus().ami as Record<string, unknown>;
  assert.equal(restored.processingEnabled, false);
  await restarted.setAmiProcessingEnabled(true);
  const afterOn = restarted.getStatus().ami as Record<string, unknown>;
  assert.equal(afterOn.processingEnabled, true);
  assert.equal(afterOn.reconnects, before.reconnects);
  await Promise.all([
    restarted.setAmiProcessingEnabled(false),
    restarted.setAmiProcessingEnabled(true),
    restarted.setAmiProcessingEnabled(false),
  ]);
  assert.equal(restarted.getStatus().ami.processingEnabled, false);
  const source = readFileSync(new URL('../call-monitoring-service/src/service.js', import.meta.url), 'utf8');
  assert.match(source, /if \(!amiProcessingEnabled\) return;\s*missed\.onEvent\(event\)/u);
  const toggleImplementation = source.slice(source.indexOf('function setAmiProcessingEnabled'), source.indexOf('\n  async function start()'));
  assert.doesNotMatch(toggleImplementation, /ami\.stop\(\)|ami\.start\(/u);
  const shutdownImplementation = source.slice(source.indexOf('async function stop()'));
  assert.match(shutdownImplementation, /\['AMI', \(\) => ami\.stop\(\)\]/u);
  const amiClient = readFileSync(new URL('../call-monitoring-service/src/ami/client.js', import.meta.url), 'utf8');
  assert.match(amiClient, /startHeartbeat\(socket\)/u);
  assert.match(amiClient, /scheduleReconnect\(\)/u);
});

test('AMI processing control uses backend state while connection dot remains tied to authentication', () => {
  const html = readFileSync(new URL('../call-monitoring-service/web/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../call-monitoring-service/web/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../call-monitoring-service/web/styles.css', import.meta.url), 'utf8');
  assert.match(html, /id="amiProcessingToggle"[^>]*role="switch"/u);
  assert.match(html, /id="amiProcessingState"/u);
  assert.match(js, /renderAmiStatus\(s\.ami\?\.authenticated\)/u);
  assert.match(js, /renderAmiProcessing\(s\.ami\?\.processingEnabled\)/u);
  assert.match(js, /\/call-monitoring\/api\/ami\/processing/u);
  assert.match(js, /Đang xử lý/u);
  assert.match(js, /Tạm dừng/u);
  assert.match(js, /Không cập nhật được/u);
  assert.match(css, /\.ami-status-card\.processing-enabled/u);
});


const healthJson = (status: number, data: unknown) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' },
});

const makeHealthFetch = (calls: string[] = [], failZalo = false): typeof fetch => async (input, init) => {
  const target = String(input);
  calls.push(`${init?.method || 'GET'} ${target}`);
  if (target === 'https://portal.example.test/api/sms') {
    return healthJson(400, { error: { message: 'must provide template code or content' } });
  }
  if (target === 'https://business.openapi.zalo.me/message/quota') {
    if (failZalo) return healthJson(401, { error: -1 });
    assert.equal(new Headers(init?.headers).get('access_token'), 'db-access-token-for-health-check');
    return healthJson(200, { error: 0, data: { dailyQuota: 100, remainingQuota: 50 } });
  }
  if (target.startsWith('https://business.openapi.zalo.me/template/info/v2?')) {
    if (failZalo) return healthJson(401, { error: -1 });
    assert.equal(new Headers(init?.headers).get('access_token'), 'db-access-token-for-health-check');
    return healthJson(200, { error: 0, data: { templateId: '209639', status: 'ENABLE' } });
  }
  throw new Error(`unexpected health-check request: ${target}`);
};

const healthMonitorConfig = {
  zbsTokenMode: 'sms_service', zbsTemplateId: '209639', zbsEnabled: true,
  smsServiceUrl: 'https://portal.example.test/api/sms', smsServiceClientKey: 'client-key',
  smsServiceZaloOa: '2840467027793020679',
};

test('ZBS health verifies PostgreSQL token without sync metadata or Portal flags and never refreshes/writes tokens', async () => {
  const calls: string[] = [];
  const monitor = new SmsServiceMonitor({
    config: healthMonitorConfig,
    isZbsEnabled: () => true,
    getZbsHealthToken: async () => ({ accessToken: 'db-access-token-for-health-check', oaId: healthMonitorConfig.smsServiceZaloOa, updatedAt: '2026-12-16T00:00:00.000Z' }),
    fetchImpl: makeHealthFetch(calls),
  } as any);
  const status = await monitor.check();
  assert.equal(status.checkState, 'ONLINE');
  assert.equal(status.gatewayCheck.state, 'PASS');
  assert.equal(status.quotaCheck.state, 'PASS');
  assert.equal(status.templateCheck.state, 'PASS');
  assert.deepEqual(calls.map(call => call.split(' ')[0]).sort(), ['GET', 'GET', 'POST']);
  assert.ok(calls.some(call => call.includes('/message/quota')));
  assert.ok(calls.some(call => call.includes('/template/info/v2')));
  assert.ok(!calls.some(call => /oauth|refresh|token\/update/i.test(call)));
});

test('ZBS health does not report ONLINE without valid token checks or when token changes during probe', async t => {
  await t.test('missing token does not call quota or template', async () => {
    const calls: string[] = [];
    const monitor = new SmsServiceMonitor({ config: healthMonitorConfig, isZbsEnabled: () => true,
      getZbsHealthToken: async () => null, fetchImpl: makeHealthFetch(calls) } as any);
    const status = await monitor.check();
    assert.equal(status.checkState, 'UNVERIFIED');
    assert.ok(!calls.some(url => /message\/quota|template\/info/.test(url)));
  });
  await t.test('wrong OA does not use token', async () => {
    const calls: string[] = [];
    const monitor = new SmsServiceMonitor({ config: healthMonitorConfig, isZbsEnabled: () => true,
      getZbsHealthToken: async () => ({ accessToken: 'wrong-oa-token', oaId: '111111111111111', updatedAt: '2026-12-16T00:00:00.000Z' }),
      fetchImpl: makeHealthFetch(calls) } as any);
    const status = await monitor.check();
    assert.equal(status.checkState, 'UNVERIFIED');
    assert.ok(!calls.some(url => /message\/quota|template\/info/.test(url)));
  });
  await t.test('expired token rejected by Zalo APIs is not ONLINE', async () => {
    const failedFetch: typeof fetch = async (input, init) => {
      const target = String(input);
      if (target === healthMonitorConfig.smsServiceUrl) return healthJson(400, { error: { message: 'must provide template code or content' } });
      return healthJson(401, { error: -1 });
    };
    const monitor = new SmsServiceMonitor({ config: healthMonitorConfig, isZbsEnabled: () => true,
      getZbsHealthToken: async () => ({ accessToken: 'expired-token', oaId: healthMonitorConfig.smsServiceZaloOa, updatedAt: '2026-12-16T00:00:00.000Z' }),
      fetchImpl: failedFetch } as any);
    assert.notEqual((await monitor.check()).checkState, 'ONLINE');
  });
  await t.test('token rotation during probe is not ONLINE', async () => {
    let read = 0;
    const monitor = new SmsServiceMonitor({ config: healthMonitorConfig, isZbsEnabled: () => true,
      getZbsHealthToken: async () => ++read === 1
        ? ({ accessToken: 'db-access-token-for-health-check', oaId: healthMonitorConfig.smsServiceZaloOa, updatedAt: '2026-12-16T00:00:00.000Z' })
        : ({ accessToken: 'new-token', oaId: healthMonitorConfig.smsServiceZaloOa, updatedAt: '2026-12-16T00:01:00.000Z' }),
      fetchImpl: makeHealthFetch() } as any);
    const status = await monitor.check();
    assert.notEqual(status.checkState, 'ONLINE');
    assert.match(status.quotaCheck.reason, /Token thay đổi/u);
  });
});
