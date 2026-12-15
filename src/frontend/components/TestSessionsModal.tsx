import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock3, Copy, RefreshCw, Workflow, X } from 'lucide-react';
import { copyTraceText } from '../trace-copy';

type TestSession = {
  id: string; customerId: string; createdAt: number; expiresAt: number; expiresInMs: number;
  customerMessageCount: number; consecutiveSpamCount: number; isPaused: boolean; pauseReason: string | null;
};
type TestTraceEvent = {
  id: string; source: 'CHAT' | 'FORM' | 'CONTROL'; timestamp: number;
  customerMessage?: string; botReply?: string;
  deliveryStatus: 'SENT' | 'NOT_SENT' | 'SUPPRESSED' | 'UNKNOWN' | 'NOT_APPLICABLE';
  aiTrace?: unknown; detail?: unknown;
};
type SessionDetail = TestSession & {
  messages: Array<{ role: 'user' | 'model'; content: string; timestamp: number; aiTrace?: unknown }>;
  traceEvents: TestTraceEvent[];
  express: null | { draft: unknown; validation: unknown; quoteHistory: unknown[]; draftVersion: number; status: string };
};

function pretty(value: unknown): string { return JSON.stringify(value, null, 2) || 'Chưa có dữ liệu'; }

export function TestSessionsModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [sessions, setSessions] = useState<TestSession[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState('');
  const [showTrace, setShowTrace] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [now, setNow] = useState(Date.now());
  const modalRef = useRef<HTMLDivElement>(null);
  const detailRequestRef = useRef(0);

  const loadSessions = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/crm/test-sessions', { cache: 'no-store', signal });
      if (!response.ok) throw new Error(`Không tải được danh sách (${response.status})`);
      const data: unknown = await response.json();
      const list = Array.isArray(data) ? data as TestSession[] : [];
      if (signal?.aborted) return;
      setSessions(list);
      setSelectedId((current) => current && list.some((session) => session.id === current) ? current : list[0]?.id || '');
      setError('');
    } catch (e) {
      if (signal?.aborted) return;
      setError(e instanceof Error ? e.message : 'Không tải được dữ liệu.');
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    void loadSessions(controller.signal);
    const timer = window.setInterval(() => { void loadSessions(controller.signal); }, 3000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [isOpen, loadSessions]);

  useEffect(() => {
    setDetail(null);
    setShowTrace(false);
    setCopyFeedback('');
    detailRequestRef.current += 1;
    if (!isOpen || !selectedId) return;
    const controller = new AbortController();
    let active = true;
    let inFlight = false;
    const requestId = ++detailRequestRef.current;
    const fetchDetail = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      try {
        const response = await fetch(`/api/crm/test-sessions/${encodeURIComponent(selectedId)}`, { cache: 'no-store', signal: controller.signal });
        if (response.status === 404) {
          if (active && detailRequestRef.current === requestId) {
            setDetail(null);
            await loadSessions(controller.signal);
          }
          return;
        }
        if (!response.ok) throw new Error(`Không tải được phiên (${response.status})`);
        const data = await response.json() as SessionDetail;
        if (!active || controller.signal.aborted || detailRequestRef.current !== requestId || data.id !== selectedId) return;
        if (data.expiresAt <= Date.now()) { setDetail(null); return; }
        setDetail(data);
        setError('');
      } catch (e) {
        if (active && !controller.signal.aborted) setError(e instanceof Error ? e.message : 'Không tải được chi tiết phiên.');
      } finally { inFlight = false; }
    };
    void fetchDetail();
    const timer = window.setInterval(() => { void fetchDetail(); }, 3000);
    return () => { active = false; controller.abort(); window.clearInterval(timer); };
  }, [isOpen, selectedId, loadSessions]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isOpen]);

  useEffect(() => {
    if (detail && detail.expiresAt <= now) {
      setDetail(null);
      setShowTrace(false);
      setCopyFeedback('');
    }
  }, [detail, now]);

  const copyAllTrace = useCallback(async () => {
    if (!detail || detail.id !== selectedId || detail.expiresAt <= Date.now() || !modalRef.current) return;
    const payload = {
      session: {
        id: detail.id, createdAt: detail.createdAt, expiresAt: detail.expiresAt,
        customerMessageCount: detail.customerMessageCount, consecutiveSpamCount: detail.consecutiveSpamCount,
        isPaused: detail.isPaused, pauseReason: detail.pauseReason,
      },
      messages: detail.messages,
      traceEvents: detail.traceEvents || [],
      express: detail.express,
    };
    try {
      await copyTraceText(JSON.stringify(payload, null, 2), modalRef.current);
      setCopyFeedback('Đã sao chép toàn bộ luồng AI.');
    } catch { setCopyFeedback('Không thể sao chép dữ liệu.'); }
  }, [detail, selectedId]);

  const copyEvent = useCallback(async (event: TestTraceEvent) => {
    if (!detail || detail.id !== selectedId || detail.expiresAt <= Date.now() || !modalRef.current) return;
    try {
      await copyTraceText(JSON.stringify(event, null, 2), modalRef.current);
      setCopyFeedback(`Đã sao chép sự kiện ${event.source}.`);
    } catch { setCopyFeedback('Không thể sao chép dữ liệu.'); }
  }, [detail, selectedId]);

  if (!isOpen) return null;
  const expired = !detail || detail.id !== selectedId || detail.expiresAt <= now;
  const remaining = detail && !expired ? Math.max(0, Math.ceil((detail.expiresAt - now) / 60000)) : 0;
  return <div ref={modalRef} className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-3" role="dialog" aria-modal="true" aria-label="Zalo Test Sessions">
    <section className="flex h-[90vh] max-h-[900px] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
      <header className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-5 py-4">
        <div><h2 className="text-lg font-bold text-slate-900">Zalo Test Sessions</h2><p className="text-sm text-slate-500">Phiên sandbox riêng, tự xóa sau 30 phút</p></div>
        <div className="flex gap-2"><button onClick={() => void loadSessions()} className="rounded-lg border px-3 py-2 text-sm"><RefreshCw className="mr-1 inline h-4 w-4" />Làm mới</button><button onClick={onClose} aria-label="Đóng" className="rounded-lg p-2 text-slate-500 hover:bg-slate-200"><X className="h-5 w-5" /></button></div>
      </header>
      <div className="grid min-h-0 flex-1 md:grid-cols-[280px_1fr]">
        <aside className="overflow-y-auto border-b border-slate-200 p-3 md:border-b-0 md:border-r">
          {error && <p className="mb-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
          {!sessions.length && <p className="p-4 text-sm text-slate-500">Hiện không có phiên thử nghiệm đang hoạt động.</p>}
          {sessions.map((session) => <button key={session.id} onClick={() => setSelectedId(session.id)} className={'mb-2 w-full rounded-xl border p-3 text-left ' + (session.id === selectedId ? 'border-blue-400 bg-blue-50' : 'border-slate-200 hover:bg-slate-50')}>
            <strong className="block truncate text-sm">{session.customerId}</strong><span className="mt-1 block truncate font-mono text-xs text-slate-500">{session.id}</span><span className="mt-2 block text-xs text-slate-600">{session.isPaused ? 'Đang tạm dừng' : 'Đang hoạt động'} · {session.customerMessageCount}/20 tin</span>
          </button>)}
        </aside>
        <main className="min-h-0 overflow-y-auto p-4 sm:p-6">
          {expired ? <p className="text-sm text-slate-500">{selectedId ? 'Phiên đã hết hạn hoặc không còn tồn tại.' : 'Chọn một phiên để xem dữ liệu.'}</p> : <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50 p-4 text-emerald-900"><div><strong>{detail!.isPaused ? 'Phiên đã tạm dừng' : 'Phiên đang hoạt động'}</strong><p className="mt-1 text-sm">{detail!.customerId} · {detail!.customerMessageCount}/20 tin · spam liên tiếp {detail!.consecutiveSpamCount}/3</p></div><span className="inline-flex items-center gap-1 text-sm"><Clock3 className="h-4 w-4" />Còn khoảng {remaining} phút</span></div>
            <section>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">Hội thoại Test</h3><div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => setShowTrace((value) => !value)} className="rounded-lg border px-3 py-2 text-sm"><Workflow className="mr-1 inline h-4 w-4" />{showTrace ? 'Ẩn luồng AI' : 'Luồng AI'}</button>
                <button type="button" onClick={() => void copyAllTrace()} disabled={expired} className="rounded-lg border bg-blue-50 px-3 py-2 text-sm text-blue-700 disabled:cursor-not-allowed disabled:opacity-40"><Copy className="mr-1 inline h-4 w-4" />Copy toàn bộ</button>
              </div></div>
              {copyFeedback && <p role="status" className="mb-2 text-xs text-emerald-700">{copyFeedback}</p>}
              <div className="max-h-72 space-y-2 overflow-y-auto rounded-xl border bg-slate-50 p-3">{detail!.messages.map((message, index) => <div key={`${message.timestamp}-${index}`} className={'max-w-[90%] whitespace-pre-wrap rounded-xl p-3 text-sm ' + (message.role === 'user' ? 'ml-auto bg-blue-600 text-white' : 'bg-white text-slate-800 shadow-sm')}><div>{message.content}</div><time className="mt-1 block text-[10px] opacity-70">{new Date(message.timestamp).toLocaleTimeString('vi-VN')}</time></div>)}</div>
            </section>
            {showTrace && <section className="space-y-3"><h3 className="font-semibold">Luồng xử lý AI · {detail!.traceEvents?.length || 0} sự kiện</h3>{!detail!.traceEvents?.length && <p className="text-sm text-slate-500">Phiên này chưa có trace được lưu.</p>}{detail!.traceEvents?.map((event, index) => <details key={event.id} className="rounded-xl border border-slate-200 p-3"><summary className="cursor-pointer text-sm font-semibold">Sự kiện {index + 1} · {event.source} · {event.deliveryStatus} · {new Date(event.timestamp).toLocaleString('vi-VN')}</summary><div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">{event.customerMessage && <span>Khách: {event.customerMessage}</span>}{event.botReply && <span>Bot: {event.botReply}</span>}<button type="button" onClick={() => void copyEvent(event)} disabled={expired} className="rounded-md border px-2 py-1 disabled:opacity-40"><Copy className="mr-1 inline h-3 w-3" />Copy sự kiện</button></div><pre className="mt-3 max-h-96 overflow-auto rounded-lg bg-slate-950 p-3 text-xs text-slate-100">{pretty(event)}</pre></details>)}</section>}
            <section className="grid gap-4 lg:grid-cols-2"><div><h3 className="mb-2 font-semibold">Draft & Validation</h3><pre className="max-h-80 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{pretty(detail!.express ? { draftVersion: detail!.express.draftVersion, status: detail!.express.status, draft: detail!.express.draft, validation: detail!.express.validation } : null)}</pre></div><div><h3 className="mb-2 font-semibold">Quote History</h3><pre className="max-h-80 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{pretty(detail!.express?.quoteHistory || [])}</pre></div></section>
          </div>}
        </main>
      </div>
    </section>
  </div>;
}
