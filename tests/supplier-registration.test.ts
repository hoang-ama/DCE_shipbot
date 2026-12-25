import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { router as supplierRouter } from '../src/modules/supplier/routes';
import {
  findRegisteredStaffIds,
  isSupplierRegistrationCommand,
  isSupplierRemovalCommand,
  listSupplierAccounts,
  migrateLegacySupplierAccounts,
  registerSupplierAccount,
  removeSupplierAccount,
} from '../src/modules/supplier/supplier-registration';
import { supplierState } from '../src/modules/supplier/state';
import { databaseState } from '../src/database/connection';
import { handleZaloConversationEvent } from '../src/chatbot/conversation/controller';
import { zaloUserSessions } from '../src/chatbot/conversation/state';
import { inMemoryCustomers } from '../src/modules/customer/state';

function mockDatabase(options: {
  settings?: Record<string, string>;
  crmSupplierUserIds?: string[];
  failWrites?: boolean;
} = {}) {
  const settings = new Map(Object.entries(options.settings || {}));
  const accounts = new Map<string, Date>();
  const lastInteractions = new Map<string, Date>();
  const opsAccounts = new Set<string>();
  const crmSupplierUserIds = options.crmSupplierUserIds || [];
  const statements: string[] = [];
  let sequence = 0;

  const execute = async (sql: string, params: unknown[] = []) => {
    const normalized = sql.trim();
    statements.push(normalized);
    if (options.failWrites && /^(INSERT|DELETE|COMMIT)/i.test(normalized)) {
      throw new Error('DB_WRITE_FAILED');
    }
    if (/^SELECT value FROM bot_settings WHERE key = 'supplier_accounts_legacy_migrated'/i.test(normalized)) {
      const value = settings.get('supplier_accounts_legacy_migrated');
      return { rows: value === undefined ? [] : [{ value }] };
    }
    if (/^SELECT value FROM bot_settings WHERE key = 'default_supplier_user_id'/i.test(normalized)) {
      const value = settings.get('default_supplier_user_id');
      return { rows: value === undefined ? [] : [{ value }] };
    }
    if (/^SELECT 1 FROM supplier_accounts/i.test(normalized)) {
      return { rows: accounts.has(String(params[0])) ? [{ '?column?': 1 }] : [] };
    }
    if (/^SELECT user_id FROM supplier_accounts/i.test(normalized)) {
      const ordered = [...accounts.entries()].sort((a, b) => a[1].getTime() - b[1].getTime() || a[0].localeCompare(b[0]));
      return { rows: ordered.length ? [{ user_id: ordered[0][0] }] : [] };
    }
    if (/^SELECT\s+(?:a\.)?user_id,\s*(?:a\.)?created_at(?:,[\s\S]*?AS last_interaction_at)?\s+FROM supplier_accounts/i.test(normalized)) {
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
    if (/^INSERT INTO supplier_accounts \(user_id\) VALUES/i.test(normalized)) {
      const userId = String(params[0]);
      if (accounts.has(userId)) return { rows: [] };
      accounts.set(userId, new Date(1_800_000_000_000 + sequence++));
      return { rows: [{ user_id: userId }] };
    }
    if (/^DELETE FROM supplier_accounts/i.test(normalized)) {
      const userId = String(params[0]);
      const existed = accounts.delete(userId);
      return { rows: existed ? [{ user_id: userId }] : [] };
    }
    if (/^INSERT INTO supplier_accounts \(user_id\)\s+SELECT value FROM bot_settings/i.test(normalized)) {
      const userId = settings.get('default_supplier_user_id') || '';
      if (/^\d+$/.test(userId) && !accounts.has(userId)) {
        accounts.set(userId, new Date(1_700_000_000_000 + sequence++));
      }
      return { rows: [] };
    }
    if (/^INSERT INTO supplier_accounts \(user_id\)\s+SELECT DISTINCT user_id FROM crm_messages/i.test(normalized)) {
      for (const userId of crmSupplierUserIds) {
        if (/^\d+$/.test(userId) && !accounts.has(userId)) {
          accounts.set(userId, new Date(1_700_000_001_000 + sequence++));
        }
      }
      return { rows: [] };
    }
    if (/^INSERT INTO bot_settings/i.test(normalized)) {
      const key = normalized.includes("'supplier_accounts_legacy_migrated'")
        ? 'supplier_accounts_legacy_migrated'
        : 'default_supplier_user_id';
      const value = key === 'supplier_accounts_legacy_migrated' ? 'true' : String(params[0] ?? '');
      settings.set(key, value);
      return { rows: [] };
    }
    if (/^SELECT user_id FROM ops_accounts WHERE user_id = ANY/i.test(normalized)) {
      const ids = params[0] as string[];
      return { rows: ids.filter((id) => opsAccounts.has(id) || accounts.has(id)).map((user_id) => ({ user_id })) };
    }
    return { rows: [] };
  };

  const pool = {
    query: execute,
    connect: async () => ({ query: execute, release: () => undefined }),
  };
  return {
    database: { dbPool: pool as never },
    settings,
    accounts,
    lastInteractions,
    opsAccounts,
    statements,
  };
}

const deps = (database: ReturnType<typeof mockDatabase>, supplier = { ...supplierState }) => ({
  database: database.database,
  supplier: supplier as typeof supplierState,
});

test('only standalone #supplier and #desupplier commands are accepted', () => {
  assert.equal(isSupplierRegistrationCommand(' #SUPPLIER '), true);
  assert.equal(isSupplierRegistrationCommand('supplier'), false);
  assert.equal(isSupplierRegistrationCommand('#supplier 0901234567'), false);
  assert.equal(isSupplierRemovalCommand(' #DESUPPLIER '), true);
  assert.equal(isSupplierRemovalCommand('#desupplier please'), false);
  assert.equal(isSupplierRemovalCommand('#ncc'), false);
});

test('registers multiple digit-string UIDs and treats a duplicate as a no-op', async () => {
  const db = mockDatabase();
  const supplier = { ...supplierState, defaultSupplierUserId: '' };
  const d = deps(db, supplier);
  const uidA = '12345678901234567890';
  const uidB = '98765432109876543210';

  assert.equal((await registerSupplierAccount({ userId: uidA }, d)).body.created, true);
  assert.equal((await registerSupplierAccount({ userId: uidB }, d)).body.created, true);
  assert.equal((await registerSupplierAccount({ userId: uidA }, d)).body.created, false);
  assert.deepEqual((await listSupplierAccounts(db.database)).map(({ userId }) => userId), [uidA, uidB]);
  assert.equal(supplier.defaultSupplierUserId, uidA);
  assert.equal(db.settings.get('default_supplier_user_id'), uidA);
});

test('rejects numeric or malformed UIDs without losing string precision', async () => {
  const db = mockDatabase();
  const d = deps(db);
  assert.equal((await registerSupplierAccount({ userId: 12345678901234567890 }, d)).status, 400);
  assert.equal((await registerSupplierAccount({ userId: '12345x' }, d)).status, 400);
  assert.equal(db.accounts.size, 0);
});

test('removes only the Supplier role, promotes the next UID, and permits re-registration', async () => {
  const db = mockDatabase();
  db.opsAccounts.add('10001');
  const supplier = { ...supplierState, defaultSupplierUserId: '' };
  const d = deps(db, supplier);
  await registerSupplierAccount({ userId: '10001' }, d);
  await registerSupplierAccount({ userId: '10002' }, d);

  const removed = await removeSupplierAccount('10001', d);
  assert.equal(removed.body.removed, true);
  assert.equal(supplier.defaultSupplierUserId, '10002');
  assert.deepEqual((await listSupplierAccounts(db.database)).map(({ userId }) => userId), ['10002']);
  assert.deepEqual(await findRegisteredStaffIds(db.database, ['10001', '10002']), new Set(['10001', '10002']));

  await removeSupplierAccount('10002', d);
  assert.equal(supplier.defaultSupplierUserId, '');
  await registerSupplierAccount({ userId: '10002' }, d);
  assert.equal((await listSupplierAccounts(db.database)).length, 1);
  assert.equal(db.opsAccounts.has('10001'), true);
});

test('imports valid legacy setting and CRM confirmation UIDs once, and never recreates deleted accounts', async () => {
  const db = mockDatabase({
    settings: { default_supplier_user_id: '111111' },
    crmSupplierUserIds: ['222222', 'not-a-uid'],
  });
  const supplier = { ...supplierState, defaultSupplierUserId: '' };
  const d = deps(db, supplier);
  await migrateLegacySupplierAccounts(d);
  assert.equal(db.settings.get('supplier_accounts_legacy_migrated'), 'true');
  assert.deepEqual((await listSupplierAccounts(db.database)).map(({ userId }) => userId), ['111111', '222222']);
  assert.equal(supplier.defaultSupplierUserId, '111111');

  await removeSupplierAccount('222222', d);
  await migrateLegacySupplierAccounts(d);
  assert.deepEqual((await listSupplierAccounts(db.database)).map(({ userId }) => userId), ['111111']);
  assert.equal(db.statements.filter((sql) => /^INSERT/i.test(sql)).some((sql) => sql.includes('crm_customers')), false);
  assert.equal(db.statements.some((sql) => sql.includes("sender_name = 'Xác Nhận Kích Hoạt Nhà Cung Cấp Mặc Định'")), true);
});

test('database errors do not change compatibility state or report success', async () => {
  const supplier = { ...supplierState, defaultSupplierUserId: 'existing' };
  const noDb = await registerSupplierAccount({ userId: '12345' }, {
    database: { dbPool: null } as never,
    supplier,
  });
  assert.equal(noDb.status, 503);
  assert.equal(supplier.defaultSupplierUserId, 'existing');

  const failing = mockDatabase({ failWrites: true });
  await assert.rejects(registerSupplierAccount({ userId: '12345' }, deps(failing, supplier)), /DB_WRITE_FAILED/);
  assert.equal(supplier.defaultSupplierUserId, 'existing');
});

test('role membership is read from independent Ops and Supplier account tables', async () => {
  const db = mockDatabase();
  db.opsAccounts.add('10001');
  await registerSupplierAccount({ userId: '10002' }, deps(db));
  assert.deepEqual(await findRegisteredStaffIds(db.database, ['10001', '10002', '99999']), new Set(['10001', '10002']));
  await assert.rejects(findRegisteredStaffIds({ dbPool: null } as never, ['99999']), /PostgreSQL/);
});

test('a registered non-primary Supplier message is not routed to customer Gemini', async () => {
  const uid = '12345678901234567890';
  const oldPool = databaseState.dbPool;
  const oldTestOpen = process.env.ZALO_TEST_OPEN;
  let processCalls = 0;
  databaseState.dbPool = {
    query: async (sql: string) => sql.includes('SELECT user_id FROM ops_accounts WHERE user_id = ANY')
      ? { rows: [{ user_id: uid }] }
      : { rows: [] },
  } as never;
  process.env.ZALO_TEST_OPEN = 'false';
  try {
    await handleZaloConversationEvent({
      event_name: 'user_send_text',
      user_id_by_app: uid,
      sender: { id: uid },
      recipient: { id: 'supplier-test-oa' },
      message: { msg_id: `supplier-staff-${Date.now()}`, text: 'Chào bạn' },
    }, {}, {
      processExpressBasic: (async () => {
        processCalls++;
        throw new Error('registered Supplier must not reach customer Gemini');
      }) as never,
    });
    assert.equal(processCalls, 0);
  } finally {
    zaloUserSessions.delete(uid);
    inMemoryCustomers.delete(uid);
    databaseState.dbPool = oldPool;
    if (oldTestOpen === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = oldTestOpen;
  }
});

test('Supplier list/register APIs preserve UID strings and removal requires a specific UID', async () => {
  const db = mockDatabase();
  const oldPool = databaseState.dbPool;
  const oldPrimary = supplierState.defaultSupplierUserId;
  databaseState.dbPool = db.database.dbPool as never;
  const app = express();
  app.use(express.json());
  app.use(supplierRouter);
  const server = app.listen(0);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const uid = '12345678901234567890';

    const registered = await fetch(`${base}/api/supplier/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: uid }),
    });
    assert.equal(registered.status, 200);
    assert.equal((await registered.json()).userId, uid);

    const lastMsgAt = new Date('2026-12-24T10:30:00.000Z');
    db.lastInteractions.set(uid, lastMsgAt);
    const listed = await fetch(`${base}/api/supplier/list`);
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.supplierAccounts[0].userId, uid);
    assert.equal(listedBody.supplierAccounts[0].lastInteractionAt, lastMsgAt.toISOString());

    const missingUidRemoval = await fetch(`${base}/api/config/routing/remove-role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'supplier' }),
    });
    assert.equal(missingUidRemoval.status, 400);
    assert.equal((await listSupplierAccounts(db.database)).length, 1);

    const removal = await fetch(`${base}/api/config/routing/remove-role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'supplier', userId: uid }),
    });
    assert.equal(removal.status, 200);
    assert.equal((await removal.json()).removed, true);
    assert.deepEqual(await listSupplierAccounts(db.database), []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    supplierState.defaultSupplierUserId = oldPrimary;
    databaseState.dbPool = oldPool;
  }
});
