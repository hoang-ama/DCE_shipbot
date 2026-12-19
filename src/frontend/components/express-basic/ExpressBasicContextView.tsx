import React from 'react';
import { RotateCcw } from 'lucide-react';
import type { ExpressFormInput, FormValidationResult } from '../../../modules/forms/express/types';

export type ExpressBasicQuoteView = {
  quoteVersion: number;
  draftVersion: number;
  status: 'SUCCESS' | 'UNAVAILABLE' | 'ERROR';
  source: 'CHAT' | 'FORM';
  services: Array<{ routeCode: string; serviceCode: string; serviceName: string; customerQuoteVnd: number; estimatedTransitTime: string; chargeableWeightKg: number }>;
  reply: string;
  createdAt: number;
};

export type ExpressBasicContextState = {
  experimentId?: string;
  sessionId?: string;
  formSent: boolean;
  closed: boolean;
  intent: string | null;
  draft: ExpressFormInput & Partial<{ senderName: string | null; senderPhone: string | null; receiverName: string | null; receiverPhone: string | null }>;
  draftVersion: number;
  validation?: FormValidationResult;
  quoteHistory?: ExpressBasicQuoteView[];
};

type Props = {
  state: ExpressBasicContextState;
  syncState: string;
  mode: 'EXPERIMENT' | 'ZALO';
  onReset?: () => void;
};

const show = (value: unknown) => typeof value === 'string' && value.trim() ? value : 'Chưa có';

export function ExpressBasicContextView({ state, syncState, mode, onReset }: Props) {
  const draft = state.draft;
  const items = Array.isArray(draft?.items) ? draft.items : [];
  const rejected = Array.isArray(state.validation?.rejected) ? state.validation.rejected : [];
  const accepted = state.validation?.accepted && typeof state.validation.accepted === 'object' ? state.validation.accepted : {};
  const quoteHistory = Array.isArray(state.quoteHistory) ? state.quoteHistory : [];
  const visibleQuoteHistory = mode === 'EXPERIMENT' ? quoteHistory.filter((quote) => quote.draftVersion === state.draftVersion) : quoteHistory;

  return <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-violet-200 bg-white shadow-sm">
    <header className="border-b border-violet-100 bg-violet-50/70 p-5">
      <p className="text-xs font-semibold uppercase tracking-widest text-violet-700">Khung ngữ cảnh {mode === 'ZALO' ? 'Zalo thật' : 'độc lập'}</p>
      <h2 className="mt-2 text-lg font-bold text-slate-900">Express Basic</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600">Gemini tư vấn và trích xuất thông tin trong cùng lượt. Rule Base kiểm tra dữ liệu, cập nhật draft và báo giá. {mode === 'ZALO' ? 'Báo giá được đọc từ lịch sử của phiên chat.' : 'Báo giá đồng bộ theo phiên; thông báo Ops và Supplier mang nhãn thử nghiệm.'}</p>
    </header>
    <div className="flex-1 space-y-4 overflow-y-auto p-5">
      <div className={'rounded-xl p-3 text-sm ' + (state.closed ? 'bg-slate-100 text-slate-700' : 'bg-emerald-50 text-emerald-800')}>
        <p className="font-semibold">Phiên: {state.closed ? 'Đã kết thúc' : 'Đang hoạt động'}</p>
        <p className="mt-1 text-xs">Form: {state.formSent ? 'đã đề xuất' : 'chưa đề xuất'}</p>
        <p className="mt-1 text-xs">Draft v{state.draftVersion} · {syncState}</p>
      </div>
      <section className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Draft vận chuyển</h3>
        <Field label="Địa chỉ lấy hàng" value={show(draft?.pickup)} />
        <Field label="Địa chỉ giao hàng" value={show(draft?.destination)} />
        <Field label="Thời gian giao nhận" value={show(draft?.deliveryTime)} />
        <Field label="Ghi chú" value={show(draft?.notes)} />
        <h3 className="pt-2 text-xs font-bold uppercase tracking-wide text-slate-500">Thông tin liên hệ</h3>
        <Field label="Tên người gửi" value={show(draft?.senderName)} />
        <Field label="Số điện thoại người gửi" value={show(draft?.senderPhone)} />
        <Field label="Tên người nhận" value={show(draft?.receiverName)} />
        <Field label="Số điện thoại người nhận" value={show(draft?.receiverPhone)} />
        <div className="space-y-2 rounded-xl border border-slate-200 p-3">
          <p className="text-xs font-semibold text-slate-600">Hàng hóa ({items.length})</p>
          {items.length ? items.map((item, index) => <div key={item.id || index} className="rounded-lg bg-slate-50 p-2 text-sm">
            <p className="font-medium text-slate-800">{index + 1}. {item.name || 'Chưa có tên'}</p>
            <p className="mt-1 text-xs text-slate-500">{item.quantity == null ? 'Chưa xác định số kiện' : `${item.quantity} kiện`} · Cân nặng mỗi kiện: {item.weight == null ? 'Chưa có' : `${item.weight} ${item.weightUnit}`} · Kích thước mỗi kiện: {item.dimensions ? `${item.dimensions.length ?? '–'} × ${item.dimensions.width ?? '–'} × ${item.dimensions.height ?? '–'} cm` : 'Chưa có'}</p>
          </div>) : <p className="text-sm text-slate-500">Chưa có mặt hàng.</p>}
        </div>
      </section>
      {state.validation && <section className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Rule Base validation</h3>
        <p className="text-xs text-slate-600">Trạng thái: {state.validation.status === 'VALID' ? 'Hợp lệ' : 'Cần làm rõ'}</p>
        {Object.keys(accepted).length > 0 && <pre className="max-h-48 overflow-auto rounded-lg bg-emerald-50 p-3 text-xs text-emerald-900">{JSON.stringify(accepted, null, 2)}</pre>}
        {rejected.map((issue, index) => <div key={`${issue.field}-${issue.code}-${index}`} className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900"><strong>{issue.field} · {issue.code}</strong><p>{issue.message}</p></div>)}
      </section>}
      {visibleQuoteHistory.length > 0 && <section className="space-y-2 rounded-xl border border-violet-200 bg-violet-50 p-3">
        <h3 className="text-xs font-bold uppercase tracking-wide text-violet-800">Lịch sử báo giá</h3>
        {visibleQuoteHistory.slice(-5).reverse().map((quote) => <div key={`${state.sessionId || 'session'}-${quote.quoteVersion}`} className="rounded-lg border border-violet-100 bg-white p-3 text-xs">
          <p className="font-semibold text-slate-800">Báo giá v{quote.quoteVersion} · {quote.status === 'SUCCESS' ? 'Thành công' : quote.status === 'UNAVAILABLE' ? 'Chưa có giá' : 'Lỗi tính giá'} · {quote.source}</p>
          <p className="mt-1 whitespace-pre-line text-slate-700">{quote.reply}</p>
        </div>)}
      </section>}
    </div>
    {mode === 'EXPERIMENT' && onReset && <footer className="border-t border-slate-200 bg-slate-50 p-4">
      <button type="button" onClick={onReset} className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-100"><RotateCcw className="h-4 w-4" /> Tạo phiên thử mới</button>
    </footer>}
  </section>;
}

function Field({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg border border-slate-200 px-3 py-2"><p className="text-[11px] text-slate-500">{label}</p><p className="break-words text-sm font-medium text-slate-800">{value}</p></div>;
}
