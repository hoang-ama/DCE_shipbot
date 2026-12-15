import { requestOaTokenRefresh } from './oauth-refresh.js';

/**
 * Dedicated Zalo OA app refresh owner, backed by a separate zalo_auth row.
 * It NEVER accesses the DCE_shipbot row id='default'.
 * Refreshes at 18h, checks every 30 min, refreshes upon definite API auth rejection.
 * PostgreSQL row lock prevents two instances from rotating the same token concurrently.
 */
export class ZbsDatabaseRefreshManager {
  constructor({ config, emit = () => {}, fetchImpl = fetch, pgPoolFactory } = {}) {
    this.config = config;
    this.emit = emit;
    this.fetchImpl = fetchImpl;
    this.pgPoolFactory = pgPoolFactory;
    this.rowId = config.zbsTokenDbRowId || 'zalo_missed_call';
    this.pool = null;
    this.timer = null;
    this.inflight = null;
    this.status = {
      mode: 'db_refresh', rowId: this.rowId,
      checkMinutes: config.zbsTokenCheckMinutes || 30,
      refreshAfterHours: config.zbsRefreshAfterHours || 18,
      lastRefreshAt: null, lastCheckAt: null, lastError: null,
      hasAccessToken: false, hasRefreshToken: false,
    };
  }

  async start() {
    if (!/^[a-zA-Z0-9_-]{1,50}$/.test(this.rowId) || this.rowId === 'default') {
      throw new Error('ZBS_TOKEN_DB_ROW_ID phải là ID riêng khác default, tối đa 50 ký tự');
    }
    if (!this.config.zbsSharedDatabaseUrl) throw new Error('Thiếu ZBS_SHARED_DATABASE_URL');
    if (!this.config.zbsAppId || !this.config.zbsAppSecret) {
      throw new Error('Thiếu ZBS_APP_ID hoặc ZBS_APP_SECRET của ứng dụng hotline');
    }
    let poolFactory = this.pgPoolFactory;
    if (!poolFactory) {
      const pg = await import('pg');
      poolFactory = options => new pg.default.Pool(options);
    }
    this.pool = poolFactory({
      connectionString: this.config.zbsSharedDatabaseUrl,
      ssl: this.config.zbsSharedDbSsl ? { rejectUnauthorized: true } : false,
      max: 3, connectionTimeoutMillis: 5000,
    });
    try {
      const row = await this.#readRow();
      this.#setStatus(row);
      this.emit('system', `ZBS db_refresh: theo dõi zalo_auth.id=${this.rowId} (không sử dụng default).`);
      // Check at start, then every 30 minutes. Scheduling does not automatically
      // refresh valid young tokens.
      await this.checkRefresh();
      this.timer = setInterval(() => {
        void this.checkRefresh().catch(e => this.#error(e));
      }, this.status.checkMinutes * 60_000);
      this.timer.unref?.();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.pool?.end) await this.pool.end();
    this.pool = null;
  }

  #setStatus(row) {
    this.status.hasAccessToken = Boolean(row?.access_token);
    this.status.hasRefreshToken = Boolean(row?.refresh_token);
  }

  #ageMs(row) {
    const at = new Date(row.updated_at).getTime();
    // Unknown timestamp is potentially stale; attempt refresh rather than guess.
    return Number.isFinite(at) ? Math.max(0, Date.now() - at) : Infinity;
  }

  async #readRow() {
    if (!this.pool) throw new Error('PostgreSQL token chưa khởi tạo');
    const result = await this.pool.query(
      'SELECT access_token, refresh_token, updated_at FROM zalo_auth WHERE id = $1 LIMIT 1',
      [this.rowId],
    );
    const row = result.rows?.[0];
    if (!row?.access_token || !row?.refresh_token) {
      throw new Error(`Thiếu cặp token ở zalo_auth.id=${this.rowId}; cần thêm bản ghi riêng trước khi chạy`);
    }
    return row;
  }

  async getAccessToken() {
    let row = await this.#readRow();
    this.#setStatus(row);
    if (this.#ageMs(row) >= this.status.refreshAfterHours * 3_600_000) {
      const rotated = await this.refreshNow({ expectedToken: row.access_token, force: false });
      if (rotated) return rotated;
      // Never use definitely expired token when refresh could not be completed.
      row = await this.#readRow();
      if (this.#ageMs(row) >= 25 * 3_600_000) {
        throw new Error('Token trong DB đã quá 25 giờ và refresh thất bại');
      }
    }
    return row.access_token;
  }

  async checkRefresh() {
    this.status.lastCheckAt = new Date().toISOString();
    const row = await this.#readRow();
    this.#setStatus(row);
    if (this.#ageMs(row) < this.status.refreshAfterHours * 3_600_000) return false;
    return Boolean(await this.refreshNow({ expectedToken: row.access_token, force: false }));
  }

  async onAuthRejected(previousToken) {
    const row = await this.#readRow();
    if (row.access_token !== previousToken) return row.access_token;
    return await this.refreshNow({ expectedToken: previousToken, force: true });
  }

  async refreshNow({ expectedToken = null, force = true } = {}) {
    if (this.inflight) return await this.inflight;
    this.inflight = this.#refreshLocked({ expectedToken, force });
    try { return await this.inflight; }
    finally { this.inflight = null; }
  }

  async #refreshLocked({ expectedToken, force }) {
    const client = await this.pool.connect();
    let inTransaction = false;
    try {
      await client.query('BEGIN');
      inTransaction = true;
      const result = await client.query(
        'SELECT access_token, refresh_token, updated_at FROM zalo_auth WHERE id = $1 FOR UPDATE',
        [this.rowId],
      );
      const row = result.rows?.[0];
      if (!row?.access_token || !row?.refresh_token) {
        throw new Error(`Không tồn tại cặp token id=${this.rowId}`);
      }
      // Another process may have rotated the token before obtaining our row lock.
      if (expectedToken && row.access_token !== expectedToken) {
        await client.query('COMMIT');
        inTransaction = false;
        return row.access_token;
      }
      if (!force && this.#ageMs(row) < this.status.refreshAfterHours * 3_600_000) {
        await client.query('COMMIT');
        inTransaction = false;
        return row.access_token;
      }
      const fresh = await requestOaTokenRefresh({
        appId: this.config.zbsAppId,
        appSecret: this.config.zbsAppSecret,
        refreshToken: row.refresh_token,
        endpoint: this.config.zbsOauthUrl,
        timeoutMs: this.config.zbsTimeoutMs,
        fetchImpl: this.fetchImpl,
      });
      // Commit BOTH rotating tokens atomically, and ONLY for this app's row.
      await client.query(
        'UPDATE zalo_auth SET access_token = $2, refresh_token = $3, updated_at = NOW() WHERE id = $1',
        [this.rowId, fresh.accessToken, fresh.refreshToken],
      );
      await client.query('COMMIT');
      inTransaction = false;
      this.status.lastRefreshAt = new Date().toISOString();
      this.status.lastError = null;
      this.status.hasAccessToken = true;
      this.status.hasRefreshToken = true;
      this.emit('system', `ZBS OAuth: refresh thành công; cập nhật bản ghi ${this.rowId}.`);
      return fresh.accessToken;
    } catch (err) {
      if (inTransaction) {
        try { await client.query('ROLLBACK'); } catch { /* log original error */ }
      }
      this.#error(err);
      return null;
    } finally {
      client.release();
    }
  }

  #error(err) {
    // Do not log request payloads or token strings.
    this.status.lastError = String(err?.message || err);
    this.emit('error', `ZBS DB refresh thất bại: ${this.status.lastError}`);
  }
}
