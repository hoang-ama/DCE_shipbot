import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { dirname } from 'node:path';
import { DCHubClient } from './dchub/client.js';
import { CallSnapshot } from './monitor/monitor.js';
import { SendLedger } from './state/send-ledger.js';
import { ZbsSender } from './zbs/sender.js';
import { ZbsTokenManager } from './zbs/token-manager.js';
import { ZbsDatabaseRefreshManager } from './zbs/db-refresh-token-manager.js';
import { MissedCallMonitor } from './ami/missed-monitor.js';
import { AmiClient } from './ami/client.js';
import { AmiTunnelManager } from './ami/tunnel-manager.js';
import { LeadLedger } from './state/lead-ledger.js';
import { PortalClient } from './leads/portal-client.js';
import { LeadService } from './leads/lead-service.js';
import { CallOrchestrator } from './workflow/call-orchestrator.js';
import { createTokenAdmin } from './admin/token-admin.js';
import { SmsServiceMonitor } from './sms-service-monitor.js';
import { createZbsRuntimeState } from './state/zbs-runtime-state.js';
import { createAmiProcessingState } from './state/ami-processing-state.js';
import { validateZbsLiveConfig } from './config-core.js';

/** @param {{ config: any, onUpdateTokens?: ((pair: any) => Promise<any>) | null, getZbsHealthToken?: (() => Promise<any>) | null }} options */
export function createCallMonitoringService({ config, onUpdateTokens = null, getZbsHealthToken = null } = {}) {
  const events = [];
  let started = false;
  let stopped = false;
  let compactTimer;
  let tunnelWatch;
  mkdirSync(config.logsDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(config.logsDir, 'events.jsonl');
  const emit = (type, message) => {
    const evt = { at: new Date().toISOString(), type, message };
    events.push(evt);
    if (events.length > 100) events.shift();
    try { appendFileSync(logFile, `${JSON.stringify(evt)}\n`, { mode: 0o600 }); }
    catch (error) { console.error('[Call Monitoring] event log write failed:', error?.message); }
    console.log(`[${evt.at}] ${type.toUpperCase()}: ${message}`);
  };

  const ledger = new SendLedger(config.sendLedgerFile);
  const leadLedger = new LeadLedger(config.leadLedgerFile);
  const compactLedgers = () => {
    try {
      const a = leadLedger.compact(); const b = ledger.compact();
      emit('system', `Ledger compacted: lead=${a.kept} active phones, ZBS=${b.kept} keys.`);
    } catch (error) { emit('error', `Ledger compact failed: ${error.message}`); }
  };
  const portal = new PortalClient({ config });
  const leads = new LeadService({ config, ledger: leadLedger, portal, emit });
  const tokens = config.zbsTokenMode === 'sms_service'
    ? { status: { mode: 'sms_service', owner: 'SMS Service' }, async start() {}, async stop() {} }
    : config.zbsTokenMode === 'db_refresh'
      ? new ZbsDatabaseRefreshManager({ config, emit })
      : new ZbsTokenManager({ config, emit });
  const zbs = new ZbsSender({ config, ledger, emit, tokenManager: tokens });
  const zbsRuntimeState = createZbsRuntimeState({
    file: path.join(dirname(config.sendLedgerFile), 'zbs-runtime-state.json'),
    defaultEnabled: config.zbsEnabled,
    emit,
  });
  const amiProcessingState = createAmiProcessingState({
    file: path.join(dirname(config.sendLedgerFile), 'ami-processing-state.json'),
    defaultEnabled: config.amiEnabled,
    emit,
  });
  let amiProcessingEnabled = amiProcessingState.getEnabled();
  let amiProcessingQueue = Promise.resolve();
  try {
    const savedEnabled = zbsRuntimeState.getEnabled();
    if (savedEnabled) validateZbsLiveConfig(config);
    zbs.setEnabled(savedEnabled);
  } catch (error) {
    zbs.setEnabled(false);
    try { zbsRuntimeState.setEnabled(false); } catch { /* keep sender OFF if persistence is unavailable */ }
    emit('error', 'Không thể khôi phục LIVE ZBS: cấu hình gửi thật chưa hợp lệ; đã chuyển sang DRY RUN.');
  }
  const tokenAdmin = createTokenAdmin({ config, onUpdateTokens });
  const smsMonitor = new SmsServiceMonitor({ config, isZbsEnabled: () => zbs.status.enabled, getZbsHealthToken, emit });
  zbs.setDeliveryMonitor(smsMonitor);
  const orchestrator = new CallOrchestrator({ leads, zbs, emit });
  const missed = new MissedCallMonitor({
    hotline: config.hotline, decisionMs: config.missedDecisionMs,
    staleTimeoutMs: config.callStaleTimeoutMs, emit,
    onIncoming: call => orchestrator.onIncoming(call),
    onFinished: call => orchestrator.onFinished(call),
  });
  orchestrator.setProcessingEnabled(amiProcessingEnabled);
  const ami = new AmiClient({
    config, onEvent: event => {
      if (!amiProcessingEnabled) return;
      missed.onEvent(event);
    },
    onDisconnect: () => { missed.resetOnDisconnect(); orchestrator.onDisconnect(); }, emit,
  });
  const tunnel = new AmiTunnelManager({ config, emit });
  const snapshot = new CallSnapshot({
    config,
    client: new DCHubClient({
      apiUrl: config.dchubUrl, cookie: config.dchubCookie,
      limit: config.dchubLimit, lookbackDays: config.lookbackDays,
      dateFrom: config.dateFrom, dateTo: config.dateTo,
    }), emit,
  });
  snapshot.status.enabled = config.dchubEnabled;
  if (!config.dchubEnabled) snapshot.status.lastAction = 'DC Hub snapshot đã tắt trong .env; không truy vấn Portal.';

  function getHealth() {
    return { ok: Boolean(ami.status.authenticated), hotline: config.hotline, ami: Boolean(ami.status.connected), authenticated: Boolean(ami.status.authenticated) };
  }
  function getStatus() {
    return {
      hotline: config.hotline, ami: { ...ami.status, processingEnabled: amiProcessingEnabled }, tunnel: tunnel.status,
      calls: missed.status, zbs: zbs.status, lead: leads.status,
      workflow: orchestrator.status, token: tokens.status,
      smsGateway: smsMonitor.publicStatus, tokenAdmin: tokenAdmin.publicStatus(),
      snapshot: snapshot.status, dchubEnabled: config.dchubEnabled,
      recentPhoneCount: config.recentPhoneCount,
    };
  }
  function getEvents() { return { events: [...events] }; }
  async function checkZbsStatus() {
    await smsMonitor.check();
    return smsMonitor.publicStatus;
  }

  function setZbsEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    if (enabled) {
      validateZbsLiveConfig(config);
      try {
        zbsRuntimeState.setEnabled(true);
      } catch (error) {
        error.code = 'ZBS_STATE_PERSISTENCE_FAILED';
        throw error;
      }
      zbs.setEnabled(true);
    } else {
      zbs.setEnabled(false);
      try {
        zbsRuntimeState.setEnabled(false);
      } catch (error) {
        emit('error', 'Đã tắt ZBS trong tiến trình nhưng không lưu được trạng thái bền vững.');
        error.code = 'ZBS_STATE_PERSISTENCE_FAILED';
        throw error;
      }
    }
    return { enabled: zbs.status.enabled };
  }

  function setAmiProcessingEnabled(enabled) {
    if (typeof enabled !== 'boolean') return Promise.reject(new TypeError('enabled must be a boolean'));
    const update = amiProcessingQueue.then(() => {
      if (enabled === amiProcessingEnabled) return { enabled: amiProcessingEnabled };
      if (!enabled) {
        amiProcessingEnabled = false;
        orchestrator.setProcessingEnabled(false);
        missed.pauseProcessing();
        try {
          amiProcessingState.setEnabled(false);
        } catch (error) {
          error.code = 'AMI_PROCESSING_STATE_PERSISTENCE_FAILED';
          emit('error', 'Đã tạm dừng xử lý AMI nhưng không lưu được trạng thái bền vững.');
          throw error;
        }
        emit('system', 'Đã tạm dừng xử lý nghiệp vụ AMI; kết nối và heartbeat AMI vẫn hoạt động.');
      } else {
        try {
          amiProcessingState.setEnabled(true);
        } catch (error) {
          error.code = 'AMI_PROCESSING_STATE_PERSISTENCE_FAILED';
          throw error;
        }
        amiProcessingEnabled = true;
        orchestrator.setProcessingEnabled(true);
        emit('system', 'Đã bật xử lý sự kiện AMI cho các cuộc gọi mới; không reconnect AMI.');
      }
      return { enabled: amiProcessingEnabled };
    });
    amiProcessingQueue = update.catch(() => undefined);
    return update;
  }

  async function start() {
    if (started || stopped) return;
    started = true;
    for (const warning of config.integrationWarnings || []) emit('warning', warning);
    compactLedgers();
    compactTimer = setInterval(compactLedgers, 86_400_000);
    compactTimer.unref?.();
    tunnelWatch = setInterval(() => {
      if (tunnel.status.enabled && !ami.status.authenticated) {
        void tunnel.ensure({ interactive: false }).catch(error => emit('error', `SSH tunnel watchdog: ${error.message}`));
      }
    }, config.amiTunnelRetryMs);
    tunnelWatch.unref?.();
    try { await tokens.start(); }
    catch (error) { emit('error', `Không khởi động được ZBS Token Manager: ${error.message}`); }
    try { smsMonitor.start(); } catch (error) { emit('error', `SMS monitor: ${error.message}`); }
    try { await tunnel.ensure({ interactive: false }); }
    catch (error) { emit('error', `SSH tunnel startup: ${error.message}`); }
    try { ami.start(); } catch (error) { emit('error', `AMI startup: ${error.message}`); }
    if (config.dchubEnabled) {
      try { void Promise.resolve(snapshot.start()).catch(error => emit('error', `Snapshot startup: ${error.message}`)); }
      catch (error) { emit('error', `Snapshot startup: ${error.message}`); }
    }
  }
  async function stop() {
    if (stopped) return;
    stopped = true; started = false;
    if (compactTimer) clearInterval(compactTimer);
    if (tunnelWatch) clearInterval(tunnelWatch);
    for (const [name, task] of [
      ['AMI', () => ami.stop()], ['missed calls', () => missed.stop()],
      ['SMS monitor', () => smsMonitor.stop()], ['snapshot', () => snapshot.stop?.()],
      ['SSH tunnel', () => tunnel.stop?.()], ['tokens', () => tokens.stop()],
    ]) {
      try { await task(); } catch (error) { emit('error', `${name} stop failed: ${error?.message || error}`); }
    }
  }
  return { start, stop, getStatus, getEvents, getHealth, tokenAdmin, setZbsEnabled, setAmiProcessingEnabled, checkZbsStatus };
}
