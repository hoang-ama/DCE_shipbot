import { existsSync, readFileSync } from 'node:fs';

/** Settings: .env. Secrets + OA/template: runtime/service.env. */
export function loadDotEnv(path, env = {}) {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = raw.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    // Quoted values: keep interior quotes (e.g. JSON); trim outer pair only.
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[match[1]] = value;
  }
}

export function validateZbsLiveConfig(config) {
  const fail = message => {
    const error = new Error(message);
    error.code = 'ZBS_CONFIGURATION_INVALID';
    throw error;
  };

  if (config.zbsTokenMode === 'sms_service') {
    if (!String(config.smsServiceUrl || '').startsWith('https://')) fail('SMS_SERVICE_URL phải dùng HTTPS');
    if (!String(config.smsServiceClientKey || '').trim()) fail('Thiếu SMS_SERVICE_CLIENT_KEY');
    if (!String(config.smsServiceZaloOa || '').trim()) fail('Thiếu SMS_SERVICE_ZALO_OA');
  }

  if (!String(config.zbsTemplateId || '').trim()) fail('Thiếu ZBS_TEMPLATE_ID trong chế độ gửi thật');

  let templateData;
  try { templateData = JSON.parse(config.zbsTemplateDataJson); }
  catch { fail('ZBS_TEMPLATE_DATA_JSON phải là JSON'); }
  if (!templateData || typeof templateData !== 'object' || Array.isArray(templateData)) {
    fail('ZBS_TEMPLATE_DATA_JSON phải là JSON object');
  }

  if (config.autoLeadEnabled && templateData.code !== '{{lead_code}}') {
    fail('Khi gửi ZBS thật cùng AutoLead, ZBS_TEMPLATE_DATA_JSON.code phải là {{lead_code}}');
  }
  if (config.zbsTokenMode !== 'sms_service' && !config.zbsAccessToken) {
    fail('Thiếu Access Token cho chế độ ZBS hiện tại');
  }

  return true;
}

export function makeConfig(env = process.env, { validateLiveZbs = true } = {}) {
  const positiveInt = (key, fallback, min, max) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new Error(`${key} phải là số nguyên trong khoảng ${min}–${max}`);
    return n;
  };
  const enabled = (key, defaultValue = false) =>
    env[key] === undefined ? defaultValue : String(env[key]).trim().toLowerCase() === 'true';

  const config = {
    port: positiveInt('PORT', 3001, 1024, 65535),
    hotline: String(env.HOTLINE_NUMBER || '0901778008'),
    amiEnabled: enabled('AMI_ENABLED', true),
    amiHost: String(env.AMI_HOST || '127.0.0.1'),
    amiPort: positiveInt('AMI_PORT', 5041, 1, 65535),
    amiUser: String(env.AMI_USER || 'Zalo_missed'),
    amiSecret: String(env.AMI_SECRET || ''),
    amiReconnectMs: positiveInt('AMI_RECONNECT_MS', 3000, 500, 60000),
    amiConnectTimeoutMs: positiveInt('AMI_CONNECT_TIMEOUT_MS', 10000, 1000, 60000),
    amiAuthTimeoutMs: positiveInt('AMI_AUTH_TIMEOUT_MS', 10000, 1000, 60000),
    amiPingIntervalMs: positiveInt('AMI_PING_INTERVAL_MS', 15000, 1000, 120000),
    amiPingTimeoutMs: positiveInt('AMI_PING_TIMEOUT_MS', 10000, 1000, 60000),
    // Reuse an existing local SSH tunnel; create one only when there is no listener.
    // Disabled by default for other installations; explicitly enabled in this module's .env.
    amiTunnelAutoStart: enabled('AMI_TUNNEL_AUTO_START', false),
    amiTunnelSshHost: String(env.AMI_TUNNEL_SSH_HOST || '210.245.95.11'),
    amiTunnelSshUser: String(env.AMI_TUNNEL_SSH_USER || 'root'),
    amiTunnelSshPort: positiveInt('AMI_TUNNEL_SSH_PORT', 2222, 1, 65535),
    amiTunnelRemoteHost: String(env.AMI_TUNNEL_REMOTE_HOST || '127.0.0.1'),
    amiTunnelRemotePort: positiveInt('AMI_TUNNEL_REMOTE_PORT', 5038, 1, 65535),
    amiTunnelSshKey: String(env.AMI_TUNNEL_SSH_KEY || '').trim(),
    amiTunnelProbeTimeoutMs: positiveInt('AMI_TUNNEL_PROBE_TIMEOUT_MS', 1500, 200, 15000),
    amiTunnelRetryMs: positiveInt('AMI_TUNNEL_RETRY_MS', 15000, 3000, 120000),
    callStaleTimeoutMs: positiveInt('CALL_STALE_TIMEOUT_MS', 14400000, 60000, 86400000),
    missedDecisionMs: positiveInt('MISSED_DECISION_MS', 700, 0, 10000),
    zbsEnabled: enabled('ZBS_SEND_ENABLED', false),
    zbsUrl: String(env.ZBS_API_URL || 'https://business.openapi.zalo.me/message/template'),
    zbsAccessToken: String(env.ZBS_ACCESS_TOKEN || ''),
    zbsRefreshToken: String(env.ZBS_REFRESH_TOKEN || ''),
    zbsAppId: String(env.ZBS_APP_ID || ''),
    zbsAppSecret: String(env.ZBS_APP_SECRET || ''),
    zbsTokenIssuedAt: String(env.ZBS_ACCESS_TOKEN_ISSUED_AT || ''),
    zbsTokenMode: String(env.ZBS_TOKEN_MODE || 'static').trim(),
    smsServiceUrl: String(env.SMS_SERVICE_URL || 'https://portal.dichung.vn/api/sms/v1/messages').trim(),
    smsServiceClientKey: String(env.SMS_SERVICE_CLIENT_KEY || '').trim(),
    smsServiceZaloOa: String(env.SMS_SERVICE_ZALO_OA || '').trim(),
    smsServiceAdminUrl: String(env.SMS_SERVICE_ADMIN_URL || 'https://portal.dichung.vn/api/sms/v1/zalo/add_token').trim(),
    smsServiceAdminClientKey: String(env.SMS_SERVICE_ADMIN_CLIENT_KEY || '').trim(),
    smsServiceAdminTimeoutMs: positiveInt('SMS_SERVICE_ADMIN_TIMEOUT_MS', 15000, 1000, 60000),
    tokenAdminEnabled: enabled('TOKEN_ADMIN_ENABLED', false),
    zbsTokenCheckMinutes: positiveInt('ZBS_TOKEN_CHECK_MINUTES', 30, 1, 1440),
    zbsRefreshAfterHours: positiveInt('ZBS_REFRESH_AFTER_HOURS', 18, 1, 24),
    zbsTokenCacheFile: String(env.ZBS_TOKEN_CACHE_FILE || 'data/zbs-tokens.json'),
    zbsEnvFile: String(env.ZBS_ENV_FILE || '.env'),
    zbsOauthUrl: String(env.ZBS_OAUTH_URL || 'https://oauth.zaloapp.com/v4/oa/access_token'),
    zbsSharedDatabaseUrl: String(env.ZBS_SHARED_DATABASE_URL || ''),
    zbsSharedDbSsl: enabled('ZBS_SHARED_DB_SSL', false),
    zbsTokenDbRowId: String(env.ZBS_TOKEN_DB_ROW_ID || 'zalo_missed_call'),
    zbsTemplateId: String(env.ZBS_TEMPLATE_ID || ''),
    zbsTemplateDataJson: String(env.ZBS_TEMPLATE_DATA_JSON || '{}'),
    zbsTimeoutMs: positiveInt('ZBS_TIMEOUT_MS', 10000, 1000, 60000),
    zbsRateLimitRetries: positiveInt('ZBS_429_RETRIES', 2, 0, 3),
    // New standalone AutoLead -> Portal (JWT owned by lead_bot; no refresh loop).
    autoLeadEnabled: enabled('AUTO_LEAD_ENABLED', false),
    portalBaseUrl: String(env.PORTAL_BASE_URL || 'https://portal.dichung.vn'),
    portalCookieToken: String(env.PORTAL_COOKIE_TOKEN || '').trim(),
    portalLeadSource: String(env.PORTAL_LEAD_SOURCE || 'Hotline 0901778008'),
    portalTimeoutMs: positiveInt('PORTAL_TIMEOUT_MS', 20000, 1000, 60000),
    leadLedgerFile: String(env.LEAD_LEDGER_FILE || 'data/lead-ledger.jsonl'),
    sendLedgerFile: String(env.SEND_LEDGER_FILE || 'data/send-ledger.jsonl'),
    // Existing DC Hub snapshot: optional and wholly separate from live AMI flow.
    dchubEnabled: enabled('DCHUB_SNAPSHOT_ENABLED', false),
    dchubUrl: String(env.DCHUB_API_URL || 'https://portal.dichung.vn/api/booking/ui/call?_command=table'),
    dchubCookie: String(env.DCHUB_COOKIE || ''),
    dchubLimit: positiveInt('DCHUB_LIMIT', 100, 10, 500),
    recentPhoneCount: positiveInt('DCHUB_LATEST_PHONES', 10, 1, 50),
    lookbackDays: positiveInt('DCHUB_LOOKBACK_DAYS', 30, 1, 3650),
    dateFrom: String(env.DCHUB_DATE_FROM || ''),
    dateTo: String(env.DCHUB_DATE_TO || ''),
    // Legacy snapshot state - no sending triggered by DC Hub regardless of config.
    liveEnabled: false,
  };
  if (config.amiTunnelAutoStart && config.amiHost !== '127.0.0.1')
    throw new Error('AMI_TUNNEL_AUTO_START yêu cầu AMI_HOST=127.0.0.1 để tránh tạo tunnel sai địa chỉ');
  for (const [key, value] of [
    ['AMI_TUNNEL_SSH_HOST', config.amiTunnelSshHost],
    ['AMI_TUNNEL_SSH_USER', config.amiTunnelSshUser],
    ['AMI_TUNNEL_REMOTE_HOST', config.amiTunnelRemoteHost],
    ['AMI_TUNNEL_SSH_KEY', config.amiTunnelSshKey],
  ]) {
    if (/[\r\n]/.test(value) || (key !== 'AMI_TUNNEL_SSH_KEY' && (!value || value.startsWith('-'))))
      throw new Error(`${key} không hợp lệ`);
  }
  if (!['static', 'local_refresh', 'env_refresh', 'shipbot_db', 'db_refresh', 'sms_service'].includes(config.zbsTokenMode))
    throw new Error('ZBS_TOKEN_MODE không hợp lệ');
  if (config.zbsTokenMode === 'sms_service') {
    if (!config.smsServiceUrl.startsWith('https://')) throw new Error('SMS_SERVICE_URL phải dùng HTTPS');
    if (!config.smsServiceAdminUrl.startsWith('https://')) throw new Error('SMS_SERVICE_ADMIN_URL phải dùng HTTPS');
  }
  if (!config.zbsOauthUrl.startsWith('https://')) throw new Error('ZBS_OAUTH_URL phải là HTTPS');
  if (!config.dchubUrl.startsWith('https://')) throw new Error('DCHUB_API_URL phải là HTTPS');
  if (!config.zbsUrl.startsWith('https://')) throw new Error('ZBS_API_URL phải là HTTPS');
  if (config.zbsEnabled && validateLiveZbs) validateZbsLiveConfig(config);
  if (config.autoLeadEnabled && !config.portalCookieToken) throw new Error('Thiếu PORTAL_COOKIE_TOKEN để tạo Lead thật');
  return Object.freeze(config);
}

