const DEFAULT_API = 'https://portal.dichung.vn/api/booking/ui/call?_command=table';
const ONE_DAY = 24 * 60 * 60 * 1000;

// Portal sử dụng giờ Việt Nam UTC+7 (không có DST) và yêu cầu CẢ HAI
// calldate_range + calldateStartTime / calldateEndTime, như payload đọc được từ Network.
export function todayInVietnam(now = new Date()) {
  return new Date(now.getTime() + 7 * 3600000).toISOString().slice(0, 10);
}
function assertYmd(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Ngày '${value}' phải có dạng YYYY-MM-DD`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Ngày không hợp lệ: ${value}`);
  }
  return parsed;
}
function displayDate(ymd) {
  const [year, month, day] = ymd.split('-');
  return `${day}/${month}/${year}`;
}
export function makeDateWindow({ now = new Date(), lookbackDays = 30, dateFrom = '', dateTo = '' } = {}) {
  const end = dateTo || todayInVietnam(now);
  const endAt = assertYmd(end);
  const start = dateFrom || new Date(endAt.getTime() - lookbackDays * ONE_DAY).toISOString().slice(0, 10);
  const startAt = assertYmd(start);
  if (startAt > endAt) throw new Error('DCHUB_DATE_FROM phải trước hoặc bằng DCHUB_DATE_TO');
  return { start, end };
}
export function buildCallTablePayload({ offset = 0, limit = 100, start, end } = {}) {
  if (!start || !end) throw new Error('Cần ngày bắt đầu và kết thúc để DC Hub trả dữ liệu.');
  assertYmd(start); assertYmd(end);
  return {
    offset, limit, search: '', draw: 1,
    calldate_range: `00:00 ${displayDate(start)} - 23:59 ${displayDate(end)}`,
    disposition: '', group: '1', op_serve: '1', created_lead: '', direct: '',
    fitler_spam: '', filter_op: '',
    calldateStartTime: `${start}T00:00:00+07:00`,
    calldateEndTime: `${end}T23:59:59+07:00`,
  };
}

export class DCHubClient {
  constructor({ apiUrl = DEFAULT_API, cookie, limit = 100, lookbackDays = 30,
    dateFrom = '', dateTo = '', now = () => new Date(), fetchImpl = fetch } = {}) {
    Object.assign(this, { apiUrl, cookie, limit, lookbackDays, dateFrom, dateTo, now, fetchImpl });
  }
  async listRecentCalls() {
    if (!this.cookie) throw new Error('Thiếu DCHUB_COOKIE trong .env. Hãy lấy Cookie từ phiên Portal bạn được phép sử dụng.');
    const window = makeDateWindow({ now: this.now(), lookbackDays: this.lookbackDays,
      dateFrom: this.dateFrom, dateTo: this.dateTo });
    const payload = buildCallTablePayload({ offset: 0, limit: this.limit, ...window });
    let response;
    try {
      response = await this.fetchImpl(this.apiUrl, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', accept: 'application/json', cookie: this.cookie },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new Error(`Không kết nối được DC Hub: ${e.message}`);
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`DC Hub chuyển hướng HTTP ${response.status}. Có thể Cookie đã hết hạn.`);
    }
    if (!response.ok) throw new Error(`DC Hub trả HTTP ${response.status}; kiểm tra Cookie và quyền truy cập.`);
    let json;
    try { json = await response.json(); }
    catch { throw new Error('DC Hub không trả JSON (có thể trả trang đăng nhập HTML do Cookie hết hạn).'); }
    if (!Array.isArray(json?.data)) {
      throw new Error('DC Hub không trả data[] như API bảng cuộc gọi; kiểm tra endpoint, Cookie và bộ lọc.');
    }
    return {
      calls: json.data,
      total: Number(json.meta?.total ?? json.meta?.recordsTotal ?? json.data.length),
      window,
      requestLimit: this.limit,
    };
  }
}
