import { databaseState } from '../../../database/connection';
import { inMemoryCustomers } from '../../../modules/customer/state';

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
  // A handover may arrive while the database read is pending. Re-read RAM
  // afterward so the caller's final outbound guard sees that newer deadline.
  for (const id of ids) {
    const value = toMillis(inMemoryCustomers.get(id)?.human_pause_until);
    if (Number.isFinite(value)) latest = Math.max(latest, value);
  }
  return latest || undefined;
}

export async function setHumanPauseUntil(userIds: string[], pauseUntil: number): Promise<number> {
  const ids = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  let effectiveUntil = pauseUntil;
  for (const id of ids) {
    const current = toMillis(inMemoryCustomers.get(id)?.human_pause_until);
    if (Number.isFinite(current)) effectiveUntil = Math.max(effectiveUntil, current);
  }
  // Publish the pause to the process before awaiting PostgreSQL so concurrent
  // sends and in-flight AI checks observe it immediately.
  const publishInMemory = (deadline: number) => {
    for (const id of ids) {
      const customer = inMemoryCustomers.get(id) || {
        user_id: id, name: 'Khách hàng Zalo', phone: '', address: '', avatar: '', order_count: 0,
        first_interaction: new Date().toISOString(), last_interaction: new Date().toISOString(),
        last_message: '', shipping_info: {},
      };
      const current = toMillis(customer.human_pause_until);
      customer.human_pause_until = new Date(Math.max(deadline, Number.isFinite(current) ? current : 0)).toISOString();
      customer.human_takeover = true;
      inMemoryCustomers.set(id, customer);
    }
  };
  publishInMemory(effectiveUntil);
  if (databaseState.dbPool && ids.length) {
    try {
      await databaseState.dbPool.query(
        `INSERT INTO crm_customers (user_id, human_takeover, human_pause_until, first_interaction, last_interaction)
         SELECT id, TRUE, to_timestamp($1::double precision / 1000.0), NOW(), NOW() FROM unnest($2::text[]) AS id
         ON CONFLICT (user_id) DO UPDATE SET
           human_pause_until = GREATEST(COALESCE(crm_customers.human_pause_until, EXCLUDED.human_pause_until), EXCLUDED.human_pause_until),
           human_takeover = TRUE`,
        [pauseUntil, ids]
      );
      const result = await databaseState.dbPool.query(
        `SELECT EXTRACT(EPOCH FROM MAX(human_pause_until)) * 1000 AS pause_until_ms FROM crm_customers WHERE user_id = ANY($1::text[])`,
        [ids]
      );
      const stored = Number(result.rows?.[0]?.pause_until_ms);
      if (Number.isFinite(stored)) effectiveUntil = Math.max(effectiveUntil, stored);
    } catch (error: any) {
      console.error('[Human Pause] Could not persist pause deadline:', error?.message);
    }
  }
  // If persistence knew of a later deadline than RAM, publish that as well.
  publishInMemory(effectiveUntil);
  return effectiveUntil;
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
  // Re-read RAM after the await: a concurrent admin message may have extended
  // the deadline while the database cleanup was running.
  for (const id of ids) {
    const customer = inMemoryCustomers.get(id);
    if (!customer) continue;
    const deadline = toMillis(customer.human_pause_until);
    if (!Number.isFinite(deadline) || deadline <= now) {
      if (Number.isFinite(deadline) || customer.human_takeover) {
        console.info(`[HUMAN_PAUSE_EXPIRED] customer=${id} deadline=${Number.isFinite(deadline) ? new Date(deadline).toISOString() : 'unknown'}`);
      }
      customer.human_pause_until = undefined;
      customer.human_takeover = false;
    }
  }
}

export async function clearExpiredHumanPauses(now = Date.now()): Promise<void> {
  for (const customer of inMemoryCustomers.values()) {
    const deadline = toMillis(customer.human_pause_until);
    if (Number.isFinite(deadline) && deadline <= now) {
      console.info(`[HUMAN_PAUSE_EXPIRED] customer=${customer.user_id} deadline=${new Date(deadline).toISOString()}`);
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
