import React, { useState, useEffect } from 'react';
import {
  X,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Key,
  ShieldAlert,
  Terminal,
  ExternalLink,
  HelpCircle,
  Copy,
  Check,
  Database,
  Zap,
  Phone,
  Truck,
  Plus,
  Trash2,
} from 'lucide-react';
import { RoutingConfig } from '../../shared/types';

interface ZaloStatusData {
  connected: boolean;
  tokenValid: boolean;
  zaloError: number | null;
  zaloMessage: string;
  database?: {
    connected: boolean;
    type: string;
  };
  oauth?: {
    loginUrl: string;
    callbackUrl: string;
  };
  config: {
    appId: string;
    hasAppSecret: boolean;
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    liveEnabled: boolean;
    accessTokenMasked: string | null;
    refreshTokenMasked: string | null;
  };
  ops?: {
    phone: string;
    isLinked: boolean;
    userId: string | null;
  };
  routing?: RoutingConfig;
  stats: {
    activeSessions: number;
    serverTime: string;
    uptimeSeconds: number;
    tokenAgeHours?: number;
  };
  logs: Array<{
    timestamp: string;
    type: 'incoming_webhook' | 'outgoing_reply' | 'token_refresh' | 'token_update' | 'error';
    summary: string;
    details?: any;
  }>;
}

interface ZaloStatusModalProps {
  isOpen: boolean;
  onClose: () => void;
  onStatusUpdate?: (connected: boolean) => void;
  onRoutingUpdate?: (routing: RoutingConfig) => void;
}

export const ZaloStatusModal: React.FC<ZaloStatusModalProps> = ({
  isOpen,
  onClose,
  onStatusUpdate,
  onRoutingUpdate,
}) => {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ZaloStatusData | null>(null);
  const [accessTokenInput, setAccessTokenInput] = useState('');
  const [refreshTokenInput, setRefreshTokenInput] = useState('');
  const [opsPhoneInput, setOpsPhoneInput] = useState('0934691766');
  const [supplierNameInput, setSupplierNameInput] = useState('Dichung Express');
  const [supplierPhoneInput, setSupplierPhoneInput] = useState('0906106066');
  const [isSavingRouting, setIsSavingRouting] = useState(false);
  const [showAddRoutingRole, setShowAddRoutingRole] = useState(false);
  const [routingRoleInput, setRoutingRoleInput] = useState<'ops' | 'supplier'>('ops');
  const [routingPhoneInput, setRoutingPhoneInput] = useState('');
  const [routingNameInput, setRoutingNameInput] = useState('');
  const [bankIdInput, setBankIdInput] = useState('MB');
  const [accountNoInput, setAccountNoInput] = useState('0934691766');
  const [accountNameInput, setAccountNameInput] = useState('DI CHUNG EXPRESS');
  const [isSavingPayment, setIsSavingPayment] = useState(false);
  const [znsTemplateIdInput, setZnsTemplateIdInput] = useState('');
  const [asteriskWebhookUrl, setAsteriskWebhookUrl] = useState('https://ai.dichung.vn/api/asterisk/incoming-call');
  const [asteriskCalls, setAsteriskCalls] = useState<Array<{ id: string; normalizedPhone: string; channelUsed: string; status: string; createdAt: string }>>([]);
  const [isSavingAsterisk, setIsSavingAsterisk] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isTogglingLive, setIsTogglingLive] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'routing' | 'update' | 'database' | 'logs' | 'guide'>('overview');
  const [copied, setCopied] = useState(false);
  const [copiedCallback, setCopiedCallback] = useState(false);

  const fetchStatus = async () => {
    setLoading(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/zalo/status');
      const json: ZaloStatusData = await res.json();
      setData(json);
      if (json.routing) {
        setOpsPhoneInput(json.routing.opsPhone ?? '0934691766');
        setSupplierNameInput(json.routing.supplierName || 'Dichung Express');
        setSupplierPhoneInput(json.routing.supplierPhone ?? '0906106066');
        if (onRoutingUpdate) onRoutingUpdate(json.routing);
      } else if (json.ops?.phone) {
        setOpsPhoneInput(json.ops.phone);
      }
      if (onStatusUpdate) {
        onStatusUpdate(json.connected);
      }

      // Fetch VietQR Bank configuration
      fetch('/api/config/payment')
        .then((r) => r.json())
        .then((pay) => {
          if (pay?.bankId) setBankIdInput(pay.bankId);
          if (pay?.accountNo) setAccountNoInput(pay.accountNo);
          if (pay?.accountName) setAccountNameInput(pay.accountName);
        })
        .catch(() => {});

      // Fetch Asterisk VoIP & ZNS configuration + recent calls
      fetch('/api/config/asterisk')
        .then((r) => r.json())
        .then((ast) => {
          if (ast?.webhookUrl) setAsteriskWebhookUrl(ast.webhookUrl);
          if (typeof ast?.zaloZnsTemplateId === 'string') setZnsTemplateIdInput(ast.zaloZnsTemplateId);
        })
        .catch(() => {});

      fetch('/api/asterisk/calls')
        .then((r) => r.json())
        .then((resCalls) => {
          if (Array.isArray(resCalls?.calls)) setAsteriskCalls(resCalls.calls.slice(0, 5));
        })
        .catch(() => {});
    } catch (err: any) {
      console.error('Failed to fetch Zalo status:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveRouting = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/routing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opsPhone: opsPhoneInput.trim(),
          supplierName: supplierNameInput.trim(),
          supplierPhone: supplierPhoneInput.trim(),
        }),
      });
      const json = await res.json();
      if (json.success) {
        setActionMessage({ text: json.message || 'Đã lưu cấu hình Ops & Nhà cung cấp mặc định!', isError: false });
        if (onRoutingUpdate) onRoutingUpdate(json);
        await fetchStatus();
      } else {
        setActionMessage({ text: json.error || 'Không thể lưu cấu hình', isError: true });
      }
    } catch (err: any) {
      setActionMessage({ text: `Lỗi kết nối: ${err?.message}`, isError: true });
    } finally {
      setIsSavingRouting(false);
    }
  };

  const handleAddRoutingRole = async (e: React.FormEvent) => {
    e.preventDefault();
    const phone = routingPhoneInput.replace(/[\s.-]/g, '');
    if (!/^(?:0\d{9}|\+?84\d{9,10})$/.test(phone)) {
      setActionMessage({ text: 'Số điện thoại chưa đúng định dạng Việt Nam.', isError: true });
      return;
    }
    const existingPhone = routingRoleInput === 'ops' ? data?.routing?.opsPhone : data?.routing?.supplierPhone;
    if (existingPhone && !window.confirm(`Vai trò này đang dùng số ${existingPhone}. Thay bằng ${phone} và yêu cầu liên kết Zalo lại?`)) return;

    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/routing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(routingRoleInput === 'ops'
          ? { opsPhone: phone }
          : { supplierPhone: phone, supplierName: routingNameInput.trim() || 'Nhà cung cấp' }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.error || 'Không thể thêm đầu mối.');
      setShowAddRoutingRole(false);
      setRoutingPhoneInput('');
      setRoutingNameInput('');
      await fetchStatus();
      setActionMessage({ text: `Đã lưu số ${phone} cho vai trò ${routingRoleInput === 'ops' ? 'Ops' : 'Supplier'}. Số này cần nhắn #ops hoặc #supplier trên OA để liên kết Zalo.`, isError: false });
    } catch (err: any) {
      setActionMessage({ text: err?.message || 'Không thể thêm đầu mối.', isError: true });
    } finally {
      setIsSavingRouting(false);
    }
  };

  const handleRemoveRoutingRole = async (role: 'ops' | 'supplier') => {
    const roleLabel = role === 'ops' ? 'DCE Ops' : 'Supplier';
    if (!window.confirm(`Gỡ vai trò ${roleLabel}? Số điện thoại và liên kết Zalo của vai trò này sẽ bị xóa khỏi cấu hình nhận đơn.`)) return;
    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/routing/remove-role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.error || 'Không thể gỡ vai trò.');
      await fetchStatus();
      setActionMessage({ text: result.message || `Đã gỡ vai trò ${roleLabel}.`, isError: false });
    } catch (err: any) {
      setActionMessage({ text: err?.message || 'Không thể gỡ vai trò.', isError: true });
    } finally {
      setIsSavingRouting(false);
    }
  };

  const handleSavePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingPayment(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bankId: bankIdInput.trim(),
          accountNo: accountNoInput.trim(),
          accountName: accountNameInput.trim(),
        }),
      });
      const json = await res.json();
      if (json.success) {
        setActionMessage({ text: json.message || 'Đã lưu cấu hình tài khoản ngân hàng VietQR!', isError: false });
      } else {
        setActionMessage({ text: json.error || 'Không thể lưu cấu hình thanh toán', isError: true });
      }
    } catch (err: any) {
      setActionMessage({ text: `Lỗi kết nối: ${err?.message}`, isError: true });
    } finally {
      setIsSavingPayment(false);
    }
  };

  const handleSaveAsterisk = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingAsterisk(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/asterisk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          zaloZnsTemplateId: znsTemplateIdInput.trim(),
        }),
      });
      const json = await res.json();
      if (json.success) {
        setActionMessage({ text: json.message || 'Đã lưu cấu hình Asterisk & Zalo ZNS!', isError: false });
      } else {
        setActionMessage({ text: json.error || 'Không thể lưu cấu hình Asterisk', isError: true });
      }
    } catch (err: any) {
      setActionMessage({ text: `Lỗi kết nối: ${err?.message}`, isError: true });
    } finally {
      setIsSavingAsterisk(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchStatus();
    }
  }, [isOpen]);

  const handleToggleLive = async () => {
    if (!data) return;
    const enabled = !data.config.liveEnabled;
    setIsTogglingLive(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/zalo/live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) {
        throw new Error(result.error || 'Không đổi được chế độ gửi Zalo.');
      }
      await fetchStatus();
      setActionMessage({
        text: enabled ? 'Đã bật gửi tin thật qua Zalo OA.' : 'Đã tắt gửi tin thật qua Zalo OA.',
        isError: false,
      });
    } catch (err: any) {
      setActionMessage({ text: `Không đổi được chế độ Zalo: ${err?.message || err}`, isError: true });
    } finally {
      setIsTogglingLive(false);
    }
  };

  const handleUpdateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accessTokenInput.trim() && !refreshTokenInput.trim()) {
      setActionMessage({ text: 'Vui lòng nhập Access Token hoặc Refresh Token!', isError: true });
      return;
    }

    setIsUpdating(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/zalo/update-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accessToken: accessTokenInput.trim() || undefined,
          refreshToken: refreshTokenInput.trim() || undefined,
        }),
      });
      const resJson = await res.json();
      if (resJson.success) {
        setActionMessage({
          text: resJson.message || 'Cập nhật token thành công!',
          isError: !resJson.tokenValid,
        });
        setAccessTokenInput('');
        setRefreshTokenInput('');
        fetchStatus();
      } else {
        setActionMessage({ text: resJson.error || 'Cập nhật thất bại', isError: true });
      }
    } catch (err: any) {
      setActionMessage({ text: `Lỗi kết nối: ${err.message}`, isError: true });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRefreshNow = async () => {
    setIsUpdating(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/zalo/refresh-now', {
        method: 'POST',
      });
      const resJson = await res.json();
      if (resJson.success) {
        setActionMessage({ text: 'Làm mới token thành công!', isError: false });
        fetchStatus();
      } else {
        setActionMessage({
          text: resJson.message || 'Không thể làm mới token bằng Refresh Token hiện tại.',
          isError: true,
        });
      }
    } catch (err: any) {
      setActionMessage({ text: `Lỗi: ${err.message}`, isError: true });
    } finally {
      setIsUpdating(false);
    }
  };

  const copyWebhookUrl = () => {
    const url = `${window.location.origin}/api/zalo/webhook`;
    navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const copyCallbackUrl = () => {
    const url = `${window.location.origin}/api/zalo/oauth/callback`;
    navigator.clipboard.writeText(url);
    setCopiedCallback(true);
    setTimeout(() => setCopiedCallback(false), 2000);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="relative w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden">
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
          <div className="flex items-center gap-2.5">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-white shadow-xs ${
                !data?.config.liveEnabled ? 'bg-slate-500 shadow-slate-500/20' : data?.connected ? 'bg-emerald-600 shadow-emerald-500/20' : 'bg-rose-500 shadow-rose-500/20'
              }`}
            >
              <Key className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-slate-800">Quản Lý & Kết Nối Zalo OA</h3>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${
                    !data?.config.liveEnabled
                      ? 'bg-slate-100 text-slate-700 border border-slate-300'
                      : data?.connected
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                        : 'bg-rose-100 text-rose-800 border border-rose-300'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      !data?.config.liveEnabled ? 'bg-slate-500' : data?.connected ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'
                    }`}
                  />
                  {!data?.config.liveEnabled ? 'Đã tắt gửi thật' : data?.connected ? 'Đang Hoạt Động' : 'Mất Kết Nối'}
                </span>
                <button
                  type="button"
                  onClick={handleToggleLive}
                  disabled={isTogglingLive || !data}
                  aria-pressed={Boolean(data?.config.liveEnabled)}
                  title={data?.config.liveEnabled ? 'Tắt gửi tin thật qua Zalo OA' : 'Bật gửi tin thật qua Zalo OA'}
                  className={`rounded-full border px-2.5 py-1 text-xs font-bold transition-colors disabled:cursor-wait disabled:opacity-60 ${
                    data?.config.liveEnabled
                      ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                  }`}
                >
                  {isTogglingLive ? 'Đang đổi…' : data?.config.liveEnabled ? 'Tắt gửi thật' : 'Bật gửi thật'}
                </button>
              </div>
              <p className="text-xs text-slate-500">Tự động gia hạn liên tục, lưu trữ vĩnh viễn & 1-Click ủy quyền</p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={fetchStatus}
              disabled={loading}
              className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-lg transition-colors"
              title="Làm mới trạng thái"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 rounded-lg transition-colors"
              title="Đóng"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tab Navigation */}
        <nav
          aria-label="Các mục quản lý Zalo OA"
          className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 border-b border-slate-200 bg-white p-2.5 text-xs font-semibold"
        >
          {([
            { id: 'overview', label: 'Tổng quan & Trạng thái' },
            { id: 'routing', label: 'Danh sách Ops & Supplier', icon: <Phone className="w-3.5 h-3.5 shrink-0" /> },
            { id: 'database', label: 'Lưu Vĩnh Viễn (DB)', icon: <Database className="w-3.5 h-3.5 shrink-0" /> },
            { id: 'update', label: 'Dán Token' },
            { id: 'logs', label: `Nhật ký sự kiện (${data?.logs?.length || 0})` },
            { id: 'guide', label: 'Giải pháp triệt để' },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              aria-current={activeTab === tab.id ? 'page' : undefined}
              className={`min-w-0 min-h-10 rounded-lg border px-2 py-2 text-center leading-tight transition-colors ${
                activeTab === tab.id
                  ? 'border-blue-200 bg-blue-50 text-blue-700 font-bold'
                  : 'border-transparent text-slate-600 hover:border-slate-200 hover:bg-slate-50 hover:text-slate-800'
              }`}
            >
              <span className="flex items-center justify-center gap-1.5 break-words">
                {'icon' in tab && tab.icon}
                <span>{tab.label}</span>
              </span>
            </button>
          ))}
        </nav>

        {/* Modal Body */}
        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {actionMessage && (
            <div
              className={`p-3 rounded-xl text-xs font-medium border flex items-start gap-2 ${
                actionMessage.isError
                  ? 'bg-rose-50 text-rose-800 border-rose-200'
                  : 'bg-emerald-50 text-emerald-800 border-emerald-200'
              }`}
            >
              {actionMessage.isError ? (
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 mt-0.5" />
              )}
              <span className="flex-1">{actionMessage.text}</span>
            </div>
          )}

          {/* TAB: OPS & SUPPLIER CONTACTS */}
          {activeTab === 'routing' && (
            <section className="space-y-4">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Danh sách đầu mối điều phối</h4>
                <p className="mt-1 text-xs text-slate-500">
                  Các số điện thoại đang được cấu hình để nhận thông tin đơn. Trạng thái liên kết dựa trên Zalo user ID đã lưu.
                </p>
              </div>

              <div className="overflow-hidden rounded-xl border border-slate-200">
                <div className="grid grid-cols-[minmax(100px,0.7fr)_minmax(120px,1.1fr)_minmax(125px,1fr)_minmax(90px,auto)] gap-3 bg-slate-50 px-4 py-3 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                  <span>Vai trò</span><span>Tên / số điện thoại</span><span>Liên kết Zalo</span><span>Thao tác</span>
                </div>
                <div className="grid grid-cols-[minmax(100px,0.7fr)_minmax(120px,1.1fr)_minmax(125px,1fr)_minmax(90px,auto)] items-center gap-3 border-t border-slate-200 px-4 py-4 text-xs">
                  <span className="inline-flex items-center gap-2 font-bold text-slate-800"><Zap className="h-4 w-4 text-amber-500" />DCE Ops</span>
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-slate-900">{data?.routing?.opsPhone || data?.ops?.phone || 'Chưa cấu hình'}</div>
                    <div className="mt-1 text-[10px] text-slate-500">Đầu mối tiếp nhận cấp 1</div>
                  </div>
                  <div className="min-w-0">
                    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[10px] font-semibold ${data?.routing?.isOpsLinked ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${data?.routing?.isOpsLinked ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                      {data?.routing?.isOpsLinked ? 'Đã liên kết' : 'Chưa liên kết'}
                    </span>
                    {data?.routing?.opsUserId && <div className="mt-1 truncate font-mono text-[10px] text-slate-500" title={data.routing.opsUserId}>Zalo ID: {data.routing.opsUserId}</div>}
                  </div>
                  <button type="button" disabled={isSavingRouting || !data?.routing?.opsPhone} onClick={() => handleRemoveRoutingRole('ops')} className="inline-flex items-center justify-center gap-1 rounded-lg border border-rose-200 px-2.5 py-2 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" />Gỡ vai trò</button>
                </div>
                <div className="grid grid-cols-[minmax(100px,0.7fr)_minmax(120px,1.1fr)_minmax(125px,1fr)_minmax(90px,auto)] items-center gap-3 border-t border-slate-200 px-4 py-4 text-xs">
                  <span className="inline-flex items-center gap-2 font-bold text-slate-800"><Truck className="h-4 w-4 text-blue-600" />Supplier</span>
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900">{data?.routing?.supplierName || 'Chưa cấu hình'}</div>
                    <div className="font-mono text-slate-700">{data?.routing?.supplierPhone || 'Chưa cấu hình'}</div>
                    <div className="mt-1 text-[10px] text-slate-500">Nhà cung cấp mặc định / cấp 2</div>
                  </div>
                  <div className="min-w-0">
                    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[10px] font-semibold ${data?.routing?.isSupplierLinked ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${data?.routing?.isSupplierLinked ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                      {data?.routing?.isSupplierLinked ? 'Đã liên kết' : 'Chưa liên kết'}
                    </span>
                    {data?.routing?.supplierUserId && <div className="mt-1 truncate font-mono text-[10px] text-slate-500" title={data.routing.supplierUserId}>Zalo ID: {data.routing.supplierUserId}</div>}
                  </div>
                  <button type="button" disabled={isSavingRouting || !data?.routing?.supplierPhone} onClick={() => handleRemoveRoutingRole('supplier')} className="inline-flex items-center justify-center gap-1 rounded-lg border border-rose-200 px-2.5 py-2 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" />Gỡ vai trò</button>
                </div>
              </div>

              <button type="button" onClick={() => setShowAddRoutingRole((visible) => !visible)} className="inline-flex items-center gap-2 rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50"><Plus className="h-4 w-4" />Thêm / thay số Ops hoặc Supplier</button>

              {showAddRoutingRole && (
                <form onSubmit={handleAddRoutingRole} className="grid gap-3 rounded-xl border border-blue-200 bg-blue-50/50 p-4 sm:grid-cols-[150px_1fr_1fr_auto] sm:items-end">
                  <label className="space-y-1 text-[11px] font-semibold text-slate-600">Vai trò
                    <select value={routingRoleInput} onChange={(e) => setRoutingRoleInput(e.target.value as 'ops' | 'supplier')} className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800">
                      <option value="ops">DCE Ops</option><option value="supplier">Supplier</option>
                    </select>
                  </label>
                  {routingRoleInput === 'supplier' && <label className="space-y-1 text-[11px] font-semibold text-slate-600">Tên Supplier
                    <input value={routingNameInput} onChange={(e) => setRoutingNameInput(e.target.value)} placeholder="Tên nhà cung cấp" className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800" />
                  </label>}
                  <label className="space-y-1 text-[11px] font-semibold text-slate-600">Số điện thoại
                    <input value={routingPhoneInput} onChange={(e) => setRoutingPhoneInput(e.target.value)} inputMode="tel" required placeholder="Ví dụ: 0901234567" className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800" />
                  </label>
                  <button type="submit" disabled={isSavingRouting} className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50">{isSavingRouting ? 'Đang lưu…' : 'Lưu số'}</button>
                </form>
              )}

              <div className="rounded-lg border border-blue-100 bg-blue-50/70 p-3 text-[11px] leading-relaxed text-blue-900">
                Mỗi vai trò hiện có một số nhận điều phối. Thay số sẽ hủy liên kết Zalo cũ; người dùng số mới cần nhắn <strong>#ops</strong> hoặc <strong>#supplier</strong> tới OA để liên kết. Gỡ vai trò sẽ xóa số và liên kết khỏi cấu hình nhận đơn.
              </div>
            </section>
          )}

          {/* TAB 1: OVERVIEW */}
          {activeTab === 'overview' && (
            <div className="space-y-4">
              {/* Banner Status */}
              <div
                className={`p-4 rounded-xl border flex items-start gap-3 ${
                  data?.connected
                    ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                    : 'bg-rose-50/70 border-rose-200 text-rose-900'
                }`}
              >
                {data?.connected ? (
                  <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 mt-0.5" />
                ) : (
                  <ShieldAlert className="w-5 h-5 shrink-0 text-rose-600 mt-0.5" />
                )}
                <div className="text-xs space-y-1">
                  <p className="font-bold text-sm">
                    {data?.connected
                      ? 'Zalo OA đang kết nối và sẵn sàng phản hồi khách'
                      : 'Cảnh báo: Bot không thể gửi tin nhắn phản hồi tới Zalo OA'}
                  </p>
                  <p className="text-slate-600">
                    Chi tiết: <strong className="font-mono">{data?.zaloMessage || 'Đang kiểm tra...'}</strong>
                  </p>
                  {data?.stats?.tokenAgeHours !== undefined && (
                    <p className="text-slate-500 text-[11px]">
                      Tuổi của Access Token: <strong>{data.stats.tokenAgeHours} giờ</strong> (Hệ thống tự động gia hạn trước khi chạm mốc 25h).
                    </p>
                  )}
                </div>
              </div>

              {/* 1-Click Fast Re-Auth Banner */}
              <div className="p-4 bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-200 rounded-xl space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 font-bold text-xs text-blue-900">
                      <Zap className="w-4 h-4 text-amber-500 fill-amber-500" />
                      Ủy Quyền 1-Click (Không cần vào API Explorer)
                    </div>
                    <p className="text-[11px] text-slate-600">
                      Bấm nút để đăng nhập Zalo và xác nhận cấp quyền cho OA Đi Chung Express.
                    </p>
                  </div>
                  <a
                    href="/api/zalo/oauth/login"
                    target="_blank"
                    rel="noreferrer"
                    className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-colors shadow-xs flex items-center gap-1 shrink-0"
                  >
                    Ủy Quyền 1-Click <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>

                {/* Important notice to prevent and fix -14003 */}
                <div className="p-2.5 bg-white/80 rounded-lg border border-blue-100 text-[11px] text-slate-700 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-blue-950 flex items-center gap-1">
                      <span>⚙️ Callback URL bắt buộc trên Zalo Developers:</span>
                    </span>
                    <button
                      onClick={copyCallbackUrl}
                      className="px-2 py-0.5 bg-blue-100 hover:bg-blue-200 text-blue-800 rounded font-semibold text-[10px] flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      {copiedCallback ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-600" />
                          <span className="text-emerald-700">Đã chép!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Chép URL</span>
                        </>
                      )}
                    </button>
                  </div>
                  <div className="p-1.5 bg-slate-100 rounded font-mono text-[10.5px] text-slate-800 break-all select-all">
                    {data?.oauth?.callbackUrl || `${window.location.origin}/api/zalo/oauth/callback`}
                  </div>
                  <p className="text-[10px] text-slate-500 leading-tight">
                    * Nếu gặp lỗi <strong className="text-rose-600 font-mono">-14003: Invalid redirect uri</strong>: Mở <a href="https://developers.zalo.me/" target="_blank" rel="noreferrer" className="text-blue-600 underline font-semibold">Zalo Developers</a> &rarr; Ứng dụng &rarr; <strong>Cài đặt</strong> &rarr; mục <strong>Đăng nhập bằng Zalo / Official Account</strong> &rarr; dán Callback URL ở trên vào và bấm <strong>Lưu</strong>.
                  </p>
                </div>
              </div>

              {/* Grid Thông số */}
              <div className="grid grid-cols-2 gap-3 text-xs">
                {/* Database Status Card */}
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                  <span className="text-slate-500 font-medium flex items-center gap-1">
                    <Database className="w-3 h-3" /> Cơ sở dữ liệu lưu vĩnh viễn
                  </span>
                  <div className="flex items-center gap-1 text-[11px] font-semibold">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        data?.database?.connected ? 'bg-emerald-500' : 'bg-amber-500'
                      }`}
                    />
                    <span className={data?.database?.connected ? 'text-emerald-700' : 'text-amber-800'}>
                      {data?.database?.connected ? 'PostgreSQL (Vĩnh viễn)' : 'Chưa gắn DB (Chỉ lưu RAM)'}
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500">
                    {data?.database?.connected
                      ? 'Token an toàn khi Render ngủ hoặc redeploy'
                      : 'Bấm tab "Lưu Vĩnh Viễn" để gắn DB miễn phí'}
                  </p>
                </div>

                {/* DCE Ops Hotline / Notification Status */}
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                  <span className="text-slate-500 font-medium flex items-center gap-1">
                    <Zap className="w-3 h-3" /> Điều phối DCE Ops
                  </span>
                  <div className="flex items-center gap-1 text-[11px] font-semibold">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        data?.ops?.isLinked ? 'bg-emerald-500' : 'bg-blue-500'
                      }`}
                    />
                    <span className={data?.ops?.isLinked ? 'text-emerald-700' : 'text-blue-800'}>
                      Hotline: {data?.ops?.phone || '0934691766'}
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500">
                    {data?.ops?.isLinked
                      ? '✅ Đã kết nối Zalo cá nhân - Tự động đẩy đơn mới'
                      : 'Nhắn "#ops" tới OA từ 0934691766 để kích hoạt tự động'}
                  </p>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                  <span className="text-slate-500 font-medium">Access Token hiện hành</span>
                  <div className="font-mono font-semibold text-slate-800 truncate">
                    {data?.config.accessTokenMasked || 'Chưa có'}
                  </div>
                  <div className="flex items-center gap-1 text-[11px]">
                    <span className={`w-1.5 h-1.5 rounded-full ${data?.tokenValid ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                    <span className={data?.tokenValid ? 'text-emerald-700' : 'text-rose-700 font-semibold'}>
                      {data?.tokenValid ? 'Hợp lệ' : 'Không hợp lệ / Hết hạn'}
                    </span>
                  </div>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                  <span className="text-slate-500 font-medium">Webhook Endpoint URL</span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] text-slate-700 truncate">
                      {window.location.origin}/api/zalo/webhook
                    </span>
                    <button
                      onClick={copyWebhookUrl}
                      className="text-slate-400 hover:text-blue-600 transition-colors"
                      title="Copy URL"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                  <span className="text-slate-500 font-medium">Phiên chat Zalo đang ghi nhớ</span>
                  <div className="font-bold text-slate-800 text-sm">
                    {data?.stats.activeSessions ?? 0} khách hàng
                  </div>
                  <div className="text-[11px] text-slate-500">Tự động duy trì hội thoại liên tục</div>
                </div>
              </div>

              {/* Cấu hình Điều phối DCE Ops & Nhà cung cấp mặc định */}
              <form onSubmit={handleSaveRouting} className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">
                    Cấu hình Zalo Điều phối (DCE Ops & Nhà cung cấp mặc định)
                  </h4>
                  <p className="text-[10.5px] text-slate-500">
                    Khi đơn chưa có giá chuẩn, hệ thống tự động đẩy đơn sang các số Zalo này để báo giá
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      SĐT Zalo DCE Ops
                    </label>
                    <input
                      type="text"
                      value={opsPhoneInput}
                      onChange={(e) => setOpsPhoneInput(e.target.value)}
                      placeholder="0934691766"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      Tên Nhà cung cấp mặc định
                    </label>
                    <input
                      type="text"
                      value={supplierNameInput}
                      onChange={(e) => setSupplierNameInput(e.target.value)}
                      placeholder="Dichung Express"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      SĐT Zalo Nhà cung cấp
                    </label>
                    <input
                      type="text"
                      value={supplierPhoneInput}
                      onChange={(e) => setSupplierPhoneInput(e.target.value)}
                      placeholder="0906106066"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[10.5px] text-slate-500">
                    NCC: <strong className="text-slate-700">{supplierNameInput}</strong> —{' '}
                    {data?.routing?.isSupplierLinked ? (
                      <span className="text-emerald-600 font-semibold">Đã liên kết Zalo OA</span>
                    ) : (
                      <span>Nhắn <code className="bg-slate-200 px-1 rounded">#supplier</code> tới OA để kích hoạt</span>
                    )}
                  </span>
                  <button
                    type="submit"
                    disabled={isSavingRouting}
                    className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer shrink-0"
                  >
                    {isSavingRouting ? 'Đang lưu...' : 'Lưu cấu hình'}
                  </button>
                </div>
              </form>

              {/* Cấu hình Tài khoản Ngân hàng VietQR */}
              <form onSubmit={handleSavePayment} className="p-4 bg-emerald-50/50 border border-emerald-200 rounded-xl space-y-3">
                <div>
                  <h4 className="text-xs font-bold text-emerald-950">
                    Cấu hình Tài khoản Ngân hàng Thanh toán (VietQR Động)
                  </h4>
                  <p className="text-[10.5px] text-emerald-800/80">
                    Dùng để sinh mã QR chuyển khoản tự động kèm mã vận đơn khi khách chốt đơn
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      Mã Ngân hàng (MB, VCB, TCB...)
                    </label>
                    <input
                      type="text"
                      value={bankIdInput}
                      onChange={(e) => setBankIdInput(e.target.value)}
                      placeholder="MB"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg font-mono uppercase focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      Số tài khoản nhận tiền
                    </label>
                    <input
                      type="text"
                      value={accountNoInput}
                      onChange={(e) => setAccountNoInput(e.target.value)}
                      placeholder="0934691766"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      Tên chủ tài khoản
                    </label>
                    <input
                      type="text"
                      value={accountNameInput}
                      onChange={(e) => setAccountNameInput(e.target.value)}
                      placeholder="DI CHUNG EXPRESS"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg uppercase focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={isSavingPayment}
                    className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer shrink-0"
                  >
                    {isSavingPayment ? 'Đang lưu...' : 'Lưu tài khoản VietQR'}
                  </button>
                </div>
              </form>

              {/* Cấu hình Tổng đài Asterisk VoIP & Zalo ZNS */}
              <form onSubmit={handleSaveAsterisk} className="p-4 bg-indigo-50/50 border border-indigo-200 rounded-xl space-y-3">
                <div>
                  <h4 className="text-xs font-bold text-indigo-950">
                    Tổng đài Asterisk VoIP &amp; Zalo ZNS (Giai đoạn 4)
                  </h4>
                  <p className="text-[10.5px] text-indigo-800/80">
                    Khi khách gọi tổng đài: Asterisk chào &amp; cúp máy &rarr; Webhook tự động nhắn Zalo OA cho khách
                  </p>
                </div>

                <div className="space-y-2">
                  <div>
                    <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                      Webhook URL cấu hình trên Dialplan Asterisk
                    </label>
                    <div className="p-1.5 bg-white border border-indigo-200 rounded-lg font-mono text-[10.5px] text-slate-800 break-all select-all">
                      {asteriskWebhookUrl}
                    </div>
                  </div>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-[10.5px] font-semibold text-slate-600 mb-1">
                        Zalo ZNS Template ID (Cho SĐT khách mới chưa từng chat OA)
                      </label>
                      <input
                        type="text"
                        value={znsTemplateIdInput}
                        onChange={(e) => setZnsTemplateIdInput(e.target.value)}
                        placeholder="VD: 318290 (Để trống nếu chỉ dùng OA CS + báo Ops)"
                        className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isSavingAsterisk}
                      className="px-3 py-1.5 bg-indigo-700 hover:bg-indigo-800 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer shrink-0"
                    >
                      {isSavingAsterisk ? 'Đang lưu...' : 'Lưu ZNS ID'}
                    </button>
                  </div>
                </div>

                {asteriskCalls.length > 0 && (
                  <div className="pt-2 border-t border-indigo-200/70 space-y-1">
                    <div className="text-[10.5px] font-bold text-indigo-900">Cuộc gọi Asterisk gần nhất:</div>
                    {asteriskCalls.map((c) => (
                      <div key={c.id} className="flex items-center justify-between text-[10.5px] bg-white px-2 py-1 rounded border border-indigo-100">
                        <span className="font-mono font-bold text-slate-800">{c.normalizedPhone}</span>
                        <span className="text-indigo-700">{c.channelUsed} ({c.status})</span>
                        <span className="text-slate-400">{c.createdAt}</span>
                      </div>
                    ))}
                  </div>
                )}
              </form>

              {/* Action buttons */}
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('update')}
                  className="flex-1 py-2 px-3 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-xs font-bold transition-colors shadow-xs"
                >
                  Dán & Cập nhật Token thủ công
                </button>
                <button
                  type="button"
                  onClick={handleRefreshNow}
                  disabled={isUpdating}
                  className="py-2 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold transition-colors flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isUpdating ? 'animate-spin' : ''}`} />
                  Thử Refresh Token
                </button>
              </div>
            </div>
          )}

          {/* TAB 2: DATABASE PERSISTENCE */}
          {activeTab === 'database' && (
            <div className="space-y-4 text-xs">
              <div
                className={`p-4 rounded-xl border flex items-start gap-3 ${
                  data?.database?.connected
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                <Database className={`w-5 h-5 shrink-0 ${data?.database?.connected ? 'text-emerald-600' : 'text-amber-600'}`} />
                <div className="space-y-1">
                  <p className="font-bold text-sm">
                    {data?.database?.connected
                      ? 'Đã kết nối PostgreSQL: Token & Phiên chat được lưu vĩnh viễn!'
                      : 'Chưa gắn DATABASE_URL: Token chỉ lưu trên RAM và file tạm'}
                  </p>
                  <p className="text-slate-600 leading-relaxed text-[11px]">
                    {data?.database?.connected
                      ? 'Mỗi khi Zalo tự động gia hạn cặp Access/Refresh Token mới, mã sẽ được ghi trực tiếp vào PostgreSQL. Ngay cả khi Render sleep, restart hoặc redeploy, hệ thống vẫn duy trì token liên tục không bao giờ mất.'
                      : 'Trên Render Free Tier, mỗi lần container restart hoặc sau 15 phút không có khách nhắn tin, ổ đĩa tạm bị xóa sạch. Nếu có PostgreSQL, dữ liệu không bao giờ bị mất.'}
                  </p>
                </div>
              </div>

              {!data?.database?.connected && (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                  <p className="font-bold text-slate-900 text-sm">
                    🚀 Cách kích hoạt PostgreSQL miễn phí trên Render (1 phút):
                  </p>
                  <ol className="list-decimal list-inside space-y-2 text-slate-700 text-[11px] leading-relaxed">
                    <li>
                      Vào <strong>dashboard.render.com</strong> &rarr; Nhấn nút <strong>+ New</strong> (góc trên bên phải) &rarr; Chọn <strong>PostgreSQL</strong>.
                    </li>
                    <li>
                      Đặt tên là <code className="bg-slate-200 px-1 rounded">dce-shipbot-db</code>, chọn <strong>Free Plan</strong> &rarr; Bấm <strong>Create Database</strong>.
                    </li>
                    <li>
                      Sau khi DB tạo xong, copy dòng <strong>Internal Database URL</strong>.
                    </li>
                    <li>
                      Vào lại Web Service <strong>dce-shipbot</strong> &rarr; Mục <strong>Environment</strong> &rarr; Thêm biến môi trường:
                      <div className="my-1.5 p-2 bg-slate-800 text-emerald-300 font-mono rounded text-[11px]">
                        DATABASE_URL = (Dán Internal Database URL vào đây)
                      </div>
                    </li>
                    <li>
                      Bấm <strong>Save Changes</strong>. Render sẽ tự động lưu token và phiên chat vĩnh viễn!
                    </li>
                  </ol>
                </div>
              )}
            </div>
          )}

          {/* TAB 3: UPDATE TOKEN */}
          {activeTab === 'update' && (
            <form onSubmit={handleUpdateToken} className="space-y-4 text-xs">
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 leading-relaxed">
                <p className="font-bold mb-1">💡 Hướng dẫn lấy Token từ Zalo Developers trong 30 giây:</p>
                <ol className="list-decimal list-inside space-y-1 text-slate-700 text-[11px]">
                  <li>
                    Truy cập trang{' '}
                    <a
                      href="https://developers.zalo.me/tools/explorer"
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-600 font-bold underline inline-flex items-center gap-0.5"
                    >
                      API Explorer Zalo <ExternalLink className="w-3 h-3" />
                    </a>
                  </li>
                  <li>Chọn: Version 4 | Loại: <strong>OA Access Token</strong></li>
                  <li>Chọn Ứng dụng: <strong>Đi Chung Express</strong> | Chọn OA: <strong>Dịch vụ hàng hóa Đi Chung</strong></li>
                  <li>Nhấn nút <strong>Tạo Access Token</strong> hoặc copy ô <strong>Access token</strong> & <strong>Refresh token</strong> dán vào form bên dưới.</li>
                </ol>
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700">Access Token mới (Bắt buộc nếu token cũ hết hạn):</label>
                <textarea
                  value={accessTokenInput}
                  onChange={(e) => setAccessTokenInput(e.target.value)}
                  placeholder="Dán mã Access Token bắt đầu bằng x9xDJ... vào đây"
                  rows={3}
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:outline-hidden"
                />
              </div>

              <div className="space-y-1.5">
                <label className="font-bold text-slate-700">Refresh Token mới (Tùy chọn - khuyên dùng để tự động gia hạn):</label>
                <input
                  type="text"
                  value={refreshTokenInput}
                  onChange={(e) => setRefreshTokenInput(e.target.value)}
                  placeholder="Dán mã Refresh Token bắt đầu bằng PZ7g0..."
                  className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:outline-hidden"
                />
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="submit"
                  disabled={isUpdating}
                  className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-colors shadow-xs flex items-center justify-center gap-2"
                >
                  {isUpdating ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Key className="w-4 h-4" />}
                  Lưu & Kích Hoạt Ngay
                </button>
              </div>
            </form>
          )}

          {/* TAB 4: LOGS */}
          {activeTab === 'logs' && (
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between text-slate-500 pb-1">
                <span>Nhật ký 20 sự kiện gần nhất giữa ShipBot & Zalo OA:</span>
                <button
                  onClick={fetchStatus}
                  className="text-blue-600 hover:underline flex items-center gap-1 font-semibold"
                >
                  <RefreshCw className="w-3 h-3" /> Làm mới log
                </button>
              </div>

              {(!data?.logs || data.logs.length === 0) ? (
                <div className="p-8 text-center text-slate-400 bg-slate-50 border border-slate-200 rounded-xl">
                  Chưa có sự kiện nào được ghi nhận từ khi server khởi động.
                </div>
              ) : (
                <div className="space-y-1.5 max-h-80 overflow-y-auto font-mono text-[11px]">
                  {data.logs.map((log, idx) => {
                    const isErr = log.type === 'error';
                    const isHook = log.type === 'incoming_webhook';
                    const isOut = log.type === 'outgoing_reply';

                    return (
                      <div
                        key={idx}
                        className={`p-2.5 rounded-lg border flex items-start gap-2 ${
                          isErr
                            ? 'bg-rose-50 border-rose-200 text-rose-900'
                            : isHook
                            ? 'bg-blue-50/70 border-blue-200 text-blue-900'
                            : isOut
                            ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                            : 'bg-slate-50 border-slate-200 text-slate-800'
                        }`}
                      >
                        <span className="text-slate-400 shrink-0 text-[10px] mt-0.5">
                          {new Date(log.timestamp).toLocaleTimeString('vi-VN')}
                        </span>
                        <div className="flex-1 space-y-0.5">
                          <div className="font-semibold">{log.summary}</div>
                          {log.details && (
                            <pre className="text-[10px] text-slate-500 whitespace-pre-wrap overflow-x-auto max-h-24 bg-white/60 p-1.5 rounded border border-slate-200/60">
                              {JSON.stringify(log.details, null, 2)}
                            </pre>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 5: GUIDE */}
          {activeTab === 'guide' && (
            <div className="space-y-3 text-xs text-slate-700 leading-relaxed">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <Database className="w-4 h-4 text-emerald-600" />
                  1. Giải pháp triệt để: Gắn PostgreSQL miễn phí trên Render
                </div>
                <p className="text-slate-600">
                  Đây là cách triệt để nhất để không bao giờ bị đứt chuỗi token. Render cung cấp 1 cơ sở dữ liệu PostgreSQL hoàn toàn miễn phí. Khi có PostgreSQL, token tự động cập nhật và duy trì liên tục vĩnh viễn.
                </p>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <Zap className="w-4 h-4 text-blue-600" />
                  2. Cơ chế Ủy Quyền 1-Click (OAuth Login URL)
                </div>
                <p className="text-slate-600">
                  Tại Zalo Developers &rarr; Cài đặt &rarr; Official Account: Bạn thêm URL callback:
                </p>
                <div className="flex items-center gap-2 p-1.5 bg-slate-200 rounded font-mono text-[11px]">
                  <span className="truncate">{window.location.origin}/api/zalo/oauth/callback</span>
                  <button onClick={copyCallbackUrl} className="text-blue-600 hover:text-blue-800">
                    {copiedCallback ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  </button>
                </div>
                <p className="text-slate-600 mt-1">
                  Mỗi khi cần cấp quyền, chỉ cần bấm link 1-Click, không cần mở API Explorer copy chuỗi token thủ công.
                </p>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1">
                <div className="font-bold text-slate-900 flex items-center gap-1.5">
                  <Terminal className="w-4 h-4 text-slate-700" />
                  3. Cơ chế tự động làm mới chủ động (Proactive Refresh)
                </div>
                <p className="text-slate-600">
                  ShipBot được trang bị cơ chế tự động quét sau mỗi 18 tiếng (trước khi token chạm ngưỡng 25 tiếng) để tự động đổi lấy cặp token mới. Token luôn luôn mới và không bao giờ bị chết.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/80 flex items-center justify-between text-xs text-slate-500">
          <span>Thời gian máy chủ: {data?.stats.serverTime ? new Date(data.stats.serverTime).toLocaleString('vi-VN') : '---'}</span>
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 font-semibold rounded-lg transition-colors"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
};
