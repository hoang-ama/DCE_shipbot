import { databaseState } from '../../database/connection';
import { inMemoryCustomers } from '../customer/state';

export const HUMAN_PAUSE_MS = 30 * 60 * 1000;

function toMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  return Number.NaN;
}

export async function getHumanPauseUntil(userIds: string[]): Promise<number | undefined> {
  const ids = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  let latest = 0;
  for (const id of ids) {
    const value = toMillis(inMemoryCustomers.get(id)?.human_pause_until);
    if (Number.isFinite(value)) latest = Math.max(latest, value);
  }

  if (databaseState.dbPool && ids.length) {
    try {
      const result = await databaseState.dbPool.query(
        `SELECT MAX(human_pause_until) AS human_pause_until FROM crm_customers WHERE user_id = ANY($1::text[])`,
        [ids]
      );
      const value = toMillis(result.rows[0]?.human_pause_until);
      if (Number.isFinite(value)) latest = Math.max(latest, value);
    } catch (error: any) {
      console.error('[Human Pause] Could not read persisted pause deadline:', error?.message);
    }
  }
  return latest || undefined;
}

export async function setHumanPauseUntil(userIds: string[], pauseUntil: number): Promise<void> {
  const ids = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  const iso = new Date(pauseUntil).toISOString();
  for (const id of ids) {
    const customer = inMemoryCustomers.get(id);
    if (customer) {
      customer.human_pause_until = iso;
      customer.human_takeover = true;
    }
  }

  if (databaseState.dbPool && ids.length) {
    try {
      await databaseState.dbPool.query(
        `UPDATE crm_customers
         SET human_pause_until = to_timestamp($1::double precision / 1000.0),
             human_takeover = TRUE
         WHERE user_id = ANY($2::text[])`,
        [pauseUntil, ids]
      );
    } catch (error: any) {
      console.error('[Human Pause] Could not persist pause deadline:', error?.message);
    }
  }
}

export async function clearHumanPause(userIds: string[]): Promise<void> {
  const ids = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  for (const id of ids) {
    const customer = inMemoryCustomers.get(id);
    if (customer) {
      customer.human_pause_until = undefined;
      customer.human_takeover = false;
    }
  }
  if (databaseState.dbPool && ids.length) {
    try {
      await databaseState.dbPool.query(
        `UPDATE crm_customers SET human_pause_until = NULL, human_takeover = FALSE WHERE user_id = ANY($1::text[])`,
        [ids]
      );
    } catch (error: any) {
      console.error('[Human Pause] Could not clear pause deadline:', error?.message);
    }
  }
}

export async function clearExpiredHumanPauseForIds(userIds: string[], now = Date.now()): Promise<void> {
  const ids = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  for (const id of ids) {
    const customer = inMemoryCustomers.get(id);
    if (customer) {
      const deadline = toMillis(customer.human_pause_until);
      if (!Number.isFinite(deadline) || deadline <= now) {
        customer.human_pause_until = undefined;
        customer.human_takeover = false;
      }
    }
  }
  if (databaseState.dbPool && ids.length) {
    try {
      await databaseState.dbPool.query(
        `UPDATE crm_customers SET human_pause_until = NULL, human_takeover = FALSE
         WHERE user_id = ANY($1::text[]) AND (human_pause_until IS NULL OR human_pause_until <= NOW())`,
        [ids]
      );
    } catch (error: any) {
      console.error('[Human Pause] Could not clear expired customer pause:', error?.message);
    }
  }
}

export async function clearExpiredHumanPauses(now = Date.now()): Promise<void> {
  for (const customer of inMemoryCustomers.values()) {
    const deadline = toMillis(customer.human_pause_until);
    if (Number.isFinite(deadline) && deadline <= now) {
      customer.human_pause_until = undefined;
      customer.human_takeover = false;
    }
  }
  if (databaseState.dbPool) {
    try {
      await databaseState.dbPool.query(
        `UPDATE crm_customers SET human_pause_until = NULL, human_takeover = FALSE WHERE human_pause_until IS NOT NULL AND human_pause_until <= NOW()`
      );
    } catch (error: any) {
      console.error('[Human Pause] Could not clear expired pause deadlines:', error?.message);
    }
  }
}

export function startHumanPauseCleanup(): void {
  void clearExpiredHumanPauses();
  setInterval(() => void clearExpiredHumanPauses(), 60 * 1000);
}
