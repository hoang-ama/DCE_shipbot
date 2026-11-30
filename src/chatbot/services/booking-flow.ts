import { Type, type ModelCall, recentHistory } from './gemini-client';
import { SERVICE_LABELS, type SubVertical, type ServiceDraft } from '../../shared/service-menu';
import { baseInfo, includesSpan } from '../validation/field-check';
import { ChainError, errorDetail } from '../chains/trace';
import type { AITraceStep } from '../../shared/types';
import { SUPPORT_MESSAGE } from '../../shared/support-message';
import { extractWithQwen, isPriceQuestion, NO_QUOTE_API_REPLY } from './qwen-client';
import { callPassengerQwen, parsePassengerQwenJson } from '../../../chatbot/passenger-transport/qwen-client';

export type Field = { key: string; label: string; question: string; aliases: string[]; kind?: 'count' | 'phone' | 'address' | 'text'; optional?: boolean; afterQuote?: boolean };
export type BookingSetup = { service: Exclude<SubVertical, 'express'>; fields: Field[]; instructions: string; completion: string; flexible?: boolean; geminiPrimary?: boolean };
const fold = (s: string) => s.toLocaleLowerCase('vi').normalize('NFC').replace(/\s+/gu, ' ').trim();
const digits = (s: string) => s.replace(/\D/gu, '');
function safeField(f: Field, value: unknown): string | undefined {
  if (f.kind === 'count' && typeof value === 'number' && Number.isInteger(value)) value = String(value);
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return;
  let s = value.trim();
  if (f.kind === 'address') {
    // Keep a phone volunteered in the same sentence out of the address field.
    s = s.replace(/[\s,;/-]+(?:(?:sđt|số điện thoại|liên hệ|phone)(?:\s+(?:của (?:mình|tôi|anh|chị))?)?\s*(?:là|:)?\s*)?(?:\+84|0)\d(?:[\s.-]?\d){8,9}\s*$/iu, '').trim();
    if (/(?:\+84|0)\d(?:[\s.-]?\d){8,9}/u.test(s)) return;
  }
  if (f.kind === 'count' && !/^[1-9]\d{0,2}$/u.test(s)) return;
  if (f.kind === 'phone' && !/^(?:0\d{9}|\+84\d{9})$/u.test(s.replace(/[ .-]/gu, ''))) return;
  if (f.key.toLowerCase().includes('name')) {
    s = s.split(/\s+(?:và|còn|với)\s+(?=(?:sđt|số điện thoại|liên hệ)\b)/iu)[0].replace(/\s+(?:nhé|ạ|giúp em)$/iu, '').trim();
    if (/\d/u.test(s) || /(?:sđt|số điện thoại|liên hệ)/iu.test(s) || /^(?:anh|chị|em|tôi|mình|bạn|khách|người đặt)$/iu.test(s)) return;
  }
  return s;
}
function isGrounded(message: string, value: string, field: Field) {
  if (includesSpan(message, value)) return true;
  return field.kind === 'phone' && digits(message).includes(digits(value));
}
function isExplicitClear(message: string, field: Field) {
  const m = fold(message);
  const mentioned = [field.label, ...field.aliases, field.key].some((word) => word && m.includes(fold(word)));
  return mentioned && /(?:xóa|xoá|bỏ|gỡ|huỷ|hủy|không dùng|không lấy|để trống|xóa giúp|bỏ giúp)/iu.test(m);
}

function ruleExtractText(message: string, setup: BookingSetup, history: any[], existing: Record<string, string>): Record<string, string> {
  const patch: Record<string, string> = {};
  const put = (key: string, value?: string) => {
    const field = setup.fields.find((item) => item.key === key);
    const clean = value?.trim().replace(/^(?:địa chỉ|địa điểm)\s+/iu, '').replace(/\s+(?:nhé|ạ|giúp em|em nhé)$/iu, '').replace(/[,.!?;\s]+$/u, '').trim();
    if (field && clean) {
      const safe = safeField(field, clean);
      if (safe && isGrounded(message, safe, field)) patch[key] = safe;
    }
  };
  const captures: Array<[string, RegExp]> = [
    ['pickupAddress', /(?:đón(?:\s+(?:mình|tôi|anh|chị|em|chúng tôi|chúng mình))?\s+(?:tại|ở)|đón\s+(?:tại|ở)|điểm đón\s*(?:là|:)?|lấy hàng\s+(?:tại|ở))\s+(.+?)(?=\s+(?:rồi|sau đó|đến điểm|đi đến|đưa đến|lúc|vào lúc|ngày mai|hôm nay|ngày kia|cho\s+\d+\s+người|sđt|số điện thoại|liên hệ)\b|$)/iu],
    ['destinationAddress', /(?:điểm đến\s*(?:là|:)?|đi\s+(?:đến|tới)|đưa\s+(?:mình|tôi|anh|chị)?\s*(?:đến|tới))\s+(.+?)(?=\s+(?:lúc|vào lúc|ngày mai|hôm nay|ngày kia|cho\s+\d+\s+người|sđt|số điện thoại|liên hệ)\b|$)/iu],
    ['pickupAt', /((?:hôm nay|ngày mai|ngày kia|mốt|thứ\s+(?:hai|ba|tư|năm|sáu|bảy|chủ nhật)|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s*(?:lúc|vào lúc)?\s*\d{1,2}(?::\d{2}|\s*(?:giờ|h|g))?(?:\s*(?:sáng|chiều|tối))?)/iu],
    ['time', /((?:hôm nay|ngày mai|ngày kia|mốt|thứ\s+(?:hai|ba|tư|năm|sáu|bảy|chủ nhật)|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s*(?:lúc|vào lúc)?\s*\d{1,2}(?::\d{2}|\s*(?:giờ|h|g))?(?:\s*(?:sáng|chiều|tối))?)/iu],
    ['startsAt', /((?:hôm nay|ngày mai|ngày kia|mốt|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s*(?:lúc|vào lúc)?\s*\d{1,2}(?::\d{2}|\s*(?:giờ|h|g))?(?:\s*(?:sáng|chiều|tối))?)/iu],
    ['endsAt', /(?:đến|tới|kết thúc|trả xe)\s+((?:hôm nay|ngày mai|ngày kia|mốt|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s*(?:lúc|vào lúc)?\s*\d{1,2}(?::\d{2}|\s*(?:giờ|h|g))?(?:\s*(?:sáng|chiều|tối))?)/iu],
    ['passengerCount', /(?:cho|đi|có|gồm)\s+([1-9]\d{0,2})\s*(?:người|khách|hành khách)\b/iu],
    ['guests', /(?:cho|đi|có|gồm)\s+([1-9]\d{0,2})\s*(?:người|khách|hành khách)\b/iu],
    ['customerPhone', /((?:\+84|0)\d(?:[\s.-]?\d){8,9})\b/u],
    ['customerName', /(?:tên (?:của )?(?:tôi|mình|anh|chị|em)\s+(?:là|:)|tôi tên là|mình tên là|người liên hệ là)\s*([^,.;\n]{2,80}?)(?=\s+(?:và|còn|với)\s+(?:sđt|số điện thoại|liên hệ)\b|[,.;\n]|$)/iu],
    ['cargo', /(?:hàng(?: hóa)?|đồ đạc|mặt hàng)(?:\s+(?:là|gồm|gồm có))?\s*[:：]?\s+(.+?)(?=\s+(?:lấy tại|giao tại|ngày mai|hôm nay|vào ngày)\b|$)/iu],
    ['truckType', /(?:loại xe tải|xe tải cần|cần xe tải)\s*(?:là|:)?\s*([^,.;\n]+)/iu],
    ['itinerary', /(?:lịch trình|các điểm đi|đi qua)\s*(?:là|gồm|:)?\s*([^.;\n]+)/iu],
    ['budget', /(?:ngân sách|chi phí dự kiến)\s*(?:là|khoảng|:)?\s*([\d., ]+\s*(?:triệu|tr|nghìn|k|đ|đồng|vnđ|vnd)?)/iu],
    ['weightDimensions', /(?:cân nặng|khối lượng|kích thước|thể tích)\s*(?:là|khoảng|:)?\s*([^,.;\n]+)/iu],
  ];
  for (const [key, pattern] of captures) {
    const match = message.match(pattern);
    if (!match) continue;
    const field = setup.fields.find((item) => item.key === key);
    const captured = field?.kind === 'count' ? match[1] : match[1];
    put(key, captured);
  }
  // A short bare answer is assigned only to a field the bot actually asked about in the previous turn.
  if (!Object.keys(patch).length && !/[?？]/u.test(message) && !/(?:là gì|bao nhiêu|như thế nào|được không|có không)/iu.test(message)) {
    const assistantMessages = history.filter((item) => ['model', 'assistant', 'bot'].includes(item.role || item.sender));
    const lastQuestion = String(assistantMessages.at(-1)?.content || assistantMessages.at(-1)?.text || '');
    const candidates = setup.fields.filter((field) => !existing[field.key] && [...questionVariantsFor(setup, field), field.question].some((question) => question && lastQuestion.includes(question)));
    const single = message.trim().match(/^(?:dạ[, ]*)?(.{2,180})[.!]?$/iu)?.[1];
    if (single && candidates.length) {
      const askedForBothContacts = Boolean(questionVariants.customerName?.some((variant) => variant && lastQuestion.includes(variant))
        && questionVariants.customerPhone?.some((variant) => variant && lastQuestion.includes(variant)));
      const phoneMatch = single.match(/(?:\+84|0)\d(?:[\s.-]?\d){8,9}/u);
      if (askedForBothContacts && phoneMatch) {
        put('customerPhone', phoneMatch[0]);
        const nameValue = single
          .replace(phoneMatch[0], '')
          .replace(/(?:sđt|số điện thoại|liên hệ|phone)\s*(?:của (?:mình|tôi|anh|chị))?\s*(?:là|:)?/iu, '')
          .replace(/^(?:tên(?: người liên hệ)?\s*(?:là|:)?|người liên hệ\s*(?:là|:)?)/iu, '')
          .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/gu, '')
          .trim();
        if (nameValue && !/\d/u.test(nameValue)) put('customerName', nameValue);
      } else {
        const typed = candidates.filter((field) => field.kind === 'phone' && /(?:\+84|0)\d(?:[\s.-]?\d){8,9}/u.test(single) || field.kind === 'count' && /^[1-9]\d{0,2}(?:\s*(?:người|khách|hành khách))?$/iu.test(single));
        const target = typed.length === 1 ? typed[0] : candidates.sort((a, b) => lastQuestion.indexOf([...questionVariantsFor(setup, a), a.question].find((q) => q && lastQuestion.includes(q)) || '') - lastQuestion.indexOf([...questionVariantsFor(setup, b), b.question].find((q) => q && lastQuestion.includes(q)) || ''))[0];
        if (target.kind === 'count') put(target.key, single.match(/^([1-9]\d{0,2})/u)?.[1]);
        else put(target.key, single);
      }
    }
  }
  return patch;
}

const questionVariants: Record<string, string[]> = {
  customerName: ['Anh/chị cho em xin tên người liên hệ đặt dịch vụ được không ạ?', 'Em xin tên người đặt để ghi nhận yêu cầu nhé ạ?', 'Mình cho em xin tên người liên hệ ạ?', 'Anh/chị cho em xin tên người liên hệ và số điện thoại để hoàn tất thông tin dịch vụ ạ?'],
  customerPhone: ['Anh/chị cho em xin số điện thoại liên hệ ạ?', 'Mình để lại số điện thoại để nhân viên liên hệ nhé ạ?', 'Em xin số điện thoại của anh/chị ạ?', 'Anh/chị cho em xin tên người liên hệ và số điện thoại để hoàn tất thông tin dịch vụ ạ?'],
  pickupAddress: ['Anh/chị muốn đón xe ở đâu ạ?', 'Mình cho em xin điểm đón cụ thể nhé ạ?', 'Anh/chị gửi em địa chỉ đón nhé ạ?'],
  destinationAddress: ['Anh/chị muốn đi đến đâu ạ?', 'Mình cho em xin địa chỉ điểm đến nhé ạ?', 'Điểm đến của chuyến đi ở đâu ạ?'],
  pickupAt: ['Anh/chị dự kiến khởi hành lúc nào ạ?', 'Mình muốn được đón vào ngày giờ nào ạ?', 'Thời gian khởi hành dự kiến là khi nào ạ?'],
  passengerCount: ['Chuyến đi có bao nhiêu hành khách ạ?', 'Đoàn mình có bao nhiêu người ạ?', 'Mình cho em xin số hành khách nhé ạ?'],
  itinerary: ['Anh/chị dự kiến đi qua những địa điểm nào ạ?', 'Mình cho em xin lịch trình hoặc các điểm muốn ghé nhé?', 'Lịch trình thuê xe của mình gồm những điểm nào ạ?'],
  startsAt: ['Anh/chị muốn bắt đầu vào ngày giờ nào ạ?', 'Thời gian bắt đầu dự kiến là khi nào ạ?', 'Mình muốn khởi hành ngày nào ạ?'],
  endsAt: ['Anh/chị dự kiến kết thúc hoặc trả xe lúc nào ạ?', 'Mình thuê xe đến ngày giờ nào ạ?', 'Thời gian kết thúc lịch trình dự kiến là khi nào ạ?'],
  cargo: ['Anh/chị cần chuyển những hàng hóa/đồ đạc nào ạ?', 'Mình mô tả giúp em loại hàng và số lượng nhé?', 'Anh/chị cần vận chuyển mặt hàng gì ạ?'],
  time: ['Anh/chị muốn vận chuyển vào ngày giờ nào ạ?', 'Mình dự kiến chuyển hàng khi nào ạ?', 'Thời gian lấy/giao mong muốn là lúc nào ạ?'],
  truckType: ['Anh/chị cần loại xe tải nào ạ?', 'Mình dự kiến cần xe tải loại nào ạ?', 'Anh/chị có yêu cầu cụ thể về loại xe tải không ạ?'],
  destination: ['Anh/chị đang quan tâm tour hoặc khách sạn ở đâu ạ?', 'Mình muốn đi du lịch tại địa điểm nào ạ?', 'Điểm đến dự kiến của mình là ở đâu ạ?'],
  travelDates: ['Anh/chị dự kiến đi vào thời gian nào ạ?', 'Mình muốn đi ngày nào hoặc khoảng thời gian nào ạ?', 'Thời gian dự kiến cho chuyến du lịch là khi nào ạ?'],
  guests: ['Đoàn mình dự kiến có bao nhiêu người ạ?', 'Anh/chị cho em xin số khách dự kiến nhé?', 'Mình dự kiến đặt cho bao nhiêu khách ạ?'],
  budget: ['Anh/chị có ngân sách dự kiến cho chuyến đi không ạ?', 'Mình dự trù ngân sách khoảng bao nhiêu ạ?', 'Anh/chị muốn tham khảo trong mức ngân sách nào ạ?'],
  preference: ['Anh/chị quan tâm tour trọn gói hay khách sạn ạ?', 'Mình muốn tìm tour hay chủ yếu cần khách sạn ạ?', 'Anh/chị mô tả thêm nhu cầu du lịch giúp em nhé?'],
};
const truckQuestionVariants: Record<string, string[]> = {
  pickupAddress: ['Anh/chị muốn lấy hàng tại địa chỉ nào ạ?', 'Mình gửi em địa chỉ điểm lấy hàng nhé ạ?', 'Điểm lấy hàng cụ thể ở đâu ạ?'],
  destinationAddress: ['Anh/chị muốn giao hàng đến đâu ạ?', 'Mình cho em xin địa chỉ giao hàng nhé ạ?', 'Điểm giao hàng cụ thể ở đâu ạ?'],
};
function questionVariantsFor(setup: BookingSetup, field: Field): string[] {
  return (setup.service === 'truck' ? truckQuestionVariants[field.key] : undefined)
    || questionVariants[field.key]
    || [field.question, field.question, field.question];
}
function ruleQuestions(setup: BookingSetup, fields: Field[], history: any[]) {
  return fields.slice(0, 2).map((field) => {
    const options = questionVariantsFor(setup, field);
    const previous = history.filter((item) => ['model', 'assistant', 'bot'].includes(item.role || item.sender)).slice(-4).map((item) => fold(String(item.content || item.text || '')));
    const available = options.filter((option) => !previous.some((prior) => prior.includes(fold(option))));
    const pool = available.length ? available : options;
    return pool[0];
  }).join(' ');
}
function askedFieldsForBooking(setup: BookingSetup, history: any[], current: any, quoteCompleted: boolean) {
  const lastAssistant = [...history].reverse().find((item) => ['model', 'assistant', 'bot'].includes(item?.role || item?.sender));
  const question = String(current?.nextQuestion || lastAssistant?.content || lastAssistant?.text || '');
  const eligible = setup.fields.filter((field) => !field.afterQuote || quoteCompleted);
  const asked = eligible.filter((field) => [field.question, ...questionVariantsFor(setup, field)].some((variant) => variant && question.includes(variant)));
  if (asked.length) return asked.slice(0, 2).map(({ key, label }) => ({ key, label }));
  const nextKey = String(current?.nextMissingKey || '');
  const fallback = eligible.find((field) => field.key === nextKey);
  return fallback ? [{ key: fallback.key, label: fallback.label }] : [];
}
const meaningfulMessage = (message: string) => message.trim().length >= 4 && !/^(?:chào(?: bạn| em| anh| chị)?|xin chào|hi|hello|alo|ok|okay|vâng|dạ|ừ|ừm|cảm ơn)[.! ]*$/iu.test(message.trim());
const OPS_SUPPORT_ON_AI_CREDITS_EXHAUSTED = 'Dạ, nội dung này em chưa xử lý tự động được; anh/chị vui lòng nhờ DCE Ops hỗ trợ thêm ạ.';
function isGeminiCreditsExhausted(error: unknown) {
  const detail = error instanceof ChainError ? error.detail : errorDetail(error);
  const text = JSON.stringify(detail);
  return /(?:\b402\b|RESOURCE_EXHAUSTED|prepayment.{0,50}credits?.{0,30}(?:deplet|exhaust)|(?:credits?|quota).{0,40}(?:deplet|exhaust|exceed)|(?:deplet|exhaust).{0,40}(?:credits?|quota))/iu.test(text);
}

type ConfirmationDecision = 'confirm' | 'reject' | 'unclear';
function confirmationText(message: string) {
  return message.toLocaleLowerCase('vi').normalize('NFD').replace(/[\u0300-\u036f]/gu, '').replace(/đ/gu, 'd').replace(/[.!?,;:]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}
function isCorrectionMessage(message: string) {
  return /(?:sua|chinh|doi|thay|nham|sai|cap nhat|khong phai|dia chi .*?(?:la|la phai)|so dien thoai .*?(?:la|la phai))/u.test(confirmationText(message));
}
function ruleConfirmation(message: string): ConfirmationDecision {
  const text = confirmationText(message);
  if (/^(?:khong|chua|sai|khong dung|khong chinh xac|khong xac nhan|chua dung|chua chinh xac)(?:\s|$)/u.test(text)) return 'reject';
  if (/^(?:(?:da|vang|uh|um)\s+)?(?:dung(?: roi)?|chinh xac|chuan(?: roi)?|xac nhan|em xac nhan|anh xac nhan|chi xac nhan|dong y|ok|oke|okay|yes|confirm)(?:\s+(?:nhe|a|em|roi))?$/u.test(text)) return 'confirm';
  return 'unclear';
}
async function qwenConfirmation(message: string, setup: BookingSetup, timeoutMs = 60_000) {
  const system = `Khách vừa xem bản tóm tắt thông tin ${SERVICE_LABELS[setup.service]}. Chỉ phân loại tin nhắn mới nhất là khách xác nhận bản tóm tắt (confirm), từ chối/chưa đúng (reject), hay chưa rõ (unclear). Nếu khách hỏi thêm hoặc nói nội dung không thể hiện rõ đồng ý/từ chối thì chọn unclear. Không trích xuất trường, không trả lời khách. Chỉ trả JSON {"decision":"confirm|reject|unclear"}.`;
  const result = await callPassengerQwen(system, {
    latestMessage: message,
    phase: 'customer_confirmation',
  }, 80, timeoutMs);
  const parsed = parsePassengerQwenJson(result.text);
  const decision = parsed?.decision;
  if (!['confirm', 'reject', 'unclear'].includes(decision)) throw new Error('QWEN_CONFIRMATION_SCHEMA');
  return { decision: decision as ConfirmationDecision, elapsedMs: result.elapsedMs, model: result.model, rawOutput: result.text };
}

async function geminiConfirmation(message: string, history: any[], setup: BookingSetup, fields: Record<string, string>, call: ModelCall) {
  const schema = { type: Type.OBJECT, required: ['decision', 'reply'], properties: { decision: { type: Type.STRING, enum: ['confirm', 'reject', 'unclear'] }, reply: { type: Type.STRING } } };
  const system = `Phân loại phản hồi của khách sau khi xem tóm tắt đặt dịch vụ ${SERVICE_LABELS[setup.service]}. Chọn confirm chỉ khi khách đồng ý rõ ràng; reject khi khách nói thông tin sai/chưa đúng; unclear nếu hỏi thêm hoặc không rõ. Không suy diễn sự đồng ý. Nếu khách hỏi một câu cụ thể, trả lời ngắn gọn, chỉ dựa trên hội thoại/tóm tắt đã có; không báo giá, không khẳng định đã đặt hoặc đã chuyển cho nhân viên. Nếu không có câu hỏi, reply có thể là chuỗi rỗng. Chỉ trả JSON.`;
  const result = await call(system, { latestMessage: message, recentHistory: recentHistory(history, message).slice(-7), summary: fields }, schema);
  const decision = result.value?.decision;
  if (!['confirm', 'reject', 'unclear'].includes(decision) || typeof result.value?.reply !== 'string') throw new Error('GEMINI_CONFIRMATION_SCHEMA');
  return { decision: decision as ConfirmationDecision, reply: result.value.reply.trim().slice(0, 1200), detail: result.detail };
}

function confirmationSummary(setup: BookingSetup, fields: Record<string, string>) {
  const rows = setup.fields.flatMap((field) => {
    const value = fields[field.key];
    if (!value) return [];
    const display = field.key === 'driverOption'
      ? (value === 'with_driver' ? 'Có tài xế' : value === 'without_driver' ? 'Tự lái' : value)
      : value;
    return [`• ${field.label}: ${display}`];
  });
  return `Dạ, em đã ghi nhận đầy đủ thông tin:\n${rows.join('\n')}\nAnh/chị kiểm tra lại và xác nhận giúp em ạ.`;
}

const fieldsSchema = (setup: BookingSetup) => ({
  type: Type.OBJECT,
  required: ['fields', 'clearFields', 'reply'],
  properties: {
    fields: { type: Type.OBJECT, properties: Object.fromEntries(setup.fields.map((field) => [field.key, { type: Type.STRING }])) },
    clearFields: { type: Type.ARRAY, items: { type: Type.STRING, enum: setup.fields.map((field) => field.key) } },
    reply: { type: Type.STRING },
  },
});

async function geminiExtract(setup: BookingSetup, message: string, history: any[], fields: Record<string, string>, askableFields: Field[], call: ModelCall) {
  const askable = askableFields.map(({ key, label }) => ({ key, label }));
  const system = `Bạn là trợ lý ${setup.geminiPrimary ? 'tư vấn' : 'dự phòng'} cho dịch vụ ${SERVICE_LABELS[setup.service]}. ${setup.instructions}\nĐọc tối đa 7 lượt gần nhất và đối chiếu tin nhắn mới nhất với dữ liệu hiện có. Trả JSON {"fields":{},"clearFields":[],"reply":"..."}. Chỉ đưa vào fields các giá trị được khách nói rõ ở tin mới nhất. Chỉ đưa key vào clearFields khi khách nói rõ muốn xóa/bỏ trường đó; tuyệt đối không coi việc không nhắc lại là xóa. reply phải trả lời câu hỏi/yêu cầu mới nhất của khách một cách tự nhiên, dựa trên thông tin có sẵn. Nếu cần hỏi thêm, chỉ hỏi tối đa hai trường nằm trong askableFields được truyền vào; tuyệt đối không hỏi trường nào ngoài danh sách này. Trước khi Ops xác nhận đã báo giá, không được hỏi tên hoặc số điện thoại liên hệ. Không tự báo giá, không tuyên bố đã đặt xe/chuyển cho nhân viên, không tự bịa chính sách. Nếu không biết câu trả lời, nói rõ nhân viên cần hỗ trợ.`;
  return call(system, { message, history: recentHistory(history, message).slice(-7), currentInfo: fields, askableFields: askable }, fieldsSchema(setup));
}

function tourConversationHistory(history: any[], latestMessage: string) {
  const messages = (Array.isArray(history) ? history : []).flatMap((item) => {
    const rawRole = String(item?.role || item?.sender || '').toLowerCase();
    const role = ['assistant', 'model', 'bot'].includes(rawRole) ? 'assistant' : rawRole === 'user' ? 'user' : '';
    const content = String(item?.content ?? item?.text ?? '').trim();
    return role && content ? [{ role, content }] : [];
  });
  const last = messages.at(-1);
  if (last?.role === 'user' && last.content === latestMessage.trim()) messages.pop();
  return messages;
}

function tourQwenSystem(setup: BookingSetup, phase: 'extract' | 'confirmation') {
  const common = `Bạn là trợ lý tư vấn dịch vụ du lịch của Đi Chung. ${setup.instructions}\nDùng toàn bộ hội thoại được cung cấp để hiểu ngữ cảnh và trả lời tin nhắn mới nhất. Chỉ dựa vào dữ kiện đã xuất hiện; không bịa tour, giá, phòng trống, lịch trình bán chính thức, chính sách hoặc lời hứa. Nếu hội thoại không có câu trả lời, hãy nói rõ cần nhân viên kiểm tra. Trả lời bằng tiếng Việt tự nhiên, ngắn gọn, đúng ngữ cảnh du lịch; không dùng từ ngữ lấy hàng/giao hàng. Chỉ trả JSON hợp lệ, không markdown.`;
  if (phase === 'confirmation') {
    return `${common}\nPhân loại tin nhắn mới nhất sau khi khách xem bản tóm tắt: confirm chỉ khi đồng ý rõ ràng; reject nếu nói sai/chưa đúng; unclear nếu hỏi thêm hoặc chưa rõ. Không suy diễn đồng ý. Nếu khách hỏi thêm, trả lời trong reply theo hội thoại; không báo giá. JSON: {"decision":"confirm|reject|unclear","reply":"câu trả lời hoặc chuỗi rỗng"}.`;
  }
  return `${common}\nChỉ trích xuất fields khi tin nhắn mới nhất của khách nói rõ hoặc sửa thông tin. Có thể dùng lịch sử để hiểu câu trả lời ngắn và để trả lời câu hỏi, nhưng không lấy dữ kiện cũ làm thông tin mới. Không ghi giá. Chỉ xóa trường khi khách yêu cầu xóa rõ ràng. Hỏi tự nhiên theo nhu cầu, không ép khách điền form. JSON: {"fields":{},"clearFields":[],"reply":"câu trả lời cho tin mới nhất"}.`;
}

async function qwenTourExtract(setup: BookingSetup, message: string, history: any[], fields: Record<string, string>, askableFields: Field[], timeoutMs: number) {
  const conversationHistory = tourConversationHistory(history, message);
  const result = await callPassengerQwen(tourQwenSystem(setup, 'extract'), {
    service: SERVICE_LABELS[setup.service],
    phase: 'tour_consultation',
    conversationHistory,
    latestMessage: message,
    currentInfo: fields,
    askableFields: askableFields.map(({ key, label }) => ({ key, label })),
  }, 700, timeoutMs);
  const parsed = parsePassengerQwenJson(result.text);
  if (!parsed?.fields || typeof parsed.fields !== 'object' || Array.isArray(parsed.fields)
      || !Array.isArray(parsed.clearFields) || typeof parsed.reply !== 'string' || !parsed.reply.trim()) {
    throw new Error('QWEN_TOUR_EXTRACTION_SCHEMA');
  }
  const allowed = new Set(setup.fields.map((field) => field.key));
  const patch = Object.fromEntries(Object.entries(parsed.fields).filter(([key, value]) => allowed.has(key) && typeof value === 'string'));
  const clearFields = parsed.clearFields.filter((key: unknown): key is string => typeof key === 'string' && allowed.has(key));
  return { fields: patch, clearFields, reply: parsed.reply.trim().slice(0, 1600), elapsedMs: result.elapsedMs, model: result.model, rawOutput: result.text, conversationMessageCount: conversationHistory.length };
}

async function qwenBookingContextFallback(setup: BookingSetup, message: string, history: any[], fields: Record<string, string>, timeoutMs: number) {
  const conversationHistory = tourConversationHistory(history, message);
  const system = `Bạn là trợ lý CSKH cho dịch vụ ${SERVICE_LABELS[setup.service]} của Đi Chung. ${setup.instructions}\n${setup.service === 'ride' ? 'Đây là dịch vụ CHỞ NGƯỜI theo chuyến. Chỉ dùng điểm đón, điểm đến, giờ khởi hành và số hành khách; tuyệt đối không nhắc lấy hàng, giao hàng, hàng hóa hoặc vận chuyển đồ.' : ''} Gemini đang không khả dụng. Đọc toàn bộ hội thoại để hiểu nhu cầu; lấy dữ kiện do khách cung cấp trong hội thoại nhưng chưa có trong currentInfo. Không dùng lời bot làm bằng chứng, không bịa hoặc tự xóa dữ liệu. Trả lời tin mới nhất tự nhiên, ngắn gọn. Không báo giá, không khẳng định đã đặt/chuyển nhân viên. Nếu không có dữ kiện mới và cũng không thể trả lời có căn cứ, để reply rỗng. Chỉ trả JSON hợp lệ: {"fields":{},"clearFields":[],"reply":"..."}.`;
  const result = await callPassengerQwen(system, {
    service: SERVICE_LABELS[setup.service],
    phase: 'full_conversation_recovery',
    conversationHistory,
    latestMessage: message,
    currentInfo: fields,
  }, 700, timeoutMs);
  const parsed = parsePassengerQwenJson(result.text);
  if (!parsed?.fields || typeof parsed.fields !== 'object' || Array.isArray(parsed.fields)
      || !Array.isArray(parsed.clearFields) || typeof parsed.reply !== 'string') {
    throw new Error('QWEN_BOOKING_CONTEXT_SCHEMA');
  }
  const allowed = new Set(setup.fields.map((field) => field.key));
  const patch = Object.fromEntries(Object.entries(parsed.fields).filter(([key, value]) => allowed.has(key) && typeof value === 'string'));
  const clearFields = parsed.clearFields.filter((key: unknown): key is string => typeof key === 'string' && allowed.has(key));
  const customerEvidence = conversationHistory.filter((item) => item.role === 'user').map((item) => item.content).join('\n');
  return { fields: patch, clearFields, reply: parsed.reply.trim().slice(0, 1600), elapsedMs: result.elapsedMs, model: result.model, rawOutput: result.text, conversationMessageCount: conversationHistory.length, customerEvidence };
}

async function qwenTourConfirmation(message: string, history: any[], setup: BookingSetup, fields: Record<string, string>, timeoutMs: number) {
  const conversationHistory = tourConversationHistory(history, message);
  const result = await callPassengerQwen(tourQwenSystem(setup, 'confirmation'), {
    service: SERVICE_LABELS[setup.service],
    phase: 'customer_confirmation',
    conversationHistory,
    latestMessage: message,
    summary: fields,
  }, 400, timeoutMs);
  const parsed = parsePassengerQwenJson(result.text);
  if (!['confirm', 'reject', 'unclear'].includes(parsed?.decision) || typeof parsed.reply !== 'string') {
    throw new Error('QWEN_TOUR_CONFIRMATION_SCHEMA');
  }
  return { decision: parsed.decision as ConfirmationDecision, reply: parsed.reply.trim().slice(0, 1200), elapsedMs: result.elapsedMs, model: result.model, rawOutput: result.text, conversationMessageCount: conversationHistory.length };
}

async function geminiFinalReview(setup: BookingSetup, message: string, history: any[], fields: Record<string, string>, call: ModelCall) {
  const schema = { type: Type.OBJECT, required: ['valid', 'invalidFields'], properties: {
    valid: { type: Type.BOOLEAN },
    invalidFields: { type: Type.ARRAY, items: { type: Type.STRING, enum: setup.fields.map((field) => field.key) } },
  } };
  const system = `Bạn là bước kiểm tra cuối cho hồ sơ ${SERVICE_LABELS[setup.service]}. Đối chiếu 7 lượt hội thoại gần nhất với toàn bộ hồ sơ hiện tại. Không tự sửa hay bổ sung giá trị. Trả {"valid":boolean,"invalidFields":[]} trong đó invalidFields chỉ gồm trường không có căn cứ, mâu thuẫn hoặc đã bị khách yêu cầu xóa mà chưa xử lý đúng. Nếu hồ sơ phù hợp, valid=true và invalidFields=[].`;
  return call(system, { latestMessage: message, recentHistory: recentHistory(history, message).slice(-7), completeFields: fields }, schema);
}

export async function bookingStep(setup: BookingSetup, message: string, history: any[], current: any, call: ModelCall, trace: (step: AITraceStep) => void, qwenTimeoutMs = 60_000) {
  const info = baseInfo(current);
  const previousFields = { ...(info.serviceDraft?.fields || {}) } as Record<string, string>;
  const fields: Record<string, string> = {};
  for (const field of setup.fields) {
    const value = safeField(field, previousFields[field.key]);
    if (value) fields[field.key] = value;
  }
  if (setup.service === 'rent' && !fields.driverOption) fields.driverOption = 'with_driver';
  const quoteCompleted = info.serviceDraft?.quoteStatus === 'quoted';
  // Contact details are ineligible until Ops has explicitly marked the quote as sent.
  const eligibleFields = setup.fields.filter((field) => !field.afterQuote || quoteCompleted);
  const required = eligibleFields.filter((field) => !field.optional);
  const rulePatch: Record<string, string> = ruleExtractText(message, setup, history, fields);
  let patch: Record<string, unknown> = { ...rulePatch };
  let clearFields: string[] = [];
  let qwenFailed = false;
  let source: 'rule' | 'qwen' | 'gemini' | 'rule_fallback' = 'rule';
  let reply = '';
  const rejected: string[] = [];
  let finalAuditValid = false;
  let finalAuditFailed = false;
  let geminiCreditsExhausted = false;
  let geminiFailed = false;
  let qwenContextGrounding: string | undefined;

  if (info.serviceDraft?.confirmationStatus === 'awaiting_confirmation' && !isCorrectionMessage(message) && !Object.keys(rulePatch).length) {
    let decision = ruleConfirmation(message);
    let geminiConfirmationReply = '';
    trace({ node: `${setup.service}_confirmation_rule`, status: decision === 'unclear' ? 'skip' : 'ok', reason: decision === 'confirm' ? 'CONFIRMATION_RECOGNIZED' : decision === 'reject' ? 'CONFIRMATION_REJECTED' : 'RULE_UNCLEAR' });
    if (setup.geminiPrimary) {
      try {
        const started = Date.now();
        const fallback = await geminiConfirmation(message, history, setup, fields, call);
        decision = fallback.decision;
        geminiConfirmationReply = fallback.reply;
        source = 'gemini';
        trace({ node: `${setup.service}_confirmation_gemini`, status: 'ok', reason: 'GEMINI_CONFIRMATION_CLASSIFIED', elapsedMs: Date.now() - started, detail: { ...fallback.detail, decision } });
      } catch (geminiError) {
        trace({ node: `${setup.service}_confirmation_gemini`, status: 'error', reason: geminiError instanceof ChainError ? geminiError.code : 'GEMINI_ERROR', detail: geminiError instanceof ChainError ? geminiError.detail : errorDetail(geminiError) });
        if (setup.service === 'tour') {
          try {
            const fallback = await qwenTourConfirmation(message, history, setup, fields, qwenTimeoutMs);
            decision = fallback.decision;
            geminiConfirmationReply = fallback.reply;
            source = 'qwen';
            trace({ node: 'tour_confirmation_qwen', status: 'ok', reason: 'GEMINI_UNAVAILABLE_QWEN_CLASSIFIED', elapsedMs: fallback.elapsedMs, detail: { model: fallback.model, decision, conversationMessageCount: fallback.conversationMessageCount, rawOutput: fallback.rawOutput } });
          } catch (qwenError) {
            geminiFailed = true;
            source = 'rule_fallback';
            trace({ node: 'tour_confirmation_qwen', status: 'error', reason: 'QWEN_TOUR_CONFIRMATION_FAILED', detail: errorDetail(qwenError) });
          }
        } else {
          geminiFailed = true;
          source = 'rule_fallback';
        }
      }
    } else if (decision === 'unclear') {
      try {
        const result = await qwenConfirmation(message, setup, qwenTimeoutMs);
        decision = result.decision;
        trace({ node: `${setup.service}_confirmation_qwen`, status: 'ok', reason: 'CONFIRMATION_CLASSIFIED', elapsedMs: result.elapsedMs, detail: { decision, model: result.model, rawOutput: result.rawOutput } });
      } catch (error) {
        trace({ node: `${setup.service}_confirmation_qwen`, status: 'error', reason: 'QWEN_CONFIRMATION_FAILED', detail: errorDetail(error) });
        try {
          const started = Date.now();
          const fallback = await geminiConfirmation(message, history, setup, fields, call);
          decision = fallback.decision;
          geminiConfirmationReply = fallback.reply;
          source = 'gemini';
          trace({ node: `${setup.service}_confirmation_gemini`, status: 'ok', reason: 'GEMINI_CONFIRMATION_CLASSIFIED', elapsedMs: Date.now() - started, detail: { ...fallback.detail, decision } });
        } catch (geminiError) {
          geminiFailed = true;
          source = 'rule_fallback';
          trace({ node: `${setup.service}_confirmation_gemini`, status: 'error', reason: geminiError instanceof ChainError ? geminiError.code : 'GEMINI_ERROR', detail: geminiError instanceof ChainError ? geminiError.detail : errorDetail(geminiError) });
        }
      }

    if (geminiFailed) {
      const serviceDraft = { ...info.serviceDraft, fields, ready: true, missing: [], needsStaff: true, confirmationStatus: 'awaiting_confirmation' as const };
      const shippingInfo = { ...info, serviceDraft, missingFields: [], missingKeys: [], isComplete: false, isConfirmed: false, nextAction: 'NEEDS_STAFF', nextQuestion: SUPPORT_MESSAGE };
      trace({ node: 'rule_ops_fallback', status: 'ok', reason: 'GEMINI_UNAVAILABLE_HANDOFF', detail: { output: SUPPORT_MESSAGE } });
      return { reply: SUPPORT_MESSAGE, shippingInfo, quickReplies: [], source: 'rule_fallback' as const };
    }
  }

    const accepted = decision === 'confirm';
    const postQuoteConfirmed = accepted && quoteCompleted;
    const confirmationStatus = postQuoteConfirmed ? 'customer_confirmed' : accepted ? 'quote_pending' : 'awaiting_confirmation';
    const reply = decision === 'unclear' && geminiConfirmationReply
      ? geminiConfirmationReply
      : accepted
      ? postQuoteConfirmed
        ? 'Dạ, em đã ghi nhận anh/chị xác nhận thông tin. Nhân viên điều phối sẽ tiếp tục xử lý yêu cầu của mình ạ.'
        : 'Dạ, em đã ghi nhận anh/chị xác nhận thông tin. Anh/chị chờ em một chút, em kiểm tra giá rồi báo lại ạ.'
      : decision === 'reject'
        ? 'Dạ, anh/chị cho em biết mục thông tin nào cần chỉnh nhé. Nếu các thông tin đã đúng, anh/chị xác nhận giúp em ạ.'
        : 'Anh/chị xác nhận giúp em: thông tin trên đã đúng chưa ạ? Nếu cần sửa, mình cho em biết mục cần chỉnh nhé.';
    const safeReply = /(?:\d[\d., ]*\s*(?:đồng|vnđ|vnd|₫)|đã\s+(?:đặt xe|đặt phòng|thanh toán|điều xe|chuyển cho nhân viên))/iu.test(reply) ? SUPPORT_MESSAGE : reply;
    const serviceDraft: ServiceDraft = {
      ...info.serviceDraft,
      fields,
      ready: true,
      missing: [],
      needsStaff: accepted,
      confirmationStatus,
      ...(accepted && !quoteCompleted ? { quoteStatus: 'pending' as const, afterQuotePromptSent: false } : {}),
    };
    const shippingInfo = {
      ...info,
      serviceDraft,
      missingFields: [],
      missingKeys: [],
      isComplete: false,
      isConfirmed: false,
      nextAction: postQuoteConfirmed ? 'CUSTOMER_CONFIRMED_MANUAL' : accepted ? 'QUOTE_PENDING_MANUAL' : 'AWAIT_CONFIRMATION',
      nextQuestion: safeReply,
    };
    trace({ node: source === 'gemini' ? `${setup.service}_gemini_confirmation_reply` : source === 'qwen' ? 'tour_qwen_confirmation_reply' : 'rule_confirmation_reply', status: 'ok', reason: postQuoteConfirmed ? 'POST_QUOTE_CUSTOMER_CONFIRMED' : accepted ? 'QUOTE_PENDING_NO_API' : decision === 'reject' ? 'ASK_FOR_CORRECTION' : source === 'gemini' ? 'GEMINI_ANSWERED_CONFIRMATION_QUESTION' : source === 'qwen' ? 'QWEN_ANSWERED_CONFIRMATION_QUESTION' : 'ASK_CONFIRMATION_AGAIN', detail: { decision, output: safeReply } });
    return { reply: safeReply, shippingInfo, quickReplies: [], source };
  }

  if (message.trim() && isPriceQuestion(message) && !setup.geminiPrimary) {
    reply = NO_QUOTE_API_REPLY;
    trace({ node: 'quote_guard', status: 'ok', reason: 'NO_QUOTE_API', detail: { service: setup.service } });
  } else if (meaningfulMessage(message) || (setup.geminiPrimary && message.trim())) {
    if (setup.geminiPrimary) {
      qwenFailed = true;
      trace({ node: `${setup.service}_qwen_extract`, status: 'skip', reason: 'GEMINI_PRIMARY_SERVICE' });
    } else if (Object.keys(rulePatch).length && setup.service !== 'ride') {
      patch = { ...rulePatch };
      trace({ node: `${setup.service}_qwen_extract`, status: 'skip', reason: 'RULE_EXTRACTION_SUCCEEDED', detail: { ruleFields: Object.keys(rulePatch) } });
    } else {
      try {
        const askedFields = askedFieldsForBooking(setup, history, current, quoteCompleted);
        const extracted = await extractWithQwen({
          message,
          service: SERVICE_LABELS[setup.service],
          instructions: setup.instructions,
          fields: setup.fields,
          fieldHints: askedFields,
          timeoutMs: qwenTimeoutMs,
        });
        patch = { ...extracted.fields, ...rulePatch };
        clearFields = extracted.clearFields.filter(
          (key): key is string => typeof key === 'string'
        );
        source = 'qwen';
        trace({
          node: `${setup.service}_qwen_extract`,
          status: 'ok',
          reason: 'QWEN_PATCH_RECEIVED',
          elapsedMs: extracted.elapsedMs,
          detail: {
            ...extracted.detail,
            qwenRequestContext: {
              latestMessage: message,
              askedFields,
              includesPriorConversation: false,
              includesCurrentInfo: false,
            },
          },
        });
        const suspiciousLoss = setup.fields.filter((field) => Boolean(fields[field.key]) && (
          clearFields.includes(field.key) || Object.prototype.hasOwnProperty.call(patch, field.key) && (patch[field.key] === null || patch[field.key] === '')
        ));
        const invalidationNotGrounded = suspiciousLoss.some((field) => !isExplicitClear(message, field));
        // Ride always asks Qwen to independently extract the latest passenger message,
        // even when deterministic rules found something. If Qwen has no grounded,
        // type-safe extraction, continue to Gemini as the fallback (like Express).
        const qwenHasUsefulRideExtraction = setup.service === 'ride' && Object.entries(extracted.fields).some(([key, value]) => {
          const field = setup.fields.find((item) => item.key === key);
          const safe = field && safeField(field, value);
          return Boolean(field && safe && isGrounded(message, safe, field));
        });
        const noUsefulExtraction = setup.service === 'ride'
          ? !qwenHasUsefulRideExtraction && clearFields.length === 0
          : !Object.keys(patch).some((key) => patch[key] !== null && patch[key] !== '') && clearFields.length === 0;
        if (suspiciousLoss.length && invalidationNotGrounded) {
          trace({ node: `${setup.service}_qwen_loss_guard`, status: 'info', reason: 'GEMINI_CONFIRM_REQUIRED_FOR_FIELD_REMOVAL', detail: { fields: suspiciousLoss.map((field) => field.key) } });
          clearFields = suspiciousLoss.map((field) => field.key);
        }
        if (noUsefulExtraction) qwenFailed = true;
      } catch (error) {
        qwenFailed = true;
        trace({ node: `${setup.service}_qwen_extract`, status: 'error', reason: 'QWEN_EXTRACTION_FAILED', detail: errorDetail(error) });
      }
    }

    // Gemini is primary for Tour and verifies deletions on other services; Tour alone falls back to Qwen after Gemini fails.
    if (qwenFailed || clearFields.length || setup.geminiPrimary) {
      const started = Date.now();
      try {
        const modelFields = setup.service === 'ride' ? { ...fields, ...rulePatch } : fields;
        const askableFields = setup.flexible ? setup.fields : required.filter((field) => !modelFields[field.key]).slice(0, 2);
        const result = await geminiExtract(setup, message, history, modelFields, askableFields, call);
        if (!result.value || typeof result.value.fields !== 'object' || !result.value.fields || Array.isArray(result.value.fields) || !Array.isArray(result.value.clearFields) || typeof result.value.reply !== 'string') throw new Error('GEMINI_EXTRACTION_SCHEMA');
        if (setup.service === 'tour' && !result.value.reply.trim()) throw new Error('GEMINI_TOUR_EMPTY_REPLY');
        const geminiPatch = result.value.fields as Record<string, unknown>;
        const geminiClear = result.value.clearFields.filter((key: unknown): key is string => typeof key === 'string' && setup.fields.some((field) => field.key === key));
        if (qwenFailed || setup.geminiPrimary) patch = { ...patch, ...geminiPatch };
        // Gemini verifies clears on the standard path; Tour's Qwen fallback also requires an explicit request in the latest message.
        const confirmedClears = geminiClear.filter((key: string) => {
          const field = setup.fields.find((item) => item.key === key)!;
          return isExplicitClear(message, field);
        });
        clearFields = confirmedClears;
        trace({ node: `${setup.service}_gemini_fallback`, status: 'ok', reason: qwenFailed ? 'QWEN_FALLBACK_EXTRACTED' : 'GEMINI_CONFIRMED_FIELD_CHANGE', elapsedMs: Date.now() - started, detail: { ...result.detail, confirmedClears } });
        source = 'gemini';
        if (qwenFailed || setup.geminiPrimary) reply = result.value.reply.trim().slice(0, 1600);
      } catch (error) {
        geminiCreditsExhausted ||= isGeminiCreditsExhausted(error);
        geminiFailed = true;
        trace({ node: `${setup.service}_gemini_fallback`, status: 'error', reason: error instanceof ChainError ? error.code : 'GEMINI_ERROR', detail: error instanceof ChainError ? error.detail : errorDetail(error) });
        // If confirmation fails, keep the last accepted value. Never erase a field on an unverified model signal.
        clearFields = [];
        if (qwenFailed) source = 'rule_fallback';
        if (setup.service === 'tour') {
          try {
            const askableFields = setup.flexible ? setup.fields : required.filter((field) => !fields[field.key]).slice(0, 2);
            const fallback = await qwenTourExtract(setup, message, history, fields, askableFields, qwenTimeoutMs);
            patch = { ...patch, ...fallback.fields };
            clearFields = fallback.clearFields.filter((key: string) => {
              const field = setup.fields.find((item) => item.key === key);
              return Boolean(field && isExplicitClear(message, field));
            });
            const newFields = Object.entries(fallback.fields).filter(([key, value]) => value && value !== fields[key]);
            // A valid Qwen answer is a successful fallback even when the customer supplied no new booking fields.
            reply = fallback.reply;
            source = 'qwen';
            geminiFailed = false;
            trace({ node: 'tour_qwen_fallback', status: 'ok', reason: 'GEMINI_UNAVAILABLE_QWEN_RESPONDED', elapsedMs: fallback.elapsedMs, detail: { model: fallback.model, conversationMessageCount: fallback.conversationMessageCount, rawOutput: fallback.rawOutput, fields: newFields.map(([key]) => key) } });
          } catch (qwenError) {
            source = 'rule_fallback';
            trace({ node: 'tour_qwen_fallback', status: 'error', reason: 'QWEN_TOUR_FALLBACK_FAILED', detail: errorDetail(qwenError) });
          }
        } else if (geminiCreditsExhausted) {
          try {
            const fallback = await qwenBookingContextFallback(setup, message, history, fields, qwenTimeoutMs);
            const newFields = Object.entries(fallback.fields).filter(([key, value]) => value && value !== fields[key]);
            if (newFields.length) {
              patch = { ...patch, ...fallback.fields };
              clearFields = fallback.clearFields.filter((key: string) => isExplicitClear(message, setup.fields.find((field) => field.key === key)!));
              reply = fallback.reply;
              qwenContextGrounding = fallback.customerEvidence;
              source = 'qwen';
              geminiFailed = false;
              trace({ node: `${setup.service}_qwen_context_fallback`, status: 'ok', reason: 'GEMINI_CREDITS_EXHAUSTED_QWEN_RECOVERED_FIELDS', elapsedMs: fallback.elapsedMs, detail: { model: fallback.model, conversationMessageCount: fallback.conversationMessageCount, fields: newFields.map(([key]) => key), rawOutput: fallback.rawOutput } });
            } else {
              trace({ node: `${setup.service}_qwen_context_fallback`, status: 'info', reason: 'NO_NEW_FIELDS_HANDOFF_TO_STAFF', elapsedMs: fallback.elapsedMs, detail: { model: fallback.model, conversationMessageCount: fallback.conversationMessageCount, rawOutput: fallback.rawOutput } });
            }
          } catch (qwenError) {
            trace({ node: `${setup.service}_qwen_context_fallback`, status: 'error', reason: 'QWEN_CONTEXT_FALLBACK_FAILED', detail: errorDetail(qwenError) });
          }
        }
      }
    }

    for (const field of setup.fields) {
      if (clearFields.includes(field.key)) {
        if (fields[field.key] && isExplicitClear(message, field)) delete fields[field.key];
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, field.key)) continue; // omitted in a sparse patch means preserve
      if (patch[field.key] === null || patch[field.key] === '') continue; // null is not a deletion without Gemini confirmation
      const value = safeField(field, patch[field.key]);
      if (!value || !isGrounded(qwenContextGrounding || message, value, field)) rejected.push(field.key);
      else fields[field.key] = value;
    }
    if (rejected.length) trace({ node: 'booking_field_validation', status: 'info', reason: 'UNTRUSTED_FIELDS_IGNORED', detail: { rejected } });
  }

  const missing = required.filter((field) => !fields[field.key]);
  let ready = !setup.flexible && missing.length === 0;
  if (ready && !reply && !geminiFailed) {
    const started = Date.now();
    try {
      const audit = await geminiFinalReview(setup, message, history, fields, call);
      if (!audit.value || typeof audit.value.valid !== 'boolean' || !Array.isArray(audit.value.invalidFields)) throw new Error('GEMINI_FINAL_REVIEW_SCHEMA');
      const invalidKeys = audit.value.invalidFields.filter((key: unknown): key is string => typeof key === 'string' && setup.fields.some((field) => field.key === key));
      trace({ node: `${setup.service}_gemini_final_review`, status: 'ok', reason: audit.value.valid && !invalidKeys.length ? 'FINAL_REVIEW_VALID' : 'FINAL_REVIEW_INVALID', elapsedMs: Date.now() - started, detail: { ...audit.detail, invalidFields: invalidKeys } });
      finalAuditValid = audit.value.valid && invalidKeys.length === 0;
      if (!finalAuditValid) {
        for (const key of invalidKeys) delete fields[key];
        ready = false;
      }
    } catch (error) {
      geminiCreditsExhausted ||= isGeminiCreditsExhausted(error);
      trace({ node: `${setup.service}_gemini_final_review`, status: 'error', reason: error instanceof ChainError ? error.code : 'GEMINI_ERROR', detail: error instanceof ChainError ? error.detail : errorDetail(error) });
      geminiFailed = true;
      finalAuditFailed = true;
    }
  }

  const stillMissing = eligibleFields.filter((field) => !field.optional && !fields[field.key]);
  const readyForCustomerConfirmation = !setup.flexible && ready && stillMissing.length === 0 && (finalAuditValid || finalAuditFailed);
  if (geminiFailed) {
    reply = SUPPORT_MESSAGE;
    source = 'rule_fallback';
  } else if (!reply) {
    if (readyForCustomerConfirmation) reply = confirmationSummary(setup, fields);
    else if (stillMissing.length) reply = ruleQuestions(setup, stillMissing, history);
    else if (rejected.length) reply = 'Dạ, thông tin này chưa đủ rõ để em ghi nhận. Anh/chị diễn đạt lại giúp em nhé ạ.';
    else if (!finalAuditValid && !finalAuditFailed && !setup.flexible) reply = 'Dạ, em cần xác nhận lại một vài thông tin chưa khớp với nội dung trao đổi. Anh/chị kiểm tra và gửi lại giúp em nhé ạ.';
    else reply = setup.completion;
  }
  const ruleAndQwenFailed = Object.keys(rulePatch).length === 0 && (qwenFailed || rejected.length > 0);
  if (!geminiFailed && geminiCreditsExhausted && ruleAndQwenFailed && source !== 'qwen') {
    reply = `${reply} ${OPS_SUPPORT_ON_AI_CREDITS_EXHAUSTED}`.trim();
    trace({ node: 'rule_ops_fallback', status: 'ok', reason: 'GEMINI_CREDITS_EXHAUSTED', detail: { ruleExtraction: 'no usable fields', qwenExtraction: 'failed or rejected', reply: OPS_SUPPORT_ON_AI_CREDITS_EXHAUSTED } });
  }
  if (/(?:\d[\d., ]*\s*(?:đồng|vnđ|vnd|₫)|đã\s+(?:đặt xe|đặt phòng|thanh toán|điều xe|chuyển cho nhân viên))/iu.test(reply)) reply = NO_QUOTE_API_REPLY;

  // Passenger Ride must not inherit cargo/shipping language from another service context.
  if (setup.service === 'ride' && /(?:giao hàng|lấy hàng|điểm giao hàng|địa chỉ giao hàng|hàng hóa|vận chuyển hàng|chuyển hàng)/iu.test(reply)) {
    reply = stillMissing.length ? ruleQuestions(setup, stillMissing, history) : setup.completion;
    trace({ node: 'ride_domain_guard', status: 'ok', reason: 'CARGO_LANGUAGE_SUPPRESSED', detail: { replacement: reply } });
  }

  // A model or stale nextQuestion must never ask for post-quote contacts early.
  if (!quoteCompleted && setup.fields.some((field) => field.afterQuote) &&
      /(?:tên (?:người liên hệ|khách|người đặt|người thuê)|số điện thoại|sđt|số liên hệ)/iu.test(reply)) {
    reply = stillMissing.length ? ruleQuestions(setup, stillMissing, history) : setup.completion;
    trace({ node: 'pre_quote_contact_guard', status: 'ok', reason: 'POST_QUOTE_CONTACT_QUESTION_SUPPRESSED', detail: { replacement: reply } });
  }

  // Normal responses remain rule-based; Tour keeps Qwen as its fallback after Gemini fails.
  if (!geminiFailed && source !== 'qwen' && !(source === 'gemini' && qwenFailed)) source = 'rule';
  trace({ node: source === 'gemini' ? 'gemini_fallback_reply' : source === 'qwen' ? `${setup.service}_qwen_fallback_reply` : 'rule_reply', status: 'ok', reason: source === 'gemini' ? 'GEMINI_FALLBACK_RESPONSE' : source === 'qwen' ? 'QWEN_FALLBACK_RESPONSE' : geminiFailed ? 'GEMINI_UNAVAILABLE_HANDOFF' : readyForCustomerConfirmation ? 'RULE_CONFIRMATION_SUMMARY' : stillMissing.length ? 'RULE_FOLLOWUP_SELECTED' : 'RULE_RESPONSE_CREATED', detail: { output: reply, askedMissingKeys: stillMissing.slice(0, 2).map((field) => field.key) } });

  const serviceDraft: ServiceDraft = {
    ...info.serviceDraft,
    fields,
    ready: readyForCustomerConfirmation,
    missing: stillMissing.map((field) => field.label),
    needsStaff: geminiFailed,
    ...(readyForCustomerConfirmation ? { confirmationStatus: 'awaiting_confirmation' as const } : {}),
  };
  const shippingInfo = {
    ...info,
    serviceDraft,
    completionRate: setup.flexible ? 0 : Math.round(((required.length - stillMissing.length) / Math.max(required.length, 1)) * 100),
    missingFields: serviceDraft.missing,
    missingKeys: stillMissing.map((field) => field.key),
    isComplete: false,
    isConfirmed: false,
    nextQuestion: reply,
    nextMissingKey: stillMissing[0]?.key,
    nextAction: geminiFailed ? 'NEEDS_STAFF' : readyForCustomerConfirmation ? 'AWAIT_CONFIRMATION' : 'ASK_FIELD',
  };
  return { reply, shippingInfo, quickReplies: [], source };
}
