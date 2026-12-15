import { createHash } from 'node:crypto';
import { normalizeVietnamPhone } from '../utils/phone.js';

export function toZbsPhone(phone) {
  const vn = normalizeVietnamPhone(phone);
  return `84${vn.slice(1)}`;
}

export function trackingIdFor(uniqueid, phone) {
  return 'mc_' + createHash('sha256')
    .update(`${uniqueid}|${phone}`)
    .digest('hex')
    .slice(0, 32);
}

function templateDataFromConfig(config, call) {
  let data;

  try {
    data = JSON.parse(config.zbsTemplateDataJson);
  } catch {
    throw new Error('ZBS_TEMPLATE_DATA_JSON không phải JSON hợp lệ');
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('ZBS_TEMPLATE_DATA_JSON phải là JSON object');
  }

  const context = {
    phone: call.phone,
    hotline: call.hotline,
    call_id: call.uniqueid,
    code: call.leadCode || '',
    lead_code: call.leadCode || '',
    booking_user_phone: call.phone,
    booking_user_full_name: call.customerName || 'Khach hang',
    time: new Date().toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh'
    })
  };

  // booking_time là ngày bắt đầu cuộc gọi,
  // không phải ngày đặt xe thực tế.
  function render(value) {
    if (typeof value === 'string') {
      return value.replace(
        /\{\{(phone|hotline|call_id|time|code|lead_code|booking_user_phone|booking_user_full_name|booking_time)\}\}/g,
        (_, k) => {
          if (k !== 'booking_time') {
            return String(context[k]);
          }

          const startedAt = new Date(call.startedAt ?? NaN);

          if (Number.isNaN(startedAt.getTime())) {
            throw new Error(
              'Không xác định được booking_time: thiếu hoặc sai thời điểm bắt đầu cuộc gọi'
            );
          }

          return new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Ho_Chi_Minh',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric'
          }).format(startedAt);
        }
      );
    }

    if (Array.isArray(value)) {
      return value.map(render);
    }

    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, render(v)])
      );
    }

    return value;
  }

  return render(data);
}

export class ZbsSender {
  constructor({
    config,
    ledger,
    emit = () => {},
    fetchImpl = fetch,
    tokenManager = null
  }) {
    Object.assign(this, {
      config,
      ledger,
      emit,
      fetchImpl,
      tokenManager
    });
    this.deliveryMonitor = null;

    this.status = {
      enabled: Boolean(config.zbsEnabled),
      sent: 0,
      failed: 0,
      dryRuns: 0,
      skippedDuplicate: 0,
      lastResult: null,
      lastSentAt: null
    };
  }

  setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    if (this.status.enabled === enabled) return this.status.enabled;
    this.status.enabled = enabled;
    this.emit('system', enabled ? 'ZBS sending enabled: LIVE' : 'ZBS sending disabled: DRY RUN');
    return this.status.enabled;
  }

  setDeliveryMonitor(monitor) { this.deliveryMonitor = monitor; }

  async sendMissed(call) {
    const result = await this.#sendMissed(call);
    try { this.deliveryMonitor?.recordDelivery(result); }
    catch { this.emit('error', 'ZBS delivery telemetry update failed; send result is unchanged.'); }
    return result;
  }

  #dryRun(call, key) {
    this.status.dryRuns++;
    this.status.lastResult = 'DRY RUN: ZBS runtime switch is OFF';
    this.emit('dry-run', `Cuộc gọi nhỡ ${call.uniqueid}; chỉ mô phỏng gửi ZBS tới ***${call.phone.slice(-4)}.`);
    return { status: 'dry-run', key };
  }

  // Gửi ZBS thông qua SMS Service.
  // Call Monitoring không trực tiếp quản lý OAuth Token Zalo
  // khi sử dụng chế độ này.
  async #sendViaSmsService(call, key, context) {
    if (!this.status.enabled) return this.#dryRun(call, key);
    if (!this.ledger.reserve(key, {
      callId: call.uniqueid,
      phoneLast4: call.phone.slice(-4)
    })) {
      this.status.skippedDuplicate++;

      this.emit(
        'warning',
        `Bỏ qua cuộc gọi ${call.uniqueid}: đã từng thử gửi.`
      );

      return { status: 'duplicate', key };
    }

    try {
      // Recheck immediately before the external send. Once fetch has begun,
      // its response is always processed and recorded even if the switch flips OFF.
      if (!this.status.enabled) {
        this.ledger.mark(key, 'cancelled', { reason: 'zbs-disabled-before-send' });
        return { status: 'disabled', key };
      }
      const response = await this.fetchImpl(
        this.config.smsServiceUrl,
        {
          method: 'POST',
          redirect: 'error',

          headers: {
            'content-type': 'application/json',
            client: this.config.smsServiceClientKey
          },

          body: JSON.stringify({
            phone: normalizeVietnamPhone(call.phone),
            template: this.config.zbsTemplateId,
            provider: 'zalo',
            zaloOA: this.config.smsServiceZaloOa,
            context,

            // Không tự động gửi SMS thay thế.
            fallbackTemplate: ''
          }),

          signal: AbortSignal.timeout(this.config.zbsTimeoutMs)
        }
      );

      let body;

      try {
        body = await response.json();
      } catch {
        body = null;
      }

      const data = body?.data;

      if (
        response.ok &&
        data?.status === 'sent' &&
        Number(data?.provider?.result?.error) === 0
      ) {
        this.ledger.mark(key, 'sent', {
          messageId: data?.provider?.result?.data?.msg_id || null,
          smsHistoryId: data?._id || null
        });

        this.status.sent++;
        this.status.lastSentAt = new Date().toISOString();
        this.status.lastResult =
          `SMS Service accepted ZBS call ${call.uniqueid}`;

        this.emit(
          'sent',
          `SMS Service gửi ZBS thành công cho call ${call.uniqueid}.`
        );

        return { status: 'sent', key };
      }

      // HTTP 404 có thể che giấu lỗi nội bộ từ Zalo.
      // Không tự động retry để tránh gửi trùng và phát sinh chi phí.
      this.ledger.mark(key, 'uncertain', {
        httpStatus: response.status,
        smsStatus:
          typeof data?.status === 'string'
            ? data.status
            : null
      });

      this.status.failed++;

      this.status.lastResult =
        `SMS Service chưa xác nhận gửi: HTTP ${response.status}; KHÔNG tự retry.`;

      this.emit(
        'error',
        `${this.status.lastResult} call=${call.uniqueid}`
      );

      return {
        status: 'uncertain', key, error: response.status,
        systemError: response.status === 401 || response.status === 403 || response.status >= 500,
        errorScope: 'SMS_SERVICE',
        reason: `SMS Service chưa xác nhận gửi (HTTP ${response.status}).`,
      };

    } catch (error) {
      this.ledger.mark(key, 'uncertain', {
        reason: error?.name || 'network-error'
      });

      this.status.failed++;

      this.status.lastResult =
        `Không xác định kết quả SMS Service (${error?.name || 'network error'}); KHÔNG tự retry.`;

      this.emit(
        'error',
        `${this.status.lastResult} call=${call.uniqueid}`
      );

      return {
        status: 'uncertain', key, error: error?.name || 'NETWORK_ERROR', systemError: true,
        errorScope: 'SMS_SERVICE',
        reason: `Không nhận được kết quả từ SMS Service (${error?.name || 'network error'}).`,
      };
    }
  }

  async #sendMissed(call) {
    const key = trackingIdFor(
      call.zbsKey || call.uniqueid,
      call.phone
    );

    // Runtime state is the sole gate for actual sending.
    if (!this.status.enabled) return this.#dryRun(call, key);

    // Kiểm tra cấu hình.
    if (
      (
        this.config.zbsTokenMode !== 'sms_service' &&
        !this.config.zbsAccessToken &&
        !this.tokenManager
      ) ||
      !this.config.zbsTemplateId
    ) {
      this.status.failed++;

      this.status.lastResult =
        'Thiếu Access Token hoặc ZBS_TEMPLATE_ID';

      this.emit('error', this.status.lastResult);

      return { status: 'config-error', key, systemError: true, errorScope: 'CONFIGURATION', reason: 'Cấu hình ZBS chưa hợp lệ.' };
    }

    // Tạo dữ liệu theo template.
    let data;

    try {
      data = templateDataFromConfig(this.config, call);
    } catch (error) {
      this.status.failed++;
      this.status.lastResult = error.message;

      this.emit('error', error.message);

      return { status: 'config-error', key, systemError: true, errorScope: 'CONFIGURATION', reason: 'Không thể tạo dữ liệu template ZBS từ cấu hình.' };
    }

    // Gửi thông qua SMS Service.
    if (this.config.zbsTokenMode === 'sms_service') {
      return this.#sendViaSmsService(call, key, data);
    }

    // Lấy token mới nhất trước khi tạo bản ghi gửi.
    // Trong chế độ shipbot_db, token được lấy cho mỗi lần gửi.
    let authToken;

    try {
      authToken = this.tokenManager
        ? await this.tokenManager.getAccessToken()
        : this.config.zbsAccessToken;

      if (!authToken) {
        throw new Error('Không có Access Token hiện hành');
      }

    } catch (e) {
      this.status.failed++;

      this.status.lastResult =
        `Không lấy được ZBS token: ${e.message}`;

      this.emit('error', this.status.lastResult);

      return { status: 'token-error', key, systemError: true, errorScope: 'ZALO_AUTH', reason: 'Không lấy được token ZBS.' };
    }

    // A token lookup may have awaited; never reserve a send after the runtime
    // switch was turned OFF while that request was in flight.
    if (!this.status.enabled) return this.#dryRun(call, key);

    // Kiểm tra chống gửi trùng.
    if (!this.ledger.reserve(key, {
      callId: call.uniqueid,
      phoneLast4: call.phone.slice(-4)
    })) {
      this.status.skippedDuplicate++;

      this.emit(
        'warning',
        `Bỏ qua cuộc gọi ${call.uniqueid}: đã từng thử gửi.`
      );

      return { status: 'duplicate', key };
    }

    // Payload gửi trực tiếp đến Zalo.
    const payload = {
      phone: toZbsPhone(call.phone),
      template_id: this.config.zbsTemplateId,
      template_data: data,
      tracking_id: key
    };

    try {
      let authRetryDone = false;

      for (
        let attempt = 0;
        attempt <= this.config.zbsRateLimitRetries;
        attempt++
      ) {
        if (!this.status.enabled) {
          this.ledger.mark(key, 'cancelled', { reason: 'zbs-disabled-before-retry' });
          this.status.lastResult = 'ZBS đã tắt; không tiếp tục gửi hoặc retry.';
          return { status: 'disabled', key };
        }
        const response = await this.fetchImpl(
          this.config.zbsUrl,
          {
            method: 'POST',
            redirect: 'error',

            headers: {
              'content-type': 'application/json',
              access_token: authToken
            },

            body: JSON.stringify(payload),

            signal: AbortSignal.timeout(
              this.config.zbsTimeoutMs
            )
          }
        );

        // Chỉ retry khi bị từ chối rõ ràng do rate limit.
        // Không tự retry lỗi HTTP 5xx hoặc timeout.
        if (
          response.status === 429 &&
          attempt < this.config.zbsRateLimitRetries
        ) {
          this.emit(
            'warning',
            `ZBS HTTP 429: thử lại sau (${attempt + 1}/${this.config.zbsRateLimitRetries}).`
          );

          await new Promise(resolve =>
            setTimeout(
              resolve,
              Math.min(5000, 1000 * 2 ** attempt)
            )
          );

          if (!this.status.enabled) {
            this.ledger.mark(key, 'rejected', { apiError: 429, reason: 'zbs-disabled-during-retry-wait' });
            this.status.failed++;
            this.status.lastResult = 'ZBS đã tắt trong lúc chờ; không retry.';
            return { status: 'rejected', key, error: 429, systemError: true, errorScope: 'ZBS_DELIVERY', reason: 'Zalo từ chối do giới hạn gửi (HTTP 429).' };
          }
          continue;
        }

        let result;

        try {
          result = await response.json();
        } catch {
          if (response.status === 429) {
            this.ledger.mark(key, 'rejected', {
              apiError: 429
            });

            this.status.failed++;

            this.status.lastResult =
              `ZBS HTTP 429, đã vượt số lần thử; callId=${call.uniqueid}`;

            this.emit('error', this.status.lastResult);

            return {
              status: 'rejected',
              key,
              error: 429,
              systemError: true,
              errorScope: 'ZBS_DELIVERY',
              reason: 'Zalo từ chối do giới hạn gửi (HTTP 429).',
            };
          }

          throw new Error(
            `Không đọc được JSON phản hồi ZBS (HTTP ${response.status})`
          );
        }

        // Chỉ thử lại khi có lỗi xác thực token rõ ràng.
        const errorCode = Number(result?.error);

        const tokenError =
          [401, 403].includes(response.status) ||
          [-216, -204, -205].includes(errorCode) ||
          /(?:access.?token|token).*(?:expired|invalid|hết hạn|không hợp lệ)/i
            .test(String(result?.message || ''));

        if (
          this.tokenManager &&
          tokenError &&
          !authRetryDone
        ) {
          authRetryDone = true;

          const replacement =
            await this.tokenManager.onAuthRejected(authToken);

          if (replacement && replacement !== authToken) {
            if (!this.status.enabled) {
              this.ledger.mark(key, 'rejected', { reason: 'zbs-disabled-during-token-refresh' });
              this.status.lastResult = 'ZBS đã tắt trong lúc kiểm tra token; không retry.';
              return { status: 'disabled', key };
            }
            authToken = replacement;

            // Không tính vào số lần retry HTTP 429.
            attempt -= 1;

            this.emit(
              'system',
              `ZBS: token được cập nhật sau lỗi xác thực, thử lại call ${call.uniqueid}.`
            );

            continue;
          }
        }

        // Zalo từ chối gửi.
        if (
          !response.ok ||
          !Object.hasOwn(result, 'error') ||
          Number(result.error) !== 0
        ) {
          const code = result?.error ?? response.status;

          this.ledger.mark(key, 'rejected', {
            apiError: code
          });

          this.status.failed++;

          this.status.lastResult =
            `ZBS từ chối: HTTP ${response.status}, error=${code}`;

          this.emit(
            'error',
            `${this.status.lastResult}, callId=${call.uniqueid}`
          );

          return {
            status: 'rejected',
            key,
            error: code,
            systemError: tokenError || response.status === 429 || response.status === 401 || response.status === 403 || response.status >= 500,
            errorScope: tokenError ? 'ZALO_AUTH' : 'ZBS_DELIVERY',
            reason: tokenError
              ? 'Zalo từ chối xác thực token.'
              : `Zalo từ chối yêu cầu gửi (HTTP ${response.status}, mã ${String(code).slice(0, 40)}).`,
          };
        }

        // Gửi thành công.
        this.ledger.mark(key, 'sent', {
          messageId:
            result?.data?.msg_id ||
            result?.data?.message_id ||
            result?.msg_id ||
            null
        });

        this.status.sent++;
        this.status.lastSentAt = new Date().toISOString();

        this.status.lastResult =
          `ZBS accepted for call ${call.uniqueid}`;

        this.emit(
          'sent',
          `Đã gửi ZBS cho cuộc gọi ${call.uniqueid} (***${call.phone.slice(-4)}).`
        );

        return { status: 'sent', key };
      }

    } catch (error) {
      // Không tự retry khi chưa xác định được kết quả gửi.
      this.ledger.mark(key, 'uncertain', {
        reason: error.name || 'network-error'
      });

      this.status.failed++;

      this.status.lastResult =
        `Kết quả ZBS chưa xác định cho call ${call.uniqueid} (${error.name || 'network error'}); KHÔNG tự gửi lại.`;

      this.emit('error', this.status.lastResult);

      return {
        status: 'uncertain', key, error: error?.name || 'NETWORK_ERROR',
        systemError: true, errorScope: 'ZBS_DELIVERY',
        reason: `Không xác định được kết quả gửi ZBS (${error?.name || 'network error'}).`,
      };
    }
  }
}
