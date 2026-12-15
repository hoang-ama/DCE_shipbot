import { Response, Request, Router } from 'express';
import path from 'path';
import { ROOT_DIR as __dirname } from '../config/paths';
import { adminPasscode } from '../config/env';
import { constantTimeEquals, isAdminAuthorized } from './access-guard';

export const router = Router();

router.get('/api/auth/status', (req: Request, res: Response) => {
  const authRequired = Boolean(adminPasscode) || process.env.NODE_ENV === 'production';
  res.json({ authRequired, authorized: Boolean(adminPasscode) && isAdminAuthorized(req) });
});

router.post('/api/auth/verify', (req: Request, res: Response) => {
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (!adminPasscode) return res.status(503).json({ success: false, error: 'ADMIN_AUTH_NOT_CONFIGURED' });
  if (!passcode || !constantTimeEquals(passcode, adminPasscode)) return res.status(401).json({ success: false, error: 'ADMIN_AUTH_REQUIRED' });
  return res.json({ success: true, authRequired: true });
});

router.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    hasApiKey: !!process.env.GEMINI_API_KEY,
    model: 'gemini-3.1-flash-lite',
    authRequired: Boolean(adminPasscode) || process.env.NODE_ENV === 'production',
  });
});

router.get('/api/export-dify-dsl', (_req: Request, res: Response) => {
  const filePath = path.resolve(__dirname, 'dify_dichung_bot.yml');
  res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="dify_dichung_bot.yml"');
  res.sendFile(filePath);
});
