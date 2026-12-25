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
  tokenValid: boolean | null;
  smsGateway?: { configured: boolean; connected?: boolean | null; statusEndpoint?: string };
  tokenProviderAvailable?: boolean;
  localRefreshEnabled?: boolean;
  localTokenPersistence?: boolean;
  tokenAgeHours?: number | null;
  tokenSync?: {
    state: string;
    localSaved: boolean;
    databaseSaved: boolean;
    portalSaved: boolean;
    lastUpdatedAt: string | null;
    lastSyncedAt: string | null;
    lastSource: string | null;
    lastError: string | null;
  };
  zaloError: number | null;
  zaloMessage: string;
  database?: {
    connected: boolean;
    type: string;
  };
  config: {
    appId: string;
    hasAppSecret: boolean;
    liveEnabled: boolean;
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
  };
  logs: Array<{
    timestamp: string;
    type: 'incoming_webhook' | 'outgoing_reply' | 'token_refresh' | 'token_update' | 'error';
    summary: string;
    details?: any;
  }>;
}

interface OpsAccount {
  userId: string;
  createdAt: string;
  lastInteractionAt?: string | null;
  zaloStatus?: 'OK' | 'INVALID_UID' | 'UNKNOWN';
  zaloError?: number | null;
  lastSyncedAt?: string | null;
}

interface SupplierAccount {
  userId: string;
  createdAt: string;
  lastInteractionAt?: string | null;
  zaloStatus?: 'OK' | 'INVALID_UID' | 'UNKNOWN';
  zaloError?: number | null;
  lastSyncedAt?: string | null;
}

const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function formatInactiveDuration(
  lastInteractionAt: string | null | undefined,
  nowMs: number,
  zaloStatus?: 'OK' | 'INVALID_UID' | 'UNKNOWN',
  zaloError?: number | null,
): { label: string; sublabel?: string; className: string } {
  const isInvalidUid = zaloStatus === 'INVALID_UID' || zaloError === -201;
  if (isInvalidUid) {
    let fallbackSub = 'Không tồn tại trên OA này';
    if (lastInteractionAt) {
      const ts = Date.parse(lastInteractionAt);
      if (Number.isFinite(ts)) {
        const days = Math.floor(Math.max(0, nowMs - ts) / (24 * 60 * 60 * 1000));
        fallbackSub = `DB cũ: ${days} ngày trước`;
      }
    }
    return {
      label: 'UID không hợp lệ / khác OA',
      sublabel: fallbackSub,
      className: 'bg-rose-50 text-rose-700 border border-rose-200',
    };
  }
  if (!lastInteractionAt) {
    return {
      label: 'Chưa có dữ liệu',
      className: 'bg-slate-100 text-slate-600 border border-slate-200',
    };
  }
  const timestamp = Date.parse(lastInteractionAt);
  if (!Number.isFinite(timestamp)) {
    return {
      label: 'Chưa có dữ liệu',
      className: 'bg-slate-100 text-slate-600 border border-slate-200',
    };
  }
  const diffMs = Math.max(0, nowMs - timestamp);
  const totalMinutes = Math.floor(diffMs / 60_000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);

  let label: string;
  if (totalHours < 1) {
    label = `${totalMinutes} phút trước`;
  } else if (totalHours < 24) {
    label = `${totalHours} giờ ${totalMinutes % 60} phút`;
  } else {
    label = `${days} ngày ${totalHours % 24} giờ`;
  }

  if (diffMs > SEVEN_DAYS_MS) {
    return {
      label,
      sublabel: 'Quá 7 ngày',
      className: 'bg-rose-50 text-rose-700 border border-rose-200',
    };
  }
  if (diffMs >= FIVE_DAYS_MS) {
    return {
      label,
      className: 'bg-amber-50 text-amber-700 border border-amber-200',
    };
  }
  return {
    label,
    className: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
  };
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
  const [opsPhoneInput, setOpsPhoneInput] = useState('0934691766');
  const [isSavingRouting, setIsSavingRouting] = useState(false);
  const [showAddOps, setShowAddOps] = useState(false);
  const [opsRegistrationUserId, setOpsRegistrationUserId] = useState('');
  const [opsAccounts, setOpsAccounts] = useState<OpsAccount[]>([]);
  const [opsAccountsError, setOpsAccountsError] = useState<string | null>(null);
  const [showAddSupplier, setShowAddSupplier] = useState(false);
  const [supplierRegistrationUserId, setSupplierRegistrationUserId] = useState('');
  const [supplierAccounts, setSupplierAccounts] = useState<SupplierAccount[]>([]);
  const [supplierAccountsError, setSupplierAccountsError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [bankIdInput, setBankIdInput] = useState('MB');
  const [accountNoInput, setAccountNoInput] = useState('0934691766');
  const [accountNameInput, setAccountNameInput] = useState('DI CHUNG EXPRESS');
  const [isSavingPayment, setIsSavingPayment] = useState(false);
  const [znsTemplateIdInput, setZnsTemplateIdInput] = useState('');
  const [asteriskWebhookUrl, setAsteriskWebhookUrl] = useState(() => `${window.location.origin}/api/asterisk/incoming-call`);
  const [asteriskCalls, setAsteriskCalls] = useState<Array<{ id: string; normalizedPhone: string; channelUsed: string; status: string; createdAt: string }>>([]);
  const [isSavingAsterisk, setIsSavingAsterisk] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [isTogglingLive, setIsTogglingLive] = useState(false);
  const [activeTab, setActiveTab] = useState<'overview' | 'routing' | 'database' | 'logs' | 'guide'>('overview');
  const [copied, setCopied] = useState(false);

  const fetchStatus = async () => {
    setLoading(true);
    setActionMessage(null);
    try {
      const [res, callMonitoringRes] = await Promise.all([
        fetch('/api/zalo/status'),
        fetch('/call-monitoring/api/status').catch(() => null),
      ]);
      const json: ZaloStatusData = await res.json();
      if (callMonitoringRes?.ok) {
        const monitoring = await callMonitoringRes.json();
        json.smsGateway = { configured: json.smsGateway?.configured ?? false, connected: monitoring.smsGateway?.connected ?? null, statusEndpoint: json.smsGateway?.statusEndpoint };
      }
      setData(json);
      if (json.routing) {
        setOpsPhoneInput(json.routing.opsPhone ?? '0934691766');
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

  const fetchOpsAccounts = async (force = false) => {
    const res = await fetch(force ? '/api/ops/list?force=1' : '/api/ops/list');
    const result = await res.json();
    if (!res.ok || !Array.isArray(result?.opsAccounts)) {
      throw new Error(result?.error || 'Không tải được danh sách Ops.');
    }
    setOpsAccounts(result.opsAccounts);
    setOpsAccountsError(null);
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
        }),
      });
      const json = await res.json();
      if (json.success) {
        setActionMessage({ text: json.message || 'Đã lưu cấu hình DCE Ops!', isError: false });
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

  const handleRegisterOps = async (e: React.FormEvent) => {
    e.preventDefault();
    const userId = opsRegistrationUserId.trim();
    if (!/^\d+$/.test(userId)) {
      setActionMessage({ text: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.', isError: true });
      return;
    }

    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/ops/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.error || 'Không thể lưu tài khoản Ops.');
      setShowAddOps(false);
      setOpsRegistrationUserId('');
      await fetchOpsAccounts().catch((error: any) => {
        setOpsAccountsError(error?.message || 'Đã lưu UID nhưng chưa thể tải lại danh sách.');
      });
      setActionMessage({ text: result.message || 'Đã lưu tài khoản Ops.', isError: false });
    } catch (err: any) {
      setActionMessage({ text: err?.message || 'Không thể lưu tài khoản Ops.', isError: true });
    } finally {
      setIsSavingRouting(false);
    }
  };

  const fetchSupplierAccounts = async (force = false) => {
    const res = await fetch(force ? '/api/supplier/list?force=1' : '/api/supplier/list');
    const result = await res.json();
    if (!res.ok || !Array.isArray(result?.supplierAccounts)) {
      throw new Error(result?.error || 'Không tải được danh sách Supplier.');
    }
    setSupplierAccounts(result.supplierAccounts);
    setSupplierAccountsError(null);
  };

  const handleRegisterSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    const userId = supplierRegistrationUserId.trim();
    if (!/^\d+$/.test(userId)) {
      setActionMessage({ text: 'Zalo User ID phải là chuỗi chỉ gồm chữ số.', isError: true });
      return;
    }

    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/supplier/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.error || 'Không thể lưu tài khoản Supplier.');
      setShowAddSupplier(false);
      setSupplierRegistrationUserId('');
      await fetchSupplierAccounts().catch((error: any) => {
        setSupplierAccountsError(error?.message || 'Đã lưu UID nhưng chưa tải lại được danh sách.');
      });
      setActionMessage({ text: result.message || 'Đã lưu tài khoản Supplier.', isError: false });
    } catch (err: any) {
      setActionMessage({ text: err?.message || 'Không thể lưu tài khoản Supplier.', isError: true });
    } finally {
      setIsSavingRouting(false);
    }
  };

  const handleRemoveRoutingRole = async (role: 'ops' | 'supplier', userId?: string) => {
    const roleLabel = role === 'ops' ? `UID Ops ${userId || ''}` : `UID Supplier ${userId || ''}`;
    if (!userId) return;
    const confirmation = `Gỡ UID ${userId} khỏi danh sách ${role === 'ops' ? 'DCE Ops' : 'Supplier'}?`;
    if (!window.confirm(confirmation)) return;
    setIsSavingRouting(true);
    setActionMessage(null);
    try {
      const res = await fetch('/api/config/routing/remove-role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, userId }),
      });
      const result = await res.json();
      if (!res.ok || !result.success) throw new Error(result.error || 'Không thể gỡ vai trò.');
      if (role === 'ops') {
        await fetchOpsAccounts().catch((error: any) => {
          setOpsAccountsError(error?.message || 'Đã gỡ UID nhưng chưa thể tải lại danh sách.');
        });
      } else {
        await fetchSupplierAccounts().catch((error: any) => {
          setSupplierAccountsError(error?.message || 'Đã gỡ UID nhưng chưa thể tải lại danh sách.');
        });
        await fetchStatus();
      }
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

  useEffect(() => {
    if (!isOpen || activeTab !== 'routing') return;
    let active = true;
    const loadAccounts = async () => {
      setNowMs(Date.now());
      try {
        await fetchOpsAccounts();
      } catch (error: any) {
        if (active) setOpsAccountsError(error?.message || 'Không tải được danh sách Ops.');
      }
      try {
        await fetchSupplierAccounts();
      } catch (error: any) {
        if (active) setSupplierAccountsError(error?.message || 'Không tải được danh sách Supplier.');
      }
    };
    void loadAccounts();
    const pollTimer = window.setInterval(loadAccounts, 30_000);
    const clockTimer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      active = false;
      window.clearInterval(pollTimer);
      window.clearInterval(clockTimer);
    };
  }, [isOpen, activeTab]);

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

  const copyWebhookUrl = () => {
    const url = `${window.location.origin}/api/zalo/webhook`;
    navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="relative w-full max-w-3xl bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden">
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
              <p className="text-xs text-slate-500">Shipbot quản lý token cục bộ và đồng bộ cập nhật qua SMS Service / Portal</p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                void fetchStatus();
                if (activeTab === 'routing') {
                  void fetchOpsAccounts(true).catch(() => {});
                  void fetchSupplierAccounts(true).catch(() => {});
                }
              }}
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
            { id: 'logs', label: `Nhật ký sự kiện (${data?.logs?.length || 0})` },
            { id: 'guide', label: 'Quản lý tập trung' },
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
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">Danh sách đầu mối điều phối</h4>
                  <p className="mt-1 text-xs text-slate-500">
                    Danh sách DCE Ops được lưu theo UID Zalo trong PostgreSQL. Tài khoản đã đăng ký được hiển thị riêng từng hàng.
                  </p>
                </div>
                <span className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[10px] font-medium text-slate-600">
                  {(() => {
                    const timestamps = [...opsAccounts, ...supplierAccounts]
                      .map((a) => a.lastSyncedAt)
                      .filter((v): v is string => Boolean(v))
                      .sort();
                    const latest = timestamps.at(-1);
                    const formatted = latest
                      ? new Date(latest).toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false })
                      : 'Chưa đồng bộ';
                    return `Đồng bộ Zalo mỗi 30 phút • Lần cuối: ${formatted}`;
                  })()}
                </span>
              </div>

              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <div className="min-w-[660px]">
                <div className="grid grid-cols-[minmax(90px,0.7fr)_minmax(150px,1.1fr)_minmax(105px,0.85fr)_minmax(130px,0.95fr)_minmax(90px,auto)] gap-3 bg-slate-50 px-4 py-3 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                  <span>Vai trò</span><span>Zalo UID</span><span>Liên kết Zalo</span><span>Không tương tác</span><span>Thao tác</span>
                </div>
                {opsAccounts.map((account) => {
                  const inactive = formatInactiveDuration(account.lastInteractionAt, nowMs, account.zaloStatus, account.zaloError);
                  return (
                  <div key={account.userId} className="grid grid-cols-[minmax(90px,0.7fr)_minmax(150px,1.1fr)_minmax(105px,0.85fr)_minmax(130px,0.95fr)_minmax(90px,auto)] items-center gap-3 border-t border-slate-200 px-4 py-4 text-xs">
                    <span className="inline-flex items-center gap-2 font-bold text-slate-800"><Zap className="h-4 w-4 text-amber-500" />DCE Ops</span>
                    <div className="min-w-0">
                      <div className="truncate font-mono font-semibold text-slate-900" title={account.userId}>{account.userId}</div>
                      {data?.routing?.opsUserId === account.userId && <div className="mt-1 text-[10px] text-slate-500">Người nhận chính tương thích</div>}
                    </div>
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-1 text-[10px] font-semibold text-emerald-700">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />Đã liên kết
                    </span>
                    <div className="flex flex-col items-start gap-1">
                      <span className={`inline-flex w-fit items-center rounded-full px-2 py-1 text-[10px] font-semibold ${inactive.className}`}>
                        {inactive.label}
                      </span>
                      {inactive.sublabel && <span className="text-[10px] font-semibold text-rose-600">{inactive.sublabel}</span>}
                    </div>
                    <button type="button" disabled={isSavingRouting} onClick={() => handleRemoveRoutingRole('ops', account.userId)} className="inline-flex items-center justify-center gap-1 rounded-lg border border-rose-200 px-2.5 py-2 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" />Gỡ vai trò</button>
                  </div>
                  );
                })}
                {opsAccounts.length === 0 && (
                  <div className="border-t border-slate-200 px-4 py-5 text-center text-xs text-slate-500">
                    {opsAccountsError || 'Chưa có tài khoản Ops. Nhắn #ops từ tài khoản Zalo để đăng ký.'}
                  </div>
                )}
                {supplierAccounts.map((account) => {
                  const inactive = formatInactiveDuration(account.lastInteractionAt, nowMs, account.zaloStatus, account.zaloError);
                  return (
                  <div key={`supplier:${account.userId}`} className="grid grid-cols-[minmax(90px,0.7fr)_minmax(150px,1.1fr)_minmax(105px,0.85fr)_minmax(130px,0.95fr)_minmax(90px,auto)] items-center gap-3 border-t border-slate-200 px-4 py-4 text-xs">
                    <span className="inline-flex items-center gap-2 font-bold text-slate-800"><Truck className="h-4 w-4 text-blue-600" />Supplier</span>
                    <div className="min-w-0">
                      <div className="truncate font-mono font-semibold text-slate-900" title={account.userId}>{account.userId}</div>
                      {data?.routing?.supplierUserId === account.userId && <div className="mt-1 text-[10px] text-slate-500">UID chính tương thích với module điều phối cũ</div>}
                    </div>
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-1 text-[10px] font-semibold text-emerald-700">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />Đã đăng ký
                    </span>
                    <div className="flex flex-col items-start gap-1">
                      <span className={`inline-flex w-fit items-center rounded-full px-2 py-1 text-[10px] font-semibold ${inactive.className}`}>
                        {inactive.label}
                      </span>
                      {inactive.sublabel && <span className="text-[10px] font-semibold text-rose-600">{inactive.sublabel}</span>}
                    </div>
                    <button type="button" disabled={isSavingRouting} onClick={() => handleRemoveRoutingRole('supplier', account.userId)} className="inline-flex items-center justify-center gap-1 rounded-lg border border-rose-200 px-2.5 py-2 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 className="h-3.5 w-3.5" />Gỡ vai trò</button>
                  </div>
                  );
                })}
                {supplierAccounts.length === 0 && (
                  <div className="border-t border-slate-200 px-4 py-5 text-center text-xs text-slate-500">
                    {supplierAccountsError || 'Chưa có tài khoản Supplier. Nhắn #supplier từ tài khoản Zalo để đăng ký.'}
                  </div>
                )}
                </div>
              </div>

              <button type="button" onClick={() => setShowAddOps((visible) => !visible)} className="inline-flex items-center gap-2 rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50"><Plus className="h-4 w-4" />Add Ops</button>

              {showAddOps && (
                <form onSubmit={handleRegisterOps} className="grid gap-3 rounded-xl border border-blue-200 bg-blue-50/50 p-4 sm:grid-cols-[1fr_auto_auto] sm:items-end">
                  <label className="space-y-1 text-[11px] font-semibold text-slate-600">Zalo User ID
                    <input value={opsRegistrationUserId} onChange={(e) => setOpsRegistrationUserId(e.target.value)} type="text" inputMode="numeric" pattern="[0-9]+" autoComplete="off" required placeholder="Chỉ nhập chữ số" className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800" />
                  </label>
                  <button type="submit" disabled={isSavingRouting} className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50">{isSavingRouting ? 'Đang lưu…' : 'Lưu'}</button>
                  <button type="button" disabled={isSavingRouting} onClick={() => { setShowAddOps(false); setOpsRegistrationUserId(''); }} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Hủy</button>
                </form>
              )}

              <button type="button" onClick={() => setShowAddSupplier((visible) => !visible)} className="inline-flex items-center gap-2 rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50"><Plus className="h-4 w-4" />Add Supplier</button>

              {showAddSupplier && (
                <form onSubmit={handleRegisterSupplier} className="grid gap-3 rounded-xl border border-blue-200 bg-blue-50/50 p-4 sm:grid-cols-[1fr_auto_auto] sm:items-end">
                  <label className="space-y-1 text-[11px] font-semibold text-slate-600">Zalo User ID
                    <input value={supplierRegistrationUserId} onChange={(e) => setSupplierRegistrationUserId(e.target.value)} type="text" inputMode="numeric" pattern="[0-9]+" autoComplete="off" required placeholder="Chỉ nhập chữ số" className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800" />
                  </label>
                  <button type="submit" disabled={isSavingRouting} className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50">{isSavingRouting ? 'Đang lưu…' : 'Lưu'}</button>
                  <button type="button" disabled={isSavingRouting} onClick={() => { setShowAddSupplier(false); setSupplierRegistrationUserId(''); }} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Hủy</button>
                </form>
              )}

              <div className="rounded-lg border border-blue-100 bg-blue-50/70 p-3 text-[11px] leading-relaxed text-blue-900">
                Danh sách Ops và Supplier lưu theo Zalo UID trong PostgreSQL, tự cập nhật mỗi 30 giây khi tab này mở. Nhân viên có thể nhắn chính xác <strong>#ops</strong> hoặc <strong>#supplier</strong> tới OA để đăng ký. UID trong danh sách chỉ xác nhận vai trò đã đăng ký, không xác nhận API gửi tin thành công.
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
                  <p className="text-slate-500 text-[11px]">Shipbot lưu token trong RAM, cache và PostgreSQL; Call Monitoring tiếp tục gửi ZBS qua SMS Service.</p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                {[
                  ['SMS Service', data?.smsGateway?.connected === true ? 'Đã kết nối' : data?.smsGateway?.connected === false ? 'Mất kết nối' : data?.smsGateway?.configured ? 'Đã cấu hình, chưa xác minh' : 'Chưa cấu hình'],
                  ['Token Shipbot', data?.tokenProviderAvailable ? 'Đã có trong bộ nhớ' : 'Chưa được nạp'],
                  ['Zalo Access Token', data?.tokenValid === true ? 'Hợp lệ' : data?.tokenValid === false ? 'Không hợp lệ' : 'Chưa kiểm tra'],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div className="text-slate-500">{label}</div>
                    <div className="mt-1 break-words font-semibold text-slate-800">{value}</div>
                  </div>
                ))}
              </div>

              <div className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-xs text-blue-900">
                <p className="font-bold">Quản trị token Zalo OA</p>
                <p className="mt-1">Một lần cập nhật sẽ lưu token cho Shipbot và đồng bộ sang Portal qua SMS Service.</p>
                <a href="/call-monitoring/#tokens" className="mt-3 inline-flex rounded-lg bg-blue-700 px-3 py-2 font-bold text-white hover:bg-blue-800">Dán Token</a>
                <div className="mt-3 grid grid-cols-1 gap-1 text-[11px]">
                  <p>Shipbot cache: {data?.tokenSync?.localSaved ? 'Đã lưu' : 'Chưa xác nhận'}</p>
                  <p>PostgreSQL: {data?.tokenSync?.databaseSaved ? 'Đã lưu' : 'Chưa xác nhận'}</p>
                  <p>Portal: {data?.tokenSync?.portalSaved ? 'Đã đồng bộ' : 'Chưa xác nhận'}</p>
                  <p>Trạng thái đồng bộ: {data?.tokenSync?.state || 'NOT_INITIALIZED'}</p>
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
                      ? 'PostgreSQL lưu phiên hội thoại và dữ liệu CRM'
                      : 'Cấu hình DATABASE_URL của Shipbot để lưu dữ liệu hội thoại.'}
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
                  <span className="text-slate-500 font-medium">Đơn vị sở hữu token</span>
                  <div className="font-semibold text-slate-800">Shipbot</div>
                  <div className="text-[11px] text-amber-700 font-semibold">{data?.tokenProviderAvailable ? 'Có Access Token cục bộ' : 'Chưa có Access Token'}</div>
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

              {/* Cấu hình số điện thoại hiển thị cho DCE Ops */}
              <form onSubmit={handleSaveRouting} className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">
                    Cấu hình DCE Ops
                  </h4>
                  <p className="text-[10.5px] text-slate-500">
                    Số điện thoại này là metadata liên hệ; danh sách tài khoản nhận diện theo Zalo UID ở tab Ops & Supplier.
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
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[10.5px] text-slate-500">Supplier được quản lý riêng theo Zalo UID.</span>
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

              <a href="/call-monitoring/#tokens" className="inline-flex rounded-xl border border-blue-200 px-3 py-2 text-xs font-bold text-blue-700 hover:bg-blue-50">Dán Token</a>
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
                      ? 'Đã kết nối PostgreSQL: dữ liệu hội thoại được lưu trữ.'
                      : 'Chưa gắn DATABASE_URL: một số dữ liệu hội thoại chỉ lưu trong RAM.'}
                  </p>
                  <p className="text-slate-600 leading-relaxed text-[11px]">
                    {data?.database?.connected
                      ? 'Token Zalo không được lưu trong PostgreSQL của Shipbot; SMS Service / Portal là đơn vị quản lý token.'
                      : 'Một số dữ liệu chỉ lưu trong RAM cho đến khi cấu hình PostgreSQL.'}
                  </p>
                </div>
              </div>

              {!data?.database?.connected && (
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                  <p className="font-bold text-slate-900 text-sm">
                    Cấu hình PostgreSQL cho Shipbot:
                  </p>
                  <ol className="list-decimal list-inside space-y-2 text-slate-700 text-[11px] leading-relaxed">
                    <li>
                      Vào <strong>bảng điều khiển hạ tầng</strong> &rarr; Nhấn nút <strong>+ New</strong> (góc trên bên phải) &rarr; Chọn <strong>PostgreSQL</strong>.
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
                      Bấm <strong>Save Changes</strong> để lưu dữ liệu hội thoại của Shipbot.
                    </li>
                  </ol>
                </div>
              )}
            </div>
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

          {activeTab === 'guide' && (
            <section className="space-y-3 text-xs text-slate-700 leading-relaxed">
              <div className="rounded-xl border border-blue-200 bg-blue-50 p-4">
                <h4 className="font-bold text-slate-900">Quản lý token Zalo OA</h4>
                <p className="mt-2">Shipbot dùng token đã nạp vào RAM, phục hồi từ cache hoặc PostgreSQL, và đồng bộ cặp cập nhật thủ công sang Portal qua SMS Service.</p>
                <p className="mt-2">Tự động refresh hiện đang khóa cho tới khi xác nhận SMS Service và các deployment khác không refresh cùng OA/App.</p>
                <a href="/call-monitoring/#tokens" className="mt-3 inline-flex rounded-lg bg-blue-700 px-3 py-2 font-bold text-white">Dán Token</a>
              </div>
            </section>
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
