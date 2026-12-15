import { Request, Response, Router } from 'express';
import path from 'path';
import { ROOT_DIR as __dirname } from '../config/paths';

export const router = Router();

router.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    hasApiKey: !!process.env.GEMINI_API_KEY,
    model: 'gemini-3.1-flash-lite',
  });
});

router.get('/api/export-dify-dsl', (_req: Request, res: Response) => {
  const filePath = path.resolve(__dirname, 'dify_dichung_bot.yml');
  res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="dify_dichung_bot.yml"');
  res.sendFile(filePath);
});
