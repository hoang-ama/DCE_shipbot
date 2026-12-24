import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import { accessGuard } from '../src/shared/access-guard';

function invokeGuard(path: string, authorization?: string) {
  let statusCode = 200;
  let body: unknown;
  let continued = false;
  const headers: Record<string, string> = {};
  const req = {
    path,
    get: (name: string) => name.toLowerCase() === 'authorization' ? authorization : undefined,
  } as unknown as Request;
  const res = {
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; return this; },
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { body = value; return this; },
  } as unknown as Response;
  const next: NextFunction = () => { continued = true; };
  accessGuard(req, res, next);
  return { statusCode, body, continued, headers };
}

const adminRoutes = [
  '/api/crm/customers',
  '/api/config/routing',
  '/api/ops/accounts',
  '/api/supplier/accounts',
  '/api/express-basic/playground',
  '/api/call-monitoring/status',
  '/call-monitoring/api/status',
  '/call-monitoring/api/admin/zalo/token',
  '/api/db/overview',
  '/api/dispatch/orders',
  '/api/pricing/routes',
  '/api/asterisk/calls',
  '/api/zalo/status',
  '/api/zalo/live',
  '/api/zalo/send-order-bill',
  '/api/config/payment',
  '/api/config/asterisk',
  '/api/orders',
  '/api/orders/DC123/notify-ops',
  '/',
  '/index.html',
  '/call-monitoring',
];

const publicRoutes = [
  '/api/health',
  '/api/zalo/webhook',
  '/api/internal/zalo/webhook',
  '/api/payment/vietqr-webhook',
  '/api/asterisk/incoming-call',
  '/api/orders/DC123/quote',
  '/api/orders/DC123/payment',
];

function withAdminEnv(fn: () => void) {
  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    ADMIN_BASIC_AUTH_USER: process.env.ADMIN_BASIC_AUTH_USER,
    ADMIN_BASIC_AUTH_PASSWORD: process.env.ADMIN_BASIC_AUTH_PASSWORD,
  };
  process.env.NODE_ENV = 'production';
  process.env.ADMIN_BASIC_AUTH_USER = 'admin';
  process.env.ADMIN_BASIC_AUTH_PASSWORD = '0123456789abcdef0123456789abcdef';
  try { fn(); } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('production protects admin endpoints with HTTP Basic Auth', () => {
  withAdminEnv(() => {
    for (const path of adminRoutes) {
      const missing = invokeGuard(path);
      assert.equal(missing.statusCode, 401, path);
      assert.equal(missing.continued, false, path);
      assert.match(missing.headers['www-authenticate'], /^Basic /u);

      const bad = invokeGuard(path, `Basic ${Buffer.from('admin:wrong').toString('base64')}`);
      assert.equal(bad.statusCode, 401, path);

      const good = invokeGuard(path, `Basic ${Buffer.from('admin:0123456789abcdef0123456789abcdef').toString('base64')}`);
      assert.equal(good.statusCode, 200, path);
      assert.equal(good.continued, true, path);
    }
    for (const path of publicRoutes) {
      const result = invokeGuard(path);
      assert.equal(result.statusCode, 200, path);
      assert.equal(result.continued, true, path);
    }
  });
});

test('production fails closed if Basic Auth credentials are missing', () => {
  withAdminEnv(() => {
    delete process.env.ADMIN_BASIC_AUTH_PASSWORD;
    const result = invokeGuard('/api/crm/customers');
    assert.equal(result.statusCode, 503);
    assert.equal(result.continued, false);
  });
});

test('legacy OAuth and direct token mutation endpoints remain unavailable in Shipbot', () => {
  withAdminEnv(() => {
    const auth = `Basic ${Buffer.from('admin:0123456789abcdef0123456789abcdef').toString('base64')}`;
    for (const path of [
      '/api/zalo/oauth/login',
      '/api/zalo/oauth/callback',
      '/api/zalo/refresh-now',
      '/api/zalo/update-token',
    ]) {
      const result = invokeGuard(path, auth);
      assert.equal(result.statusCode, 403, path);
      assert.equal(result.continued, false, path);
    }
  });
});

test('manual Call Monitoring token update is protected by admin auth but not token-owner mode', () => {
  withAdminEnv(() => {
    const path = '/call-monitoring/api/admin/zalo/token';
    const missing = invokeGuard(path);
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.continued, false);

    const auth = `Basic ${Buffer.from('admin:0123456789abcdef0123456789abcdef').toString('base64')}`;
    const authorized = invokeGuard(path, auth);
    assert.equal(authorized.statusCode, 200);
    assert.equal(authorized.continued, true);
  });
});

test('local development still allows admin UI API calls for testing', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  try {
    const result = invokeGuard('/api/crm/customers');
    assert.equal(result.statusCode, 200);
    assert.equal(result.continued, true);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test('legacy passcode login UI, routes, environment and deployment checks are removed', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const deploy = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const envConfig = readFileSync(new URL('../src/config/env.ts', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../src/shared/system-routes.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/frontend/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(compose, /ADMIN_PASSCODE|ADMIN_API_KEY/u);
  assert.doesNotMatch(envExample, /ADMIN_PASSCODE|ADMIN_API_KEY/u);
  assert.doesNotMatch(deploy, /ADMIN_PASSCODE|ADMIN_API_KEY/u);
  assert.doesNotMatch(envConfig, /ADMIN_PASSCODE|ADMIN_API_KEY|adminPasscode/u);
  assert.doesNotMatch(routes, /api\/auth\/(status|verify)|ADMIN_PASSCODE|ADMIN_API_KEY/u);
  assert.doesNotMatch(app, /AdminAuthModal|admin-auth|api\/auth\/status/u);
  assert.match(app, /localStorage\.removeItem\('dce_admin_passcode_v1'\)/u);
  assert.equal(existsSync(new URL('../src/frontend/components/AdminAuthModal.tsx', import.meta.url)), false);
  assert.equal(existsSync(new URL('../src/frontend/utils/auth.ts', import.meta.url)), false);
});
