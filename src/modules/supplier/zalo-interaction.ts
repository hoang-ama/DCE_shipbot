import { getPortalAccessToken } from '../zalo/portal-token-provider';
import { databaseState } from '../../database/connection';
import { touchCustomerLastInteraction } from '../customer/service';
import { listOpsAccounts } from './ops-registration';
import { listSupplierAccounts } from './supplier-registration';

export type ZaloInteractionStatus = 'OK' | 'INVALID_UID' | 'UNKNOWN';

export interface ZaloInteractionResult {
  lastInteractionAt: string | null;
  zaloStatus: ZaloInteractionStatus;
  zaloError: number | null;
  lastSyncedAt: string | null;
}

export const ZALO_INTERACTION_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const INITIAL_SYNC_DELAY_MS = 5_000;

const cache = new Map<string, ZaloInteractionResult>();
let isSyncing = false;
let initialTimer: ReturnType<typeof setTimeout> | undefined;
let intervalTimer: ReturnType<typeof setInterval> | undefined;

export function getCachedZaloInteraction(userId: string): ZaloInteractionResult | null {
  const id = String(userId || '').trim();
  if (!id) return null;
  return cache.get(id) ?? null;
}

export async function fetchZaloUserLastInteraction(
  userId: string,
  options: { now?: () => number; forceRefresh?: boolean } = {},
): Promise<ZaloInteractionResult> {
  const id = String(userId || '').trim();
  if (!id) return { lastInteractionAt: null, zaloStatus: 'UNKNOWN', zaloError: null, lastSyncedAt: null };

  const now = (options.now || Date.now)();
  if (!options.forceRefresh) {
    const cached = cache.get(id);
    if (cached?.lastSyncedAt && now - Date.parse(cached.lastSyncedAt) < ZALO_INTERACTION_SYNC_INTERVAL_MS) {
      return cached;
    }
  }

  const syncedAtIso = new Date(now).toISOString();
  let token: string;
  try {
    token = await getPortalAccessToken();
  } catch {
    return { lastInteractionAt: null, zaloStatus: 'UNKNOWN', zaloError: null, lastSyncedAt: null };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const params = new URLSearchParams({
      data: JSON.stringify({ user_id: id, offset: 0, count: 10 }),
    });
    const res = await fetch(`https://openapi.zalo.me/v2.0/oa/conversation?${params.toString()}`, {
      method: 'GET',
      headers: { access_token: token },
      signal: controller.signal,
    });
    const json: any = await res.json();
    if (json?.error === 0) {
      const messages: any[] = Array.isArray(json.data) ? json.data : [];
      const latestUser = messages.find((m) => Number(m?.src) === 1 && Number.isFinite(Number(m?.time)));
      const latestMs = latestUser ? Number(latestUser.time) : null;
      const lastInteractionAt = latestMs !== null ? new Date(latestMs).toISOString() : null;
      if (latestMs !== null) {
        await touchCustomerLastInteraction(id, latestMs);
      }
      const result: ZaloInteractionResult = {
        lastInteractionAt,
        zaloStatus: 'OK',
        zaloError: 0,
        lastSyncedAt: syncedAtIso,
      };
      cache.set(id, result);
      return result;
    }

    if (json?.error === -201) {
      const result: ZaloInteractionResult = {
        lastInteractionAt: null,
        zaloStatus: 'INVALID_UID',
        zaloError: -201,
        lastSyncedAt: syncedAtIso,
      };
      cache.set(id, result);
      return result;
    }

    const result: ZaloInteractionResult = {
      lastInteractionAt: null,
      zaloStatus: 'UNKNOWN',
      zaloError: typeof json?.error === 'number' ? json.error : null,
      lastSyncedAt: syncedAtIso,
    };
    cache.set(id, result);
    return result;
  } catch {
    return { lastInteractionAt: null, zaloStatus: 'UNKNOWN', zaloError: null, lastSyncedAt: null };
  } finally {
    clearTimeout(timeout);
  }
}

export async function syncAllStaffZaloInteractions(): Promise<{
  total: number;
  ok: number;
  invalidUid: number;
  errors: number;
  nextSyncAt: string;
} | null> {
  if (isSyncing) return null;
  if (!databaseState.dbPool) return null;

  isSyncing = true;
  let ok = 0;
  let invalidUid = 0;
  let errors = 0;
  let total = 0;
  const nextSyncAt = new Date(Date.now() + ZALO_INTERACTION_SYNC_INTERVAL_MS).toISOString();

  try {
    const [ops, suppliers] = await Promise.all([
      listOpsAccounts(databaseState),
      listSupplierAccounts(databaseState),
    ]);
    const uniqueIds = [...new Set([...ops, ...suppliers].map((a) => a.userId).filter(Boolean))];
    total = uniqueIds.length;
    for (const userId of uniqueIds) {
      const result = await fetchZaloUserLastInteraction(userId, { forceRefresh: true });
      if (result.zaloStatus === 'OK') ok += 1;
      else if (result.zaloStatus === 'INVALID_UID') invalidUid += 1;
      else errors += 1;
    }
    console.info(
      `[Staff Zalo Sync] total=${total} ok=${ok} invalid_uid=${invalidUid} errors=${errors} next_sync=${nextSyncAt}`,
    );
    return { total, ok, invalidUid, errors, nextSyncAt };
  } catch (error: any) {
    console.error('[Staff Zalo Sync] Failed:', error?.message || error);
    return { total, ok, invalidUid, errors, nextSyncAt };
  } finally {
    isSyncing = false;
  }
}

export function startStaffZaloInteractionSyncJob(): void {
  stopStaffZaloInteractionSyncJob();
  initialTimer = setTimeout(() => {
    void syncAllStaffZaloInteractions();
  }, INITIAL_SYNC_DELAY_MS);
  initialTimer.unref?.();

  intervalTimer = setInterval(() => {
    void syncAllStaffZaloInteractions();
  }, ZALO_INTERACTION_SYNC_INTERVAL_MS);
  intervalTimer.unref?.();
}

export function stopStaffZaloInteractionSyncJob(): void {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = undefined;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = undefined;
  }
}

export async function enrichAccountsWithZaloInteraction<
  T extends { userId: string; createdAt: string; lastInteractionAt: string | null },
>(
  accounts: T[],
  options: { forceRefresh?: boolean } = {},
): Promise<Array<T & { zaloStatus: ZaloInteractionStatus; zaloError: number | null; lastSyncedAt: string | null }>> {
  return Promise.all(
    accounts.map(async (account) => {
      const zalo = options.forceRefresh
        ? await fetchZaloUserLastInteraction(account.userId, { forceRefresh: true })
        : getCachedZaloInteraction(account.userId);
      if (!zalo) {
        return {
          ...account,
          zaloStatus: 'UNKNOWN' as const,
          zaloError: null,
          lastSyncedAt: null,
        };
      }
      if (zalo.zaloStatus === 'OK' && zalo.lastInteractionAt) {
        const dbMs = account.lastInteractionAt ? Date.parse(account.lastInteractionAt) : 0;
        const zaloMs = Date.parse(zalo.lastInteractionAt);
        const latestIso = Number.isFinite(dbMs) && dbMs > zaloMs
          ? account.lastInteractionAt
          : zalo.lastInteractionAt;
        return {
          ...account,
          lastInteractionAt: latestIso,
          zaloStatus: zalo.zaloStatus,
          zaloError: zalo.zaloError,
          lastSyncedAt: zalo.lastSyncedAt,
        };
      }
      return {
        ...account,
        zaloStatus: zalo.zaloStatus,
        zaloError: zalo.zaloError,
        lastSyncedAt: zalo.lastSyncedAt,
      };
    }),
  );
}
