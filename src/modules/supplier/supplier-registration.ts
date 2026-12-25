import type { databaseState as DatabaseState } from '../../database/connection';
import type { supplierState as SupplierState } from './state';

type SupplierDependencies = {
  database: typeof DatabaseState;
  supplier: typeof SupplierState;
};

export type SupplierAccount = {
  userId: string;
  createdAt: string;
  lastInteractionAt: string | null;
};

type SupplierResult = {
  status: number;
  body: Record<string, unknown>;
};

export function isSupplierRegistrationCommand(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === '#supplier';
}

export function isSupplierRemovalCommand(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === '#desupplier';
}

function validateUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const userId = value.trim();
  return /^\d+$/.test(userId) ? userId : null;
}

export async function updatePrimarySupplierUserId(
  client: { query: (sql: string, params?: unknown[]) => Promise<any> },
): Promise<string> {
  const configured = await client.query(
    "SELECT value FROM bot_settings WHERE key = 'default_supplier_user_id' LIMIT 1 FOR UPDATE",
  );
  const currentUserId = configured.rows[0]?.value || '';
  if (currentUserId) {
    const stillRegistered = await client.query(
      'SELECT 1 FROM supplier_accounts WHERE user_id = $1 LIMIT 1',
      [currentUserId],
    );
    if (stillRegistered.rows.length > 0) return currentUserId;
  }

  const next = await client.query(
    'SELECT user_id FROM supplier_accounts ORDER BY created_at ASC, user_id ASC LIMIT 1',
  );
  const primaryUserId = next.rows[0]?.user_id || '';
  await client.query(
    `INSERT INTO bot_settings (key, value, updated_at) VALUES ('default_supplier_user_id', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [primaryUserId],
  );
  return primaryUserId;
}

export async function listSupplierAccounts(database: typeof DatabaseState): Promise<SupplierAccount[]> {
  const pool = database.dbPool;
  if (!pool) throw new Error('PostgreSQL chưa kết nối.');
  const result = await pool.query<{
    user_id: string;
    created_at: Date | string;
    last_interaction_at: Date | string | null;
  }>(
    `SELECT
       a.user_id,
       a.created_at,
       GREATEST(m.last_user_msg_at, c.last_interaction) AS last_interaction_at
     FROM supplier_accounts a
     LEFT JOIN (
       SELECT user_id, MAX(created_at) AS last_user_msg_at
       FROM crm_messages
       WHERE sender = 'user'
       GROUP BY user_id
     ) m ON m.user_id = a.user_id
     LEFT JOIN crm_customers c ON c.user_id = a.user_id
     ORDER BY a.created_at ASC, a.user_id ASC`,
  );
  return result.rows.map((row) => ({
    userId: String(row.user_id),
    createdAt: new Date(row.created_at).toISOString(),
    lastInteractionAt: row.last_interaction_at ? new Date(row.last_interaction_at).toISOString() : null,
  }));
}

export async function registerSupplierAccount(
  input: { userId?: unknown },
  deps: SupplierDependencies,
): Promise<SupplierResult> {
  const userId = validateUserId(input.userId);
  if (!userId) {
    return { status: 400, body: { error: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.' } };
  }
  const pool = deps.database.dbPool;
  if (!pool) {
    return { status: 503, body: { error: 'PostgreSQL chưa kết nối; chưa đăng ký Supplier.' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('supplier_accounts_write'))");
    const inserted = await client.query(
      `INSERT INTO supplier_accounts (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING RETURNING user_id`,
      [userId],
    );
    const primaryUserId = await updatePrimarySupplierUserId(client);
    await client.query('COMMIT');

    // The legacy single-recipient state changes only after the membership transaction commits.
    deps.supplier.defaultSupplierUserId = primaryUserId;
    return {
      status: 200,
      body: {
        success: true,
        created: inserted.rows.length > 0,
        userId,
        supplierUserId: primaryUserId || null,
        message: inserted.rows.length > 0
          ? 'Đã thêm tài khoản vào danh sách Supplier.'
          : 'Tài khoản này đã có trong danh sách Supplier.',
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function removeSupplierAccount(
  value: unknown,
  deps: SupplierDependencies,
): Promise<SupplierResult> {
  const userId = validateUserId(value);
  if (!userId) {
    return { status: 400, body: { error: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.' } };
  }
  const pool = deps.database.dbPool;
  if (!pool) {
    return { status: 503, body: { error: 'PostgreSQL chưa kết nối; chưa gỡ Supplier.' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('supplier_accounts_write'))");
    const deleted = await client.query(
      'DELETE FROM supplier_accounts WHERE user_id = $1 RETURNING user_id',
      [userId],
    );
    const primaryUserId = await updatePrimarySupplierUserId(client);
    await client.query('COMMIT');

    deps.supplier.defaultSupplierUserId = primaryUserId;
    return {
      status: 200,
      body: {
        success: true,
        removed: deleted.rows.length > 0,
        userId,
        supplierUserId: primaryUserId || null,
        message: deleted.rows.length > 0
          ? 'Đã gỡ UID khỏi danh sách Supplier.'
          : 'Tài khoản này chưa thuộc danh sách Supplier.',
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Import pre-account-list Supplier links once, preserving explicit deletions afterwards. */
export async function migrateLegacySupplierAccounts(deps: SupplierDependencies): Promise<void> {
  const pool = deps.database.dbPool;
  if (!pool) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('supplier_accounts_legacy_migration'))");
    const marker = await client.query<{ value: string }>(
      "SELECT value FROM bot_settings WHERE key = 'supplier_accounts_legacy_migrated' LIMIT 1 FOR UPDATE",
    );
    if (marker.rows.length === 0) {
      await client.query(
        `INSERT INTO supplier_accounts (user_id)
         SELECT value FROM bot_settings
         WHERE key = 'default_supplier_user_id' AND value ~ '^[0-9]+$'
         ON CONFLICT (user_id) DO NOTHING`,
      );
      await client.query(
        `INSERT INTO supplier_accounts (user_id)
         SELECT DISTINCT user_id FROM crm_messages
         WHERE sender = 'bot'
           AND sender_name = 'Xác Nhận Kích Hoạt Nhà Cung Cấp Mặc Định'
           AND user_id ~ '^[0-9]+$'
         ON CONFLICT (user_id) DO NOTHING`,
      );
      await client.query(
        `INSERT INTO bot_settings (key, value, updated_at)
         VALUES ('supplier_accounts_legacy_migrated', 'true', NOW())
         ON CONFLICT (key) DO NOTHING`,
      );
    }

    const primaryUserId = await updatePrimarySupplierUserId(client);
    await client.query('COMMIT');
    deps.supplier.defaultSupplierUserId = primaryUserId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Membership lookup is deliberately fail-closed for staff/customer routing. */
export async function findRegisteredStaffIds(
  database: typeof DatabaseState,
  userIds: string[],
): Promise<Set<string>> {
  const ids = [...new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!ids.length) return new Set();
  const pool = database.dbPool;
  if (!pool) throw new Error('PostgreSQL chưa kết nối; không thể xác định vai trò tài khoản.');
  const result = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM ops_accounts WHERE user_id = ANY($1::text[])
     UNION
     SELECT user_id FROM supplier_accounts WHERE user_id = ANY($1::text[])`,
    [ids],
  );
  return new Set(result.rows.map((row) => String(row.user_id)));
}
