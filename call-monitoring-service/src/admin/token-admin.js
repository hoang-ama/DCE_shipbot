async function readBody(req, limit = 24_000) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('Request quá lớn'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object');
    return value;
  } catch {
    throw Object.assign(new Error('JSON không hợp lệ'), { statusCode: 400 });
  }
}

function publicError(message, statusCode = 400, code) {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

export function createTokenAdmin({ config, fetchImpl = fetch, now = () => Date.now(), onUpdateTokens }) {
  const status = {
    enabled: config.tokenAdminEnabled,
    configured: false,
    owner: 'Test Bot + SMS Service / Portal',
    lastUpdatedAt: null,
    lastResult: null,
  };
  status.configured = Boolean(config.tokenAdminEnabled && config.smsServiceAdminClientKey &&
    !/^CHANGE_ME|^YOUR_|^REPLACE_/i.test(config.smsServiceAdminClientKey));

  function publicStatus() {
    return {
      enabled: status.enabled, configured: status.configured,
      oaId: config.smsServiceZaloOa,
      lastUpdatedAt: status.lastUpdatedAt,
      lastResult: status.lastResult,
      note: 'Token được lưu cục bộ tại Test Bot và gửi sang Portal qua SMS Service; token không được trả về browser hoặc log.',
    };
  }

  function validateTokenPair(pair) {
    if (!status.enabled) throw publicError('Chức năng quản trị token đang tắt', 403, 'TOKEN_ADMIN_DISABLED');
    if (!status.configured) throw publicError('Chưa cấu hình SMS_SERVICE_ADMIN_CLIENT_KEY hợp lệ', 503, 'TOKEN_ADMIN_NOT_CONFIGURED');
    if (pair.oa_id !== config.smsServiceZaloOa) throw publicError('OA ID phải trùng OA đã cấu hình để tránh cập nhật nhầm tài khoản', 400, 'TOKEN_OA_MISMATCH');
    if (!/^\d{15,22}$/.test(pair.oa_id) || pair.oa_name.length > 120) throw publicError('OA ID hoặc tên OA không hợp lệ', 400, 'TOKEN_OA_INVALID');
    if (![pair.access_token, pair.refresh_token].every(token => typeof token === 'string' && token.length >= 16 && token.length <= 8192 && !/[\r\n]/.test(token))) {
      throw publicError('Cần nhập cả Access Token và Refresh Token hợp lệ về định dạng', 400, 'TOKEN_PAIR_INVALID');
    }
    let destination;
    try {
      destination = new URL(config.smsServiceAdminUrl);
      const sending = new URL(config.smsServiceUrl);
      if (destination.protocol !== 'https:' || destination.host !== sending.host) throw new Error('host mismatch');
    } catch {
      throw publicError('URL quản trị phải cùng host HTTPS với SMS Service', 503, 'PORTAL_ADMIN_URL_INVALID');
    }
    return destination;
  }

  async function writeTokenToPortal(pair) {
    const destination = validateTokenPair(pair);
    let response;
    try {
      response = await fetchImpl(destination, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', client: config.smsServiceAdminClientKey },
        body: JSON.stringify({ oa_id: pair.oa_id, oa_name: pair.oa_name,
          access_token: pair.access_token, refresh_token: pair.refresh_token }),
        signal: AbortSignal.timeout(config.smsServiceAdminTimeoutMs),
      });
    } catch {
      status.lastResult = 'Không xác định kết quả cập nhật Portal; cần đối soát trước khi gửi lại.';
      throw publicError(status.lastResult, 502, 'PORTAL_WRITE_UNKNOWN');
    }
    if (!response.ok) {
      status.lastResult = `Portal cập nhật thất bại: HTTP ${response.status}.`;
      throw publicError(status.lastResult, 502, 'PORTAL_WRITE_FAILED');
    }
    status.lastUpdatedAt = new Date(now()).toISOString();
    status.lastResult = 'SMS Service xác nhận đã lưu cặp token; token chưa được kiểm chứng với Zalo.';
    return { ok: true, updatedAt: status.lastUpdatedAt, message: status.lastResult };
  }

  async function update(req) {
    if (!status.enabled) throw publicError('Chức năng quản trị token đang tắt', 403, 'TOKEN_ADMIN_DISABLED');
    if (!status.configured) throw publicError('Chưa cấu hình SMS_SERVICE_ADMIN_CLIENT_KEY hợp lệ', 503, 'TOKEN_ADMIN_NOT_CONFIGURED');
    if (!/\bapplication\/json\b/i.test(req.headers['content-type'] || '')) throw publicError('Chỉ chấp nhận Content-Type application/json', 415);
    if (req.headers.origin) {
      let origin;
      try { origin = new URL(req.headers.origin); } catch { throw publicError('Origin không hợp lệ', 403); }
      if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) throw publicError('Chỉ chấp nhận request cùng origin', 403);
    }
    const body = await readBody(req);
    const pair = {
      oa_id: String(body.oa_id || '').trim(),
      oa_name: String(body.oa_name || '').trim(),
      access_token: String(body.access_token || '').trim(),
      refresh_token: String(body.refresh_token || '').trim(),
    };
    if (body.confirmReplace !== true) throw publicError('Phải xác nhận thao tác ghi đè token production', 400, 'TOKEN_REPLACE_NOT_CONFIRMED');
    validateTokenPair(pair);

    const result = onUpdateTokens
      ? await onUpdateTokens(pair)
      : await writeTokenToPortal(pair);
    if (!result?.ok) {
      status.lastResult = result?.message || 'Token chưa được đồng bộ hoàn toàn.';
      return result;
    }
    status.lastUpdatedAt = result.updatedAt || new Date(now()).toISOString();
    status.lastResult = result.message || 'Đã đồng bộ token.';
    return result;
  }

  return { status, publicStatus, update, validateTokenPair, writeTokenToPortal };
}
