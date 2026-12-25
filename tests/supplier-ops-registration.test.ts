import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { databaseState } from '../src/database/connection';
import {
  migrateLegacyOpsAccounts,
  registerOpsAccount,
  removeOpsAccount,
  listOpsAccounts,
  isOpsRegistrationCommand,
  isOpsRemovalCommand,
} from '../src/modules/supplier/ops-registration';
import { supplierState } from '../src/modules/supplier/state';
import { sendExpressBasicOpsNotification } from '../src/chatbot/express-basic/ops-notification';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';

function mockDatabase(options: {
  settings?: Record<string, string>;
  crmOpsUserIds?: string[];
  failWrites?: boolean;
} = {}) {
  const settings = new Map(Object.entries(options.settings || {}));
  const accounts = new Map<string, Date>();
  const lastInteractions = new Map<string, Date>();
  const crmOpsUserIds = options.crmOpsUserIds || [];
  let sequence = 0;

  const execute = async (sql: string, params: unknown[] = []) => {
    if (options.failWrites && /^(INSERT|DELETE|COMMIT)/i.test(sql.trim())) {
      throw new Error('DB_WRITE_FAILED');
    }
    if (/^SELECT value FROM bot_settings WHERE key = 'ops_accounts_legacy_migrated'/i.test(sql.trim())) {
      const value = settings.get('ops_accounts_legacy_migrated');
      return { rows: value === undefined ? [] : [{ value }] };
    }
    if (/^SELECT value FROM bot_settings WHERE key = 'dce_ops_user_id'/i.test(sql.trim())) {
      const value = settings.get('dce_ops_user_id');
      return { rows: value === undefined ? [] : [{ value }] };
    }
    if (/^SELECT 1 FROM ops_accounts/i.test(sql.trim())) {
      return { rows: accounts.has(String(params[0])) ? [{ '?column?': 1 }] : [] };
    }
    if (/^SELECT user_id FROM ops_accounts/i.test(sql.trim())) {
      const ordered = [...accounts.entries()].sort((a, b) => a[1].getTime() - b[1].getTime() || a[0].localeCompare(b[0]));
      return { rows: ordered.length ? [{ user_id: ordered[0][0] }] : [] };
    }
    if (/^SELECT\s+(?:a\.)?user_id,\s*(?:a\.)?created_at(?:,[\s\S]*?AS last_interaction_at)?\s+FROM ops_accounts/i.test(sql.trim())) {
      return {
        rows: [...accounts.entries()]
          .sort((a, b) => a[1].getTime() - b[1].getTime() || a[0].localeCompare(b[0]))
          .map(([user_id, created_at]) => ({
            user_id,
            created_at,
            last_interaction_at: lastInteractions.get(user_id) ?? null,
          })),
      };
    }
    if (/^INSERT INTO ops_accounts \(user_id\) VALUES/i.test(sql.trim())) {
      const userId = String(params[0]);
      if (accounts.has(userId)) return { rows: [] };
      accounts.set(userId, new Date(1_800_000_000_000 + sequence++));
      return { rows: [{ user_id: userId }] };
    }
    if (/^DELETE FROM ops_accounts/i.test(sql.trim())) {
      const userId = String(params[0]);
      const existed = accounts.delete(userId);
      return { rows: existed ? [{ user_id: userId }] : [] };
    }
    if (/^INSERT INTO ops_accounts \(user_id\)\s+SELECT value FROM bot_settings/i.test(sql.trim())) {
      const userId = settings.get('dce_ops_user_id')?.trim();
      if (userId) accounts.set(userId, new Date(1_700_000_000_000 + sequence++));
      return { rows: [] };
    }
    if (/^INSERT INTO ops_accounts \(user_id\)\s+SELECT DISTINCT user_id FROM crm_messages/i.test(sql.trim())) {
      for (const userId of crmOpsUserIds) {
        if (!accounts.has(userId)) accounts.set(userId, new Date(1_700_000_001_000 + sequence++));
      }
      return { rows: [] };
    }
    if (/^INSERT INTO bot_settings/i.test(sql.trim())) {
      const key = sql.includes("'ops_accounts_legacy_migrated'")
        ? 'ops_accounts_legacy_migrated'
        : sql.includes("'dce_ops_user_id'")
          ? 'dce_ops_user_id'
          : String(params[0] ?? '');
      const value = sql.includes("'ops_accounts_legacy_migrated', 'true'")
        ? 'true'
        : String(params[key === 'dce_ops_user_id' ? 0 : 1] ?? '');
      if (key) settings.set(key, value);
      return { rows: [] };
    }
    return { rows: [] };
  };

  const pool = {
    query: execute,
    connect: async () => ({
      query: execute,
      release: () => undefined,
    }),
  };
  return { database: { dbPool: pool as never }, settings, accounts, lastInteractions };
}

const dependencies = (database: ReturnType<typeof mockDatabase>, supplier = { ...supplierState }) => ({
  database: database.database,
  supplier: supplier as typeof supplierState,
});

test('only an independent #ops message activates DCE Ops registration', () => {
  assert.equal(isOpsRegistrationCommand(' #OPS '), true);
  assert.equal(isOpsRegistrationCommand('#ops 0934691766'), false);
  assert.equal(isOpsRegistrationCommand('ops'), false);
  assert.equal(isOpsRegistrationCommand('Tôi cần số 0934691766'), false);
});

test('only an independent #deops message activates self-removal', () => {
  assert.equal(isOpsRemovalCommand(' #DEOPS '), true);
  assert.equal(isOpsRemovalCommand('#deops please'), false);
  assert.equal(isOpsRemovalCommand('deops'), false);
  assert.equal(isOpsRemovalCommand('không cần #deops'), false);
});

test('registers multiple Ops UIDs as strings without replacing the primary', async () => {
  const db = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const deps = dependencies(db, supplier);
  const firstId = '1234567890123456789';
  const secondId = '98765432109876543210';

  assert.equal((await registerOpsAccount({ userId: firstId }, deps)).status, 200);
  assert.equal((await registerOpsAccount({ userId: secondId }, deps)).status, 200);
  const duplicate = await registerOpsAccount({ userId: firstId }, deps);

  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.created, false);
  assert.equal(supplier.dceOpsUserId, firstId);
  assert.equal(db.settings.get('dce_ops_user_id'), firstId);
  assert.deepEqual((await listOpsAccounts(db.database)).map((account) => account.userId), [firstId, secondId]);
  const lastMsgAt = new Date('2026-12-25T07:00:00.000Z');
  db.lastInteractions.set(firstId, lastMsgAt);
  const withInteraction = await listOpsAccounts(db.database);
  assert.equal(withInteraction[0].lastInteractionAt, lastMsgAt.toISOString());
  assert.equal(withInteraction[1].lastInteractionAt, null);
});

test('rejects non-string or malformed IDs and does not persist them', async () => {
  const db = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const deps = dependencies(db, supplier);

  assert.equal((await registerOpsAccount({ userId: 12345678901234567890 }, deps)).status, 400);
  assert.equal((await registerOpsAccount({ userId: '12345x' }, deps)).status, 400);
  assert.equal(db.accounts.size, 0);
});

test('reports unavailable or failed PostgreSQL writes without changing runtime primary', async () => {
  const supplier = { dceOpsPhone: '', dceOpsUserId: 'existing' } as typeof supplierState;
  const noDb = await registerOpsAccount({ userId: '12345' }, {
    database: { dbPool: null } as never,
    supplier,
  });
  assert.equal(noDb.status, 503);
  assert.equal(supplier.dceOpsUserId, 'existing');

  const failingDb = mockDatabase({ failWrites: true });
  await assert.rejects(registerOpsAccount({ userId: '12345' }, dependencies(failingDb, supplier)), /DB_WRITE_FAILED/);
  assert.equal(supplier.dceOpsUserId, 'existing');
});

test('removes only the selected Ops and promotes the next registered UID', async () => {
  const db = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const deps = dependencies(db, supplier);
  await registerOpsAccount({ userId: '10001' }, deps);
  await registerOpsAccount({ userId: '10002' }, deps);
  await registerOpsAccount({ userId: '10003' }, deps);

  const removed = await removeOpsAccount('10001', deps);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);
  assert.equal(supplier.dceOpsUserId, '10002');
  assert.deepEqual((await listOpsAccounts(db.database)).map((account) => account.userId), ['10002', '10003']);
});

test('registers, self-removes, treats repeated #deops as a no-op, then allows registration again', async () => {
  const db = mockDatabase();
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const deps = dependencies(db, supplier);
  const selfUid = '12345678901234567890';

  assert.equal(isOpsRegistrationCommand('#ops'), true);
  const registered = await registerOpsAccount({ userId: selfUid }, deps);
  assert.equal(registered.body.created, true);
  assert.deepEqual((await listOpsAccounts(db.database)).map(({ userId }) => userId), [selfUid]);

  assert.equal(isOpsRemovalCommand(' #DeOps '), true);
  const removed = await removeOpsAccount(selfUid, deps);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);
  assert.equal(supplier.dceOpsUserId, '');
  assert.deepEqual(await listOpsAccounts(db.database), []);

  const repeatedRemoval = await removeOpsAccount(selfUid, deps);
  assert.equal(repeatedRemoval.status, 200);
  assert.equal(repeatedRemoval.body.removed, false);
  assert.match(String(repeatedRemoval.body.message), /chưa thuộc danh sách/i);
  assert.deepEqual(await listOpsAccounts(db.database), []);

  const registeredAgain = await registerOpsAccount({ userId: selfUid }, deps);
  assert.equal(registeredAgain.status, 200);
  assert.equal(registeredAgain.body.created, true);
  assert.deepEqual((await listOpsAccounts(db.database)).map(({ userId }) => userId), [selfUid]);
});

test('does not recreate deleted historical UIDs after one-time legacy migration', async () => {
  const db = mockDatabase({ settings: { dce_ops_user_id: '111111' }, crmOpsUserIds: ['222222'] });
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  const deps = dependencies(db, supplier);
  await migrateLegacyOpsAccounts(deps);
  assert.equal(db.settings.get('ops_accounts_legacy_migrated'), 'true');
  assert.deepEqual((await listOpsAccounts(db.database)).map((account) => account.userId), ['111111', '222222']);

  await removeOpsAccount('222222', deps);
  assert.deepEqual((await listOpsAccounts(db.database)).map((account) => account.userId), ['111111']);
  await migrateLegacyOpsAccounts(deps);
  assert.deepEqual((await listOpsAccounts(db.database)).map((account) => account.userId), ['111111']);
});

test('legacy CRM confirmation UIDs remain exact strings and sync primary compatibility setting', async () => {
  const legacyUid = '12345678901234567890';
  const db = mockDatabase({ crmOpsUserIds: [legacyUid] });
  const supplier = { dceOpsPhone: '', dceOpsUserId: '' } as typeof supplierState;
  await migrateLegacyOpsAccounts(dependencies(db, supplier));
  assert.equal(supplier.dceOpsUserId, legacyUid);
  assert.equal(db.settings.get('dce_ops_user_id'), legacyUid);
});

test('Ops notifications use current database membership after add and removal', async () => {
  const oldPhone = supplierState.dceOpsPhone;
  const oldUserId = supplierState.dceOpsUserId;
  const oldPool = databaseState.dbPool;
  const db = mockDatabase();
  try {
    databaseState.dbPool = db.database.dbPool as never;
    const deps = dependencies(db, supplierState);
    await registerOpsAccount({ userId: '12345678901234567890' }, deps);
    await registerOpsAccount({ userId: '22222222222222222222' }, deps);

    const notify = async () => {
      const session = {
        sessionId: `ops-register-test-${Math.random()}`,
        owner: { channel: 'ZALO', mode: 'NORMAL', oaId: 'oa', customerId: 'customer', recipientUserId: 'customer', conversationSessionId: 'conversation' },
        formSent: false, formToken: null, draftVersion: 1, status: 'ACTIVE',
        draft: { ...createEmptyDraft(), pickup: 'A', destination: 'B', deliveryTime: 'Ngày mai' },
        history: [], quoteHistory: [], pendingUpdateIssues: [], quoteDelivery: {},
        createdAt: Date.now(), updatedAt: Date.now(),
      } as unknown as ExpressBasicSession;
      const sentTo: string[] = [];
      const result = await sendExpressBasicOpsNotification(session, null, async (userId) => {
        sentTo.push(userId);
        return { success: true };
      });
      assert.equal(result.status, 'ok');
      return sentTo;
    };

    assert.deepEqual(await notify(), ['12345678901234567890', '22222222222222222222']);
    await removeOpsAccount('12345678901234567890', deps);
    assert.deepEqual(await notify(), ['22222222222222222222']);
    await registerOpsAccount({ userId: '33333333333333333333' }, deps);
    assert.deepEqual(await notify(), ['22222222222222222222', '33333333333333333333']);
  } finally {
    supplierState.dceOpsPhone = oldPhone;
    supplierState.dceOpsUserId = oldUserId;
    databaseState.dbPool = oldPool;
  }
});
