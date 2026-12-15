export function parseVietnameseMoney(raw: string): number {
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return 0;
  const trMatch = s.match(/^(\d+(?:[.,]\d+)?)tr(?:iệu)?$/i);
  if (trMatch) {
    return Math.round(parseFloat(trMatch[1].replace(',', '.')) * 1000000);
  }
  const kMatch = s.match(/^(\d+(?:[.,]\d+)?)k$/i);
  if (kMatch) {
    return Math.round(parseFloat(kMatch[1].replace(',', '.')) * 1000);
  }
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return 0;
  const num = parseInt(digits, 10);
  // Nếu nhập số nhỏ như "450" hiểu là 450.000đ
  return num > 0 && num < 5000 ? num * 1000 : num;
}

