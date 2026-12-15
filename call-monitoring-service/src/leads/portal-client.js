/** The payload and Cookie auth follow the previously tested Express Lead smoke test.
 * No automatic login: use the long-lived lead_bot JWT provided by the operator.
 */
export class PortalRejectedError extends Error {
  constructor(message) { super(message); this.name = 'PortalRejectedError'; }
}
export class PortalUncertainError extends Error {
  constructor(message) { super(message); this.name = 'PortalUncertainError'; }
}

export function buildLeadPayload(phone, source = 'Hotline 0901778008') {
  return {
    source, senderPhone: phone, senderName: '', info: '', types: [''], customerType: '', leadType: '',
    note: 'Lead tự động từ hotline Asterisk', packages: [], payer: 'Người gửi trả',
    paymentMethod: 'cash', paymentMode: 'prepaid', paymentReceiver: 'company',
    price: 0, pricePerKg: 0, receiverName: '', receiverPhone: '', route: { type: '' },
    sendType: '', serviceFee: 0, services: [], shipFee: 0, timeArises: '',
  };
}

export class PortalClient {
  constructor({ config, fetchImpl = fetch }) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    const url = new URL(config.portalBaseUrl);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
      throw new Error('PORTAL_BASE_URL phải là HTTPS origin hoặc localhost để test');
    }
    this.url = `${url.origin}/api/booking/ui/lead/express`;
  }

  async request(command, payload) {
    const token = this.config.portalCookieToken;
    if (!token || /[\s;<>\r\n]/.test(token) || token.startsWith('token=')) {
      throw new PortalRejectedError('Thiếu PORTAL_COOKIE_TOKEN hợp lệ (chỉ giá trị JWT)');
    }
    let response;
    try {
      response = await this.fetchImpl(`${this.url}?_command=${command}`, {
        method: 'POST', redirect: 'manual',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: `token=${token}` },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(this.config.portalTimeoutMs),
      });
    } catch (error) {
      throw new PortalUncertainError(`Portal không phản hồi (${error.name || 'network-error'}); không tự retry create`);
    }
    if ([400, 401, 403, 404, 422].includes(response.status))
      throw new PortalRejectedError(`Portal HTTP ${response.status}; kiểm tra quyền bot hoặc payload`);
    if (response.status >= 300 && response.status < 400)
      throw new PortalRejectedError(`Portal redirect HTTP ${response.status}; kiểm tra JWT`);
    if (!response.ok) throw new PortalUncertainError(`Portal HTTP ${response.status}; có thể đã lưu Lead`);
    let result;
    try { result = await response.json(); }
    catch { throw new PortalUncertainError('Portal trả response không phải JSON; chưa rõ đã tạo Lead'); }
    if (result?.success === false || result?.error || result?.status === 'error')
      throw new PortalRejectedError('Portal trả lỗi ứng dụng');
    return result;
  }

  async create(phone) {
    const result = await this.request('create', buildLeadPayload(phone, this.config.portalLeadSource));
    const lead = result?.data;
    if (!lead?._id || !lead?.code || lead.status !== 'lead')
      throw new PortalUncertainError('Response create thiếu data._id/data.code/status=lead; kiểm tra Portal thủ công');
    return { id: String(lead._id), code: String(lead.code) };
  }

  async checkAuth() {
    const data = await this.request('table', {
      offset: 0, limit: 1, search: '', draw: 1, create_daterange: 'Tất cả',
      createStartTime: '', createEndTime: '', user: '', handler: '',
      filter_customer_type: '', filter_lead_type: '', filter_route_type: '', filter_type: '', state: [],
    });
    if (!Array.isArray(data?.data)) throw new Error('Portal _command=table trả sai cấu trúc');
    return { ok: true, total: data?.meta?.total ?? null };
  }
}
