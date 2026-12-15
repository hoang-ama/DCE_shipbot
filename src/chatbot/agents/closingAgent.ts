import { Type } from '@google/genai';
import { apiKey, callGeminiStructured, isGeminiQuotaError } from './gemini-structured';
import { expandVietnameseShorthand } from './mediaAgent';
import { formatVnd, parseBaseQuoteAmountVnd, type OrderFormData } from './dispatchAgent';

export function buildPaymentLinkMessage(
  trackingCode: string,
  baseUrl?: string,
  totalVnd?: number | null,
  includeCashOption = true
): string {
  const safeBase = (baseUrl || process.env.APP_URL || 'http://localhost:2700').replace(/\/+$/, '');
  const payUrl = `${safeBase}/pay/${trackingCode}`;
  const amountText = totalVnd ? ` (${formatVnd(totalVnd)})` : '';
  return (
    `💳 Dạ gửi anh/chị link thanh toán VietQR cho đơn #${trackingCode}${amountText} ạ:\n` +
    `👉 ${payUrl}\n` +
    (includeCashOption
      ? `(Hoặc anh/chị có thể thanh toán trực tiếp cho tài xế khi bàn giao / nhận hàng đều được ạ!)`
      : '')
  );
}

export function evaluateNegotiationOffer(
  message: string,
  currentCustomerQuoteVnd?: number | null,
  baseCostVnd?: number | null
): {
  isNegotiation: boolean;
  canAutoAcceptDiscount: boolean;
  discountedVnd?: number;
  replyToCustomer?: string;
} {
  const lower = String(message || '').toLowerCase();
  const isNeg =
    /\b(giảm|bớt|chốt giá|thương lượng|mắc quá|đắt quá|cao quá|fix|xuống chút|tròn)\b/i.test(lower) &&
    !lower.includes('hủy') &&
    !lower.includes('không đi');

  if (!isNeg || !currentCustomerQuoteVnd) {
    return { isNegotiation: false, canAutoAcceptDiscount: false };
  }

  const offeredVnd = parseBaseQuoteAmountVnd(message);
  const floorVnd = baseCostVnd ? Math.round(baseCostVnd * 1.1) : Math.round(currentCustomerQuoteVnd * 0.9);
  const tenPercentOff = Math.round(currentCustomerQuoteVnd * 0.9);

  if (offeredVnd && offeredVnd >= floorVnd && offeredVnd < currentCustomerQuoteVnd) {
    return {
      isNegotiation: true,
      canAutoAcceptDiscount: true,
      discountedVnd: offeredVnd,
      replyToCustomer: `Dạ em xin phép hỗ trợ giảm mức giá tốt nhất cho anh/chị là ${formatVnd(offeredVnd)} ạ. Nếu anh/chị đồng ý mức giá này, nhắn "Chốt" để em điều xe ngay cho mình nhé!`,
    };
  }

  if (!offeredVnd && tenPercentOff >= floorVnd) {
    return {
      isNegotiation: true,
      canAutoAcceptDiscount: true,
      discountedVnd: tenPercentOff,
      replyToCustomer: `Dạ để hỗ trợ anh/chị chốt đơn thuận tiện nhất, bên em xin phép giảm 10% còn ${formatVnd(tenPercentOff)} ạ. Anh/chị chốt giúp em nhé!`,
    };
  }

  return { isNegotiation: true, canAutoAcceptDiscount: false };
}

export function fallbackCustomerQuoteResponse(message: string): {
  decision: 'ACCEPT' | 'DECLINE' | 'UNCLEAR';
  translated_to_staff?: string;
  message_to_partner?: string;
  reply_to_customer: string;
} {
  const lower = String(message || '').toLowerCase().trim();
  const expanded = expandVietnameseShorthand(message);

  const isQuestion =
    lower.includes('?') ||
      /\b(hỏi|cho hỏi|có hỗ trợ|có bốc|bao gồm|mấy giờ|khi nào|bao lâu|xe gì|nhiệt độ|bảo hiểm|hóa đơn|vat|giảm|bớt|thương lượng|được không|đc không|sao|thế nào|như nào|nào|how|what|when|which|can you|do you|is there|include)\b/i.test(
      lower
    );

  const isAccept =
    !isQuestion &&
    !/\b(?:không|ko|chưa)\s+(?:chốt|đồng ý|đặt|làm|nhận|đi|gửi)\b/iu.test(lower) &&
    /\b(chốt|đồng ý|ok|oke|okie|okay|nhất trí|làm đi|đi đơn|đặt xe|tiến hành|chạy đi|lấy đi|chấp nhận|gửi xe|confirm|accept|agreed|deal|yes|book|proceed|go ahead)\b/i.test(
      lower
    );

  if (isAccept) {
    return {
      decision: 'ACCEPT',
      message_to_partner: 'Khách chốt, anh/chị đi đơn cho em nhé.',
      reply_to_customer:
        'Dạ em cảm ơn anh/chị đã xác nhận chốt đơn! Bên em đã báo đối tác đi đơn ngay cho mình ạ.',
    };
  }

  const isDecline =
    !isQuestion &&
    /^(?:(?:dạ|vâng|ừm?)\s+)?(?:không|ko|k|thôi|no)(?:\s+(?:ạ|nhé|em|anh|chị))?[.! ]*$/iu.test(lower) ||
    (!isQuestion && /\b(từ chối|không đồng ý|ko đồng ý|hủy|huỷ|không đi(?: nữa)?|ko đi(?: nữa)?|không đặt(?: nữa)?|ko đặt(?: nữa)?|không chốt(?: nữa)?|ko chốt(?: nữa)?|không gửi(?: nữa)?|ko gửi(?: nữa)?|không lấy(?: nữa)?|ko lấy(?: nữa)?|không nhận(?: nữa)?|ko nhận(?: nữa)?|không tiếp tục|ko tiếp tục|thôi không|thôi nhé|thôi ạ|không cần nữa|ko cần nữa|bên khác|cancel|decline|reject|no thanks|never mind)\b/i.test(
        lower
      ));

  if (isDecline) {
    return {
      decision: 'DECLINE',
      reply_to_customer: '',
    };
  }

  return {
    decision: 'UNCLEAR',
    translated_to_staff: expanded,
    reply_to_customer: '',
  };
}

export type QuoteDecision = 'ACCEPT' | 'DECLINE' | 'UNCLEAR';

/** Conservative rule classifier: questions and bargaining are not treated as a refusal. */
export function classifyCustomerQuoteByRule(message: string): QuoteDecision {
  const result = fallbackCustomerQuoteResponse(message);
  return result.decision;
}

function safeHistory(history: Array<{ role?: string; sender?: string; content?: string; text?: string }> = []) {
  const selected: Array<{ role: string; content: string }> = [];
  let size = 0;
  // Keep the newest chat context up to an approximate 20k-token budget, leaving room
  // for the system prompt and generated answer within the model context window.
  for (let i = history.length - 1; i >= 0 && size < 80_000; i--) {
    const item = history[i];
    const content = String(item.content || item.text || '').slice(-3_000);
    const remaining = 80_000 - size;
    if (!content || remaining <= 0) continue;
    const clipped = content.length > remaining ? content.slice(-remaining) : content;
    selected.push({ role: item.role || item.sender || 'user', content: clipped });
    size += clipped.length;
  }
  return selected.reverse();
}

export async function askCustomerQuoteClarificationWithGemini(body: {
  message: string; quotePartner?: string; form?: Partial<OrderFormData>;
  history?: Array<{ role?: string; sender?: string; content?: string; text?: string }>;
}) {
  const prompt = `Bạn là CSKH vận chuyển. Khách vừa nhận báo giá nhưng chưa thể hiện rõ đồng ý hay từ chối. Đọc lịch sử hội thoại để hiểu đầy đủ trao đổi, hỏi ngắn gọn một câu để làm rõ khách muốn chốt theo báo giá, cần giải đáp thêm, hay không tiếp tục. Không tự giảm giá, không tự xác nhận đơn, không bịa chính sách hoặc cam kết.

Đối tác: ${body.quotePartner || 'DCE'}
Thông tin đơn: ${JSON.stringify(body.form || {})}
Lịch sử: ${safeHistory(body.history).map((item) => `${item.role}: ${item.content}`).join('\n')}
Tin mới nhất: ${body.message}
Chỉ trả JSON {"reply":"..."}.`;
  const { data, model_used } = await callGeminiStructured(prompt, {
    type: Type.OBJECT,
    properties: { reply: { type: Type.STRING } },
    required: ['reply'],
  });
  if (typeof data?.reply !== 'string' || !data.reply.trim()) throw new Error('GEMINI_QUOTE_CLARIFICATION_SCHEMA');
  return { reply: data.reply.trim().slice(0, 1200), model: model_used };
}

export async function analyzeCustomerQuoteResponse(body: {
  message?: string;
  quotePartner?: string;
  form?: Partial<OrderFormData>;
  history?: Array<{ role?: string; sender?: string; content?: string; text?: string }>;
  forceGemini?: boolean;
  discountOfferVnd?: number;
} = {}): Promise<any> {
  try {
    const { message, quotePartner = 'DCE', form } = body;
    if (!message) return { error: 'Message is required' };

    // Dedicated post-quote Gemini prompt: classify only. Rule Base owns the three
    // resulting actions, so Gemini must not negotiate or write a customer reply.
    if (!apiKey) return {
      ...fallbackCustomerQuoteResponse(message),
      decision: classifyCustomerQuoteByRule(message),
      reply_to_customer: '',
      model_used: 'rule_fallback',
    };

    const prompt = `
Bạn chỉ phân loại phản hồi mới nhất của khách sau khi khách đã nhận báo giá ${quotePartner}.
Đây là giai đoạn SAU BÁO GIÁ. Không thu thập thêm dữ liệu đơn, không trả lời khách,
không đề xuất giá, không tự giảm giá, không tạo link và không báo đã chuyển cho nhân viên.

Phản hồi mới nhất của khách: ${JSON.stringify(message)}
Ngữ cảnh hội thoại gần nhất:
${safeHistory(body.history).map((item) => `${item.role}: ${item.content}`).join('\n') || '(chưa có)'}
Thông tin đơn tham khảo: ${JSON.stringify({
      pickup: form?.dia_chi_lay_hang || '',
      destination: form?.dia_chi_giao_hang || '',
      cargo: form?.thong_tin_hang || '',
      deliveryTime: form?.thoi_gian_giao_nhan || '',
    })}

Chọn đúng một nhãn:
- ACCEPT: khách nói rõ đồng ý/chốt/tiến hành hoặc yêu cầu thông tin thanh toán.
- DECLINE: khách nói rõ không tiếp tục, không chốt, hủy hoặc từ chối báo giá.
- UNCLEAR: khách hỏi thêm, mặc cả, chỉ nói giá cao/đắt mà chưa từ chối rõ, đổi chủ đề,
  hoặc bất kỳ trường hợp nào không xác định chắc chắn. Khi phân vân luôn chọn UNCLEAR.
Chỉ xét ý định của khách; không coi câu của bot là bằng chứng đồng ý/từ chối.
Trả đúng JSON {"decision":"ACCEPT|DECLINE|UNCLEAR"}.
`;

    const { data: parsed, model_used } = await callGeminiStructured(prompt, {
      type: Type.OBJECT,
      properties: { decision: { type: Type.STRING, enum: ['ACCEPT', 'DECLINE', 'UNCLEAR'] } },
      required: ['decision'],
    });

    const decision: QuoteDecision = ['ACCEPT', 'DECLINE', 'UNCLEAR'].includes(parsed?.decision)
      ? parsed.decision
      : 'UNCLEAR';
    return { decision, reply_to_customer: '', translated_to_staff: '', message_to_partner: '', model_used };
  } catch (err: any) {
    return {
      ...fallbackCustomerQuoteResponse(body.message || ''),
      decision: classifyCustomerQuoteByRule(body.message || ''),
      reply_to_customer: '',
      model_used: 'rule_fallback',
      quota_exceeded: isGeminiQuotaError(err),
    };
  }
}
