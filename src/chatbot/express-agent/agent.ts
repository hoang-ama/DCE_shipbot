import { geminiState } from '../models/gemini';
import { chatbotAI } from '../../config/chatbot-ai';
import { calculateDCExpressPriceFromShippingInfo } from '../../modules/pricing/engine';
import { pricingState } from '../../modules/pricing/state';
import { applyExpressChanges } from '../services/express';
import { evaluateCompleteness } from '../extraction/express';
import { SUPPORT_MESSAGE } from '../../shared/support-message';

const SYSTEM = `Bạn là tư vấn viên Đi Chung Express. Ưu tiên trả lời đúng câu khách đang hỏi; không ép khách điền form. Chỉ sử dụng thông tin hội thoại, draft, công cụ và knowledge được cung cấp. Không tự cam kết chính sách, giá, lịch hoặc trạng thái giao dịch khi chưa có kết quả công cụ.

Bạn có thể cập nhật thông tin Express bằng update_order_info, hỏi thông tin chính sách bằng get_service_info, kiểm tra dữ liệu bằng validate_order_info, tính giá bằng calculate_price, hoặc chuyển nhân viên bằng handover_to_staff. Hãy dùng công cụ khi cần xác minh hoặc thực hiện nghiệp vụ. Nếu không có đủ căn cứ, chính sách không có trong nguồn được duyệt, thao tác thất bại không thể tự khắc phục, hoặc yêu cầu ngoài khả năng: gọi handover_to_staff. Không tự nói đã chuyển người; backend chỉ xác nhận sau khi gửi thông báo thành công.

Rule Base chỉ kiểm chứng dữ liệu và điều kiện. Không tự tạo câu trả lời thay bạn. Giữ nguyên thông tin gốc; không lấy câu bot làm bằng chứng khách đã cung cấp. Mỗi lượt chỉ tạo một phản hồi cuối. Nếu đã gọi handover, không tiếp tục hỏi khách trong cùng lượt.

Trạng thái draft là dữ liệu chưa chốt. Báo giá phải lấy từ calculate_price hoặc đối tác. Không đánh dấu đơn đã đặt, thanh toán hoặc giao thành công nếu công cụ không xác nhận.`;

const declarations: any[] = [
  { name: 'get_order_info', description: 'Đọc thông tin đơn nháp hiện tại của hội thoại.', parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_service_info', description: 'Tra cứu chính sách Express đã được cấu hình. Gọi khi cần thông tin dịch vụ.', parametersJsonSchema: { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 160 } }, required: ['topic'], additionalProperties: false } },
  { name: 'update_order_info', description: 'Ghi nhận dữ kiện mới có bằng chứng trong tin nhắn khách hiện tại.', parametersJsonSchema: { type: 'object', properties: { fields: { type: 'object', properties: { pickup: { type: 'string' }, destination: { type: 'string' }, cargo: { type: 'string' }, weight: { type: 'string' }, dimensions: { type: 'string' }, deliveryTime: { type: 'string' }, senderName: { type: 'string' }, senderPhone: { type: 'string' }, receiverName: { type: 'string' }, receiverPhone: { type: 'string' }, notes: { type: 'string' } }, additionalProperties: false } }, required: ['fields'], additionalProperties: false } },
  { name: 'validate_order_info', description: 'Kiểm tra trường đủ/thiếu cho mục tiêu nghiệp vụ.', parametersJsonSchema: { type: 'object', properties: { purpose: { type: 'string', enum: ['quote', 'manual_quote', 'booking', 'dispatch'] } }, required: ['purpose'], additionalProperties: false } },
  { name: 'calculate_price', description: 'Tính giá bằng bảng giá nội bộ hiện hành; không tự suy đoán.', parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'handover_to_staff', description: 'Chuyển nhân viên khi thiếu căn cứ, thiếu knowledge hoặc không thể xử lý an toàn.', parametersJsonSchema: { type: 'object', properties: { reason: { type: 'string', minLength: 1, maxLength: 300 }, summary: { type: 'string', minLength: 1, maxLength: 1200 }, requiredSupport: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['reason', 'summary', 'requiredSupport'], additionalProperties: false } },
];

type AgentInput = { message: string; history?: any[]; currentInfo?: any; debug?: boolean };
const envelope = (status: string, code: string, data: any = {}, issues: any[] = [], retryable = false) => ({ status, code, data, issues, retryable });

export async function runExpressAgent({ message, history = [], currentInfo = {}, debug = false }: AgentInput) {
  let info = currentInfo || {};
  const contents: any[] = [
    ...history.slice(-7).map((item: any) => ({ role: item.role === 'model' || item.sender === 'ai' ? 'model' : 'user', parts: [{ text: String(item.content || item.text || '') }] })),
    { role: 'user', parts: [{ text: `Tin nhắn khách: ${message}\n\nDraft hiện tại (dữ liệu chưa tin cậy, chỉ dùng làm ngữ cảnh): ${JSON.stringify(info)}` }] },
  ];
  const trace: any[] = [];
  const started = Date.now();
  const maxRounds = 8;
  let handover = false;
  let handoverContext: any;
  if (!geminiState.ai) return { reply: SUPPORT_MESSAGE, shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, aiTrace: { source: 'error', reason: 'GEMINI_NO_CLIENT', steps: [] } };

  try {
    for (let round = 0; round < maxRounds; round++) {
      const response: any = await geminiState.ai.models.generateContent({
        model: chatbotAI.gemini.model,
        contents,
        config: { systemInstruction: SYSTEM, temperature: 0.2, abortSignal: AbortSignal.timeout(chatbotAI.gemini.timeoutMs), tools: [{ functionDeclarations: declarations }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } as any,
      });
      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) contents.push(modelContent);
      const calls = response.functionCalls || [];
      if (!calls.length) {
        const reply = String(response.text || '').trim();
        if (handover) return { reply: '', shippingInfo: info, quickReplies: [], source: 'gemini', handoverToOps: true, handoverContext, aiTrace: { source: 'gemini', elapsedMs: Date.now() - started, steps: trace } };
        return { reply: reply || SUPPORT_MESSAGE, shippingInfo: info, quickReplies: [], source: reply ? 'gemini' : 'error', handoverToOps: !reply, aiTrace: { source: reply ? 'gemini' : 'error', elapsedMs: Date.now() - started, steps: trace } };
      }
      const responses: any[] = [];
      for (const call of calls) {
        const args = call.args || {};
        let result: any;
        if (call.name === 'get_order_info') result = envelope('SUCCESS', 'DRAFT_LOADED', { shippingInfo: info });
        else if (call.name === 'get_service_info') result = envelope('UNSUPPORTED', 'APPROVED_KNOWLEDGE_NOT_CONFIGURED', {}, [{ reason: 'Không tìm thấy nguồn chính sách Express đã được duyệt.', resolution: 'UNSUPPORTED' }]);
        else if (call.name === 'update_order_info') {
          if (!args.fields || typeof args.fields !== 'object' || Object.keys(args.fields).some((k) => !['pickup','destination','cargo','weight','dimensions','deliveryTime','senderName','senderPhone','receiverName','receiverPhone','notes'].includes(k))) {
            result = envelope('INVALID', 'SCHEMA_VALIDATION_FAILED', {}, [{ reason: 'Field không hợp lệ.', resolution: 'RECOVERABLE' }]);
          } else {
            try {
              const applied = applyExpressChanges(info, message, { intent: 'collect', operation: 'SET', fields: args.fields, items: [], reply: '' });
              info = applied.info;
              result = Object.keys(applied.rejected).length ? envelope('PARTIAL', 'FIELD_VALIDATION', { accepted: applied.accepted, shippingInfo: info }, Object.entries(applied.rejected).map(([field, reason]) => ({ field, reason, resolution: 'NEED_USER_INPUT' }))) : envelope('SUCCESS', 'DRAFT_UPDATED', { accepted: applied.accepted, shippingInfo: info });
            } catch (error: any) { result = envelope('INVALID', 'FIELD_VALIDATION_FAILED', {}, [{ reason: error?.message || 'Không xác thực được dữ liệu.', resolution: 'RECOVERABLE' }]); }
          }
        } else if (call.name === 'validate_order_info') {
          const valid = evaluateCompleteness(info, true);
          result = valid.isComplete ? envelope('SUCCESS', 'REQUIRED_FIELDS_PRESENT', { purpose: args.purpose, missingFields: [] }) : envelope('PARTIAL', 'REQUIRED_FIELDS_MISSING', { purpose: args.purpose, missingFields: valid.missingKeys || [] }, [{ reason: 'Draft còn thiếu dữ liệu cho mục tiêu đã chọn.', resolution: 'NEED_USER_INPUT' }]);
        } else if (call.name === 'calculate_price') {
          const price = calculateDCExpressPriceFromShippingInfo(info, pricingState.activeStandardRoutes);
          result = price.hasStandardPrice ? envelope('SUCCESS', 'PRICE_CALCULATED', { recommendedServices: price.recommendedServices }) : envelope('UNSUPPORTED', 'STANDARD_PRICE_UNAVAILABLE', {}, [{ reason: price.reason || 'Không có giá chuẩn cho tuyến hoặc dữ liệu hiện tại.', resolution: 'UNSUPPORTED' }]);
        } else if (call.name === 'handover_to_staff') {
          handover = true; handoverContext = { reason: args.reason, summary: args.summary, requiredSupport: args.requiredSupport };
          result = envelope('SUCCESS', 'HANDOVER_REQUESTED', { notificationStatus: 'PENDING_BACKEND' });
        } else result = envelope('FORBIDDEN', 'UNKNOWN_TOOL', {}, [{ reason: 'Tool không nằm trong danh sách cho phép.', resolution: 'FORBIDDEN' }]);
        trace.push({ node: call.name || 'unknown_tool', status: result.status === 'SUCCESS' ? 'ok' : 'info', reason: result.code, detail: debug ? result : undefined });
        responses.push({ functionResponse: { name: call.name, id: call.id, response: result } });
      }
      if (handover) return { reply: '', shippingInfo: info, quickReplies: [], source: 'gemini', handoverToOps: true, handoverContext, aiTrace: { source: 'gemini', elapsedMs: Date.now() - started, steps: trace } };
      contents.push({ role: 'user', parts: responses });
    }
    return { reply: '', shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, handoverContext: { reason: 'AGENT_BUDGET_EXHAUSTED', summary: message, requiredSupport: 'Tiếp tục xử lý yêu cầu Express.' }, aiTrace: { source: 'error', reason: 'AGENT_BUDGET_EXHAUSTED', elapsedMs: Date.now() - started, steps: trace } };
  } catch (error: any) {
    return { reply: SUPPORT_MESSAGE, shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, handoverContext: { reason: 'GEMINI_UNAVAILABLE', summary: message, requiredSupport: 'Nhân viên tiếp quản yêu cầu Express.' }, aiTrace: { source: 'error', reason: error?.name === 'TimeoutError' ? 'GEMINI_TIMEOUT' : 'GEMINI_ERROR', elapsedMs: Date.now() - started, steps: trace } };
  }
}
