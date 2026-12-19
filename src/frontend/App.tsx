/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useState, useEffect, useRef } from 'react';
import { Header } from './components/Header';
import { ExperimentChatPanel } from './components/experiment/ExperimentChatPanel';
import { ExpressBasicContextPanel } from './components/experiment/ExpressBasicContextPanel';
import { type ExpressBasicQuoteView } from './components/express-basic/ExpressBasicContextView';
import { ZaloExpressContextPanel } from './components/express-basic/ZaloExpressContextPanel';
import { PanelErrorBoundary } from './components/common/PanelErrorBoundary';
import type { ExpressFormInput, FormValidationResult } from '../modules/forms/express/types';
import { ZaloLiveChatPanel, type LiveCustomer } from './components/ZaloLiveChatPanel';
import { SamplePromptsModal } from './components/SamplePromptsModal';
import { OrderHistoryModal } from './components/OrderHistoryModal';
import { SuccessOrderModal } from './components/SuccessOrderModal';
import { ZaloStatusModal } from './components/ZaloStatusModal';
import { CrmModal } from './components/CrmModal';
import { TestSessionsModal } from './components/TestSessionsModal';
import { DispatchMonitorModal } from './components/DispatchMonitorModal';
import { expressBasicQuoteChatMessageId, expressBasicQuoteChatMessagePrefix, isCurrentExpressBasicQuote, shouldAppendExpressBasicQuoteMessage, shouldSyncExpressBasicQuoteToChat } from './utils/express-basic-quote-sync';
import type { ExpressBasicQuoteSessionIdentity } from './utils/express-basic-quote-sync';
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
const EXPRESS_BASIC_WELCOME = 'Xin chào! Đây là khung thử nghiệm Đi Chung Express.';
type ExpressBasicView = { formSent: boolean; closed: boolean; intent: string | null; draft: ExpressFormInput; draftVersion: number; experimentId?: string; sessionId?: string; validation?: FormValidationResult; quoteHistory?: ExpressBasicQuoteView[] };
const EMPTY_EXPRESS_DRAFT: ExpressFormInput = { pickup: '', destination: '', items: [], deliveryTime: '', notes: '' };
const EMPTY_EXPRESS_BASIC_VIEW: ExpressBasicView = { formSent: false, closed: false, intent: null, draft: EMPTY_EXPRESS_DRAFT, draftVersion: 0, quoteHistory: [] };
const INITIAL_MAIN_ZALO_INFO: ShippingInfo = { ...INITIAL_SHIPPING_INFO, mainVertical: 'chuyen_hang', subVertical: 'express' };
function normalizeLegacyShippingInfo(info: Partial<ShippingInfo> & Record<string, any>): ShippingInfo {
  const base = INITIAL_SHIPPING_INFO;
  const cargo: Partial<ShippingInfo['cargo']> = info.cargo && typeof info.cargo === 'object' ? info.cargo : {};
  const dimensions: Partial<ShippingInfo['cargo']['dimensions']> = cargo.dimensions && typeof cargo.dimensions === 'object' ? cargo.dimensions : {};
  return {
    ...base,
    ...info,
    sender: { ...base.sender, ...(info.sender && typeof info.sender === 'object' ? info.sender : {}) },
    receiver: { ...base.receiver, ...(info.receiver && typeof info.receiver === 'object' ? info.receiver : {}) },
    cargo: {
      ...base.cargo,
      ...cargo,
      dimensions: {
        ...base.cargo.dimensions,
        ...dimensions,
        raw: typeof dimensions.raw === 'string' ? dimensions.raw : '',
      },
    },
  };
}
type WorkspaceId = 'zalo_live' | 'main_test';

const WORKSPACES: Array<{ id: WorkspaceId; label: string }> = [
  { id: 'zalo_live', label: '1 · Chat chính · Zalo thật' },
  { id: 'main_test', label: 'Chat chính thử nghiệm · Express Basic' },
];

export default function App() {
  const [shippingInfo, setShippingInfo] = useState<ShippingInfo>(INITIAL_MAIN_ZALO_INFO);
  const [isExperimentMode, setIsExperimentMode] = useState(false);
  const [experimentMessages, setExperimentMessages] = useState<ChatMessage[]>([{
    id: 'experiment-welcome', sender: 'bot', text: EXPRESS_BASIC_WELCOME,
    timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
  }]);
  const [isExperimentLoading, setIsExperimentLoading] = useState(false);
  const [experimentId, setExperimentId] = useState(() => `experiment-${Date.now()}`);
  const experimentIdentityRef = useRef<ExpressBasicQuoteSessionIdentity>({ experimentId, sessionId: '', draftVersion: 0 });
  const [expressBasicView, setExpressBasicView] = useState<ExpressBasicView>({ ...EMPTY_EXPRESS_BASIC_VIEW, draft: { ...EMPTY_EXPRESS_DRAFT } });
  const [liveCustomer, setLiveCustomer] = useState<LiveCustomer | null>(null);
  const [trackingCode, setTrackingCode] = useState<string>(generateTrackingCode());
  const [hasApiKey, setHasApiKey] = useState<boolean>(true);

  // Modals state
  const [isSamplesOpen, setIsSamplesOpen] = useState<boolean>(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState<boolean>(false);
  const [isSuccessOpen, setIsSuccessOpen] = useState<boolean>(false);
  const [isZaloOpen, setIsZaloOpen] = useState<boolean>(false);
  const [isZaloConnected, setIsZaloConnected] = useState<boolean | null>(null);
  const [isCrmOpen, setIsCrmOpen] = useState<boolean>(false);
  const [isTestSessionsOpen, setIsTestSessionsOpen] = useState<boolean>(false);
  const [isDispatchOpen, setIsDispatchOpen] = useState<boolean>(false);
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

  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const loadBootstrapData = () => {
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

  // Remove the obsolete browser credential once; no passcode is read or sent by this UI.
  useEffect(() => {
    try {
      localStorage.removeItem('dce_admin_passcode_v1');
    } catch {
      // Ignore unavailable browser storage.
    }
  }, []);

  // Load health and bootstrap data. Production admin APIs are controlled by the server access boundary.
  useEffect(() => {
    fetch('/api/health')
      .then((res) => res.json())
      .then((data) => {
        setHasApiKey(data.hasApiKey);
      })
      .catch((err) => {
        console.warn('Could not contact /api/health:', err);
      });

    loadBootstrapData();
  }, []);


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
    const quoteText = `Dạ, bên em xin gửi báo giá cước vận chuyển cho đơn hàng của anh/chị là ${quoteAmountVnd.toLocaleString('vi-VN')}đ ạ. Anh/chị xem mức giá này có phù hợp không để em hỗ trợ tiếp nhé!`;
    const now = new Date();
    const simulatedMessage: ChatMessage = {
      id: `bot-simulated-quote-${Date.now()}`,
      sender: 'bot',
      text: quoteText,
      timestamp: now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      aiTrace: {
        source: 'rule',
        reason: 'SIMULATED_OPS_QUOTE',
        elapsedMs: 0,
        steps: [{ node: 'ops_quote_simulation', status: 'ok', reason: 'SIMULATED_ONLY_NO_EXTERNAL_SEND', detail: { quoteAmountVnd } }],
      },
    };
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
    setMessages((previous) => [...previous, simulatedMessage]);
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

  const handleLiveCustomerChange = useCallback((customer: LiveCustomer | null) => {
    setLiveCustomer(customer);
  }, []);

  const handleReset = () => {
    setTrackingCode(generateTrackingCode());
  };

  const resetExperimentSession = () => {
    if (experimentId) {
      void fetch('/api/express-basic/session/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ experimentId }),
      }).catch(() => undefined);
    }
    const nextExperimentId = `experiment-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    experimentIdentityRef.current = { experimentId: nextExperimentId, sessionId: '', draftVersion: 0 };
    setExperimentId(nextExperimentId);
    setExpressBasicView({ ...EMPTY_EXPRESS_BASIC_VIEW, draft: { ...EMPTY_EXPRESS_DRAFT, items: [] } });
    setExperimentMessages([{
      id: `experiment-welcome-main_test-${Date.now()}`, sender: 'bot',
      text: EXPRESS_BASIC_WELCOME,
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    }]);
    setIsExperimentLoading(false);
  };

  const switchWorkspace = (workspace: WorkspaceId) => {
    if (isExperimentLoading) return;
    setIsExperimentMode(workspace === 'main_test');
  };

  const handleSendExperimentMessage = async (userText: string) => {
    const requestExperimentId = experimentId;
    const userMsg: ChatMessage = {
      id: `experiment-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sender: 'user', text: userText,
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    };
    const newMessages = [...experimentMessages, userMsg];
    setExperimentMessages(newMessages);
    setIsExperimentLoading(true);
    try {
      const data = await (async () => {
          const response = await fetch('/api/express-basic/playground', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ experimentId: requestExperimentId, messageId: userMsg.id, message: userText }),
            signal: AbortSignal.timeout(180_000),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || `Express Basic lỗi HTTP ${response.status}`);
          return result;
        })();
      if (experimentIdentityRef.current.experimentId !== requestExperimentId || data.experimentId !== requestExperimentId) return;
      const returnedSessionId = typeof data.sessionId === 'string' ? data.sessionId : experimentIdentityRef.current.sessionId;
      const returnedDraftVersion = Number.isInteger(data.draftVersion) ? data.draftVersion : experimentIdentityRef.current.draftVersion;
      const sessionChanged = Boolean(returnedSessionId && experimentIdentityRef.current.sessionId && returnedSessionId !== experimentIdentityRef.current.sessionId);
      const draftVersionChanged = Boolean(returnedSessionId && returnedSessionId === experimentIdentityRef.current.sessionId
        && returnedDraftVersion !== experimentIdentityRef.current.draftVersion);
      if (sessionChanged || draftVersionChanged) {
        const oldPrefix = expressBasicQuoteChatMessagePrefix(requestExperimentId, experimentIdentityRef.current.sessionId);
        setExperimentMessages((previous) => previous.filter((message) => !message.id.startsWith(oldPrefix)));
      }
      experimentIdentityRef.current = { experimentId: requestExperimentId, sessionId: returnedSessionId || '', draftVersion: returnedDraftVersion };
      const responseQuote = data.quote as ExpressBasicQuoteView | undefined;
      setExpressBasicView((previous) => ({ formSent: Boolean(data.formSent), closed: Boolean(data.closed), intent: data.intent || null,
        experimentId: requestExperimentId, sessionId: returnedSessionId || undefined, draft: data.draft || previous.draft,
        draftVersion: returnedDraftVersion, validation: data.validation,
        quoteHistory: responseQuote ? [...(sessionChanged ? [] : previous.quoteHistory || []).filter((quote) => quote.quoteVersion !== responseQuote.quoteVersion), responseQuote] : sessionChanged ? [] : previous.quoteHistory }));
      if (data.paused && !data.reply) return;
      if (data.suppressed || typeof data.reply !== 'string' || !data.reply.trim()) return;
      const isQuoteReply = Boolean(responseQuote && returnedSessionId && shouldSyncExpressBasicQuoteToChat(responseQuote)
        && responseQuote.draftVersion === returnedDraftVersion);
      const botMessageId = isQuoteReply ? expressBasicQuoteChatMessageId(requestExperimentId, responseQuote!.quoteVersion, returnedSessionId) : `experiment-bot-${Date.now()}`;
      setExperimentMessages(previous => isQuoteReply && !shouldAppendExpressBasicQuoteMessage(previous.map((message) => message.id), botMessageId) ? previous : [...previous, {
        id: botMessageId, sender: 'bot', text: data.reply,
        timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
        aiTrace: data.aiTrace, replyToId: userMsg.id, ...(typeof data.formPath === 'string' && /^\/form\/express\?t=[a-f0-9]{64}$/u.test(data.formPath) ? { formPath: data.formPath } : {}),
      }]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Express Basic Playground] Request failed:', message);
    } finally { setIsExperimentLoading(false); }
  };

  const handleExperimentDraftUpdate = (next: Partial<ExpressBasicView>) => {
    const current = experimentIdentityRef.current;
    if (current.experimentId !== experimentId) return;
    if (typeof next.sessionId === 'string' && Number.isInteger(next.draftVersion)) {
      const sessionChanged = Boolean(current.sessionId && current.sessionId !== next.sessionId);
      const draftChanged = Boolean(current.sessionId && current.sessionId === next.sessionId && current.draftVersion !== next.draftVersion);
      if (sessionChanged || draftChanged) {
        const oldPrefix = expressBasicQuoteChatMessagePrefix(experimentId, current.sessionId);
        setExperimentMessages((previous) => previous.filter((message) => !message.id.startsWith(oldPrefix)));
      }
      experimentIdentityRef.current = { experimentId, sessionId: next.sessionId, draftVersion: next.draftVersion as number };
    }
    setExpressBasicView((previous) => ({ ...previous, ...next }));
  };

  const handleExpressBasicQuoteAvailable = (quote: ExpressBasicQuoteView, identity: ExpressBasicQuoteSessionIdentity) => {
    if (!isCurrentExpressBasicQuote(quote, identity, experimentIdentityRef.current)) return;
    const id = expressBasicQuoteChatMessageId(identity.experimentId, quote.quoteVersion, identity.sessionId);
    setExperimentMessages((previous) => shouldAppendExpressBasicQuoteMessage(previous.map((message) => message.id), id) ? [...previous, {
      id, sender: 'bot', text: quote.reply,
      timestamp: new Date(quote.createdAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      aiTrace: { source: 'rule', reason: `EXPRESS_BASIC_${quote.source}_QUOTE_SYNC`, architecture: 'EXPRESS_BASIC', replySource: 'RULE_BASE', intent: 'INQUIRY', elapsedMs: 0, steps: [{ node: 'quote_workflow_sync', status: 'ok', reason: 'SESSION_DRAFT_VERSION_AND_QUOTE_DEDUPLICATED', detail: { experimentId: identity.experimentId, sessionId: identity.sessionId, quoteVersion: quote.quoteVersion, draftVersion: quote.draftVersion, source: quote.source } }] },
    }] : previous);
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
    setShippingInfo({ ...normalizeLegacyShippingInfo(order.shippingInfo as Partial<ShippingInfo> & Record<string, any>), mainVertical: order.shippingInfo.mainVertical || "chuyen_hang", subVertical: order.shippingInfo.subVertical || "express" });
    setTrackingCode(order.trackingCode);
    const systemNotice: ChatMessage = {
      id: `sys-${Date.now()}`,
      sender: 'system',
      text: `Đã tải lại đơn hàng mã ${order.trackingCode}`,
      timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
    };
    setMessages((prev) => [...prev, systemNotice]);
  };

  const handleLoadOrderFromCrm = (info: any) => {
    if (info) {
      if (info.expressBasic === true) return;
      const normalizedInfo = normalizeLegacyShippingInfo(info);
      if (!info.subVertical && !info.mainVertical && (info.sender?.address || info.receiver?.address || info.cargo?.name)) {
        normalizedInfo.mainVertical = 'chuyen_hang';
        normalizedInfo.subVertical = 'express';
      }
      setShippingInfo(normalizedInfo);
      if (info.trackingCode) {
        setTrackingCode(info.trackingCode);
      }
      const systemNotice: ChatMessage = {
        id: `sys-${Date.now()}`,
        sender: 'system',
        text: `Đã nạp dữ liệu đơn hàng từ khách hàng Zalo vào Phiếu Vận Đơn!`,
        timestamp: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, systemNotice]);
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
        onOpenTestSessions={() => setIsTestSessionsOpen(true)}
        onOpenDispatch={() => setIsDispatchOpen(true)}
      />

      {/* Main App Workspace */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-3 sm:p-5 lg:p-6 print:hidden">
        <nav aria-label="Khu vực chat" className="mb-4 grid grid-cols-1 gap-2 rounded-2xl sm:grid-cols-3 border border-slate-200 bg-white p-2 shadow-sm">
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
          <a href="/call-monitoring/" className="flex min-h-11 items-center rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-800 transition-colors hover:bg-sky-100 sm:text-sm">Call Monitoring</a>
        </nav>

        {/* Each workspace has its own chat context; only workspace 1 reads/sends CRM messages. */}
        <div className={`grid grid-cols-1 ${isExperimentMode ? 'lg:grid-cols-2' : 'lg:grid-cols-12'} gap-5 h-[calc(100vh-10.5rem)] min-h-[560px]`}>
          <div className={`${isExperimentMode ? 'lg:col-span-1' : 'lg:col-span-7'} h-full flex flex-col min-h-0`}>
            {isExperimentMode ? <PanelErrorBoundary key="experiment-chat"><ExperimentChatPanel
              messages={experimentMessages}
              isLoading={isExperimentLoading}
              onSendMessage={handleSendExperimentMessage}
              onReset={() => resetExperimentSession()}
              closed={expressBasicView.closed}
            /></PanelErrorBoundary> : <PanelErrorBoundary key="zalo-live-chat"><ZaloLiveChatPanel connected={isZaloConnected} onCustomerChange={handleLiveCustomerChange} /></PanelErrorBoundary>}
          </div>

          {/* Companion panel belongs to the selected area and uses its matching data. */}
          {isExperimentMode ? <div className="lg:col-span-1 h-full min-h-0">
            <PanelErrorBoundary key={`experiment-context-${experimentId}`}><ExpressBasicContextPanel
              key={experimentId}
              experimentId={experimentId}
              state={expressBasicView}
              onDraftUpdate={handleExperimentDraftUpdate}
              onReset={resetExperimentSession}
              onQuoteAvailable={handleExpressBasicQuoteAvailable}
            /></PanelErrorBoundary>
          </div> : <div className="lg:col-span-5 h-full flex flex-col min-h-0">
            {liveCustomer ? <PanelErrorBoundary key={JSON.stringify([liveCustomer.user_id, liveCustomer.current_session_id || ''])}>
              {liveCustomer.current_session_id ? <ZaloExpressContextPanel
                userId={liveCustomer.user_id}
                conversationSessionId={liveCustomer.current_session_id}
              /> : <section className="flex h-full items-center justify-center rounded-2xl border bg-white p-6"><p className="text-sm text-slate-500">Khách hàng chưa có phiên Express Basic.</p></section>}
            </PanelErrorBoundary> : <section className="flex h-full items-center justify-center rounded-2xl border bg-white p-6"><p className="text-sm text-slate-500">Chọn khách hàng để xem thông tin vận chuyển.</p></section>}
          </div>}
        </div>
      </main>

      {/* Modals */}
      <SamplePromptsModal
        isOpen={isSamplesOpen}
        onClose={() => setIsSamplesOpen(false)}
        onSelectPrompt={(prompt) => { setIsExperimentMode(true); void handleSendExperimentMessage(prompt); }}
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

      <TestSessionsModal isOpen={isTestSessionsOpen} onClose={() => setIsTestSessionsOpen(false)} />

      <DispatchMonitorModal
        isOpen={isDispatchOpen}
        onClose={() => setIsDispatchOpen(false)}
      />

    </div>
  );
}
