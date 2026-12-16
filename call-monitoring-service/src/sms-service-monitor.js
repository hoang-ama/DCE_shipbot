export const SMS_SERVICE_CHECK_INTERVAL_MS = 600_000;
const CHECK_TIMEOUT_MS = 15_000;
const FRESHNESS_MS = 30 * 60_000;

function validateConfiguration(config) {
  const missing = [];
  if (!/^\d+$/.test(String(config.zbsTemplateId || ''))) missing.push('ZBS_TEMPLATE_ID');
  if (config.zbsTokenMode !== 'sms_service') return { valid: missing.length === 0, missing };
  let url;
  try { url = new URL(config.smsServiceUrl); } catch { missing.push('SMS_SERVICE_URL'); }
  if (url && url.protocol !== 'https:') missing.push('SMS_SERVICE_URL_HTTPS');
  if (!String(config.smsServiceClientKey || '').trim()) missing.push('SMS_SERVICE_CLIENT_KEY');
  if (!/^\d{15,22}$/.test(String(config.smsServiceZaloOa || ''))) missing.push('SMS_SERVICE_ZALO_OA');
  return { valid: missing.length === 0, missing };
}

function errorCodeFor(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'TIMEOUT';
  return error?.code || error?.name || 'NETWORK_ERROR';
}

// Uses the existing SMS Service message endpoint with an intentionally incomplete
// request (no template/content). It never sends a ZBS or reads/refreshes a token.
export class SmsServiceMonitor {
  constructor({ config, fetchImpl = fetch, now = () => Date.now(), setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
    isZbsEnabled = () => Boolean(config.zbsEnabled), getZbsHealthToken = null, emit = () => {} }) {
    Object.assign(this, { config, fetchImpl, now, setIntervalImpl, clearIntervalImpl, isZbsEnabled, getZbsHealthToken, emit });
    this.timer = null;
    this.inFlight = null;
    this.status = {
      kind: 'zbs-health',
      state: 'UNVERIFIED',
      checkState: 'UNVERIFIED',
      enabled: Boolean(isZbsEnabled()),
      intervalMs: SMS_SERVICE_CHECK_INTERVAL_MS,
      freshnessMs: FRESHNESS_MS,
      configurationValid: false,
      missingConfiguration: [],
      lastCheckedAt: null,
      checkStartedAt: null,
      nextCheckAt: null,
      connected: null,
      lastResult: 'Chưa kiểm tra',
      gatewayCheck: null,
      quotaCheck: null,
      templateCheck: null,
      dailyQuota: null,
      remainingQuota: null,
      templateId: String(config.zbsTemplateId || ''),
      templateStatus: null,
      tokenSource: 'TEST_BOT_POSTGRES',
      portalTokenVerified: false,
      lastSuccessfulDeliveryAt: null,
      lastFailedDeliveryAt: null,
      lastDeliveryErrorCode: null,
      lastDeliveryFailure: null,
      lastSystemErrorAt: null,
      lastSystemErrorCode: null,
      lastSystemError: null,
      lastSystemErrorScope: null,
    };
    this.#refreshState();
  }

  #refreshState() {
    this.status.enabled = Boolean(this.isZbsEnabled());
    const checkedAt = Date.parse(this.status.lastCheckedAt || '');
    const age = this.now() - checkedAt;
    const fresh = Number.isFinite(checkedAt) && age >= 0 && age <= FRESHNESS_MS;
    const deliveryErrorAt = Date.parse(this.status.lastSystemErrorAt || '');
    const checkStartedAt = Date.parse(this.status.checkStartedAt || '');
    const newerDeliveryError = Number.isFinite(deliveryErrorAt) &&
      this.now() - deliveryErrorAt <= FRESHNESS_MS &&
      (!Number.isFinite(checkStartedAt) || deliveryErrorAt >= checkStartedAt);

    if (this.inFlight) this.status.state = 'CHECKING';
    else if (newerDeliveryError) this.status.state = 'ERROR';
    else if (!fresh) this.status.state = 'UNVERIFIED';
    else this.status.state = this.status.checkState;
    this.status.nextCheckAt = this.timer
      ? new Date(this.nextScheduledCheckAt || (this.now() + SMS_SERVICE_CHECK_INTERVAL_MS)).toISOString()
      : null;
    return this.status;
  }

  get publicStatus() {
    const status = this.#refreshState();
    return {
      ...status,
      missingConfiguration: [...status.missingConfiguration],
      gatewayCheck: status.gatewayCheck ? { ...status.gatewayCheck } : null,
      quotaCheck: status.quotaCheck ? { ...status.quotaCheck } : null,
      templateCheck: status.templateCheck ? { ...status.templateCheck } : null,
    };
  }

  async #requestJson(url, options = {}) {
    const response = await this.fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    let data = null;
    try { data = await response.json(); } catch { /* Unknown or non-JSON response. */ }
    return { ok: response.ok, httpStatus: response.status, data };
  }

  async #checkGateway() {
    try {
      const response = await this.#requestJson(this.config.smsServiceUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', client: this.config.smsServiceClientKey },
        body: JSON.stringify({ phone: '0000000000' }),
      });
      const message = String(response.data?.error?.message || response.data?.message || '');
      if (response.httpStatus === 400 && /must provide template code or content/i.test(message)) {
        return { state: 'PASS', httpStatus: response.httpStatus, reason: 'SMS Service phản hồi đúng probe.' };
      }
      if ([401, 403, 429].includes(response.httpStatus) || response.httpStatus >= 500) {
        return { state: 'FAIL', httpStatus: response.httpStatus, reason: `SMS Service lỗi HTTP ${response.httpStatus}.` };
      }
      return { state: 'UNKNOWN', httpStatus: response.httpStatus, reason: 'Phản hồi SMS Service không đúng kết quả dự kiến.' };
    } catch (error) {
      return { state: 'FAIL', code: errorCodeFor(error), reason: 'Không kết nối được SMS Service.' };
    }
  }

  async #checkQuota(accessToken) {
    try {
      const response = await this.#requestJson('https://business.openapi.zalo.me/message/quota', {
        method: 'GET', headers: { access_token: accessToken },
      });
      if (!response.ok || response.data?.error !== 0) {
        const state = response.data?.error != null || [401, 403, 429].includes(response.httpStatus) || response.httpStatus >= 500
          ? 'FAIL' : 'UNKNOWN';
        return { state, httpStatus: response.httpStatus, code: response.data?.error ?? null, reason: 'Không truy xuất thành công hạn mức ZBS.' };
      }
      const daily = response.data?.data?.dailyQuota;
      const remaining = response.data?.data?.remainingQuota;
      const isQuota = value => (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
        Number.isSafeInteger(Number(value)) && Number(value) >= 0;
      if (!isQuota(daily) || !isQuota(remaining)) return { state: 'UNKNOWN', reason: 'Dữ liệu quota không hợp lệ.' };
      const dailyQuota = Number(daily);
      const remainingQuota = Number(remaining);
      return {
        state: remainingQuota > 0 ? 'PASS' : 'FAIL', dailyQuota, remainingQuota,
        code: remainingQuota === 0 ? 'QUOTA_EXHAUSTED' : null,
        reason: remainingQuota > 0 ? `Hạn mức còn lại: ${remainingQuota}/${dailyQuota}` : 'Đã hết hạn mức gửi ZBS trong ngày.',
      };
    } catch (error) {
      return { state: 'FAIL', code: errorCodeFor(error), reason: 'Không truy vấn được ZBS Quota API.' };
    }
  }

  async #checkTemplate(accessToken) {
    try {
      const templateId = String(this.config.zbsTemplateId);
      const url = 'https://business.openapi.zalo.me/template/info/v2?template_id=' + encodeURIComponent(templateId);
      const response = await this.#requestJson(url, { method: 'GET', headers: { access_token: accessToken } });
      if (!response.ok || response.data?.error !== 0) {
        const state = response.data?.error != null || [401, 403, 429].includes(response.httpStatus) || response.httpStatus >= 500
          ? 'FAIL' : 'UNKNOWN';
        return { state, httpStatus: response.httpStatus, code: response.data?.error ?? null, reason: 'Không truy xuất được thông tin Template.' };
      }
      const data = response.data?.data;
      if (String(data?.templateId ?? '') !== templateId || typeof data?.status !== 'string') {
        return { state: 'UNKNOWN', reason: 'Dữ liệu Template trả về không hợp lệ.' };
      }
      const passed = data.status === 'ENABLE';
      return {
        state: passed ? 'PASS' : 'FAIL', templateId, templateStatus: data.status,
        reason: passed ? 'Template đang hoạt động.' : `Template không khả dụng: ${data.status}.`,
      };
    } catch (error) {
      return { state: 'FAIL', code: errorCodeFor(error), reason: 'Không truy vấn được Template API.' };
    }
  }

  async #readHealthToken() {
    try { return await this.getZbsHealthToken?.() || null; }
    catch { return null; }
  }

  async check() {
    if (this.inFlight) {
      await this.inFlight;
      return this.publicStatus;
    }
    this.status.checkStartedAt = new Date(this.now()).toISOString();
    this.status.state = 'CHECKING';
    const task = (async () => {
      try {
        await this.#runCheck();
      } catch (error) {
        const code = errorCodeFor(error);
        this.status.checkState = 'ERROR';
        this.status.lastResult = 'Không hoàn tất được ZBS Health Check.';
        this.#recordSystemError(code, this.status.lastResult, 'ZBS_HEALTH_CHECK');
      } finally {
        this.status.lastCheckedAt = new Date(this.now()).toISOString();
      }
    })();
    this.inFlight = task;
    this.#refreshState();
    try { await task; }
    finally {
      if (this.inFlight === task) this.inFlight = null;
      this.#refreshState();
    }
    return this.publicStatus;
  }

  async #runCheck() {
    const configuration = validateConfiguration(this.config);
    Object.assign(this.status, {
      configurationValid: configuration.valid,
      missingConfiguration: configuration.missing,
      connected: null,
      gatewayCheck: null,
      quotaCheck: null,
      templateCheck: null,
      dailyQuota: null,
      remainingQuota: null,
      templateStatus: null,
    });
    if (!configuration.valid) {
      const reason = `Thiếu hoặc sai cấu hình: ${configuration.missing.join(', ')}`;
      Object.assign(this.status, {
        gatewayCheck: { state: 'UNKNOWN', reason },
        quotaCheck: { state: 'UNKNOWN', reason: 'Chưa đủ cấu hình để kiểm tra quota.' },
        templateCheck: { state: 'UNKNOWN', reason: 'Chưa đủ cấu hình để kiểm tra Template.' },
        checkState: 'UNVERIFIED', lastResult: reason,
      });
      return;
    }
    if (this.config.zbsTokenMode !== 'sms_service') {
      const reason = 'Chưa hỗ trợ kiểm tra chế độ token hiện tại.';
      Object.assign(this.status, {
        gatewayCheck: { state: 'UNKNOWN', reason },
        quotaCheck: { state: 'UNKNOWN', reason },
        templateCheck: { state: 'UNKNOWN', reason },
        checkState: 'UNVERIFIED', lastResult: reason,
      });
      return;
    }

    const gatewayPromise = this.#checkGateway();
    const snapshot = await this.#readHealthToken();
    const expectedOaId = String(this.config.smsServiceZaloOa || '').trim();
    const snapshotOaId = String(snapshot?.oaId || '').trim();
    const tokenReady = Boolean(
      typeof snapshot?.accessToken === 'string' && snapshot.accessToken.trim() &&
      /^\d{15,22}$/.test(expectedOaId) && snapshotOaId === expectedOaId
    );
    const unavailable = snapshot?.accessToken && snapshotOaId !== expectedOaId
      ? 'OA ID của token không khớp OA đã cấu hình.'
      : 'Chưa lấy được Access Token hợp lệ từ PostgreSQL.';
    const [gateway, quota, template] = await Promise.all([
      gatewayPromise,
      tokenReady ? this.#checkQuota(snapshot.accessToken) : Promise.resolve({ state: 'UNKNOWN', reason: unavailable }),
      tokenReady ? this.#checkTemplate(snapshot.accessToken) : Promise.resolve({ state: 'UNKNOWN', reason: unavailable }),
    ]);
    const latest = tokenReady ? await this.#readHealthToken() : null;
    const tokenChanged = tokenReady && (!latest || latest.accessToken !== snapshot.accessToken ||
      latest.updatedAt !== snapshot.updatedAt || latest.oaId !== snapshot.oaId);
    if (tokenChanged) {
      quota.state = 'UNKNOWN';
      quota.reason = 'Token thay đổi trong quá trình kiểm tra.';
      template.state = 'UNKNOWN';
      template.reason = 'Token thay đổi trong quá trình kiểm tra.';
      delete quota.dailyQuota;
      delete quota.remainingQuota;
      delete template.templateStatus;
    }
    Object.assign(this.status, {
      gatewayCheck: gateway, quotaCheck: quota, templateCheck: template,
      connected: gateway.state === 'PASS' ? true : gateway.state === 'FAIL' ? false : null,
      dailyQuota: quota.dailyQuota ?? null,
      remainingQuota: quota.remainingQuota ?? null,
      templateId: String(this.config.zbsTemplateId),
      templateStatus: template.templateStatus ?? null,
      portalTokenVerified: false,
    });

    const checks = [gateway, quota, template];
    const failed = checks.find(result => result.state === 'FAIL');
    const allPassed = tokenReady && !tokenChanged && checks.every(result => result.state === 'PASS');
    if (failed) {
      this.status.checkState = 'ERROR';
      this.status.lastResult = failed.reason;
    } else if (allPassed) {
      this.status.checkState = 'ONLINE';
      this.status.lastResult = 'SMS Service, hạn mức và Template đều đạt kiểm tra.';
    } else {
      this.status.checkState = 'UNVERIFIED';
      this.status.lastResult = checks.find(result => result.state === 'UNKNOWN')?.reason || 'Chưa đủ dữ liệu xác minh.';
    }
    this.emit(this.status.checkState === 'ERROR' ? 'error' : 'system',
      `ZBS Health: ${this.status.checkState}; gateway=${gateway.state}; quota=${quota.state}; template=${template.state}.`);
  }

  #recordSystemError(code, reason, scope) {
    this.status.lastSystemErrorAt = new Date(this.now()).toISOString();
    this.status.lastSystemErrorCode = String(code || 'SYSTEM_ERROR').slice(0, 80);
    this.status.lastSystemError = String(reason || 'Lỗi hệ thống gửi ZBS.').slice(0, 240);
    this.status.lastSystemErrorScope = scope;
    this.emit('error', `ZBS health error: ${this.status.lastSystemErrorCode} (${scope}).`);
  }

  recordDelivery(result = {}) {
    const nowIso = new Date(this.now()).toISOString();
    if (result.status === 'sent') {
      this.status.lastSuccessfulDeliveryAt = nowIso;
      this.status.lastSystemErrorAt = null;
      this.status.lastSystemErrorCode = null;
      this.status.lastSystemError = null;
      this.status.lastSystemErrorScope = null;
      this.#refreshState();
      return;
    }
    if (['dry-run', 'disabled', 'duplicate'].includes(result.status)) return;

    this.status.lastFailedDeliveryAt = nowIso;
    this.status.lastDeliveryErrorCode = String(result.errorCode ?? result.error ?? result.status ?? 'DELIVERY_FAILED').slice(0, 80);
    this.status.lastDeliveryFailure = String(result.reason || 'Lần gửi ZBS không thành công.').slice(0, 240);
    if (result.systemError === true) {
      this.#recordSystemError(this.status.lastDeliveryErrorCode, this.status.lastDeliveryFailure, result.errorScope || 'ZBS_DELIVERY');
    }
    this.#refreshState();
  }

  start() {
    if (this.timer) return;
    this.nextScheduledCheckAt = this.now() + SMS_SERVICE_CHECK_INTERVAL_MS;
    void this.check();
    this.timer = this.setIntervalImpl(() => {
      this.nextScheduledCheckAt = this.now() + SMS_SERVICE_CHECK_INTERVAL_MS;
      void this.check();
    }, SMS_SERVICE_CHECK_INTERVAL_MS);
    this.timer?.unref?.();
    this.#refreshState();
  }

  stop() {
    if (this.timer) this.clearIntervalImpl(this.timer);
    this.timer = null;
    this.nextScheduledCheckAt = null;
    this.#refreshState();
  }
}
