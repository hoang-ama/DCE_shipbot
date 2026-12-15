import { databaseState } from '../../database/connection';
import { tokenState, type TokenCacheRecord, type TokenSyncMetadata } from './state';
import { withTokenMutationLock } from './token-mutation-lock';

export interface SharedTokenPair {
  oa_id: string;
  oa_name: string;
  access_token: string;
  refresh_token: string;
}

export type TokenUpdateSource = 'manual' | 'scheduled_refresh' | 'manual_refresh' | 'send_error_refresh';
export type TokenSyncState = TokenSyncMetadata['state'];

export const sharedTokenStatus = {
  state: 'NOT_INITIALIZED' as TokenSyncState,
  localSaved: false,
  databaseSaved: false,
  portalSaved: false,
  lastUpdatedAt: null as string | null,
  lastSyncedAt: null as string | null,
  lastSource: null as TokenUpdateSource | null,
  lastError: null as string | null,
};

type PortalTokenWriter = (pair: SharedTokenPair) => Promise<{ ok: boolean; updatedAt?: string; message?: string }>;
let portalWriter: PortalTokenWriter | null = null;
export function configurePortalTokenWriter(writer: PortalTokenWriter): void {
  portalWriter = writer;
}

function copyStatus(): TokenSyncMetadata {
  return {
    state: sharedTokenStatus.state,
    version: sharedTokenStatus.lastUpdatedAt || '',
    localSaved: sharedTokenStatus.localSaved,
    databaseSaved: sharedTokenStatus.databaseSaved,
    portalSaved: sharedTokenStatus.portalSaved,
    lastSyncedAt: sharedTokenStatus.lastSyncedAt,
    lastSource: sharedTokenStatus.lastSource,
    lastError: sharedTokenStatus.lastError,
  };
}

async function persistSyncStatus(): Promise<void> {
  tokenState.syncMetadata = copyStatus();
  const { persistTokenRecoveryRecord } = await import('./token-manager');
  persistTokenRecoveryRecord({
    access_token: tokenState.currentZaloAccessToken,
    refresh_token: tokenState.currentZaloRefreshToken,
    updated_at: tokenState.lastTokenRefreshTimestamp
      ? new Date(tokenState.lastTokenRefreshTimestamp).toISOString()
      : sharedTokenStatus.lastUpdatedAt || new Date().toISOString(),
    oa_id: tokenState.oaId,
    oa_name: tokenState.oaName,
    sync: tokenState.syncMetadata,
    refreshAttempt: tokenState.refreshAttempt,
  } satisfies Partial<TokenCacheRecord>);
}

export function restoreSharedTokenStatus(): void {
  const metadata = tokenState.syncMetadata;
  const sameVersion = Boolean(metadata?.version && tokenState.lastTokenRefreshTimestamp &&
    Date.parse(metadata.version) === tokenState.lastTokenRefreshTimestamp);
  if (sameVersion && metadata) {
    Object.assign(sharedTokenStatus, {
      state: metadata.state,
      localSaved: metadata.localSaved,
      databaseSaved: metadata.databaseSaved,
      portalSaved: metadata.portalSaved,
      lastUpdatedAt: metadata.version,
      lastSyncedAt: metadata.lastSyncedAt,
      lastSource: metadata.lastSource as TokenUpdateSource | null,
      lastError: metadata.lastError,
    });
  } else {
    Object.assign(sharedTokenStatus, {
      state: 'NOT_INITIALIZED', localSaved: false, databaseSaved: false,
      portalSaved: false, lastUpdatedAt: null, lastSyncedAt: null,
      lastSource: null, lastError: null,
    });
  }
  if (tokenState.refreshAttempt) {
    sharedTokenStatus.state = 'UNKNOWN';
    sharedTokenStatus.lastError = 'REFRESH_OUTCOME_REQUIRES_RECONCILIATION';
    tokenState.syncMetadata = {
      ...(tokenState.syncMetadata || {
        version: '', localSaved: false, databaseSaved: false, portalSaved: false,
        lastSyncedAt: null, lastSource: null, lastError: null,
      }),
      state: 'UNKNOWN',
      lastError: 'REFRESH_OUTCOME_REQUIRES_RECONCILIATION',
    };
  }
}

export async function updateSharedTokensUnlocked(
  pair: SharedTokenPair,
  source: TokenUpdateSource = 'manual'
) {
  if (!portalWriter) throw new Error('PORTAL_TOKEN_WRITER_NOT_CONFIGURED');
  if (![pair.oa_id, pair.access_token, pair.refresh_token].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('TOKEN_PAIR_INVALID');
  }

  const updatedAt = new Date().toISOString();
  tokenState.currentZaloAccessToken = pair.access_token;
  tokenState.currentZaloRefreshToken = pair.refresh_token;
  tokenState.lastTokenRefreshTimestamp = Date.parse(updatedAt);
  tokenState.oaId = pair.oa_id;
  tokenState.oaName = pair.oa_name;
  Object.assign(sharedTokenStatus, {
    state: 'SYNCING', localSaved: false, databaseSaved: false, portalSaved: false,
    lastUpdatedAt: updatedAt, lastSource: source, lastError: null,
  });

  try {
    await persistSyncStatus();
  } catch {
    sharedTokenStatus.state = 'UNKNOWN';
    sharedTokenStatus.lastError = 'TOKEN_RECOVERY_WRITE_FAILED';
    return getPublicSyncResult();
  }

  const { saveTokenCache } = await import('./token-manager');
  try {
    const saved = await saveTokenCache(pair.access_token, pair.refresh_token, updatedAt, {
      oaId: pair.oa_id, oaName: pair.oa_name,
    });
    sharedTokenStatus.localSaved = saved.localSaved;
    sharedTokenStatus.databaseSaved = saved.databaseSaved && Boolean(databaseState.dbPool);
  } catch (error: any) {
    sharedTokenStatus.localSaved = error?.localSaved === true;
    sharedTokenStatus.databaseSaved = error?.databaseSaved === true && Boolean(databaseState.dbPool);
    sharedTokenStatus.lastError = error?.code || 'LOCAL_OR_DATABASE_TOKEN_SAVE_FAILED';
  }

  try {
    const portalResult = await portalWriter(pair);
    sharedTokenStatus.portalSaved = portalResult?.ok === true;
    if (!sharedTokenStatus.portalSaved) sharedTokenStatus.lastError ||= 'PORTAL_TOKEN_SYNC_FAILED';
    if (portalResult?.updatedAt) sharedTokenStatus.lastSyncedAt = portalResult.updatedAt;
  } catch (error: any) {
    sharedTokenStatus.portalSaved = false;
    sharedTokenStatus.lastError = error?.code || 'PORTAL_TOKEN_SYNC_FAILED';
  }

  sharedTokenStatus.state = sharedTokenStatus.lastError === 'PORTAL_WRITE_UNKNOWN'
    ? 'UNKNOWN'
    : sharedTokenStatus.localSaved &&
    sharedTokenStatus.databaseSaved && sharedTokenStatus.portalSaved
    ? 'SYNCED'
    : 'PENDING_SYNC';
  if (sharedTokenStatus.state === 'SYNCED') sharedTokenStatus.lastError = null;
  try { await persistSyncStatus(); }
  catch {
    sharedTokenStatus.state = 'UNKNOWN';
    sharedTokenStatus.lastError = 'TOKEN_SYNC_STATUS_PERSIST_FAILED';
  }
  return getPublicSyncResult();
}

export function updateSharedTokens(pair: SharedTokenPair, source: TokenUpdateSource = 'manual') {
  return withTokenMutationLock(() => updateSharedTokensUnlocked(pair, source));
}

export function getPublicSyncResult() {
  const { state, localSaved, databaseSaved, portalSaved, lastUpdatedAt, lastSyncedAt, lastSource, lastError } = sharedTokenStatus;
  const ok = state === 'SYNCED';
  return {
    ok, state, localSaved, databaseSaved, portalSaved,
    lastUpdatedAt, lastSyncedAt, lastSource, lastError,
    message: ok
      ? 'Đã lưu token cho Shipbot và đồng bộ Call Monitoring/Portal.'
      : 'Token chưa được lưu và đồng bộ hoàn tất ở tất cả các vị trí.',
  };
}
