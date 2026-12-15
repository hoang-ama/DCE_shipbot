import path from 'node:path';
import { ROOT_DIR } from '../../config/paths';

export interface TokenSyncMetadata {
  state: 'NOT_INITIALIZED' | 'SYNCING' | 'SYNCED' | 'PENDING_SYNC' | 'UNKNOWN';
  version: string;
  localSaved: boolean;
  databaseSaved: boolean;
  portalSaved: boolean;
  lastSyncedAt: string | null;
  lastSource: string | null;
  lastError: string | null;
}

export interface TokenCacheRecord {
  access_token: string;
  refresh_token: string;
  updated_at: string;
  oa_id?: string;
  oa_name?: string;
  sync?: TokenSyncMetadata;
  refreshAttempt?: { state: 'IN_PROGRESS' | 'UNKNOWN'; startedAt: string } | null;
}

export const tokenState = {
  currentZaloAccessToken: '',
  currentZaloRefreshToken: '',
  lastTokenRefreshTimestamp: 0,
  oaId: '',
  oaName: '',
  syncMetadata: null as TokenSyncMetadata | null,
  refreshAttempt: null as TokenCacheRecord['refreshAttempt'],
};

export const TOKEN_CACHE_FILE = path.resolve(
  process.env.ZALO_TOKEN_CACHE_FILE || path.join(ROOT_DIR, '.zalo_token.json')
);
