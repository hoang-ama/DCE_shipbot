import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MessageCircle, RefreshCw, Search, Send, UserRound } from 'lucide-react';

export type LiveCustomer = {
  user_id: string;
  name?: string;
  phone?: string;
  last_message?: string;
  last_interaction?: string;
  human_takeover?: boolean;
  current_session_id?: string;
  shipping_info?: any;
};

type LiveMessage = {
  id: number | string;
  user_id: string;
  session_id?: string;
  sender: 'user' | 'bot' | 'agent';
  sender_name?: string;
  message_text: string;
  created_at: string;
};

function sameMessages(previous: LiveMessage[], next: LiveMessage[]): boolean {
  if (previous.length !== next.length) return false;
  return previous.every((message, index) => {
    const other = next[index];
    return message.id === other.id &&
      message.user_id === other.user_id &&
      message.session_id === other.session_id &&
      message.sender === other.sender &&
      message.sender_name === other.sender_name &&
      message.message_text === other.message_text &&
      message.created_at === other.created_at;
  });
}

function orderMessages(input: LiveMessage[]): LiveMessage[] {
  return input.map((message, index) => ({ message, index }))
    .sort((a, b) => Date.parse(a.message.created_at) - Date.parse(b.message.created_at) || a.index - b.index)
    .map(({ message }) => message);
}

type MessageSnapshot = { key: string; messages: LiveMessage[] };
type ScrollAnchor = { messageId: string; offset: number };

export function ZaloLiveChatPanel({
  connected,
  onCustomerChange,
}: {
  connected: boolean | null;
  onCustomerChange: (customer: LiveCustomer | null) => void;
}) {
  const [customers, setCustomers] = useState<LiveCustomer[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [messageSnapshot, setMessageSnapshot] = useState<MessageSnapshot>({ key: '', messages: [] });
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const messageScrollRef = useRef<HTMLDivElement>(null);
  const messageSnapshotRef = useRef(messageSnapshot);
  messageSnapshotRef.current = messageSnapshot;
  const nearBottomRef = useRef(true);
  const lastScrolledConversationRef = useRef<string | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const activeConversationKeyRef = useRef('');
  const messageGenerationRef = useRef(0);
  const messageRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const customerSnapshotRef = useRef('');
  const selectedCustomer = customers.find((customer) => customer.user_id === selectedUserId) || null;
  const conversationKey = selectedCustomer
    ? JSON.stringify([selectedCustomer.user_id, selectedCustomer.current_session_id || ''])
    : '';
  const messages = messageSnapshot.key === conversationKey ? messageSnapshot.messages : [];

  const loadCustomers = useCallback(async (signal?: AbortSignal) => {
    if (!customers.length) setLoadingCustomers(true);
    try {
      const response = await fetch(`/api/crm/customers?search=${encodeURIComponent(search)}`, { cache: 'no-store', signal });
      if (response.status === 401) {
        if (!signal?.aborted) setAuthNotice('Không có quyền truy cập CRM (HTTP 401).');
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data) || signal?.aborted) return;
      setCustomers(data);
      setSelectedUserId((current) => current && data.some((customer: LiveCustomer) => customer.user_id === current)
        ? current : data[0]?.user_id || '');
      setAuthNotice('');
    } catch (error) {
      if (!signal?.aborted) setNotice(`Không tải được danh sách Zalo: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!signal?.aborted) setLoadingCustomers(false);
    }
  }, [customers.length, search]);

  const loadMessages = useCallback(async (userId: string, sessionId: string | undefined, key: string, generation: number, signal: AbortSignal) => {
    const isCurrent = () => !signal.aborted && generation === messageGenerationRef.current && activeConversationKeyRef.current === key;
    try {
      const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      const response = await fetch(`/api/crm/customers/${encodeURIComponent(userId)}/messages${suffix}`, { cache: 'no-store', signal });
      if (!isCurrent()) return;
      if (response.status === 401) {
        setAuthNotice('Không có quyền truy cập hội thoại CRM (HTTP 401). Hãy kiểm tra xác thực quản trị; đây không phải kết luận về token Zalo.');
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!isCurrent() || !Array.isArray(data)) return;
      const next = orderMessages(data as LiveMessage[]);
      const previous = messageSnapshotRef.current;
      if (previous.key === key && sameMessages(previous.messages, next)) return;
      const element = messageScrollRef.current;
      if (previous.key === key && element && !nearBottomRef.current) {
        const box = element.getBoundingClientRect();
        const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]'))
          .find((item) => item.getBoundingClientRect().bottom > box.top);
        if (anchor) scrollAnchorRef.current = { messageId: anchor.dataset.messageId || '', offset: anchor.getBoundingClientRect().top - box.top };
      }
      const snapshot = { key, messages: next };
      messageSnapshotRef.current = snapshot;
      setMessageSnapshot(snapshot);
      setAuthNotice('');
    } catch (error) {
      if (isCurrent()) setNotice(`Không tải được hội thoại: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try { await loadCustomers(controller.signal); }
      finally { inFlight = false; }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 5000);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [loadCustomers]);

  useEffect(() => {
    const generation = ++messageGenerationRef.current;
    activeConversationKeyRef.current = conversationKey;
    scrollAnchorRef.current = null;
    nearBottomRef.current = true;
    lastScrolledConversationRef.current = null;
    if (messageSnapshotRef.current.key !== conversationKey) {
      const emptySnapshot = { key: conversationKey, messages: [] };
      messageSnapshotRef.current = emptySnapshot;
      setMessageSnapshot(emptySnapshot);
    }
    if (!selectedCustomer) {
      setLoadingMessages(false);
      messageRefreshRef.current = null;
      return;
    }
    const controller = new AbortController();
    let inFlight = false;
    let firstLoad = true;
    setLoadingMessages(true);
    const refresh = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        await loadMessages(selectedCustomer.user_id, selectedCustomer.current_session_id, conversationKey, generation, controller.signal);
      } finally {
        inFlight = false;
        if (firstLoad && !controller.signal.aborted && generation === messageGenerationRef.current) {
          firstLoad = false;
          setLoadingMessages(false);
        }
      }
    };
    messageRefreshRef.current = refresh;
    void refresh();
    const interval = window.setInterval(() => void refresh(), 2500);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      if (messageRefreshRef.current === refresh) messageRefreshRef.current = null;
    };
  }, [conversationKey, selectedCustomer?.user_id, selectedCustomer?.current_session_id, loadMessages]);

  useEffect(() => {
    const snapshotKey = selectedCustomer
      ? JSON.stringify([selectedCustomer.user_id, selectedCustomer.current_session_id || '', selectedCustomer.shipping_info || {}])
      : '';
    if (customerSnapshotRef.current === snapshotKey) return;
    customerSnapshotRef.current = snapshotKey;
    onCustomerChange(selectedCustomer);
  }, [selectedCustomer, onCustomerChange]);

  const orderedMessages = messages;
  const SCROLL_THRESHOLD = 80;

  function handleMessageScroll() {
    const element = messageScrollRef.current;
    if (!element) return;
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    nearBottomRef.current = remaining <= SCROLL_THRESHOLD;
    if (nearBottomRef.current) scrollAnchorRef.current = null;
  }

  useLayoutEffect(() => {
    const element = messageScrollRef.current;
    if (!element || !conversationKey || !orderedMessages.length) return;
    const firstLoad = lastScrolledConversationRef.current !== conversationKey;
    if (firstLoad || nearBottomRef.current) {
      element.scrollTop = element.scrollHeight;
      nearBottomRef.current = true;
      scrollAnchorRef.current = null;
    } else if (scrollAnchorRef.current?.messageId) {
      const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]'))
        .find((item) => item.dataset.messageId === scrollAnchorRef.current?.messageId);
      if (anchor) {
        const containerTop = element.getBoundingClientRect().top;
        const currentOffset = anchor.getBoundingClientRect().top - containerTop;
        element.scrollTop += currentOffset - scrollAnchorRef.current.offset;
      }
      scrollAnchorRef.current = null;
    }
    lastScrolledConversationRef.current = conversationKey;
  }, [conversationKey, orderedMessages]);

  const sendMessage = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedCustomer || !draft.trim() || sending) return;
    setSending(true);
    setNotice('');
    try {
      const response = await fetch(`/api/crm/customers/${encodeURIComponent(selectedCustomer.user_id)}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: draft.trim(), agentName: 'Tư vấn viên (Khung chat chính)' }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || `HTTP ${response.status}`);
      setDraft('');
      setNotice('Đã gửi tin thật qua Zalo OA. AI tạm dừng để nhân viên tiếp quản phiên này.');
      await Promise.all([messageRefreshRef.current?.() ?? Promise.resolve(), loadCustomers()]);
    } catch (error) {
      setNotice(`Gửi Zalo thất bại: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSending(false);
    }
  };

  const toggleAi = async () => {
    if (!selectedCustomer) return;
    try {
      const response = await fetch(`/api/crm/customers/${encodeURIComponent(selectedCustomer.user_id)}/ai-toggle`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ humanTakeover: !selectedCustomer.human_takeover }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || `HTTP ${response.status}`);
      setNotice(data.humanTakeover ? 'Đã tạm dừng AI cho khách này.' : 'Đã bật lại AI cho khách này.');
      await loadCustomers();
    } catch (error) {
      setNotice(`Không đổi được trạng thái AI: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <section className="flex h-full min-h-0 min-w-0 overflow-hidden rounded-2xl border border-emerald-200 bg-white shadow-sm">
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-slate-50 sm:w-72">
        <div className="border-b border-slate-200 p-3">
          <div className="flex items-center justify-between gap-2">
            <div><h2 className="text-sm font-bold text-slate-900">Hội thoại Zalo thật</h2><p className="text-[11px] text-slate-500">Đồng bộ từ CRM · làm mới 5 giây</p></div>
            <span className={'rounded-full px-2 py-1 text-[10px] font-bold ' + (connected ? 'bg-emerald-100 text-emerald-700' : connected === false ? 'bg-rose-100 text-rose-700' : 'bg-slate-200 text-slate-600')}>{connected ? 'OA online' : connected === false ? 'OA lỗi' : 'Đang kiểm tra'}</span>
          </div>
          <label className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2"><Search className="h-4 w-4 text-slate-400" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tìm khách Zalo" className="min-w-0 flex-1 bg-transparent text-xs outline-hidden" /></label>
          {authNotice && <p role="alert" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-[11px] leading-relaxed text-amber-900">{authNotice}</p>}
          {notice && !selectedCustomer && <p role="status" className="mt-2 rounded-lg border border-rose-200 bg-rose-50 p-2 text-[11px] leading-relaxed text-rose-800">{notice}</p>}
        </div>
        <div className="flex-1 overflow-y-auto">
          {loadingCustomers && customers.length === 0 && <p className="p-4 text-xs text-slate-500">Đang tải khách hàng…</p>}
          {!loadingCustomers && customers.length === 0 && <div className="p-5 text-center text-xs text-slate-500"><MessageCircle className="mx-auto mb-2 h-5 w-5" />Chưa có hội thoại CRM.</div>}
          {customers.map((customer) => <button key={customer.user_id} type="button" onClick={() => setSelectedUserId(customer.user_id)} className={'w-full border-b border-slate-100 px-3 py-3 text-left hover:bg-white ' + (selectedUserId === customer.user_id ? 'bg-blue-50 ring-1 ring-inset ring-blue-200' : '')}>
            <span className="flex items-center justify-between gap-2"><span className="truncate text-xs font-bold text-slate-800">{customer.name || `Khách ${customer.user_id.slice(-4)}`}</span><span className={'h-2 w-2 shrink-0 rounded-full ' + (customer.human_takeover ? 'bg-amber-500' : 'bg-emerald-500')} title={customer.human_takeover ? 'AI tạm dừng' : 'AI đang hoạt động'} /></span>
            <span className="mt-1 block truncate text-[10px] text-slate-500">{customer.phone || customer.last_message || customer.user_id}</span>
            <span className="mt-1 block truncate text-[10px] text-slate-400">{customer.last_message || 'Chưa có nội dung'}</span>
          </button>)}
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selectedCustomer ? <>
          <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
            <div className="min-w-0"><h3 className="truncate text-sm font-bold text-slate-900">{selectedCustomer.name || selectedCustomer.user_id}</h3><p className="truncate text-[11px] text-slate-500">{selectedCustomer.phone || `Zalo ID: ${selectedCustomer.user_id}`}</p></div>
            <button type="button" onClick={() => void toggleAi()} className={'shrink-0 rounded-lg px-3 py-2 text-xs font-semibold ' + (selectedCustomer.human_takeover ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800')}>{selectedCustomer.human_takeover ? 'Bật lại AI' : 'Tạm dừng AI'}</button>
          </header>
          <div ref={messageScrollRef} onScroll={handleMessageScroll} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-slate-100/70 p-4" aria-live="polite">
            {loadingMessages && orderedMessages.length === 0 && <p className="text-center text-xs text-slate-500">Đang tải hội thoại…</p>}
            {orderedMessages.map((message) => {
              const outbound = message.sender !== 'user';
              return <div key={message.id} data-message-id={String(message.id)} className={'flex ' + (outbound ? 'justify-end' : 'justify-start')}>
                <div className={'max-w-[84%] rounded-2xl px-3.5 py-2.5 shadow-xs ' + (message.sender === 'agent' ? 'border border-amber-200 bg-amber-50' : outbound ? 'bg-blue-600 text-white' : 'border border-slate-200 bg-white')}>
                  {message.sender === 'agent' && <p className="mb-1 text-[10px] font-bold text-amber-800">{message.sender_name || 'Nhân viên'}</p>}
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.message_text}</p>
                  <p className={'mt-1 text-[10px] ' + (outbound && message.sender !== 'agent' ? 'text-blue-100' : 'text-slate-400')}>{new Date(message.created_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</p>
                </div>
              </div>;
            })}
          </div>
          {authNotice && <p role="alert" className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">{authNotice}</p>}
          {notice && <p className="border-t border-slate-100 bg-slate-50 px-4 py-2 text-xs text-slate-600">{notice}</p>}
          <form onSubmit={sendMessage} className="border-t border-slate-200 p-3">
            <p className="mb-2 text-[10px] text-amber-800">Gửi tin tại đây sẽ gửi thật qua OA và chuyển phiên sang nhân viên.</p>
            <div className="flex gap-2"><input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={connected ? 'Nhập tin nhắn gửi khách thật…' : 'OA chưa kết nối'} disabled={!connected || sending} className="min-w-0 flex-1 rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-hidden focus:border-blue-400 disabled:bg-slate-100" /><button type="submit" disabled={!connected || sending || !draft.trim()} aria-label="Gửi tin Zalo thật" className="rounded-xl bg-blue-600 px-3 text-white disabled:opacity-40"><Send className="h-4 w-4" /></button></div>
          </form>
        </> : <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-slate-500"><UserRound className="h-9 w-9 text-slate-300" /><h3 className="mt-3 font-semibold text-slate-700">Chọn hội thoại Zalo</h3><p className="mt-1 max-w-sm text-sm">Tin nhắn khách thật và phản hồi tự động sẽ xuất hiện tại đây.</p><button type="button" onClick={() => void loadCustomers()} className="mt-4 inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold"><RefreshCw className="h-3.5 w-3.5" />Tải lại</button></div>}
      </div>
    </section>
  );
}
