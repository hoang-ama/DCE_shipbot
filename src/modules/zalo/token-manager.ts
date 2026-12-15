import fs from 'node:fs';
import path from 'node:path';
import { allowRefresh } from '../../config/env';
import { runtime } from '../../config/runtime';
import { databaseState } from '../../database/connection';
import { logZaloEvent } from './events';
import { TOKEN_CACHE_FILE, tokenState, type TokenCacheRecord } from './state';
import { withTokenMutationLock } from './token-mutation-lock';

type RefreshSource = 'scheduled_refresh' | 'manual_refresh' | 'send_error_refresh';
let refreshInFlight: Promise<string | null> | undefined;
let refreshTimer: ReturnType<typeof setInterval> | undefined;
let fetchForRefresh: typeof fetch = fetch;

function readRecord(): Partial<TokenCacheRecord> {
  try {
    if (!fs.existsSync(TOKEN_CACHE_FILE)) return {};
    const value = JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function persistTokenRecoveryRecord(
  patch: Partial<TokenCacheRecord>
): void {
  const current = readRecord();
  const record = { ...current, ...patch };
  fs.mkdirSync(path.dirname(TOKEN_CACHE_FILE), { recursive: true, mode: 0o700 });
  const temporary = `${TOKEN_CACHE_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, TOKEN_CACHE_FILE);
  fs.chmodSync(TOKEN_CACHE_FILE, 0o600);
}

function installRecord(record: Partial<TokenCacheRecord>) {
  const timestamp = Date.parse(record.updated_at || '');
  if (typeof record.access_token !== 'string' || !record.access_token ||
      typeof record.refresh_token !== 'string' || !record.refresh_token ||
      !Number.isFinite(timestamp) || timestamp < tokenState.lastTokenRefreshTimestamp) return false;
  if (timestamp === tokenState.lastTokenRefreshTimestamp &&
      tokenState.currentZaloAccessToken &&
      (record.access_token !== tokenState.currentZaloAccessToken ||
       record.refresh_token !== tokenState.currentZaloRefreshToken)) return false;

  tokenState.currentZaloAccessToken = record.access_token;
  tokenState.currentZaloRefreshToken = record.refresh_token;
  tokenState.lastTokenRefreshTimestamp = timestamp;
  tokenState.oaId = typeof record.oa_id === 'string' ? record.oa_id : '';
  tokenState.oaName = typeof record.oa_name === 'string' ? record.oa_name : '';
  tokenState.syncMetadata = record.sync || null;
  tokenState.refreshAttempt = record.refreshAttempt || null;
  return true;
}

export function loadTokenCache(): void {
  try {
    installRecord(readRecord());
  } catch {
    console.warn('[Zalo Token] Không đọc được token cache.');
  }
}

export async function saveTokenCache(
  accessToken: string,
  refreshToken: string,
  updatedAt = new Date().toISOString(),
  identity: { oaId?: string; oaName?: string } = {}
): Promise<{ localSaved: true; databaseSaved: true }> {
  tokenState.currentZaloAccessToken = accessToken;
  tokenState.currentZaloRefreshToken = refreshToken;
  tokenState.lastTokenRefreshTimestamp = Date.parse(updatedAt);
  if (identity.oaId !== undefined) tokenState.oaId = identity.oaId;
  if (identity.oaName !== undefined) tokenState.oaName = identity.oaName;

  persistTokenRecoveryRecord({
    access_token: accessToken,
    refresh_token: refreshToken,
    updated_at: updatedAt,
    oa_id: tokenState.oaId,
    oa_name: tokenState.oaName,
    sync: tokenState.syncMetadata || undefined,
    refreshAttempt: tokenState.refreshAttempt,
  });

  if (!databaseState.dbPool) {
    throw Object.assign(new Error('TOKEN_DATABASE_UNAVAILABLE'), {
      code: 'TOKEN_DATABASE_UNAVAILABLE', localSaved: true, databaseSaved: false,
    });
  }
  try {
    await databaseState.dbPool.query(
      `INSERT INTO zalo_auth (id, access_token, refresh_token, updated_at)
       VALUES ('default', $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET access_token=EXCLUDED.access_token,
       refresh_token=EXCLUDED.refresh_token, updated_at=EXCLUDED.updated_at`,
      [accessToken, refreshToken, updatedAt]
    );
  } catch {
    throw Object.assign(new Error('TOKEN_DATABASE_WRITE_FAILED'), {
      code: 'TOKEN_DATABASE_WRITE_FAILED', localSaved: true, databaseSaved: false,
    });
  }
  return { localSaved: true, databaseSaved: true };
}

export function configureTokenRefreshFetch(fetchImpl: typeof fetch) {
  fetchForRefresh = fetchImpl;
}

export async function refreshZaloAccessToken(
  source: RefreshSource = 'scheduled_refresh',
  rejectedToken?: string
): Promise<string | null> {
  if (!allowRefresh) return null;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = withTokenMutationLock(async () => {
    if (rejectedToken && tokenState.currentZaloAccessToken &&
        rejectedToken !== tokenState.currentZaloAccessToken) {
      return tokenState.currentZaloAccessToken;
    }
    return performRefresh(source);
  }).finally(() => { refreshInFlight = undefined; });
  return refreshInFlight;
}

async function performRefresh(source: RefreshSource): Promise<string | null> {
  if (!allowRefresh || !tokenState.currentZaloRefreshToken || !tokenState.oaId ||
      !process.env.ZALO_APP_ID || !process.env.ZALO_APP_SECRET) return null;
  const { sharedTokenStatus, updateSharedTokensUnlocked } = await import('./shared-token-manager');
  if (sharedTokenStatus.state !== 'SYNCED') return null;

  tokenState.refreshAttempt = { state: 'IN_PROGRESS', startedAt: new Date().toISOString() };
  try {
    persistTokenRecoveryRecord({ refreshAttempt: tokenState.refreshAttempt });
  } catch {
    sharedTokenStatus.state = 'UNKNOWN';
    sharedTokenStatus.lastError = 'REFRESH_RECOVERY_MARKER_FAILED';
    return null;
  }

  try {
    const response = await fetchForRefresh('https://oauth.zalo.me/v4/oa/access_token', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', secret_key: process.env.ZALO_APP_SECRET },
      body: new URLSearchParams({ refresh_token: tokenState.currentZaloRefreshToken,
        app_id: process.env.ZALO_APP_ID, grant_type: 'refresh_token' }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json() as Record<string, unknown>;
    const access = typeof data.access_token === 'string' ? data.access_token.trim() : '';
    const refresh = typeof data.refresh_token === 'string' ? data.refresh_token.trim() : '';
    if (!response.ok || !access || !refresh) {
      sharedTokenStatus.state = 'UNKNOWN';
      sharedTokenStatus.lastError = 'OAUTH_REFRESH_REJECTED_OR_UNCERTAIN';
      tokenState.refreshAttempt = { state: 'UNKNOWN', startedAt: tokenState.refreshAttempt.startedAt };
      tokenState.syncMetadata = {
        state: 'UNKNOWN', version: sharedTokenStatus.lastUpdatedAt || '',
        localSaved: sharedTokenStatus.localSaved,
        databaseSaved: sharedTokenStatus.databaseSaved,
        portalSaved: sharedTokenStatus.portalSaved,
        lastSyncedAt: sharedTokenStatus.lastSyncedAt,
        lastSource: sharedTokenStatus.lastSource,
        lastError: sharedTokenStatus.lastError,
      };
      await persistTokenRecoveryRecord({ refreshAttempt: tokenState.refreshAttempt, sync: tokenState.syncMetadata });
      logZaloEvent('error', 'Zalo OAuth refresh không trả về một cặp token hợp lệ.');
      return null;
    }
    const result = await updateSharedTokensUnlocked({
      oa_id: tokenState.oaId, oa_name: tokenState.oaName,
      access_token: access, refresh_token: refresh,
    }, source);
    tokenState.refreshAttempt = result.ok ? null : { state: 'UNKNOWN', startedAt: new Date().toISOString() };
    await persistTokenRecoveryRecord({ refreshAttempt: tokenState.refreshAttempt });
    if (!result.ok) return null;
    logZaloEvent('token_refresh', 'Zalo token đã refresh và đồng bộ thành công.');
    return tokenState.currentZaloAccessToken;
  } catch {
    sharedTokenStatus.state = 'UNKNOWN';
    sharedTokenStatus.lastError = 'OAUTH_REFRESH_OUTCOME_UNKNOWN';
    tokenState.refreshAttempt = { state: 'UNKNOWN', startedAt: tokenState.refreshAttempt?.startedAt || new Date().toISOString() };
    try {
      tokenState.syncMetadata = {
        state: 'UNKNOWN', version: sharedTokenStatus.lastUpdatedAt || '',
        localSaved: sharedTokenStatus.localSaved,
        databaseSaved: sharedTokenStatus.databaseSaved,
        portalSaved: sharedTokenStatus.portalSaved,
        lastSyncedAt: sharedTokenStatus.lastSyncedAt,
        lastSource: sharedTokenStatus.lastSource,
        lastError: sharedTokenStatus.lastError,
      };
      persistTokenRecoveryRecord({ refreshAttempt: tokenState.refreshAttempt, sync: tokenState.syncMetadata });
    } catch { /* Preserve the in-memory UNKNOWN state if disk is unavailable. */ }
    logZaloEvent('error', 'Không xác định kết quả refresh Zalo OAuth; refresh đã bị khóa để đối soát.');
    return null;
  }
}

export function startTokenRefreshJob(): void {
  if (!allowRefresh || refreshTimer) return;
  refreshTimer = setInterval(() => {
    if (sharedSyncState() !== 'SYNCED' || !tokenState.lastTokenRefreshTimestamp) return;
    const hours = (Date.now() - tokenState.lastTokenRefreshTimestamp) / 3_600_000;
    if (hours >= runtime.zalo.refreshAfterHours) void refreshZaloAccessToken('scheduled_refresh');
  }, runtime.zalo.refreshCheckIntervalMinutes * 60_000);
  refreshTimer.unref?.();
}

function sharedSyncState() {
  return tokenState.syncMetadata?.state || 'NOT_INITIALIZED';
}

export function stopTokenRefreshJob(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = undefined;
}
