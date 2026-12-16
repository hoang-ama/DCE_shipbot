import express, { Router, type Request, type Response } from 'express';

interface EmbeddedCallMonitoring {
  getHealth(): Record<string, unknown> & { ok?: boolean };
  getStatus(): Record<string, unknown> & { ami?: Record<string, unknown> };
  getEvents(): Record<string, unknown>;
  setZbsEnabled(enabled: boolean): { enabled: boolean };
  setAmiProcessingEnabled(enabled: boolean): Promise<{ enabled: boolean }>;
  checkZbsStatus(): Promise<Record<string, unknown>>;
  tokenAdmin: {
    publicStatus(): Record<string, unknown>;
    update(req: Request): Promise<Record<string, unknown> & { ok?: boolean }>;
  };
}

export function createCallMonitoringRouter(service: EmbeddedCallMonitoring) {
  const router = Router();
  router.get('/health', (_req, res) => {
    const health = service.getHealth();
    res.status(health.ok ? 200 : 503).json(health);
  });
  router.get('/status', (_req, res) => res.json(service.getStatus()));
  router.get('/events', (_req, res) => res.json(service.getEvents()));
  router.post('/zbs/status/check', async (_req, res) => {
    try {
      const status = await service.checkZbsStatus();
      return res.json({ success: true, status });
    } catch {
      return res.status(500).json({ success: false, error: 'ZBS_STATUS_CHECK_FAILED' });
    }
  });
  router.post('/zbs/enabled', (req, res, next) => {
    express.json({ limit: '2kb' })(req, res, error => {
      if (!error) return next();
      const tooLarge = error?.type === 'entity.too.large';
      return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON' });
    });
  }, (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'INVALID_ENABLED_VALUE' });
    try {
      return res.json({ success: true, ...service.setZbsEnabled(enabled) });
    } catch (error: any) {
      if (error?.code === 'ZBS_CONFIGURATION_INVALID') {
        return res.status(409).json({ success: false, error: 'ZBS_CONFIGURATION_INVALID' });
      }
      return res.status(500).json({ success: false, error: 'ZBS_STATE_UPDATE_FAILED' });
    }
  });
  router.post('/ami/processing', (req, res, next) => {
    express.json({ limit: '2kb' })(req, res, error => {
      if (!error) return next();
      const tooLarge = error?.type === 'entity.too.large';
      return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON' });
    });
  }, async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'INVALID_ENABLED_VALUE' });
    try {
      return res.json({ success: true, ...await service.setAmiProcessingEnabled(enabled) });
    } catch (error: any) {
      const currentAmi = service.getStatus().ami;
      return res.status(500).json({
        success: false,
        enabled: typeof currentAmi?.processingEnabled === 'boolean'
          ? currentAmi.processingEnabled : false,
        error: error?.code === 'AMI_PROCESSING_STATE_PERSISTENCE_FAILED'
          ? 'AMI_PROCESSING_STATE_PERSISTENCE_FAILED'
          : 'AMI_PROCESSING_STATE_UPDATE_FAILED',
      });
    }
  });
  router.get('/admin/zalo/status', (_req, res) => res.json(service.tokenAdmin.publicStatus()));
  router.post('/admin/zalo/token', async (req: Request, res: Response) => {
    try {
      const result = await service.tokenAdmin.update(req);
      return res.status(result.ok === true ? 200 : 502).json(result);
    } catch (error: any) {
      return res.status(error?.statusCode || 500).json({
        error: error?.statusCode ? error.message : 'Lỗi nội bộ khi cập nhật token',
        code: error?.code || 'TOKEN_UPDATE_FAILED',
      });
    }
  });
  return router;
}
