import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageCircle, RefreshCw, Search, Send, UserRound } from 'lucide-react';

type LiveCustomer = {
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

export function ZaloLiveChatPanel({
  connected,
  onCustomerChange,
}: {
  connected: boolean | null;
  onCustomerChange: (customer: LiveCustomer | null) => void;
}) {
  const [customers, setCustomers] = useState<LiveCustomer[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const customerSnapshotRef = useRef('');
  const selectedCustomer = customers.find((customer) => customer.user_id === selectedUserId) || null;

  const loadCustomers = useCallback(async () => {
    setLoadingCustomers(true);
    try {
      const response = await fetch(`/api/crm/customers?search=${encodeURIComponent(search)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data)) return;
      setCustomers(data);
      setSelectedUserId((current) => current && data.some((customer: LiveCustomer) => customer.user_id === current)
        ? current : data[0]?.user_id || '');
    } catch (error) {
      setNotice(`Không tải được danh sách Zalo: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLoadingCustomers(false);
    }
  }, [search]);

  const loadMessages = useCallback(async (userId: string, sessionId?: string) => {
    setLoadingMessages(true);
    try {
      const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      const response = await fetch(`/api/crm/customers/${encodeURIComponent(userId)}/messages${suffix}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (Array.isArray(data)) setMessages(data);
    } catch (error) {
      setNotice(`Không tải được hội thoại: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLoadingMessages(false);
    }
  }, []);

  useEffect(() => {
    void loadCustomers();
    const interval = window.setInterval(() => void loadCustomers(), 5000);
    return () => window.clearInterval(interval);
  }, [loadCustomers]);

  useEffect(() => {
    if (!selectedCustomer) {
      setMessages([]);
      return;
    }
    void loadMessages(selectedCustomer.user_id, selectedCustomer.current_session_id);
    const interval = window.setInterval(() => {
      void loadMessages(selectedCustomer.user_id, selectedCustomer.current_session_id);
    }, 2500);
    return () => window.clearInterval(interval);
  }, [selectedCustomer?.user_id, selectedCustomer?.current_session_id, loadMessages, onCustomerChange]);

  useEffect(() => {
    const snapshotKey = selectedCustomer
      ? `${selectedCustomer.user_id}:${JSON.stringify(selectedCustomer.shipping_info || {})}`
      : '';
    if (customerSnapshotRef.current === snapshotKey) return;
    customerSnapshotRef.current = snapshotKey;
    onCustomerChange(selectedCustomer);
  }, [selectedCustomer, onCustomerChange]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  const orderedMessages = useMemo(() => [...messages].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)), [messages]);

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
      await Promise.all([loadMessages(selectedCustomer.user_id, selectedCustomer.current_session_id), loadCustomers()]);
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
    <section className="flex h-full min-h-0 overflow-hidden rounded-2xl border border-emerald-200 bg-white shadow-sm">
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-slate-50 sm:w-72">
        <div className="border-b border-slate-200 p-3">
          <div className="flex items-center justify-between gap-2">
            <div><h2 className="text-sm font-bold text-slate-900">Hội thoại Zalo thật</h2><p className="text-[11px] text-slate-500">Đồng bộ từ CRM · làm mới 5 giây</p></div>
            <span className={'rounded-full px-2 py-1 text-[10px] font-bold ' + (connected ? 'bg-emerald-100 text-emerald-700' : connected === false ? 'bg-rose-100 text-rose-700' : 'bg-slate-200 text-slate-600')}>{connected ? 'OA online' : connected === false ? 'OA lỗi' : 'Đang kiểm tra'}</span>
          </div>
          <label className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2"><Search className="h-4 w-4 text-slate-400" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tìm khách Zalo" className="min-w-0 flex-1 bg-transparent text-xs outline-hidden" /></label>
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

      <div className="flex min-w-0 flex-1 flex-col">
        {selectedCustomer ? <>
          <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
            <div className="min-w-0"><h3 className="truncate text-sm font-bold text-slate-900">{selectedCustomer.name || selectedCustomer.user_id}</h3><p className="truncate text-[11px] text-slate-500">{selectedCustomer.phone || `Zalo ID: ${selectedCustomer.user_id}`}</p></div>
            <button type="button" onClick={() => void toggleAi()} className={'shrink-0 rounded-lg px-3 py-2 text-xs font-semibold ' + (selectedCustomer.human_takeover ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800')}>{selectedCustomer.human_takeover ? 'Bật lại AI' : 'Tạm dừng AI'}</button>
          </header>
          <div className="flex-1 space-y-3 overflow-y-auto bg-slate-100/70 p-4" aria-live="polite">
            {loadingMessages && orderedMessages.length === 0 && <p className="text-center text-xs text-slate-500">Đang tải hội thoại…</p>}
            {orderedMessages.map((message) => {
              const outbound = message.sender !== 'user';
              return <div key={message.id} className={'flex ' + (outbound ? 'justify-end' : 'justify-start')}>
                <div className={'max-w-[84%] rounded-2xl px-3.5 py-2.5 shadow-xs ' + (message.sender === 'agent' ? 'border border-amber-200 bg-amber-50' : outbound ? 'bg-blue-600 text-white' : 'border border-slate-200 bg-white')}>
                  {message.sender === 'agent' && <p className="mb-1 text-[10px] font-bold text-amber-800">{message.sender_name || 'Nhân viên'}</p>}
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.message_text}</p>
                  <p className={'mt-1 text-[10px] ' + (outbound && message.sender !== 'agent' ? 'text-blue-100' : 'text-slate-400')}>{new Date(message.created_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</p>
                </div>
              </div>;
            })}
            <div ref={endRef} />
          </div>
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
