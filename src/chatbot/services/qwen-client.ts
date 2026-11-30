import { callPassengerQwen, parsePassengerQwenJson } from '../../../chatbot/passenger-transport/qwen-client';

export const isPriceQuestion = (message: string) =>
  /(?:báo\s*giá|giá(?:\s+(?:bao nhiêu|thế nào|sao|cước|tiền))?|bao nhiêu\s+(?:tiền|đồng|vnd)|phí\s+(?:bao nhiêu|là))/iu.test(message);

export const NO_QUOTE_API_REPLY =
  'Dạ, hệ thống hiện chưa kết nối API báo giá nên em chưa thể xác nhận mức giá chính thức. Nhân viên cần kiểm tra thông tin chuyến/hàng để báo giá chính xác ạ.';

export async function extractWithQwen(input: {
  message: string;
  service: string;
  instructions: string;
  fields: Array<{ key: string; label: string; optional?: boolean }>;
  history?: Array<{ role?: string; content?: string; sender?: string; text?: string }>;
  /** When present, send structured field labels instead of bot-question/history text. */
  fieldHints?: Array<{ key: string; label: string }>;
  currentInfo?: Record<string, string>;
  timeoutMs?: number;
}) {
  const system = [
    `Bạn là bộ trích xuất thông tin cho dịch vụ ${input.service}. ${input.instructions}`,
    `Các trường hợp lệ: ${input.fields.map((field) => `${field.key} (${field.label}${field.optional ? ', tùy chọn' : ''})`).join('; ')}.`,
    'Chỉ trích xuất dữ kiện khách vừa nói hoặc sửa trong tin nhắn mới nhất. Trả đúng JSON: {"fields":{},"clearFields":[]}.',
    'fields là bản vá thưa: chỉ ghi những giá trị có bằng chứng trong tin nhắn mới nhất; không ghi null cho trường không được nhắc đến. Nếu khách nói rõ muốn xóa/bỏ một thông tin đã lưu, đưa key vào clearFields, không tự xóa chỉ vì khách không nhắc lại.',
    input.fieldHints !== undefined
      ? (input.fieldHints.length
        ? `Bot đang hỏi các trường: ${input.fieldHints.map((field) => `${field.key} (${field.label})`).join('; ')}. Đây chỉ là gợi ý định tuyến để hiểu câu trả lời ngắn, không phải danh sách giới hạn. Hãy trích xuất mọi dữ kiện rõ ràng trong latestMessage thuộc bất kỳ trường hợp lệ nào, kể cả dữ kiện khách chủ động cung cấp ngoài câu hỏi. Nhãn trường không phải nội dung dữ liệu. latestMessage là nguồn bằng chứng duy nhất; không dùng câu hỏi của bot, lịch sử hay dữ liệu cũ.`
        : 'Không có nhãn trường rõ ràng. Chỉ trích xuất dữ kiện rõ ràng trong latestMessage; không dùng câu hỏi của bot, history hay dữ liệu cũ làm bằng chứng.')
      : 'Hãy đọc cả câu hỏi gần nhất của bot ngay trước tin nhắn mới nhất của khách để hiểu khách đang trả lời trường nào. Nếu khách nói ngắn như “ở đó”, “mai”, “5 người”, hãy đối chiếu với câu hỏi bot vừa hỏi; chỉ gán trường khi ngữ cảnh đủ rõ.',
    input.fieldHints !== undefined
      ? 'Không trả lời khách, không hỏi thêm, không phân loại dịch vụ, không suy diễn, không báo giá. Không có lịch sử hay dữ liệu cũ trong yêu cầu; nếu latestMessage mơ hồ và nhãn trường không đủ để xác định thì bỏ qua, không đoán.'
      : 'Không trả lời khách, không hỏi thêm, không phân loại dịch vụ, không suy diễn, không báo giá. Dữ liệu hiện có và lịch sử chỉ dùng để hiểu nội dung chỉnh sửa.',
  ].join('\n');
  const scopedToLatestMessage = input.fieldHints !== undefined;
  const recentHistory = scopedToLatestMessage ? [] : (input.history || []).slice(-5).map((item) => ({
    role: item.role || item.sender || 'user',
    content: String(item.content || item.text || '').slice(0, 800),
  }));
  const previousBotQuestion = scopedToLatestMessage ? undefined : [...(input.history || [])].reverse().find((item) =>
    ['model', 'assistant', 'bot'].includes(String(item.role || item.sender || '').toLowerCase())
  );
  const previousBotQuestionText = previousBotQuestion
    ? String(previousBotQuestion.content || previousBotQuestion.text || '').slice(0, 800)
    : '';
  const generated = await callPassengerQwen(system, {
    service: input.service,
    ...(scopedToLatestMessage
      ? { askedFields: input.fieldHints || [] }
      : { recentHistory, previousBotQuestion: previousBotQuestionText, currentInfo: input.currentInfo || {} }),
    latestMessage: input.message,
  }, 128, input.timeoutMs ?? 60_000);
  const value = parsePassengerQwenJson(generated.text);
  if (!value || typeof value !== 'object' || !value.fields || typeof value.fields !== 'object' || Array.isArray(value.fields)) {
    throw new Error('QWEN_EXTRACTION_SCHEMA');
  }
  const allowed = new Set(input.fields.map((field) => field.key));
  const fields: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(value.fields)) {
    if (allowed.has(key)) fields[key] = fieldValue;
  }
  const clearFields = Array.isArray(value.clearFields)
    ? [...new Set(value.clearFields.filter((key: unknown): key is string => typeof key === 'string' && allowed.has(key)))]
    : [];
  return { fields, clearFields, model: generated.model, elapsedMs: generated.elapsedMs, detail: { rawOutput: generated.text, parsed: { fields, clearFields } } };
}
