import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dce-shared-tokens-'));
process.env.ZALO_TOKEN_CACHE_FILE = path.join(tempDir, '.zalo_token.json');

const [{ databaseState }, { tokenState }, shared, manager] = await Promise.all([
  import('../src/database/connection'),
  import('../src/modules/zalo/state'),
  import('../src/modules/zalo/shared-token-manager'),
  import('../src/modules/zalo/token-manager'),
]);

const pair = (suffix: string) => ({
  oa_id: '2840467027793020679',
  oa_name: 'Đi Chung test',
  access_token: `test-access-token-${suffix}-long-enough`,
  refresh_token: `test-refresh-token-${suffix}-long-enough`,
});

test('shared token manager persists one coherent pair and reports partial outcomes safely', async t => {
  const databaseWrites: unknown[][] = [];
  databaseState.dbPool = { query: async (_sql: string, values: unknown[]) => { databaseWrites.push(values); return { rows: [] }; } } as any;

  await t.test('manual token update writes RAM, private recovery cache, PostgreSQL and Portal', async () => {
    let portalCalls = 0;
    shared.configurePortalTokenWriter(async input => {
      portalCalls++;
      assert.equal(input.access_token, pair('manual').access_token);
      return { ok: true, updatedAt: new Date().toISOString() };
    });
    const result = await shared.updateSharedTokens(pair('manual'), 'manual');
    assert.equal(result.state, 'SYNCED');
    assert.equal(result.localSaved, true);
    assert.equal(result.databaseSaved, true);
    assert.equal(result.portalSaved, true);
    assert.equal(portalCalls, 1);
    assert.equal(tokenState.currentZaloAccessToken, pair('manual').access_token);
    assert.deepEqual(databaseWrites.at(-1)?.slice(0, 2), [pair('manual').access_token, pair('manual').refresh_token]);
    const cached = JSON.parse(readFileSync(process.env.ZALO_TOKEN_CACHE_FILE!, 'utf8'));
    assert.equal(cached.access_token, pair('manual').access_token);
    assert.equal(cached.refresh_token, pair('manual').refresh_token);
    assert.equal(cached.sync.state, 'SYNCED');
    assert.equal(statSync(process.env.ZALO_TOKEN_CACHE_FILE!).mode & 0o777, 0o600);
    assert.equal('access_token' in result, false);
    assert.equal('refresh_token' in result, false);
  });

  await t.test('Portal timeout is recorded UNKNOWN and is not automatically retried', async () => {
    let portalCalls = 0;
    shared.configurePortalTokenWriter(async () => {
      portalCalls++;
      throw Object.assign(new Error('timeout'), { code: 'PORTAL_WRITE_UNKNOWN' });
    });
    const result = await shared.updateSharedTokens(pair('unknown'), 'manual');
    assert.equal(result.state, 'UNKNOWN');
    assert.equal(result.localSaved, true);
    assert.equal(result.databaseSaved, true);
    assert.equal(result.portalSaved, false);
    assert.equal(portalCalls, 1);
  });

  await t.test('PostgreSQL failure keeps the new recovery pair and never claims full sync', async () => {
    databaseState.dbPool = { query: async () => { throw new Error('db down'); } } as any;
    shared.configurePortalTokenWriter(async () => ({ ok: true }));
    const result = await shared.updateSharedTokens(pair('db-fail'), 'manual');
    assert.equal(result.state, 'PENDING_SYNC');
    assert.equal(result.localSaved, true);
    assert.equal(result.databaseSaved, false);
    assert.equal(result.portalSaved, true);
    const cached = JSON.parse(readFileSync(process.env.ZALO_TOKEN_CACHE_FILE!, 'utf8'));
    assert.equal(cached.access_token, pair('db-fail').access_token);
    assert.equal(tokenState.currentZaloRefreshToken, pair('db-fail').refresh_token);
    databaseState.dbPool = { query: async (_sql: string, values: unknown[]) => { databaseWrites.push(values); return { rows: [] }; } } as any;
  });

  await t.test('concurrent token changes use one process-wide mutation queue', async () => {
    const order: string[] = [];
    shared.configurePortalTokenWriter(async input => {
      order.push(input.access_token);
      await new Promise(resolve => setTimeout(resolve, 15));
      return { ok: true };
    });
    const first = pair('first');
    const second = pair('second');
    await Promise.all([
      shared.updateSharedTokens(first, 'manual'),
      shared.updateSharedTokens(second, 'manual'),
    ]);
    assert.deepEqual(order, [first.access_token, second.access_token]);
    assert.equal(tokenState.currentZaloAccessToken, second.access_token);
  });

  await t.test('refresh starts for the synchronized pair without an owner environment flag', async () => {
    const previousAppId = process.env.ZALO_APP_ID;
    const previousAppSecret = process.env.ZALO_APP_SECRET;
    process.env.ZALO_APP_ID = 'mock-app-id';
    process.env.ZALO_APP_SECRET = 'mock-app-secret';
    tokenState.oaId = 'mock-oa-id';
    tokenState.oaName = 'Mock OA';
    tokenState.currentZaloAccessToken = pair('current').access_token;
    tokenState.currentZaloRefreshToken = pair('current').refresh_token;
    shared.sharedTokenStatus.state = 'SYNCED';
    let oauthCalls = 0;
    manager.configureTokenRefreshFetch(async () => {
      oauthCalls++;
      return new Response('{}');
    });
    assert.equal(await manager.refreshZaloAccessToken('manual_refresh'), null);
    assert.equal(oauthCalls, 1);
    if (previousAppId === undefined) delete process.env.ZALO_APP_ID;
    else process.env.ZALO_APP_ID = previousAppId;
    if (previousAppSecret === undefined) delete process.env.ZALO_APP_SECRET;
    else process.env.ZALO_APP_SECRET = previousAppSecret;
  });

  databaseState.dbPool = null;
  rmSync(tempDir, { recursive: true, force: true });
});
