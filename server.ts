import './src/config/env';
import express from 'express';
import path from 'node:path';
import { port, host, liveZalo, tokenMode, databaseEnabled } from './src/config/env';
import { ROOT_DIR } from './src/config/paths';
import { initPool, databaseState } from './src/database/connection';
import { initDatabaseAndRestore } from './src/database/bootstrap';
import { loadSessionsCache, startSessionCleanup } from './src/chatbot/conversation/service';
import { router as zaloRouter } from './src/modules/zalo/routes';
import { router as customerRouter } from './src/modules/customer/routes';
import { router as bookingRouter } from './src/modules/booking/routes';
import { router as pricingRouter } from './src/modules/pricing/routes';
import { router as supplierRouter } from './src/modules/supplier/routes';
import { router as paymentRouter } from './src/modules/payment/routes';
import { router as asteriskRouter } from './src/modules/asterisk/routes';
import { router as dbRouter } from './src/database/routes';
import { router as systemRouter } from './src/shared/system-routes';
import { accessGuard, validateConfiguration } from './src/shared/access-guard';
import { startHumanPauseCleanup } from './src/chatbot/conversation/handover/pause';
import { createDispatchRouter } from './src/orchestrator/routes';
import { messageRouter } from './src/modules/zalo/webhook';
import { formsRouter } from './src/modules/forms/routes';
import { expressBasicRouter } from './src/chatbot/express-basic/routes';
import { zaloQuoteWorkflow } from './src/chatbot/express-basic/quote-workflow/zalo';
import { createCallMonitoringService } from './call-monitoring-service/src/service.js';
import { createCallMonitoringRouter } from './src/modules/call-monitoring/routes';
import { loadCallMonitoringConfig } from './src/modules/call-monitoring/config';
import { loadTokenCache, startTokenRefreshJob, stopTokenRefreshJob } from './src/modules/zalo/token-manager';
import { startStaffZaloInteractionSyncJob, stopStaffZaloInteractionSyncJob } from './src/modules/supplier/zalo-interaction';
import { configurePortalTokenWriter, restoreSharedTokenStatus, sharedTokenStatus, updateSharedTokens, type SharedTokenPair } from './src/modules/zalo/shared-token-manager';
import { tokenState } from './src/modules/zalo/state';
async function main() {
  validateConfiguration();
  if (databaseEnabled) {
    await initPool();
    await initDatabaseAndRestore();
  }
  loadTokenCache();
  restoreSharedTokenStatus();
  loadSessionsCache();
  await zaloQuoteWorkflow.restore();
  zaloQuoteWorkflow.start();
  const callMonitoringConfig = loadCallMonitoringConfig();
  const callMonitoring = createCallMonitoringService({
    config: callMonitoringConfig,
    onUpdateTokens: (pair: SharedTokenPair) => updateSharedTokens(pair, 'manual'),
    getZbsHealthToken: async () => {
      if (!databaseState.dbPool) return null;

      const { rows } = await databaseState.dbPool.query(
        "SELECT access_token, updated_at FROM zalo_auth WHERE id = 'default' LIMIT 1"
      );
      const saved = rows[0];
      const accessToken = typeof saved?.access_token === 'string' ? saved.access_token.trim() : '';
      const oaId = String(callMonitoringConfig.smsServiceZaloOa || '').trim();
      const updatedAtMs = saved?.updated_at ? new Date(saved.updated_at).getTime() : NaN;
      if (!accessToken || !/^\d{15,22}$/.test(oaId) || !Number.isFinite(updatedAtMs)) return null;
      if (tokenState.currentZaloAccessToken && accessToken !== tokenState.currentZaloAccessToken) return null;
      if (tokenState.oaId && String(tokenState.oaId) !== oaId) return null;

      return {
        accessToken,
        oaId,
        updatedAt: new Date(updatedAtMs).toISOString(),
        databaseSaved: true,
      };
    },
  });
  configurePortalTokenWriter(async pair => {
    const result = await callMonitoring.tokenAdmin.writeTokenToPortal(pair);
    return {
      ok: result.ok,
      ...(result.updatedAt ? { updatedAt: result.updatedAt } : {}),
      ...(result.message ? { message: result.message } : {}),
    };
  });
  const app = express();
  app.disable('x-powered-by');
  app.use(accessGuard);
  app.set('case sensitive routing', true);
  // Call Monitoring token-admin consumes the request stream itself, so mount
  // its router before the global JSON parser.
  app.use('/call-monitoring/api', createCallMonitoringRouter(callMonitoring));
  app.use('/call-monitoring', express.static(callMonitoringConfig.webDir, { index: 'index.html', fallthrough: true }));
  app.use(formsRouter);
  app.use(express.json({
    limit: '25mb',
    verify: (req, _res, buffer) => { (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); },
  }));
  app.use(expressBasicRouter);
  for (const router of [systemRouter, zaloRouter, messageRouter, customerRouter,
    bookingRouter, pricingRouter, supplierRouter, paymentRouter, asteriskRouter, dbRouter]) app.use(router);
  app.use('/api/dispatch', createDispatchRouter());
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Unknown API endpoint' }); });
  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({ root: ROOT_DIR, server: { middlewareMode: true }, appType: 'mpa' });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(ROOT_DIR, 'dist')));
    app.get(['/', '/index.html'], (_req, res) => {
      res.sendFile(path.join(ROOT_DIR, 'dist', 'index.html'));
    });
  }
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[Server]', err?.message || 'Unknown error');
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  });
  startSessionCleanup();
  startHumanPauseCleanup();
  const server = app.listen(port, host, () => {
    console.log(`[dev_bot] http://${host}:${port} | Zalo live=${liveZalo} | token=${tokenMode} | DB=${Boolean(databaseState.dbPool)}`);
    startTokenRefreshJob();
    startStaffZaloInteractionSyncJob();
    void callMonitoring.start().catch(error => {
      console.error('[Call Monitoring] Startup failed:', error?.message || error);
    });
  });
  let shuttingDown = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    zaloQuoteWorkflow.stop();
    const forceExit = setTimeout(() => process.exit(1), 5000);
    forceExit.unref();
    server.close(() => {
      void (async () => {
        await callMonitoring.stop();
        stopStaffZaloInteractionSyncJob();
        stopTokenRefreshJob();
        if (databaseState.dbPool) await databaseState.dbPool.end();
        clearTimeout(forceExit);
        process.exit(0);
      })().catch(error => { console.error('[Shutdown]', error?.message || error); process.exit(1); });
    });
  });
}
main().catch(async error => { console.error('[Startup failed]', error?.message); await databaseState.dbPool?.end(); process.exit(1); });
