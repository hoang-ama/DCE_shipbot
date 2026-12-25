import type { databaseState as DatabaseState } from '../../database/connection';
import type { supplierState as SupplierState } from './state';

type OpsDependencies = {
  database: typeof DatabaseState;
  supplier: typeof SupplierState;
};

export type OpsAccount = {
  userId: string;
  createdAt: string;
  lastInteractionAt: string | null;
};

type OpsResult = {
  status: number;
  body: Record<string, unknown>;
};

export function isOpsRegistrationCommand(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === '#ops';
}

export function isOpsRemovalCommand(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === '#deops';
}

function validateUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const userId = value.trim();
  return /^\d+$/.test(userId) ? userId : null;
}

async function updatePrimaryOpsUserId(
  client: { query: (sql: string, params?: unknown[]) => Promise<any> },
): Promise<string> {
  const configured = await client.query(
    "SELECT value FROM bot_settings WHERE key = 'dce_ops_user_id' LIMIT 1 FOR UPDATE",
  );
  const currentUserId = configured.rows[0]?.value || '';
  if (currentUserId) {
    const stillRegistered = await client.query(
      'SELECT 1 FROM ops_accounts WHERE user_id = $1 LIMIT 1',
      [currentUserId],
    );
    if (stillRegistered.rows.length > 0) return currentUserId;
  }

  const next = await client.query(
    'SELECT user_id FROM ops_accounts ORDER BY created_at ASC, user_id ASC LIMIT 1',
  );
  const primaryUserId = next.rows[0]?.user_id || '';
  await client.query(
    `INSERT INTO bot_settings (key, value, updated_at) VALUES ('dce_ops_user_id', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [primaryUserId],
  );
  return primaryUserId;
}

export async function listOpsAccounts(database: typeof DatabaseState): Promise<OpsAccount[]> {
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
     FROM ops_accounts a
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

export async function registerOpsAccount(
  input: { userId?: unknown },
  deps: OpsDependencies,
): Promise<OpsResult> {
  const userId = validateUserId(input.userId);
  if (!userId) {
    return { status: 400, body: { error: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.' } };
  }
  const pool = deps.database.dbPool;
  if (!pool) {
    return { status: 503, body: { error: 'PostgreSQL chưa kết nối; chưa đăng ký Ops.' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ops_accounts_write'))");
    const inserted = await client.query(
      `INSERT INTO ops_accounts (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING RETURNING user_id`,
      [userId],
    );
    const primaryUserId = await updatePrimaryOpsUserId(client);
    await client.query('COMMIT');

    // Keep the compatibility recipient synchronized only after PostgreSQL commits.
    deps.supplier.dceOpsUserId = primaryUserId;
    return {
      status: 200,
      body: {
        success: true,
        created: inserted.rows.length > 0,
        userId,
        opsUserId: primaryUserId || null,
        message: inserted.rows.length > 0
          ? 'Đã thêm tài khoản vào danh sách DCE Ops.'
          : 'Tài khoản này đã có trong danh sách DCE Ops.',
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function removeOpsAccount(
  value: unknown,
  deps: OpsDependencies,
): Promise<OpsResult> {
  const userId = validateUserId(value);
  if (!userId) {
    return { status: 400, body: { error: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.' } };
  }
  const pool = deps.database.dbPool;
  if (!pool) {
    return { status: 503, body: { error: 'PostgreSQL chưa kết nối; chưa gỡ Ops.' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ops_accounts_write'))");
    const deleted = await client.query(
      'DELETE FROM ops_accounts WHERE user_id = $1 RETURNING user_id',
      [userId],
    );
    const primaryUserId = await updatePrimaryOpsUserId(client);
    await client.query('COMMIT');

    deps.supplier.dceOpsUserId = primaryUserId;
    return {
      status: 200,
      body: {
        success: true,
        removed: deleted.rows.length > 0,
        userId,
        opsUserId: primaryUserId || null,
        message: deleted.rows.length > 0
          ? 'Đã gỡ UID khỏi danh sách DCE Ops.'
          : 'Tài khoản này chưa thuộc danh sách DCE Ops.',
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Import legacy Ops UIDs once, then keep the old single-recipient setting in
 * sync with the first registered account for modules that still read it.
 */
export async function migrateLegacyOpsAccounts(deps: OpsDependencies): Promise<void> {
  const pool = deps.database.dbPool;
  if (!pool) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('ops_accounts_legacy_migration'))");
    const marker = await client.query<{ value: string }>(
      "SELECT value FROM bot_settings WHERE key = 'ops_accounts_legacy_migrated' LIMIT 1 FOR UPDATE",
    );
    if (marker.rows.length === 0) {
      await client.query(
        `INSERT INTO ops_accounts (user_id)
         SELECT value FROM bot_settings
         WHERE key = 'dce_ops_user_id' AND NULLIF(BTRIM(value), '') IS NOT NULL
         ON CONFLICT (user_id) DO NOTHING`,
      );
      await client.query(
        `INSERT INTO ops_accounts (user_id)
         SELECT DISTINCT user_id FROM crm_messages
         WHERE sender = 'bot'
           AND sender_name = 'Xác Nhận Kích Hoạt DCE Ops'
           AND NULLIF(BTRIM(user_id), '') IS NOT NULL
         ON CONFLICT (user_id) DO NOTHING`,
      );
      await client.query(
        `INSERT INTO bot_settings (key, value, updated_at)
         VALUES ('ops_accounts_legacy_migrated', 'true', NOW())
         ON CONFLICT (key) DO NOTHING`,
      );
    }

    const primaryUserId = await updatePrimaryOpsUserId(client);
    await client.query('COMMIT');
    deps.supplier.dceOpsUserId = primaryUserId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
