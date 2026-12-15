import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseState } from '../src/database/connection';
import { inMemoryCustomers } from '../src/modules/customer/state';
import { clearExpiredHumanPauseForIds, clearHumanPause, getHumanPauseUntil, setHumanPauseUntil } from '../src/chatbot/conversation/handover/pause';

test('pause is published to RAM before PostgreSQL resolves and database failure does not erase it', async (t) => {
  const user = `pause-memory-${Date.now()}`;
  const previousPool = databaseState.dbPool;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  databaseState.dbPool = {
    query: async (sql: string) => {
      if (sql.includes('INSERT INTO crm_customers')) await waiting;
      if (sql.includes('SELECT EXTRACT')) return { rows: [{ pause_until_ms: null }] };
      return { rows: [] };
    },
  } as any;
  t.after(() => { databaseState.dbPool = previousPool; void clearHumanPause([user]); });

  const deadline = Date.now() + 30 * 60 * 1000;
  const write = setHumanPauseUntil([user], deadline);
  assert.equal(inMemoryCustomers.get(user)?.human_pause_until, new Date(deadline).toISOString());
  assert.ok((await getHumanPauseUntil([user]))! >= deadline);
  release();
  assert.ok((await write) >= deadline);
});

test('expired cleanup never clears a newer in-memory handover deadline', async () => {
  const user = `pause-clean-${Date.now()}`;
  const oldDeadline = Date.now() - 1_000;
  inMemoryCustomers.set(user, {
    user_id: user, name: 'test', phone: '', address: '', avatar: '', order_count: 0,
    first_interaction: new Date().toISOString(), last_interaction: new Date().toISOString(), last_message: '', shipping_info: {},
    human_takeover: true, human_pause_until: new Date(oldDeadline).toISOString(),
  });
  await clearExpiredHumanPauseForIds([user]);
  assert.equal(inMemoryCustomers.get(user)?.human_pause_until, undefined);
  await setHumanPauseUntil([user], Date.now() + 60_000);
  await clearExpiredHumanPauseForIds([user]);
  assert.ok(Date.parse(String(inMemoryCustomers.get(user)?.human_pause_until)) > Date.now());
  await clearHumanPause([user]);
});

test('pause deadline remains readable from PostgreSQL after in-memory state is lost', async (t) => {
  const user = `pause-restart-${Date.now()}`;
  const previousPool = databaseState.dbPool;
  let storedDeadline: number | undefined;
  databaseState.dbPool = {
    query: async (sql: string, params: any[]) => {
      if (sql.includes('INSERT INTO crm_customers')) storedDeadline = Number(params[0]);
      if (sql.includes('SELECT EXTRACT')) return { rows: [{ pause_until_ms: storedDeadline }] };
      if (sql.includes('SELECT MAX(human_pause_until)')) return { rows: [{ human_pause_until: storedDeadline ? new Date(storedDeadline) : null }] };
      if (sql.includes('UPDATE crm_customers SET human_pause_until = NULL')) storedDeadline = undefined;
      return { rows: [] };
    },
  } as any;
  t.after(() => { databaseState.dbPool = previousPool; void clearHumanPause([user]); });

  const expected = await setHumanPauseUntil([user], Date.now() + 5 * 60 * 1000);
  inMemoryCustomers.delete(user);
  assert.equal(await getHumanPauseUntil([user]), expected);
});
