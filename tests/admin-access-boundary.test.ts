import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import { accessGuard } from '../src/shared/access-guard';

function invokeGuard(path: string) {
  let statusCode = 200;
  let body: unknown;
  let continued = false;
  const req = { path, get: () => undefined } as unknown as Request;
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { body = value; return this; },
  } as unknown as Response;
  const next: NextFunction = () => { continued = true; };
  accessGuard(req, res, next);
  return { statusCode, body, continued };
}

test('production blocks sensitive admin APIs and keeps public integration endpoints reachable', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    for (const path of [
      '/api/crm/customers',
      '/api/config/routing',
      '/api/ops/accounts',
      '/api/supplier/accounts',
      '/api/express-basic/playground',
      '/api/call-monitoring/status',
      '/call-monitoring/api/status',
      '/api/db/overview',
      '/api/dispatch/orders',
      '/api/pricing/routes',
      '/api/asterisk/calls',
      '/api/zalo/status',
      '/api/zalo/live',
      '/api/zalo/update-token',
      '/api/zalo/refresh-now',
      '/api/zalo/send-order-bill',
      '/api/zalo/oauth/start',
      '/api/config/payment',
      '/api/config/asterisk',
      '/api/orders',
      '/api/orders/DC123/notify-ops',
    ]) {
      const result = invokeGuard(path);
      assert.equal(result.statusCode, 403, path);
      if (!/^\/api\/zalo\/(?:oauth\/|update-token|refresh-now)/u.test(path)) {
        assert.deepEqual(result.body, {
          error: 'ADMIN_APIS_DISABLED',
          message: 'API quản trị đang bị vô hiệu hóa trong bản production này.',
        });
      }
      assert.equal(result.continued, false, path);
    }

    for (const path of [
      '/api/health',
      '/api/zalo/webhook',
      '/api/internal/zalo/webhook',
      '/api/payment/vietqr-webhook',
      '/api/asterisk/incoming-call',
      '/api/orders/DC123/quote',
      '/api/orders/DC123/payment',
    ]) {
      const result = invokeGuard(path);
      assert.equal(result.statusCode, 200, path);
      assert.equal(result.continued, true, path);
    }
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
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
