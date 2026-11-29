import React from 'react';
import { CheckCircle2, Circle, Loader2, Monitor, RefreshCw, Server, X, XCircle } from 'lucide-react';

export type QwenTarget = 'vps' | 'local';
export type QwenRouteState = {
  target: QwenTarget;
  endpoints: Record<QwenTarget, { connected: boolean | null; checkedAt: string | null; detail: string }>;
};

interface Props {
  open: boolean;
  state: QwenRouteState | null;
  busy: boolean;
  onSelect: (target: QwenTarget) => void;
  onRefresh: () => void;
  onClose: () => void;
}

const Status = ({ connected }: { connected: boolean | null }) => {
  if (connected === null) return <span className="inline-flex items-center gap-1 text-slate-500"><Circle className="h-3.5 w-3.5" /> Chưa kiểm tra</span>;
  if (connected) return <span className="inline-flex items-center gap-1 font-semibold text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Kết nối thành công</span>;
  return <span className="inline-flex items-center gap-1 font-semibold text-rose-700"><XCircle className="h-4 w-4" /> Kết nối thất bại</span>;
};

export const QwenRouteModal: React.FC<Props> = ({ open, state, busy, onSelect, onRefresh, onClose }) => {
  if (!open) return null;
  const choices: Array<{ target: QwenTarget; title: string; detail: string; Icon: typeof Server }> = [
    { target: 'vps', title: 'Qwen chạy trên VPS', detail: 'Dùng worker Qwen đang chạy trong Docker trên VPS.', Icon: Server },
    { target: 'local', title: 'Qwen chạy trên máy tôi', detail: 'VPS gọi worker trên máy của bạn qua VPN hoặc tunnel riêng có xác thực.', Icon: Monitor },
  ];
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/50 p-4" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="w-full max-w-xl overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">AI Router · Nơi chạy Qwen</h2>
            <p className="mt-0.5 text-sm text-slate-500">Chọn worker cho các lượt gọi Qwen.</p>
          </div>
          <button onClick={onClose} aria-label="Đóng" className="rounded-lg p-2 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </header>
        <div className="space-y-3 p-5">
          {choices.map(({ target, title, detail, Icon }) => {
            const status = state?.endpoints[target];
            const selected = state?.target === target;
            return (
              <button key={target} disabled={busy} onClick={() => onSelect(target)} className={`w-full rounded-xl border p-4 text-left transition ${selected ? 'border-blue-500 bg-blue-50 ring-2 ring-blue-100' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'} disabled:cursor-wait disabled:opacity-70`}>
                <div className="flex items-start gap-3">
                  <span className={`mt-0.5 rounded-lg p-2 ${selected ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600'}`}><Icon className="h-5 w-5" /></span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="text-sm text-slate-900">{title}</strong>
                      {selected && <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-700">Đang chọn</span>}
                    </span>
                    <span className="mt-1 block text-sm text-slate-600">{detail}</span>
                    <span className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <Status connected={status?.connected ?? null} />
                      <span className="text-slate-500">{status?.detail || 'Chưa kiểm tra'}</span>
                    </span>
                    {status?.checkedAt && <span className="mt-1 block text-[11px] text-slate-400">Kiểm tra lúc {new Date(status.checkedAt).toLocaleTimeString('vi-VN')}</span>}
                  </span>
                </div>
              </button>
            );
          })}
          <div className="rounded-lg bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900">
            Chế độ máy cá nhân chỉ hoạt động khi máy bật, không ngủ và worker Qwen đang chạy. Cần cấu hình URL riêng và token trên VPS; không mở cổng Qwen công khai.
          </div>
        </div>
        <footer className="flex items-center justify-between border-t border-slate-200 px-5 py-3">
          <button onClick={onRefresh} disabled={busy} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Kiểm tra kết nối
          </button>
          <button onClick={onClose} className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800">Đóng</button>
        </footer>
      </section>
    </div>
  );
};
