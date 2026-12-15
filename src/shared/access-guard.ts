import { timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { liveZalo, tokenMode, databaseEnabled } from '../config/env';
import { runtime } from '../config/runtime';

export function constantTimeEquals(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

export function validateConfiguration() {
  if (!['disabled', 'access_only', 'local_owner'].includes(tokenMode)) {
    throw new Error('Unknown runtime.zalo.tokenMode');
  }
  if (liveZalo && (tokenMode === 'disabled' || !process.env.ZALO_APP_ID)) {
    console.warn('[Config] ZALO_APP_ID missing while liveZalo=true; OAuth/refresh disabled until configured.');
  }
  if (databaseEnabled) {
    const url = new URL(process.env.DATABASE_URL || '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
      throw new Error('Invalid DATABASE_URL');
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !runtime.database.allowRemote) {
      throw new Error('Remote DB disabled; use dedicated local development DB');
    }
  }
}

function isSensitiveAdminPath(pathNormalized: string): boolean {
  if (
    pathNormalized.startsWith('/api/crm') ||
    pathNormalized.startsWith('/api/config') ||
    pathNormalized === '/api/express-agent/playground' ||
    pathNormalized.startsWith('/api/ops') ||
    pathNormalized.startsWith('/api/supplier') ||
    pathNormalized.startsWith('/api/express-basic') ||
    pathNormalized.startsWith('/api/call-monitoring') ||
    pathNormalized.startsWith('/call-monitoring/api') ||
    pathNormalized.startsWith('/api/db') ||
    pathNormalized.startsWith('/api/dispatch') ||
    pathNormalized.startsWith('/api/pricing/routes') ||
    pathNormalized === '/api/asterisk/calls' ||
    pathNormalized === '/api/zalo/status' ||
    pathNormalized === '/api/zalo/live' ||
    pathNormalized === '/api/zalo/update-token' ||
    pathNormalized === '/api/zalo/refresh-now' ||
    pathNormalized === '/api/zalo/send-order-bill' ||
    pathNormalized.startsWith('/api/zalo/oauth')
  ) {
    return true;
  }

  // /api/orders/* EXCEPT public 1-click portals (/quote, /payment) and notify-ops? Note notify-ops is admin/internal too
  if (pathNormalized === '/api/orders' || pathNormalized.startsWith('/api/orders/')) {
    if (/^\/api\/orders\/[^/]+\/(?:quote|payment)$/.test(pathNormalized)) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Protect administrator APIs and the administrator landing pages in production.
 * The Basic Auth challenge on `/` lets the browser authenticate before the
 * frontend starts its same-origin API requests.
 * Public webhook, health and customer portal endpoints retain their existing
 * access behavior.
 */
function isAdminProtectedPath(pathNormalized: string): boolean {
  return isSensitiveAdminPath(pathNormalized) ||
    pathNormalized === '/' ||
    pathNormalized === '/index.html' ||
    pathNormalized === '/call-monitoring';
}

function readBasicCredentials(header: string | undefined): { username: string; password: string } | null {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(header || '');
  if (!match) return null;

  // Base64 decoding may produce malformed input; only accept user:password.
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 1) return null;
  return {
    username: decoded.slice(0, separator),
    password: decoded.slice(separator + 1),
  };
}

export function accessGuard(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const p = req.path.toLowerCase().replace(/\/+$/, '') || '/';

  const isZaloTokenMutation = /^\/api\/zalo\/(oauth\/|refresh-now|update-token)/.test(p);
  const isCallMonitoringTokenMutation = p === '/call-monitoring/api/admin/zalo/token';
  if ((isZaloTokenMutation && (!liveZalo || tokenMode !== 'local_owner')) ||
      (isCallMonitoringTokenMutation && tokenMode !== 'local_owner')) {
    return res.status(403).json({
      error: 'Token owner actions disabled',
    });
  }

  if (process.env.NODE_ENV === 'production' && isAdminProtectedPath(p)) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');

    const expectedUser = process.env.ADMIN_BASIC_AUTH_USER || '';
    const expectedPassword = process.env.ADMIN_BASIC_AUTH_PASSWORD || '';
    if (!expectedUser || expectedUser.includes(':') || expectedPassword.length < 16) {
      // Fail closed: never expose administrator endpoints if configuration is missing.
      return res.status(503).json({
        error: 'ADMIN_BASIC_AUTH_NOT_CONFIGURED',
        message: 'Chưa cấu hình tài khoản quản trị hợp lệ.',
      });
    }

    const provided = readBasicCredentials(req.get('authorization'));
    const authorized = provided !== null &&
      constantTimeEquals(provided.username, expectedUser) &&
      constantTimeEquals(provided.password, expectedPassword);
    if (!authorized) {
      res.setHeader('WWW-Authenticate', 'Basic realm="DCE Shipbot Admin", charset="UTF-8"');
      return res.status(401).json({ error: 'ADMIN_AUTH_REQUIRED' });
    }
  }

  next();
}
