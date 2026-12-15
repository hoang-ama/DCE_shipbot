import { tokenMode } from '../../config/env';
import { tokenState } from './state';
import { sharedTokenStatus } from './shared-token-manager';

/** Kept for call-site compatibility; token reads now come from Shipbot RAM. */
export async function getPortalAccessToken(): Promise<string> {
  if (tokenMode === 'disabled') throw new Error('ZALO_TOKEN_DISABLED');
  if (!tokenState.currentZaloAccessToken) throw new Error('ZALO_ACCESS_TOKEN_UNAVAILABLE');
  return tokenState.currentZaloAccessToken;
}

export function getPortalTokenProviderStatus() {
  const available = tokenMode !== 'disabled' && Boolean(tokenState.currentZaloAccessToken);
  return {
    owner: 'SHIPBOT',
    available,
    configured: available,
    source: 'LOCAL_TOKEN_STATE',
    portalSynced: sharedTokenStatus.portalSaved,
    syncState: sharedTokenStatus.state,
    error: available ? null : 'ZALO_ACCESS_TOKEN_UNAVAILABLE',
  };
}
