import { ServiceDraftCard } from './components/ServiceDraftCard';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useState, useEffect, useRef } from 'react';
import { Header } from './components/Header';
import { ExperimentChatPanel } from './components/experiment/ExperimentChatPanel';
import { MainChatTestContextPanel } from './components/experiment/MainChatTestContextPanel';
import { ZaloLiveChatPanel } from './components/ZaloLiveChatPanel';
import { WaybillCard } from './components/WaybillCard';
import { SamplePromptsModal } from './components/SamplePromptsModal';
import { OrderHistoryModal } from './components/OrderHistoryModal';
import { SuccessOrderModal } from './components/SuccessOrderModal';
import { ZaloStatusModal } from './components/ZaloStatusModal';
import { CrmModal } from './components/CrmModal';
import { AdminAuthModal } from './components/AdminAuthModal';
import { DispatchMonitorModal } from './components/DispatchMonitorModal';
import { QwenRouteModal, type QwenRouteState, type QwenTarget } from './components/QwenRouteModal';
import { installAdminFetchInterceptor } from './utils/auth';
import { resolveAddressForDraft } from '../chatbot/validation/field-check';
import { AITrace, ChatMessage, ShippingInfo, OrderRecord, RoutingConfig } from '../shared/types';
import {
  INITIAL_SHIPPING_INFO,
  evaluateCompleteness,
  generateTrackingCode,
  DCE_OPS_PHONE,
  DEFAULT_SUPPLIER_NAME,
  DEFAULT_SUPPLIER_PHONE,
} from './utils/logistics';

const STORAGE_ORDERS_KEY = 'dev_bot_saved_orders_v1';
const MAIN_ZALO_WELCOME = 'Dạ, em hỗ trợ chuyển phát nhanh ạ. Anh/chị cho em xin địa chỉ hoặc điểm lấy hàng cụ thể nhé.';
const INITIAL_MAIN_ZALO_INFO: ShippingInfo = { ...INITIAL_SHIPPING_INFO, mainVertical: 'chuyen_hang', subVertical: 'express' };
type WorkspaceId = 'zalo_live' | 'main_test';

const WORKSPACES: Array<{ id: WorkspaceId; label: string }> = [
  { id: 'zalo_live', label: 'Chat chính · Zalo thật' },
  { id: 'main_test', label: 'Chat chính thử nghiệm · Luồng Zalo' },
];

export default function App() {
  const [shippingInfo, setShippingInfo] = useState<ShippingInfo>(INITIAL_MAIN_ZALO_INFO);
  const [isExperimentMode, setIsExperimentMode] = useState(false);
  const [experimentMessages, setExperimentMessages] = useState<ChatMessage[]>([{
    id: 'experiment-welcome', sender: 'bot', text: MAIN_ZALO_WELCOME,
    timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
  }]);
  const [isExperimentLoading, setIsExperimentLoading] = useState(false);
  const [experimentId, setExperimentId] = useState(() => `experiment-${Date.now()}`);
  const [experimentShippingInfo, setExperimentShippingInfo] = useState<ShippingInfo>(() => ({ ...INITIAL_MAIN_ZALO_INFO, trackingCode: generateTrackingCode() }));
  const [trackingCode, setTrackingCode] = useState<string>(generateTrackingCode());
  const [hasApiKey, setHasApiKey] = useState<boolean>(true);

  // Modals state
  const [isSamplesOpen, setIsSamplesOpen] = useState<boolean>(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState<boolean>(false);
  const [isSuccessOpen, setIsSuccessOpen] = useState<boolean>(false);
  const [isZaloOpen, setIsZaloOpen] = useState<boolean>(false);
  const [isZaloConnected, setIsZaloConnected] = useState<boolean | null>(null);
  const [isCrmOpen, setIsCrmOpen] = useState<boolean>(false);
  const [isDispatchOpen, setIsDispatchOpen] = useState<boolean>(false);
  const [isAuthOpen, setIsAuthOpen] = useState<boolean>(false);
  const [isAuthRequired, setIsAuthRequired] = useState<boolean>(false);
  const [isQwenRouteOpen, setIsQwenRouteOpen] = useState(false);
  const [qwenRouteState, setQwenRouteState] = useState<QwenRouteState | null>(null);
  const [isQwenRouteBusy, setIsQwenRouteBusy] = useState(false);
  const [routingConfig, setRoutingConfig] = useState<RoutingConfig>({
    opsPhone: DCE_OPS_PHONE,
    supplierName: DEFAULT_SUPPLIER_NAME,
    supplierPhone: DEFAULT_SUPPLIER_PHONE,
  });

  // Saved orders from localStorage
  const [savedOrders, setSavedOrders] = useState<OrderRecord[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_ORDERS_KEY);
      return stored ? JSON.parse(stored) : [];
    } catch (e) {
      return [];
    }
  });


  const refreshQwenRoute = async () => {
    setIsQwenRouteBusy(true);
    try {
      const response = await fetch('/api/config/qwen-route/check', { method: 'POST', cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setQwenRouteState(await response.json());
    } catch (error) {
      console.warn('Could not check Qwen endpoints:', error);
    } finally {
      setIsQwenRouteBusy(false);
    }
  };

  const selectQwenTarget = async (target: QwenTarget) => {
    setIsQwenRouteBusy(true);
    try {
      const response = await fetch('/api/config/qwen-route', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }), cache: 'no-store',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setQwenRouteState(await response.json());
    } catch (error) {
      console.error('Could not change Qwen target:', error);
    } finally {
      setIsQwenRouteBusy(false);
    }
  };

  const loadProtectedBootstrapData = () => {
    void refreshQwenRoute();
    fetch('/api/zalo/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setIsZaloConnected(data.connected);
      })
      .catch(() => {
        setIsZaloConnected(false);
      });

    // Synchronize shipping orders from PostgreSQL shipbot-db
    fetch('/api/orders')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.success && Array.isArray(data.orders)) {
          setSavedOrders(data.orders);
        }
      })
      .catch((err) => {
        console.warn('Could not contact /api/orders, keeping localStorage:', err);
      });

    // Fetch dynamic Ops & Default Supplier routing config
    fetch('/api/config/routing')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && data.opsPhone) {
          setRoutingConfig(data);
        }
      })
      .catch(() => {});
  };

  // Check server health, Admin auth & Zalo status
  useEffect(() => {
    installAdminFetchInterceptor(() => {
      setIsAuthRequired(true);
      setIsAuthOpen(true);
    });

    fetch('/api/health')
      .then((res) => res.json())
      .then((data) => {
        setHasApiKey(data.hasApiKey);
      })
      .catch((err) => {
        console.warn('Could not contact /api/health:', err);
      });

    fetch('/api/auth/status')
      .then((res) => res.json())
      .then((data) => {
        setIsAuthRequired(Boolean(data.authRequired));
        if (data.authRequired && !data.authorized) {
          setIsAuthOpen(true);
        } else {
          loadProtectedBootstrapData();
        }
      })
      .catch(() => {
        loadProtectedBootstrapData();
      });
  }, []);

  useEffect(() => {
    if (!isQwenRouteOpen) return;
    const interval = window.setInterval(() => { void refreshQwenRoute(); }, 15_000);
    return () => window.clearInterval(interval);
  }, [isQwenRouteOpen]);

  // Save orders to localStorage on change
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_ORDERS_KEY, JSON.stringify(savedOrders));
    } catch (e) {
      console.error('Failed to save orders to localStorage', e);
    }
  }, [savedOrders]);

  const handleSimulateQuote = (quoteAmountVnd: number) => {
    if (!shippingInfo.isComplete) return;
    const now = new Date();
    setShippingInfo((current) => ({
      ...current,
      isConfirmed: false,
      nextAction: 'SIMULATED_QUOTE_SENT',
      serviceDraft: {
        ...(current.serviceDraft || { fields: {}, ready: true, missing: [] }),
        ready: true,
        missing: [],
        quoteStatus: 'quoted',
        quoteAmountVnd,
        quoteMarkedAt: now.toISOString(),
        quoteMarkedBy: 'Ops giả lập',
      },
    }));
  };

  const handleUpdateShippingInfo = (updated: ShippingInfo) => {
    // Resolve only the addresses actually edited by the operator.
    for (const side of ['sender','receiver'] as const) if(updated[side].address!==shippingInfo[side].address) updated={...updated,[side]:{...updated[side],...resolveAddressForDraft(updated[side].address)}};
    updated={...updated,isConfirmed:false};
    const evalResult = evaluateCompleteness(updated);
    setShippingInfo({
      ...updated,
      ...evalResult,
      isComplete: !updated.pendingOperation && evalResult.isComplete,
    });
  };

  const handleLiveCustomerChange = useCallback((customer: { shipping_info?: unknown } | null) => {
    const info = customer?.shipping_info;
    if (!info || typeof info !== 'object' || Array.isArray(info)) {
      setShippingInfo({ ...INITIAL_MAIN_ZALO_INFO });
      return;
    }
    const merged = { ...INITIAL_MAIN_ZALO_INFO, ...(info as Partial<ShippingInfo>) };
    setShippingInfo(merged);
    setTrackingCode(typeof (info as Record<string, unknown>).trackingCode === 'string'
      ? String((info as Record<string, unknown>).trackingCode)
      : generateTrackingCode());
  }, []);

  const handleReset = () => {
    setShippingInfo({ ...INITIAL_MAIN_ZALO_INFO });
    setTrackingCode(generateTrackingCode());
  };

  const resetExperimentSession = () => {
    setExperimentId(`experiment-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    setExperimentShippingInfo({ ...INITIAL_MAIN_ZALO_INFO });
    setExperimentMessages([{
      id: `experiment-welcome-main-test-${Date.now()}`, sender: 'bot',
      text: MAIN_ZALO_WELCOME,
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    }]);
    setIsExperimentLoading(false);
  };

  const switchWorkspace = (workspace: WorkspaceId) => {
    if (workspace === 'zalo_live') setIsExperimentMode(false);
    else setIsExperimentMode(true);
  };

  const handleSendExperimentMessage = async (userText: string) => {
    const userMsg: ChatMessage = {
      id: `experiment-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sender: 'user', text: userText,
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    };
    const newMessages = [...experimentMessages, userMsg];
    setExperimentMessages(newMessages);
    setIsExperimentLoading(true);
    try {
      const historyPayload = newMessages.map(message => ({ role: message.sender === 'user' ? 'user' : 'model', content: message.text }));
      const data = await (async () => {
          const response = await fetch('/api/express-agent/playground', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ experimentId, messageId: userMsg.id, message: userText, history: historyPayload, currentInfo: experimentShippingInfo, debug: true }),
            signal: AbortSignal.timeout(180_000),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || `Express Agent lỗi HTTP ${response.status}`);
          return result;
        })();
      if (data.shippingInfo) setExperimentShippingInfo(data.shippingInfo);
      if (data.paused && !data.reply) return;
      if (data.suppressed) return;
      setExperimentMessages(previous => [...previous, {
        id: `experiment-bot-${Date.now()}`, sender: 'bot', text: data.reply || 'Bot chưa tạo được phản hồi.',
        timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
        aiTrace: data.aiTrace, replyToId: userMsg.id,
      }]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setExperimentMessages(previous => [...previous, {
        id: `experiment-error-${Date.now()}`, sender: 'bot',
        text: `Không thể kết nối chatbot thử nghiệm. ${message}`,
        timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }), replyToId: userMsg.id,
        aiTrace: { source: 'error', reason: 'EXPERIMENT_CHAT_REQUEST_FAILED', elapsedMs: 0,
          steps: [{ node: 'web_request', status: 'error', reason: 'EXPERIMENT_CHAT_REQUEST_FAILED' }] },
      }]);
    } finally { setIsExperimentLoading(false); }
  };

  const handleSimulateExperimentQuote = (quoteAmountVnd: number) => {
    if (!(experimentShippingInfo.isComplete || experimentShippingInfo.serviceDraft?.ready)) return;
    const now = new Date();
    const reply = `Dạ, bên em xin gửi báo giá cước vận chuyển cho đơn hàng của anh/chị là ${quoteAmountVnd.toLocaleString('vi-VN')}đ ạ. Anh/chị xem mức giá này có phù hợp không để em hỗ trợ tiếp nhé!`;
    const botMessage: ChatMessage = {
      id: `main-test-quote-${Date.now()}`,
      sender: 'bot',
      text: reply,
      timestamp: now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      aiTrace: {
        source: 'rule', reason: 'SIMULATED_OPS_QUOTE', elapsedMs: 0,
        steps: [{ node: 'ops_quote_simulation', status: 'ok', reason: 'SIMULATED_ONLY_NO_EXTERNAL_SEND', detail: { quoteAmountVnd } }],
      },
    };
    setExperimentShippingInfo((current) => ({
      ...current,
      isConfirmed: false,
      nextAction: 'SIMULATED_QUOTE_SENT',
      serviceDraft: {
        ...(current.serviceDraft || { fields: {}, ready: true, missing: [] }),
        ready: true,
        missing: [],
        quoteStatus: 'quoted',
        quoteAmountVnd,
        quoteMarkedAt: now.toISOString(),
        quoteMarkedBy: 'Ops giả lập',
      },
    }));
    setExperimentMessages((previous) => [...previous, botMessage]);
  };

  const handleConfirmOrder = async () => {
    if (shippingInfo.subVertical !== "express" || !shippingInfo.isComplete || shippingInfo.pendingOperation) return;

    const newOrder: OrderRecord = {
      id: `order-${Date.now()}`,
      trackingCode,
      createdAt: new Date().toLocaleString('vi-VN'),
      status: 'created',
      source: 'web',
      customerName: shippingInfo.sender?.name || '',
      customerPhone: shippingInfo.sender?.phone || '',
      shippingInfo,
    };

    setSavedOrders((prev) => [newOrder, ...prev]);
    setIsSuccessOpen(true);

    try {
      await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newOrder),
      });
    } catch (e) {
      console.warn('Failed to save order to PostgreSQL server:', e);
    }
  };

  const handleDeleteOrder = async (id: string) => {
    setSavedOrders((prev) => prev.filter((o) => o.id !== id));
    try {
      await fetch(`/api/orders/${id}`, { method: 'DELETE' });
    } catch (e) {
      console.warn('Failed to delete order from server:', e);
    }
  };

  const handleClearAllOrders = async () => {
    if (window.confirm('Bạn có chắc chắn muốn xóa toàn bộ lịch sử đơn hàng trong Database?')) {
      setSavedOrders([]);
      try {
        await fetch('/api/orders', { method: 'DELETE' });
      } catch (e) {
        console.warn('Failed to clear all orders on server:', e);
      }
    }
  };

  const handleSelectOrderFromHistory = (order: OrderRecord) => {
    setShippingInfo({ ...order.shippingInfo, mainVertical: order.shippingInfo.mainVertical || "chuyen_hang", subVertical: order.shippingInfo.subVertical || "express" });
    setTrackingCode(order.trackingCode);
  };

  const handleLoadOrderFromCrm = (info: any) => {
    if (info) {
      setShippingInfo({ ...INITIAL_SHIPPING_INFO, ...info, ...(info.subVertical || info.mainVertical ? {} : (info.sender?.address || info.receiver?.address || info.cargo?.name ? {mainVertical:"chuyen_hang",subVertical:"express"} : {})) });
      if (info.trackingCode) {
        setTrackingCode(info.trackingCode);
      }
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-100/70 font-sans text-slate-900 selection:bg-blue-500 selection:text-white">
      {/* Top Header */}
      <Header
        hasApiKey={hasApiKey}
        completionRate={shippingInfo.completionRate}
        onReset={handleReset}
        onOpenSamples={() => { switchWorkspace('main_test'); setIsSamplesOpen(true); }}
        onOpenHistory={() => setIsHistoryOpen(true)}
        savedOrdersCount={savedOrders.length}
        onOpenZaloStatus={() => setIsZaloOpen(true)}
        isZaloConnected={isZaloConnected}
        onOpenCrm={() => setIsCrmOpen(true)}
        onOpenDispatch={() => setIsDispatchOpen(true)}
        isAuthRequired={isAuthRequired}
        onOpenAdminLogin={() => setIsAuthOpen(true)}
        onOpenQwenRouter={() => { setIsQwenRouteOpen(true); void refreshQwenRoute(); }}
      />

      {/* Main App Workspace */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-3 sm:p-5 lg:p-6 print:hidden">
        <nav aria-label="Hai vùng chat" className="mb-4 grid grid-cols-1 gap-2 rounded-2xl border border-slate-200 bg-white p-2 shadow-sm sm:grid-cols-2">
          {WORKSPACES.map((workspace) => {
            const active = (isExperimentMode ? 'main_test' : 'zalo_live') === workspace.id;
            return <button
              key={workspace.id}
              type="button"
              aria-pressed={active}
              disabled={isExperimentLoading}
              onClick={() => switchWorkspace(workspace.id)}
              className={'min-h-11 rounded-xl px-3 py-2 text-left text-xs font-semibold transition-colors disabled:cursor-wait disabled:opacity-60 sm:text-sm ' + (active
                ? workspace.id === 'zalo_live' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-violet-700 text-white shadow-sm'
                : 'bg-slate-50 text-slate-700 hover:bg-slate-100')}
            >{workspace.label}</button>;
          })}
        </nav>

        {/* Live Zalo and the isolated Express Agent playground have separate state. */}
        <div className={`grid grid-cols-1 ${isExperimentMode ? 'lg:grid-cols-2' : 'lg:grid-cols-12'} gap-5 h-[calc(100vh-10.5rem)] min-h-[560px]`}>
          <div className={`${isExperimentMode ? 'lg:col-span-1' : 'lg:col-span-7'} h-full flex flex-col min-h-0`}>
            {isExperimentMode ? <ExperimentChatPanel
              messages={experimentMessages}
              isLoading={isExperimentLoading}
              onSendMessage={handleSendExperimentMessage}
              onReset={() => resetExperimentSession()}
            /> : <ZaloLiveChatPanel connected={isZaloConnected} onCustomerChange={handleLiveCustomerChange} />}
          </div>

          {/* Companion panel belongs to the selected area and uses its matching data. */}
          {isExperimentMode ? <div className="lg:col-span-1 h-full min-h-0">
            <MainChatTestContextPanel
              info={experimentShippingInfo}
              onSimulateQuote={handleSimulateExperimentQuote}
              onReset={() => resetExperimentSession()}
            />
          </div> : <div className="lg:col-span-5 h-full flex flex-col min-h-0">
            {shippingInfo.subVertical === "express" ? <WaybillCard
              shippingInfo={shippingInfo}
              onUpdateInfo={handleUpdateShippingInfo}
              onConfirmOrder={handleConfirmOrder}
              onSimulateQuote={handleSimulateQuote}
              trackingCode={trackingCode}
              routingConfig={routingConfig}
            /> : <ServiceDraftCard info={shippingInfo} onReset={handleReset} />}
          </div>}
        </div>
      </main>

      {/* Modals */}
      <SamplePromptsModal
        isOpen={isSamplesOpen}
        onClose={() => setIsSamplesOpen(false)}
        onSelectPrompt={handleSendExperimentMessage}
      />

      <OrderHistoryModal
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        orders={savedOrders}
        onDeleteOrder={handleDeleteOrder}
        onClearAll={handleClearAllOrders}
        onSelectOrder={handleSelectOrderFromHistory}
        routingConfig={routingConfig}
      />

      <SuccessOrderModal
        isOpen={isSuccessOpen}
        onClose={() => setIsSuccessOpen(false)}
        shippingInfo={shippingInfo}
        trackingCode={trackingCode}
        onNewOrder={handleReset}
        routingConfig={routingConfig}
      />

      <ZaloStatusModal
        isOpen={isZaloOpen}
        onClose={() => setIsZaloOpen(false)}
        onStatusUpdate={(connected) => setIsZaloConnected(connected)}
        onRoutingUpdate={(cfg) => setRoutingConfig(cfg)}
      />

      <CrmModal
        isOpen={isCrmOpen}
        onClose={() => setIsCrmOpen(false)}
        onLoadOrderToWaybill={handleLoadOrderFromCrm}
      />

      <DispatchMonitorModal
        isOpen={isDispatchOpen}
        onClose={() => setIsDispatchOpen(false)}
      />

      <AdminAuthModal
        isOpen={isAuthOpen}
        onClose={() => setIsAuthOpen(false)}
        onVerified={() => {
          setIsAuthOpen(false);
          loadProtectedBootstrapData();
        }}
      />

      <QwenRouteModal
        open={isQwenRouteOpen}
        state={qwenRouteState}
        busy={isQwenRouteBusy}
        onSelect={selectQwenTarget}
        onRefresh={refreshQwenRoute}
        onClose={() => setIsQwenRouteOpen(false)}
      />
    </div>
  );
}
