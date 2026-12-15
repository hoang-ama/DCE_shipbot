import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dce-token-manager-'));
const cacheFile = path.join(tempDir, '.zalo_token.json');
process.env.ZALO_TOKEN_CACHE_FILE = cacheFile;
const [{ tokenState }, manager] = await Promise.all([
  import('../src/modules/zalo/state'),
  import('../src/modules/zalo/token-manager'),
]);

test('token cache restores only a coherent pair with its own timestamp and metadata', () => {
  tokenState.currentZaloAccessToken = '';
  tokenState.currentZaloRefreshToken = '';
  tokenState.lastTokenRefreshTimestamp = 0;
  writeFileSync(cacheFile, JSON.stringify({
    access_token: 'cache-access-token-valid',
    refresh_token: 'cache-refresh-token-valid',
    updated_at: '2026-12-09T00:00:00.000Z',
    oa_id: '2840467027793020679',
    oa_name: 'Dichung',
    sync: { state: 'SYNCED', version: '2026-12-09T00:00:00.000Z', localSaved: true, databaseSaved: true, portalSaved: true, lastSyncedAt: '2026-12-09T00:00:00.000Z', lastSource: 'manual', lastError: null },
  }), { mode: 0o600 });

  manager.loadTokenCache();
  assert.equal(tokenState.currentZaloAccessToken, 'cache-access-token-valid');
  assert.equal(tokenState.currentZaloRefreshToken, 'cache-refresh-token-valid');
  assert.equal(tokenState.lastTokenRefreshTimestamp, Date.parse('2026-12-09T00:00:00.000Z'));
  assert.equal(tokenState.oaId, '2840467027793020679');
  assert.equal(tokenState.syncMetadata?.state, 'SYNCED');

  writeFileSync(cacheFile, JSON.stringify({
    access_token: 'new-access-without-refresh',
    updated_at: '2026-12-10T00:00:00.000Z',
  }), { mode: 0o600 });
  tokenState.currentZaloAccessToken = '';
  tokenState.currentZaloRefreshToken = '';
  tokenState.lastTokenRefreshTimestamp = 0;
  manager.loadTokenCache();
  assert.equal(tokenState.currentZaloAccessToken, '');
  assert.equal(tokenState.currentZaloRefreshToken, '');
});

test('unknown refresh attempt is recovered as UNKNOWN and never treated as synced', async () => {
  writeFileSync(cacheFile, JSON.stringify({
    access_token: 'cache-access-token-valid',
    refresh_token: 'cache-refresh-token-valid',
    updated_at: '2026-12-09T00:00:00.000Z',
    oa_id: '2840467027793020679',
    sync: { state: 'SYNCED', version: '2026-12-09T00:00:00.000Z', localSaved: true, databaseSaved: true, portalSaved: true, lastSyncedAt: null, lastSource: 'manual', lastError: null },
    refreshAttempt: { state: 'UNKNOWN', startedAt: '2026-12-10T00:00:00.000Z' },
  }), { mode: 0o600 });
  manager.loadTokenCache();
  const { restoreSharedTokenStatus, sharedTokenStatus } = await import('../src/modules/zalo/shared-token-manager');
  restoreSharedTokenStatus();
  assert.equal(sharedTokenStatus.state, 'UNKNOWN');
  assert.equal(tokenState.syncMetadata?.state, 'UNKNOWN');
});

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});
