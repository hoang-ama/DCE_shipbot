import { normalizeVietnamPhone } from '../utils/phone.js';

function whenMs(call) {
  // calldate là thời điểm cuộc gọi; createdAt có thể là lúc dữ liệu được nhập vào DB.
  for (const value of [call?.calldate, call?.createdAt]) {
    const n = Date.parse(value || '');
    if (Number.isFinite(n)) return n;
  }
  return -Infinity;
}
function getPhone(record) {
  // src thường có tiền tố PBX 00, cnum có thể chứa số gọi nếu src là extension.
  for (const key of ['src', 'cnum']) {
    try { return normalizeVietnamPhone(String(record?.[key] ?? '')); }
    catch { /* thử trường kế tiếp */ }
  }
  return null;
}

/** Top N số ĐÃ TỒN TẠI trong dữ liệu truy vấn, phân biệt với 'cuộc gọi mới'. */
export function pickLatestPhones(calls, count = 10) {
  const sorted = [...calls].sort((a, b) => whenMs(b) - whenMs(a));
  const seen = new Set();
  const results = [];
  for (const call of sorted) {
    const phone = getPhone(call);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    results.push({
      phone,
      callId: call?.uniqueid == null ? null : String(call.uniqueid),
      calldate: call?.calldate || call?.createdAt || null,
    });
    if (results.length >= count) break;
  }
  return results;
}

export class CallSnapshot {
  constructor({ config, client, emit = () => {} }) {
    this.config = config;
    this.client = client;
    this.emit = emit;
    this.promise = null;
    this.status = {
      mode: 'READ_ONCE', enabled: true, liveEnabled: false,
      started: false, finished: false, success: false,
      requests: 0, totalRecords: null, fetchedRecords: 0,
      validDistinctPhones: 0, latestPhones: [], dateFrom: null, dateTo: null,
      lastPollAt: null, lastError: null,
      lastAction: 'Chưa đọc dữ liệu DC Hub. Sẽ truy vấn đúng một lần khi khởi động.',
    };
  }
  start() {
    if (this.promise) return this.promise;
    this.status.started = true;
    this.status.requests = 1;
    this.emit('system', 'Đang gửi 1 truy vấn đọc dữ liệu cuộc gọi DC Hub; không gửi ZBS.');
    this.promise = (async () => {
      try {
        const { calls, total, window, requestLimit } = await this.client.listRecentCalls();
        this.status.totalRecords = total;
        this.status.fetchedRecords = calls.length;
        this.status.dateFrom = window?.start || null;
        this.status.dateTo = window?.end || null;
        this.status.lastPollAt = new Date().toISOString();
        this.status.latestPhones = pickLatestPhones(calls, this.config.recentPhoneCount ?? 10);
        this.status.validDistinctPhones = pickLatestPhones(calls, calls.length || 1).length;
        this.status.success = true;
        const n = this.status.latestPhones.length;
        const range = window ? ` (${window.start} → ${window.end})` : '';
        if (calls.length === 0) {
          this.status.lastAction = `DC Hub trả về 0 bản ghi${range}. Kiểm tra bộ lọc ngày, phiên Portal hoặc các bộ lọc group/op_serve.`;
          this.emit('warning', this.status.lastAction);
        } else if (n === 0) {
          this.status.lastAction = `DC Hub trả ${calls.length} bản ghi${range} nhưng không có số hợp lệ trong src/cnum.`;
          this.emit('warning', this.status.lastAction);
        } else {
          const limitNote = total > calls.length ? ` (chỉ quét tối đa ${requestLimit || this.config.dchubLimit} dòng đầu)` : '';
          this.status.lastAction = `ĐÃ XONG: ${n}/${this.config.recentPhoneCount} số khác nhau từ ${calls.length} cuộc gọi${range}${limitNote}. Không truy vấn thêm khi trang web được làm mới.`;
          this.emit('snapshot', this.status.lastAction);
        }
      } catch (e) {
        this.status.lastError = e.message;
        this.status.lastAction = `Không lấy được dữ liệu: ${e.message}`;
        this.emit('error', this.status.lastAction);
      } finally {
        this.status.finished = true;
      }
      return this.status;
    })();
    return this.promise;
  }
  stop() {} // Không có timer; chỉ giữ để tương thích mã gọi cũ.
}
