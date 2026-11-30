import express, { Request, Response } from 'express';
import path from 'path';
import { Router } from 'express';
import { ROOT_DIR as __dirname } from '../config/paths';
import { adminPasscode } from '../config/env';
import { constantTimeEquals, isAdminAuthorized } from './access-guard';
import { getQwenRoutingStatus, setQwenTarget, type QwenTarget } from '../chatbot/services/qwen-routing';

export const router = Router();

router.get('/api/config/qwen-route', async (req: Request, res: Response) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'ADMIN_AUTH_REQUIRED' });
  res.setHeader('Cache-Control', 'no-store');
  return res.json(await getQwenRoutingStatus());
});

router.post('/api/config/qwen-route', async (req: Request, res: Response) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'ADMIN_AUTH_REQUIRED' });
  const target = req.body?.target;
  if (target !== 'vps' && target !== 'local') return res.status(400).json({ error: 'QWEN_TARGET_INVALID' });
  setQwenTarget(target as QwenTarget);
  res.setHeader('Cache-Control', 'no-store');
  return res.json(await getQwenRoutingStatus());
});

router.post('/api/config/qwen-route/check', async (req: Request, res: Response) => {
  if (!isAdminAuthorized(req)) return res.status(401).json({ error: 'ADMIN_AUTH_REQUIRED' });
  res.setHeader('Cache-Control', 'no-store');
  return res.json(await getQwenRoutingStatus());
});

router.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    hasApiKey: !!process.env.GEMINI_API_KEY,
    model: 'gemini-3.1-flash-lite',
    authRequired: Boolean(adminPasscode),
  });
});

router.get('/api/auth/status', (req: Request, res: Response) => {
  res.json({
    authRequired: Boolean(adminPasscode),
    authorized: isAdminAuthorized(req),
  });
});

router.post('/api/auth/verify', (req: Request, res: Response) => {
  const { passcode } = req.body || {};
  if (!adminPasscode) {
    return res.json({ success: true, authRequired: false });
  }
  const candidate = typeof passcode === 'string' ? passcode.trim() : '';
  if (candidate && constantTimeEquals(candidate, adminPasscode)) {
    return res.json({ success: true, authRequired: true });
  }
  return res.status(401).json({ success: false, error: 'Mật khẩu quản trị không đúng!' });
});

router.get('/api/export-dify-dsl', (_req: Request, res: Response) => {
  const filePath = path.resolve(__dirname, 'dify_dichung_bot.yml');
  res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="dify_dichung_bot.yml"');
  res.sendFile(filePath);
});
