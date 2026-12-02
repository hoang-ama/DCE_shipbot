import React, { useState } from 'react';
import { Calculator, RotateCcw } from 'lucide-react';
import type { ShippingInfo } from '../../../shared/types';

export function MainChatTestContextPanel({
  info,
  onSimulateQuote,
  onReset,
}: {
  info: ShippingInfo;
  onSimulateQuote: (amountVnd: number) => void;
  onReset: () => void;
}) {
  const [amount, setAmount] = useState('150000');
  const fields = Object.entries(info.serviceDraft?.fields || {});
  const ready = Boolean(info.isComplete || info.serviceDraft?.ready);
  const quoteSent = info.serviceDraft?.quoteStatus === 'quoted';
  const amountVnd = Number(amount);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-violet-200 bg-white shadow-sm">
      <header className="border-b border-violet-100 bg-violet-50/70 p-5">
        <p className="text-xs font-semibold uppercase tracking-widest text-violet-700">Chat chính · Chế độ thử</p>
        <h2 className="mt-2 text-lg font-bold text-slate-900">Phiếu Express giả lập</h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">Đang chạy Express Agent mới với lịch sử và draft riêng. Đây là phiên mô phỏng: không tạo đơn và không gửi tin cho khách, Ops hoặc Supplier.</p>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        <div className={'rounded-xl p-4 text-sm ' + (ready ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900')}>
          <p className="font-semibold">{ready ? 'Đã thu thập đủ thông tin theo luồng hiện tại' : 'Bot đang thu thập thông tin Express'}</p>
          {info.serviceDraft?.missing?.length ? <p className="mt-1 text-xs">Còn thiếu: {info.serviceDraft.missing.join(', ')}</p> : null}
        </div>

        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Thông tin bot đã ghi nhận</h3>
          {fields.length ? fields.map(([key, value]) => <div key={key} className="rounded-lg border border-slate-200 px-3 py-2">
            <p className="text-[11px] text-slate-500">{key}</p>
            <p className="break-words text-sm font-medium text-slate-800">{String(value)}</p>
          </div>) : <p className="rounded-lg border border-dashed border-slate-300 p-4 text-sm text-slate-500">Tin nhắn khách sẽ cập nhật phiếu ở đây.</p>}
        </div>

        {quoteSent && <p className="rounded-xl bg-blue-50 p-3 text-sm text-blue-800">Đã chèn báo giá giả lập vào hội thoại. Hãy tiếp tục trả lời như khách để kiểm tra nhánh đồng ý, từ chối hoặc hỏi thêm.</p>}
      </div>

      <footer className="space-y-3 border-t border-slate-200 bg-slate-50 p-4">
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold text-slate-600">Giá giả lập từ Ops (VNĐ)</span>
          <input type="number" min="1" step="1000" value={amount} onChange={(event) => setAmount(event.target.value)} className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-hidden focus:border-violet-500" />
        </label>
        <button type="button" disabled={!ready || !Number.isSafeInteger(amountVnd) || amountVnd <= 0} onClick={() => onSimulateQuote(amountVnd)} className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-violet-700 px-4 py-3 text-sm font-semibold text-white hover:bg-violet-800 disabled:cursor-not-allowed disabled:opacity-45">
          <Calculator className="h-4 w-4" /> Giả lập Ops đã báo giá
        </button>
        <button type="button" onClick={onReset} className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-100">
          <RotateCcw className="h-4 w-4" /> Tạo phiên thử mới
        </button>
      </footer>
    </section>
  );
}
