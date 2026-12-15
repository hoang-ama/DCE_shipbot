import http from 'node:http';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync
} from 'node:fs';

import { resolve } from 'node:path';
import { config } from './config.js';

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

mkdirSync('logs', { recursive: true });

const logFile = resolve('logs/events.jsonl');
const events = [];

function emit(type, message) {
  const evt = {
    at: new Date().toISOString(),
    type,
    message
  };

  events.push(evt);

  if (events.length > 100) {
    events.shift();
  }

  appendFileSync(
    logFile,
    `${JSON.stringify(evt)}\n`,
    { mode: 0o600 }
  );

  console.log(
    `[${evt.at}] ${type.toUpperCase()}: ${message}`
  );
}

// ==================================================
// LEDGER
// ==================================================

const ledger = new SendLedger(
  resolve(config.sendLedgerFile)
);

const leadLedger = new LeadLedger(
  resolve(config.leadLedgerFile)
);

// Tự động thu gọn Ledger.
function compactLedgers() {
  try {
    const a = leadLedger.compact();
    const b = ledger.compact();

    emit(
      'system',
      `Ledger compacted: lead=${a.kept} active phones, ZBS=${b.kept} keys.`
    );

  } catch (error) {
    emit(
      'error',
      `Ledger compact failed: ${error.message}`
    );
  }
}

// Dọn dẹp khi khởi động.
compactLedgers();

// Dọn dẹp định kỳ mỗi 24 giờ.
const compactTimer = setInterval(
  compactLedgers,
  86_400_000
);

compactTimer.unref?.();

// ==================================================
// PORTAL / LEAD
// ==================================================

const portal = new PortalClient({ config });

const leads = new LeadService({
  config,
  ledger: leadLedger,
  portal,
  emit
});

// ==================================================
// ZBS
// ==================================================

const tokens = config.zbsTokenMode === 'sms_service'
  ? {
      status: {
        mode: 'sms_service',
        owner: 'SMS Service'
      },
      async start() {},
      async stop() {}
    }
  : config.zbsTokenMode === 'db_refresh'
    ? new ZbsDatabaseRefreshManager({ config, emit })
    : new ZbsTokenManager({ config, emit });

const zbs = new ZbsSender({
  config,
  ledger,
  emit,
  tokenManager: tokens
});
const smsMonitor = new SmsServiceMonitor({ config, isZbsEnabled: () => zbs.status.enabled, emit });
zbs.setDeliveryMonitor(smsMonitor);

// ==================================================
// SERVICES
// ==================================================

const tokenAdmin = createTokenAdmin({ config });

const orchestrator = new CallOrchestrator({
  leads,
  zbs,
  emit
});

const missed = new MissedCallMonitor({
  hotline: config.hotline,
  decisionMs: config.missedDecisionMs,
  staleTimeoutMs: config.callStaleTimeoutMs,
  emit,
  onIncoming: call => orchestrator.onIncoming(call),
  onFinished: call => orchestrator.onFinished(call)
});

// ==================================================
// AMI
// ==================================================

const ami = new AmiClient({
  config,
  onEvent: event => missed.onEvent(event),
  onDisconnect: () => {
    missed.resetOnDisconnect();
    orchestrator.onDisconnect();
  },
  emit
});

const tunnel = new AmiTunnelManager({
  config,
  emit
});

const tunnelWatch = setInterval(() => {
  if (
    tunnel.status.enabled &&
    !ami.status.authenticated
  ) {
    void tunnel.ensure({
      interactive: false
    }).catch(error => {
      emit(
        'error',
        `SSH tunnel watchdog: ${error.message}`
      );
    });
  }
}, config.amiTunnelRetryMs);

tunnelWatch.unref?.();

// ==================================================
// SNAPSHOT
// ==================================================

const snapshot = new CallSnapshot({
  config,
  client: new DCHubClient({
    apiUrl: config.dchubUrl,
    cookie: config.dchubCookie,
    limit: config.dchubLimit,
    lookbackDays: config.lookbackDays,
    dateFrom: config.dateFrom,
    dateTo: config.dateTo
  }),
  emit
});

snapshot.status.enabled = config.dchubEnabled;

if (!config.dchubEnabled) {
  snapshot.status.lastAction =
    'DC Hub snapshot đã tắt trong .env; không truy vấn Portal.';
}

// ==================================================
// HTTP
// ==================================================

function sendJSON(res, data, status = 200) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });

  res.end(JSON.stringify(data));
}

const pages = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8']
};

const server = http.createServer((req, res) => {
  const path = new URL(
    req.url,
    'http://localhost'
  ).pathname;

  if (req.method === 'GET' && path === '/api/health') {
    return sendJSON(
      res,
      {
        ok: ami.status.authenticated,
        hotline: config.hotline,
        ami: ami.status.connected,
        authenticated: ami.status.authenticated
      },
      ami.status.authenticated ? 200 : 503
    );
  }

  if (req.method === 'GET' && path === '/api/status') {
    return sendJSON(res, {
      hotline: config.hotline,
      ami: ami.status,
      tunnel: tunnel.status,
      calls: missed.status,
      zbs: zbs.status,
      lead: leads.status,
      workflow: orchestrator.status,
      token: tokens.status,
      smsGateway: smsMonitor.publicStatus,
      tokenAdmin: tokenAdmin.publicStatus(),
      snapshot: snapshot.status,
      dchubEnabled: config.dchubEnabled,
      recentPhoneCount: config.recentPhoneCount
    });
  }

  if (req.method === 'POST' && path === '/api/zbs/status/check') {
    void smsMonitor.check().then(status => sendJSON(res, { success: true, status }))
      .catch(() => sendJSON(res, { success: false, error: 'ZBS_STATUS_CHECK_FAILED' }, 500));
    return;
  }

  if (req.method === 'GET' && path === '/api/events') {
    return sendJSON(res, { events });
  }

  if (
    req.method === 'GET' &&
    path === '/api/admin/zalo/status'
  ) {
    return sendJSON(
      res,
      tokenAdmin.publicStatus()
    );
  }

  if (
    req.method === 'POST' &&
    path === '/api/admin/zalo/token'
  ) {
    void tokenAdmin.update(req)
      .then(result => {
        emit(
          'system',
          'Đã cập nhật token OA qua SMS Service (không ghi token vào Call Monitoring).'
        );

        sendJSON(res, result);
      })
      .catch(error => {
        emit(
          'warning',
          `Quản trị token: ${error?.statusCode || 500} (không lưu token).`
        );

        sendJSON(
          res,
          {
            error: error?.statusCode
              ? error.message
              : 'Lỗi nội bộ khi cập nhật token'
          },
          error?.statusCode || 500
        );
      });

    return;
  }

  if (
    req.method !== 'GET' ||
    !pages[path]
  ) {
    return sendJSON(
      res,
      { error: 'Not found' },
      404
    );
  }

  const [name, contentType] = pages[path];
  const file = resolve('web', name);

  if (!existsSync(file)) {
    return sendJSON(
      res,
      { error: 'Not found' },
      404
    );
  }

  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store'
  });

  res.end(readFileSync(file));
});

// ==================================================
// START SERVER
// ==================================================

server.listen(
  config.port,
  process.env.HTTP_BIND_HOST || '127.0.0.1',
  async () => {

    emit(
      'system',
      `Dashboard: http://127.0.0.1:${config.port}`
    );

    emit(
      'system',
      `AutoLead: ${config.autoLeadEnabled ? 'LIVE' : 'DRY RUN'}; ZBS: ${config.zbsEnabled ? 'LIVE' : 'DRY RUN'}; DC Hub snapshot: ${config.dchubEnabled ? 'ON' : 'OFF'}.`
    );

    try {
      await tokens.start();

    } catch (error) {
      emit(
        'error',
        `Không khởi động được ZBS Token Manager: ${error.message}`
      );

      if (config.zbsEnabled) {
        server.close();
        process.exitCode = 1;
        return;
      }
    }

    smsMonitor.start();

    await tunnel.ensure({
      interactive: Boolean(
        process.stdin.isTTY &&
        process.stdout.isTTY
      )
    });

    ami.start();

    if (config.dchubEnabled) {
      void snapshot.start();
    }
  }
);

// ==================================================
// SHUTDOWN
// ==================================================

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {

    clearInterval(tunnelWatch);
    clearInterval(compactTimer);

    ami.stop();
    missed.stop();
    smsMonitor.stop();

    server.close(async () => {
      await tokens.stop().catch(() => {});
      process.exit(0);
    });
  });
}
