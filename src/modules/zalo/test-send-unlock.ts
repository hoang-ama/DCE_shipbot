import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../../config/paths';

export const TEST_SEND_UNLOCK_MS = 30 * 60 * 1000;
// Temporary production safety switch: set true to restore #test / #endtest unlocks.
export const TEST_SEND_UNLOCK_ENABLED = false;
const UNLOCK_CACHE_FILE = path.join(ROOT_DIR, '.zalo_test_send_unlocks.json');
const unlocks = new Map<string, number>();

function persist() {
  try {
    fs.writeFileSync(UNLOCK_CACHE_FILE, JSON.stringify(Object.fromEntries(unlocks)), 'utf8');
  } catch (error: any) {
    console.warn('[Zalo Test Unlock] Could not persist unlocks:', error?.message || error);
  }
}

function prune(now = Date.now()) {
  let changed = false;
  for (const [userId, expiresAt] of unlocks) {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      unlocks.delete(userId);
      changed = true;
    }
  }
  if (changed) persist();
}

try {
  if (fs.existsSync(UNLOCK_CACHE_FILE)) {
    const restored = JSON.parse(fs.readFileSync(UNLOCK_CACHE_FILE, 'utf8')) as Record<string, unknown>;
    const now = Date.now();
    for (const [userId, expiresAt] of Object.entries(restored)) {
      if (Number.isFinite(expiresAt) && Number(expiresAt) > now) unlocks.set(userId, Number(expiresAt));
    }
    persist();
  }
} catch (error: any) {
  console.warn('[Zalo Test Unlock] Could not restore unlocks:', error?.message || error);
}

export function grantTestSendUnlock(userIds: string[], now = Date.now()): number {
  if (!TEST_SEND_UNLOCK_ENABLED) return now;
  const expiresAt = now + TEST_SEND_UNLOCK_MS;
  for (const userId of new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))) {
    unlocks.set(userId, expiresAt);
  }
  persist();
  return expiresAt;
}

export function revokeTestSendUnlock(userIds: string[]): void {
  let changed = false;
  for (const userId of new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))) {
    changed = unlocks.delete(userId) || changed;
  }
  if (changed) persist();
}

export function hasTestSendUnlock(userId: string, now = Date.now()): boolean {
  if (!TEST_SEND_UNLOCK_ENABLED) return false;
  prune(now);
  return (unlocks.get(String(userId || '').trim()) || 0) > now;
}

export function getTestSendUnlockExpiry(userId: string, now = Date.now()): number | null {
  return hasTestSendUnlock(userId, now) ? unlocks.get(String(userId || '').trim())! : null;
}
