import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readEnvTokens, persistEnvTokenPair } from './env-token-store.js';

/**
 * Modes:
 * - static: backward-compatible single token from .env; never refresh.
 * - local_refresh: this process is the sole OAuth refresh owner; file JSON cache.
 * - env_refresh: this process is the sole OAuth refresh owner; pair is persisted to .env.
 * - shipbot_db: read the current token from DCE_shipbot's PostgreSQL; NEVER refresh.
 *
 * Intentionally keep OAuth token management separate from AMI and ZBS delivery.
 */
export class ZbsTokenManager {
  constructor({ config, emit = () => {}, fetchImpl = fetch, pgPoolFactory } = {}) {
    this.config = config;
    this.emit = emit;
    this.fetchImpl = fetchImpl;
    this.pgPoolFactory = pgPoolFactory;
    this.mode = config.zbsTokenMode || 'static';
    this.accessToken = config.zbsAccessToken || '';
    this.refreshToken = config.zbsRefreshToken || '';
    this.expiresInSeconds = 90_000;
    this.issuedAt = config.zbsTokenIssuedAt ? Date.parse(config.zbsTokenIssuedAt) : null;
    if (!Number.isFinite(this.issuedAt)) this.issuedAt = null;
    this.refreshPromise = null;
    this.timer = null;
    this.pool = null;
    this.fatalStorageError = false;
    this.status = {
      mode: this.mode,
      checkMinutes: config.zbsTokenCheckMinutes || 30,
      refreshAfterHours: config.zbsRefreshAfterHours || 18,
      lastRefreshAt: null,
      lastCheckAt: null,
      lastError: null,
      hasAccessToken: Boolean(this.accessToken),
      hasRefreshToken: Boolean(this.refreshToken),
      // Never return actual token values in status/logs.
    };
  }

  async start() {
    if (this.mode === 'env_refresh') {
      const disk = readEnvTokens(this.config.zbsEnvFile || '.env');
      this.accessToken = disk.accessToken;
      this.refreshToken = disk.refreshToken;
      this.issuedAt = Date.parse(disk.issuedAt);
      if (!this.accessToken || !this.refreshToken || !Number.isFinite(this.issuedAt)) {
        throw new Error('env_refresh yêu cầu cặp ZBS token và ZBS_ACCESS_TOKEN_ISSUED_AT (ISO 8601) hợp lệ trong .env');
      }
      if (this.issuedAt > Date.now() + 5 * 60_000) {
        throw new Error('ZBS_ACCESS_TOKEN_ISSUED_AT nằm trong tương lai; kiểm tra đồng hồ hệ thống');
      }
      if (!this.config.zbsAppId || !this.config.zbsAppSecret) {
        throw new Error('env_refresh yêu cầu ZBS_APP_ID và ZBS_APP_SECRET');
      }
      this.emit('system', 'ZBS OAuth: sử dụng token trong .env; tự cập nhật sau refresh (không đọc PostgreSQL).');
      await this.checkRefresh();
      this.timer = setInterval(() => {
        void this.checkRefresh().catch(e => this.emit('error', `ZBS OAuth: ${e.message}`));
      }, this.status.checkMinutes * 60_000);
      this.timer.unref?.();
    } else if (this.mode === 'local_refresh') {
      const cacheFile = resolve(this.config.zbsTokenCacheFile || 'data/zbs-tokens.json');
      if (existsSync(cacheFile)) {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        if (!cached.access_token || !cached.refresh_token) throw new Error('File token cache thiếu token, không ghi đè bằng .env cũ');
        this.accessToken = cached.access_token;
        this.refreshToken = cached.refresh_token;
        this.expiresInSeconds = Number(cached.expires_in) || 90_000;
        this.issuedAt = Date.parse(cached.issued_at || cached.updated_at);
        if (!Number.isFinite(this.issuedAt)) this.issuedAt = null;
        this.emit('system', 'ZBS OAuth: khôi phục bộ token mới nhất từ file cache.');
      }
      if (!this.config.zbsAppId || !this.config.zbsAppSecret || !this.refreshToken) {
        throw new Error('local_refresh yêu cầu ZBS_APP_ID, ZBS_APP_SECRET, ZBS_REFRESH_TOKEN (trừ khi cache đã có)');
      }
      // No known issuedAt: the token may be 1 min or 24h old. Refresh once only when
      // explicitly configured as the sole refresh owner. Avoid treating restart as issuance.
      if (!this.issuedAt) {
        this.emit('warning', 'ZBS OAuth: chưa biết tuổi token; thử refresh một lần lúc khởi động.');
        await this.refreshNow();
      } else {
        await this.checkRefresh();
      }
      this.timer = setInterval(() => void this.checkRefresh(), this.status.checkMinutes * 60_000);
      this.timer.unref?.();
    } else if (this.mode === 'shipbot_db') {
      if (!this.config.zbsSharedDatabaseUrl) throw new Error('shipbot_db yêu cầu ZBS_SHARED_DATABASE_URL');
      let factory = this.pgPoolFactory;
      if (!factory) {
        let pg;
        try { pg = await import('pg'); }
        catch { throw new Error('Thiếu thư viện pg: chạy npm install trước khi sử dụng shipbot_db'); }
        factory = (options) => new pg.default.Pool(options);
      }
      this.pool = factory({
        connectionString: this.config.zbsSharedDatabaseUrl,
        // Match deployment transport. For external DB enable TLS verification in your client/server config.
        ssl: this.config.zbsSharedDbSsl ? { rejectUnauthorized: true } : false,
        max: 2,
        connectionTimeoutMillis: 5000,
      });
      // Test early to surface bad credentials, without exposing any token.
      await this.getAccessToken();
      this.emit('system', 'ZBS OAuth: chế độ shipbot_db (chỉ đọc PostgreSQL; không tự refresh).');
    }
    this.status.hasAccessToken = Boolean(this.accessToken);
    this.status.hasRefreshToken = Boolean(this.refreshToken);
    this.emit('system', `ZBS token source: ${this.mode}`);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.pool?.end) await this.pool.end();
    this.pool = null;
  }

  async getAccessToken() {
    if (this.mode === 'shipbot_db') {
      if (!this.pool) throw new Error('Kết nối PostgreSQL token chưa khởi tạo');
      const result = await this.pool.query("SELECT access_token, updated_at FROM zalo_auth WHERE id = 'default' LIMIT 1");
      const token = result.rows?.[0]?.access_token;
      if (!token) throw new Error('Không có access_token tại zalo_auth.default');
      this.status.hasAccessToken = true;
      return token;
    }
    if (this.mode === 'local_refresh' || this.mode === 'env_refresh') {
      if (this.fatalStorageError) throw new Error('ZBS token đã rotate nhưng không thể lưu an toàn; cần khôi phục token trước khi gửi');
      if (!this.issuedAt || (Date.now() - this.issuedAt) >= this.status.refreshAfterHours * 3_600_000) {
        const updated = await this.refreshNow();
        const ageSeconds = this.issuedAt ? (Date.now() - this.issuedAt) / 1000 : Infinity;
        if (!updated && ageSeconds >= this.expiresInSeconds) {
          throw new Error('Không refresh được Access Token đã/quá hạn hoặc không rõ hạn; từ chối gửi bằng token cũ');
        }
      }
    }
    return this.accessToken;
  }

  async checkRefresh() {
    if (this.mode !== 'local_refresh' && this.mode !== 'env_refresh') return false;
    if (this.fatalStorageError) throw new Error('Không thể tiếp tục refresh do lỗi lưu token');
    this.status.lastCheckAt = new Date().toISOString();
    if (!this.issuedAt || (Date.now() - this.issuedAt) >= this.status.refreshAfterHours * 3_600_000) {
      return Boolean(await this.refreshNow());
    }
    return false;
  }

  async onAuthRejected(previousToken) {
    // Reactive refresh on explicit token-invalid response, in line with DCE_shipbot.
    if (this.mode === 'local_refresh' || this.mode === 'env_refresh') {
      if (this.fatalStorageError) throw new Error('Không thể refresh: lỗi lưu token trước đó');
      // Another call already rotated the pair while request was in-flight.
      if (this.accessToken && this.accessToken !== previousToken) return this.accessToken;
      return await this.refreshNow();
    }
    if (this.mode === 'shipbot_db') {
      // DCE_shipbot is the only refresh owner. Re-read once in case it rotated meanwhile.
      const current = await this.getAccessToken();
      return current !== previousToken ? current : null;
    }
    return null;
  }

  async refreshNow() {
    if (this.mode !== 'local_refresh' && this.mode !== 'env_refresh') return null;
    if (this.fatalStorageError) throw new Error('Không thể refresh: lỗi lưu token trước đó');
    if (this.refreshPromise) return await this.refreshPromise;
    this.refreshPromise = this.#refreshOnce();
    try { return await this.refreshPromise; }
    finally { this.refreshPromise = null; }
  }

  async #refreshOnce() {
    if (!this.config.zbsAppId || !this.config.zbsAppSecret || !this.refreshToken) {
      this.status.lastError = 'Thiếu thông số OAuth để refresh';
      this.emit('error', 'ZBS OAuth: thiếu App ID, App Secret hoặc Refresh Token.');
      return null;
    }
    try {
      const params = new URLSearchParams({
        refresh_token: this.refreshToken,
        app_id: this.config.zbsAppId,
        grant_type: 'refresh_token',
      });
      const response = await this.fetchImpl(this.config.zbsOauthUrl, {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', secret_key: this.config.zbsAppSecret },
        body: params.toString(),
        signal: AbortSignal.timeout(this.config.zbsTimeoutMs || 10000),
      });
      const data = await response.json();
      if (!response.ok || !data?.access_token || !data?.refresh_token) {
        throw new Error(`OAuth refresh từ chối/thiếu cặp token (HTTP ${response.status}; error=${data?.error ?? 'unknown'})`);
      }
      // Commit rotated pair as one atomic write; never retain an old refresh token after rotation.
      const issuedAt = new Date().toISOString();
      try {
        if (this.mode === 'env_refresh') {
          persistEnvTokenPair(this.config.zbsEnvFile || '.env', {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            issuedAt,
          });
        } else {
          const cacheFile = resolve(this.config.zbsTokenCacheFile || 'data/zbs-tokens.json');
          mkdirSync(dirname(cacheFile), { recursive: true });
          const tempFile = `${cacheFile}.${process.pid}.tmp`;
          writeFileSync(tempFile, JSON.stringify({
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            issued_at: issuedAt,
            expires_in: data.expires_in ?? null,
          }, null, 2), { mode: 0o600, flag: 'wx' });
          renameSync(tempFile, cacheFile);
          chmodSync(cacheFile, 0o600);
        }
      } catch (e) {
        // After Zalo rotates a token, write errors are dangerous. Block further sending
        // and refresh attempts: silently using old refresh credentials would be wrong.
        this.fatalStorageError = true;
        this.status.lastError = 'OAuth đã cấp token mới nhưng KHÔNG lưu được token; cần xử lý ngay';
        this.emit('error', this.status.lastError);
        throw e;
      }
      this.accessToken = data.access_token;
      this.refreshToken = data.refresh_token;
      this.issuedAt = Date.parse(issuedAt);
      this.expiresInSeconds = Number(data.expires_in) || 90_000;
      this.status.lastRefreshAt = issuedAt;
      this.status.lastError = null;
      this.status.hasAccessToken = true;
      this.status.hasRefreshToken = true;
      this.emit('system', `ZBS OAuth: refresh thành công; đã lưu cặp token mới vào ${this.mode === 'env_refresh' ? '.env' : 'file cache'}.`);
      return this.accessToken;
    } catch (error) {
      this.status.lastError = String(error?.message || error);
      this.emit('error', `ZBS OAuth refresh thất bại: ${this.status.lastError}`);
      return null;
    }
  }
}
