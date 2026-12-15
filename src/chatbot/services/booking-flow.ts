import { Type, type ModelCall, recentHistory } from './gemini-client';
import { SERVICE_LABELS, type SubVertical, type ServiceDraft } from '../../shared/service-menu';
import { baseInfo, includesSpan } from '../validation/field-check';
import { ChainError, errorDetail } from '../chains/trace';
import type { AITraceStep } from '../../shared/types';
import { SUPPORT_MESSAGE } from '../../shared/support-message';

export type Field = { key: string; label: string; question: string; aliases: string[]; kind?: 'count' | 'phone' | 'address' | 'text'; optional?: boolean; afterQuote?: boolean };
export type BookingSetup = { service: Exclude<SubVertical, 'express'>; fields: Field[]; instructions: string; completion: string; flexible?: boolean; geminiPrimary?: boolean };
const fold = (s: string) => s.toLocaleLowerCase('vi').normalize('NFC').replace(/\s+/gu, ' ').trim();
const digits = (s: string) => s.replace(/\D/gu, '');
function safeField(f: Field, value: unknown): string | undefined {
  if (f.kind === 'count' && typeof value === 'number' && Number.isInteger(value)) value = String(value);
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return;
  let s = value.trim();
  if (f.key === 'destination' || f.key === 'destinationAddress') {
    s = s.replace(/^(?:(?:mình|tôi|anh|chị|em|chúng tôi|chúng mình)\s+)?(?:muốn\s+)?(?:đi\s+đến|đi\s+tới|đi|đến|tới)\s+/iu, '').trim();
  }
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
  // Explicit form-like messages are common in testing and should not need an
  // LLM call just to read clearly labelled fields.
  for (const segment of message.split(/[;\n]+/u)) {
    const labelled = segment.match(/^\s*([^:：]{1,60})\s*[:：]\s*(.+?)\s*$/u);
    if (!labelled) continue;
    const label = fold(labelled[1]);
    const field = setup.fields.find((item) => [item.label, ...item.aliases, item.key].some((alias) => fold(alias) === label));
    if (field) put(field.key, labelled[2]);
  }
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
const isPriceQuestion = (message: string) => /(?:báo\s*giá|giá(?:\s+(?:bao nhiêu|thế nào|sao|cước|tiền))?|bao nhiêu\s+(?:tiền|đồng|vnd)|phí\s+(?:bao nhiêu|là))/iu.test(message);
const NO_QUOTE_API_REPLY = 'Dạ, hệ thống hiện chưa kết nối API báo giá nên em chưa thể xác nhận mức giá chính thức. Nhân viên cần kiểm tra thông tin chuyến/hàng để báo giá chính xác ạ.';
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

async function geminiFinalReview(setup: BookingSetup, message: string, history: any[], fields: Record<string, string>, call: ModelCall) {
  const fieldsToReview = setup.fields
    .filter((field) => Boolean(fields[field.key]))
    .map(({ key, label, kind }) => ({ key, label, kind: kind || 'text', value: fields[key] }));
  const system = `Bạn rà soát tính nhất quán của bản nháp đặt dịch vụ ${SERVICE_LABELS[setup.service]}. Đối chiếu từng giá trị hiện có với toàn bộ hội thoại gần đây. Không trích xuất thêm, không sửa dữ liệu và không suy diễn. Một trường chỉ hợp lệ khi khách đã cung cấp rõ giá trị đó và không có tin nhắn sau đó sửa hoặc phủ nhận nó; giá trị mặc định do hệ thống đặt vẫn hợp lệ nếu đúng với quy tắc dịch vụ. Trả JSON {"valid":boolean,"invalidFields":["fieldKey"]}. Chỉ liệt kê key có trong danh sách fieldsToReview khi giá trị không được khách nói, mâu thuẫn với hội thoại, hoặc sai định dạng rõ ràng. valid phải là true khi không có trường sai; nếu có trường sai thì valid=false và liệt kê đúng các key đó. Không viết câu trả lời cho khách.`;
  const schema = {
    type: Type.OBJECT,
    required: ['valid', 'invalidFields'],
    properties: {
      valid: { type: Type.BOOLEAN },
      invalidFields: { type: Type.ARRAY, items: { type: Type.STRING, enum: setup.fields.map((field) => field.key) } },
    },
  };
  return call(system, {
    latestMessage: message,
    recentHistory: recentHistory(history, message).slice(-7),
    service: setup.service,
    fieldsToReview,
  }, schema);
}

export async function bookingStep(setup: BookingSetup, message: string, history: any[], current: any, call: ModelCall, trace: (step: AITraceStep) => void) {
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
  let source: 'rule' | 'gemini' | 'rule_fallback' = 'rule';
  let reply = '';
  const rejected: string[] = [];
  let finalAuditValid = false;
  let finalAuditFailed = false;
  let geminiCreditsExhausted = false;
  let geminiFailed = false;

  if (info.serviceDraft?.confirmationStatus === 'awaiting_confirmation' && !isCorrectionMessage(message) && !Object.keys(rulePatch).length) {
    let decision = ruleConfirmation(message);
    let geminiConfirmationReply = '';
    trace({ node: `${setup.service}_confirmation_rule`, status: decision === 'unclear' ? 'skip' : 'ok', reason: decision === 'confirm' ? 'CONFIRMATION_RECOGNIZED' : decision === 'reject' ? 'CONFIRMATION_REJECTED' : 'RULE_UNCLEAR' });
    try {
      const started = Date.now();
      const result = await geminiConfirmation(message, history, setup, fields, call);
      decision = result.decision;
      geminiConfirmationReply = result.reply;
      source = 'gemini';
      trace({ node: `${setup.service}_confirmation_gemini`, status: 'ok', reason: 'GEMINI_CONFIRMATION_CLASSIFIED', elapsedMs: Date.now() - started, detail: { ...result.detail, decision } });
    } catch (error) {
      geminiFailed = true;
      source = 'rule_fallback';
      trace({ node: `${setup.service}_confirmation_gemini`, status: 'error', reason: error instanceof ChainError ? error.code : 'GEMINI_ERROR', detail: error instanceof ChainError ? error.detail : errorDetail(error) });
    }
    if (geminiFailed) {
      const serviceDraft = { ...info.serviceDraft, fields, ready: true, missing: [], needsStaff: true, confirmationStatus: 'awaiting_confirmation' as const };
      const shippingInfo = { ...info, serviceDraft, missingFields: [], missingKeys: [], isComplete: false, isConfirmed: false, nextAction: 'NEEDS_STAFF', nextQuestion: SUPPORT_MESSAGE };
      trace({ node: 'rule_ops_fallback', status: 'ok', reason: 'GEMINI_UNAVAILABLE_HANDOFF', detail: { output: SUPPORT_MESSAGE } });
      return { reply: SUPPORT_MESSAGE, shippingInfo, quickReplies: [], source: 'rule_fallback' as const };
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
    trace({ node: source === 'gemini' ? `${setup.service}_gemini_confirmation_reply` : 'rule_confirmation_reply', status: 'ok', reason: postQuoteConfirmed ? 'POST_QUOTE_CUSTOMER_CONFIRMED' : accepted ? 'QUOTE_PENDING_NO_API' : decision === 'reject' ? 'ASK_FOR_CORRECTION' : source === 'gemini' ? 'GEMINI_ANSWERED_CONFIRMATION_QUESTION' : 'ASK_CONFIRMATION_AGAIN', detail: { decision, output: safeReply } });
    return { reply: safeReply, shippingInfo, quickReplies: [], source };
  }

  if (message.trim() && isPriceQuestion(message) && !setup.geminiPrimary) {
    reply = NO_QUOTE_API_REPLY;
    trace({ node: 'quote_guard', status: 'ok', reason: 'NO_QUOTE_API', detail: { service: setup.service } });
  } else if (meaningfulMessage(message) || (setup.geminiPrimary && message.trim())) {
    const started = Date.now();
    try {
      const modelFields = { ...fields, ...rulePatch };
      const askableFields = setup.flexible ? setup.fields : required.filter((field) => !modelFields[field.key]).slice(0, 2);
      const result = await geminiExtract(setup, message, history, modelFields, askableFields, call);
      if (!result.value || typeof result.value.fields !== 'object' || !result.value.fields || Array.isArray(result.value.fields) || !Array.isArray(result.value.clearFields) || typeof result.value.reply !== 'string') throw new Error('GEMINI_EXTRACTION_SCHEMA');
      const geminiPatch = result.value.fields as Record<string, unknown>;
      patch = { ...geminiPatch, ...rulePatch };
      const candidateClears = result.value.clearFields.filter((key: unknown): key is string => typeof key === 'string' && setup.fields.some((field) => field.key === key));
      clearFields = candidateClears.filter((key: string) => isExplicitClear(message, setup.fields.find((field) => field.key === key)!));
      reply = String(result.value.reply || '').trim().slice(0, 1600);
      source = 'gemini';
      trace({ node: `${setup.service}_gemini_extract`, status: 'ok', reason: 'GEMINI_FIELDS_RECEIVED', elapsedMs: Date.now() - started, detail: { ...result.detail, acceptedKeys: Object.keys(geminiPatch), confirmedClears: clearFields } });
    } catch (error) {
      geminiCreditsExhausted ||= isGeminiCreditsExhausted(error);
      geminiFailed = true;
      source = 'rule_fallback';
      trace({ node: `${setup.service}_gemini_extract`, status: 'error', reason: error instanceof ChainError ? error.code : 'GEMINI_ERROR', detail: error instanceof ChainError ? error.detail : errorDetail(error) });
    }

    for (const field of setup.fields) {
      if (clearFields.includes(field.key)) {
        if (fields[field.key] && isExplicitClear(message, field)) delete fields[field.key];
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, field.key)) continue; // omitted in a sparse patch means preserve
      if (patch[field.key] === null || patch[field.key] === '') continue; // null is not a deletion without Gemini confirmation
      const value = safeField(field, patch[field.key]);
      if (!value || !isGrounded(message, value, field)) rejected.push(field.key);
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
  const ruleAndModelFailed = Object.keys(rulePatch).length === 0 && rejected.length > 0;
  if (!geminiFailed && geminiCreditsExhausted && ruleAndModelFailed) {
    reply = `${reply} ${OPS_SUPPORT_ON_AI_CREDITS_EXHAUSTED}`.trim();
    trace({ node: 'rule_ops_fallback', status: 'ok', reason: 'GEMINI_CREDITS_EXHAUSTED', detail: { ruleExtraction: 'no usable fields', reply: OPS_SUPPORT_ON_AI_CREDITS_EXHAUSTED } });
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

  if (!geminiFailed && source !== 'gemini') source = 'rule';
  trace({ node: source === 'gemini' ? 'gemini_reply' : 'rule_reply', status: 'ok', reason: source === 'gemini' ? 'GEMINI_RESPONSE' : geminiFailed ? 'GEMINI_UNAVAILABLE_HANDOFF' : readyForCustomerConfirmation ? 'RULE_CONFIRMATION_SUMMARY' : stillMissing.length ? 'RULE_FOLLOWUP_SELECTED' : 'RULE_RESPONSE_CREATED', detail: { output: reply, askedMissingKeys: stillMissing.slice(0, 2).map((field) => field.key) } });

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
