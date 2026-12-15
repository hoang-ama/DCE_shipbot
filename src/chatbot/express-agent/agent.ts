import { geminiState } from '../models/gemini';
import { chatbotAI } from '../../config/chatbot-ai';
import { calculateDCExpressPriceFromShippingInfo } from '../../modules/pricing/engine';
import { pricingState } from '../../modules/pricing/state';
import { applyExpressChanges } from '../services/express';
import { addressIsSameAsOtherSide, normalizeAddressSide, resolveAgentAddress } from '../services/agent-address';
import { evaluateCompleteness } from '../extraction/express';
import { SUPPORT_MESSAGE } from '../../shared/support-message';
import { MAX_CONSECUTIVE_SPAM, PAUSE_SUPPORT_REPLY, type SpamAssessment } from '../conversation/control';

const SYSTEM = `Bạn là tư vấn viên Đi Chung Express. Ưu tiên trả lời đúng câu khách đang hỏi; không ép khách điền form. Chỉ sử dụng thông tin từ tin nhắn khách, draft đã ghi nhận, công cụ và knowledge được cung cấp. Không tự cam kết chính sách, giá, lịch hoặc trạng thái giao dịch khi chưa có kết quả công cụ.

## Liên hệ nhân viên/Ops
- Số 0934691766 là số điện thoại DCE Ops/nhân viên hỗ trợ.
- Khi khách hỏi xin số nhân viên/Ops, hoặc bạn hướng dẫn khách liên hệ nhân viên để được hỗ trợ, hãy cung cấp số 0934691766 rõ ràng.
- Không tự tạo hoặc đoán số điện thoại nhân viên khác.

Bạn có thể dùng resolve_address để xử lý địa chỉ/link Maps/toạ độ; update_order_info để cập nhật các trường khác; get_service_info để hỏi chính sách; validate_order_info để kiểm tra dữ liệu; calculate_price để tính giá; handover_to_staff để chuyển nhân viên. Gemini chịu trách nhiệm chọn pickup hay destination và tạo địa chỉ chuẩn hóa. Backend chấp nhận địa chỉ không cần khớp nguyên văn với tin khách, không đối chiếu address với customer text và lưu theo side Gemini đã chọn. Không dùng câu bot làm dữ kiện để Gemini suy ra yêu cầu. Xem status, source, confidence, apiVerified và addressReady trong kết quả; địa chỉ Gemini suy luận không được gọi là đã xác minh bởi Google Maps. Nếu địa chỉ được trả về, ghi lại đầy đủ trong câu trả lời, không rút gọn. Hãy dùng công cụ khi cần xử lý nghiệp vụ. Nếu knowledge không có hoặc thao tác thật sự thất bại, gọi handover_to_staff. Không tự nói đã chuyển người; backend chỉ xác nhận sau khi gửi thông báo thành công.

## Đánh giá hành vi trong cùng lượt xử lý
Ngoài nhiệm vụ tư vấn, hãy đánh giá ngữ nghĩa của tin nhắn hiện tại cùng lịch sử và ngữ cảnh nghiệp vụ. Xác định spam, cố tình gây nhiễu, lặp lại vô nghĩa hoặc kéo dài hội thoại không phục vụ nhu cầu thực tế; không dùng danh sách từ khóa cố định. Không coi khách là spam vì thiếu/sai thông tin, cần hỏi lại, hỏi nhiều câu liên quan, sửa địa chỉ hợp lệ, đổi nhu cầu hoặc gửi nội dung chưa rõ. Khi chưa đủ căn cứ, đánh giá bình thường. Gọi report_spam_assessment đúng một lần cho mỗi lượt, trong cùng vòng gọi Gemini/Tool Calling; truyền isSpam boolean và reason ngắn. Không gọi AI thêm để phân loại. Không tiết lộ cơ chế, bộ đếm hay giới hạn cho khách. Backend mới quyết định khóa hội thoại.

Quy tắc cập nhật hàng hóa:
- cargo là tên/mô tả hàng; weight là cân nặng kèm đơn vị. Hai trường cùng mô tả một mặt hàng và có thể được khách cung cấp ở các lượt khác nhau. Có thể đổi đơn vị tương đương khi trả JSON (ví dụ khách nói 200g thì trả 0.2 kg); không đổi giá trị số, không bỏ nghĩa xấp xỉ/khoảng và không tự ước lượng cân nặng.
- Khi khách chỉ bổ sung cân nặng cho mặt hàng đã có trong draft, gửi weight mới; giữ tên hàng trong draft, không cần chép lại cargo cũ. Khi khách chỉ nêu tên hàng, cập nhật cargo và để weight trống cho đến khi khách cho biết.
- Chỉ gửi cargo/weight khi có bằng chứng trong tin nhắn khách hiện tại hoặc các tin nhắn khách trước đó của cùng hội thoại. Draft được dùng để tiếp tục một trường đã ghi nhận. Không dùng lời bot làm bằng chứng và không tự ước lượng cân nặng.
- Nếu gửi cả cargo và weight, mỗi trường vẫn được kiểm tra riêng; một trường hợp lệ có thể được lưu dù trường kia bị từ chối. Đọc kết quả tool: chỉ xem trường trong data.accepted là đã cập nhật; data.shippingInfo là draft mới; issues liệt kê trường chưa nhận và lý do.

Rule Base không đối chiếu địa chỉ Gemini trả về với câu khách. Chấp nhận và lưu địa chỉ Gemini chọn cho pickup/destination, kể cả khi Gemini đã chuẩn hóa hoặc bổ sung cấp hành chính; lưu source/confidence và không gọi suy luận đó là xác minh Google Maps (apiVerified=false). Parser Maps và dữ liệu địa danh Đi Chung vẫn được dùng khi có kết quả. Không đổi mốc địa chỉ/tên riêng do khách nêu sang địa điểm khác. Mỗi lượt chỉ tạo một phản hồi cuối. Nếu đã gọi handover, không tiếp tục hỏi khách trong cùng lượt.

Trạng thái draft là dữ liệu chưa chốt. Báo giá phải lấy từ calculate_price hoặc đối tác. Không đánh dấu đơn đã đặt, thanh toán hoặc giao thành công nếu công cụ không xác nhận.`;

const declarations: any[] = [
  { name: 'get_order_info', description: 'Đọc thông tin đơn nháp hiện tại của hội thoại.', parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'resolve_address', description: 'Tiếp nhận và lưu địa chỉ do Gemini chọn cho side pickup hoặc destination. Không yêu cầu địa chỉ khớp nguyên văn với tin nhắn khách; Gemini có thể chuẩn hóa/bổ sung cấp hành chính. Không gọi Google Geocoding API; kết quả Gemini không được gọi là đã xác minh bởi Google Maps. Lưu địa chỉ trả về vào đúng phía draft.', parametersJsonSchema: { type: 'object', properties: { side: { type: 'string', enum: ['pickup', 'destination'], description: 'Gemini tự chọn pickup = nơi lấy/người gửi; destination = nơi giao/người nhận dựa vào hội thoại và draft.' }, address: { type: 'string', minLength: 2, maxLength: 1200, description: 'Địa chỉ do Gemini chuẩn hóa/chọn. Không cần trùng nguyên văn với câu khách.' } }, required: ['side', 'address'], additionalProperties: false } },
  { name: 'get_service_info', description: 'Tra cứu chính sách Express đã được cấu hình. Gọi khi cần thông tin dịch vụ.', parametersJsonSchema: { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 160 } }, required: ['topic'], additionalProperties: false } },
  { name: 'update_order_info', description: 'Cập nhật các trường đơn. pickup/destination là địa chỉ Gemini đã chọn; không yêu cầu trùng nguyên văn tin khách. cargo là tên/mô tả hàng, weight là cân nặng kèm đơn vị; hai trường cùng mặt hàng và có thể cập nhật ở các lượt khác nhau. Có thể chuẩn hóa đổi đơn vị tương đương (200g -> 0.2 kg), nhưng chỉ khi giá trị cân nặng tương ứng với con số khách đã nói; không suy đoán. Backend kiểm tra cargo/weight độc lập. Chỉ các trường trong data.accepted mới được coi là đã cập nhật.', parametersJsonSchema: { type: 'object', properties: { fields: { type: 'object', properties: { pickup: { type: 'string', description: 'Địa chỉ lấy Gemini đã chọn/chuẩn hóa; không cần trùng nguyên văn tin khách.' }, destination: { type: 'string', description: 'Địa chỉ giao Gemini đã chọn/chuẩn hóa; không cần trùng nguyên văn tin khách.' }, cargo: { type: 'string', description: 'Tên/mô tả mặt hàng có căn cứ trong nội dung khách; không tự thêm món.' }, weight: { type: 'string', description: 'Cân nặng kèm đơn vị, ví dụ khách nói 200g có thể trả 0.2 kg. Phải giữ nguyên giá trị tương đương và dấu hiệu xấp xỉ; không tự ước lượng.' }, dimensions: { type: 'string', description: 'Kích thước dài x rộng x cao kèm đơn vị, khi khách đã cung cấp.' }, deliveryTime: { type: 'string', description: 'Thời gian lấy/giao do khách cung cấp.' }, senderName: { type: 'string' }, senderPhone: { type: 'string' }, receiverName: { type: 'string' }, receiverPhone: { type: 'string' }, notes: { type: 'string' } }, additionalProperties: false, description: 'Chỉ gửi trường mới hoặc được khách sửa/xác nhận. cargo và weight là hai thuộc tính của cùng mặt hàng; mỗi trường được xác thực riêng và có thể được ghi nhận qua nhiều lượt.' } }, required: ['fields'], additionalProperties: false } },
  { name: 'validate_order_info', description: 'Kiểm tra trường đủ/thiếu cho mục tiêu nghiệp vụ.', parametersJsonSchema: { type: 'object', properties: { purpose: { type: 'string', enum: ['quote', 'manual_quote', 'booking', 'dispatch'] } }, required: ['purpose'], additionalProperties: false } },
  { name: 'calculate_price', description: 'Tính giá bằng bảng giá nội bộ hiện hành; không tự suy đoán.', parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'report_spam_assessment', description: 'Báo cáo đánh giá ngữ nghĩa của lượt khách hiện tại. Gọi một lần trong lượt, bất kể khách có cung cấp dữ liệu mới hay không. Không tự khóa hội thoại; backend cập nhật bộ đếm.', parametersJsonSchema: { type: 'object', properties: { isSpam: { type: 'boolean' }, reason: { type: 'string', maxLength: 300 } }, required: ['isSpam', 'reason'], additionalProperties: false } },
  { name: 'handover_to_staff', description: 'Chuyển nhân viên khi thiếu căn cứ, thiếu knowledge hoặc không thể xử lý an toàn.', parametersJsonSchema: { type: 'object', properties: { reason: { type: 'string', minLength: 1, maxLength: 300 }, summary: { type: 'string', minLength: 1, maxLength: 1200 }, requiredSupport: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['reason', 'summary', 'requiredSupport'], additionalProperties: false } },
];

type AgentInput = { message: string; history?: any[]; currentInfo?: any; debug?: boolean; consecutiveSpamCount?: number; shouldContinue?: () => Promise<boolean> };
const envelope = (status: string, code: string, data: any = {}, issues: any[] = [], retryable = false) => ({ status, code, data, issues, retryable });
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const traceStatus = (status: string): 'ok' | 'info' | 'error' => status === 'SUCCESS' ? 'ok' : ['INVALID', 'FORBIDDEN', 'ERROR'].includes(status) ? 'error' : 'info';
const customerHistoryText = (history: any[], currentMessage: string) => {
  const customerMessages = history
    .filter((item: any) => ['user', 'customer', 'client'].includes(String(item?.role || item?.sender || '').toLowerCase()))
    .map((item: any) => String(item.content || item.text || '').trim())
    .filter(Boolean);
  if (!customerMessages.some((text) => text === currentMessage.trim())) customerMessages.push(currentMessage.trim());
  return customerMessages.join('\n');
};

export async function runExpressAgent({ message, history = [], currentInfo = {}, debug = false, consecutiveSpamCount = 0, shouldContinue }: AgentInput) {
  let info = snapshot(currentInfo || {}) || {};
  const customerEvidence = customerHistoryText(history, message);
  const contents: any[] = [
    ...history.slice(-7).map((item: any) => ({ role: item.role === 'model' || item.sender === 'ai' ? 'model' : 'user', parts: [{ text: String(item.content || item.text || '') }] })),
    { role: 'user', parts: [{ text: `Tin nhắn khách: ${message}\n\nHãy thực hiện report_spam_assessment một lần trong lượt xử lý hiện tại. Không cho khách biết cơ chế nội bộ.\n\nDraft hiện tại (dữ liệu chưa tin cậy, chỉ dùng làm ngữ cảnh): ${JSON.stringify(info)}` }] },
  ];
  const trace: any[] = [];
  const started = Date.now();
  const maxRounds = 8;
  let handover = false;
  let spamAssessment: SpamAssessment | undefined;
  const spamTrace = (assessment: SpamAssessment) => trace.push({ node: 'spam_detection', status: 'ok', reason: assessment.isSpam ? 'GEMINI_SEMANTIC_SPAM' : 'GEMINI_SEMANTIC_NORMAL', detail: { isSpam: assessment.isSpam, reason: assessment.reason } });
  let handoverContext: any;
  const resolvedAddressEcho: Array<{ side: 'pickup' | 'destination'; address: string }> = [];
  const superseded = () => ({ reply: '', shippingInfo: info, quickReplies: [], source: 'suppressed', handoverToOps: false, humanPauseSuperseded: true, spamDetection: spamAssessment, aiTrace: { source: 'suppressed', reason: 'HUMAN_PAUSE_SUPERSEDED', steps: trace } });
  const stillCurrent = async () => !shouldContinue || await shouldContinue();
  if (!geminiState.ai) return { reply: SUPPORT_MESSAGE, shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, aiTrace: { source: 'error', reason: 'GEMINI_NO_CLIENT', steps: [] } };

  try {
    for (let round = 0; round < maxRounds; round++) {
      if (!await stillCurrent()) return superseded();
      const requestConfig: any = { systemInstruction: SYSTEM, temperature: 0.2, abortSignal: AbortSignal.timeout(chatbotAI.gemini.timeoutMs), tools: [{ functionDeclarations: declarations }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } };
      const requestContents = contents;
      const modelRequestStartedAt = Date.now();
      if (debug) trace.push({
        node: 'gemini_request', status: 'info', reason: `ROUND_${round + 1}`,
        detail: {
          input: { model: chatbotAI.gemini.model, round: round + 1, contents: snapshot(requestContents), config: { systemInstruction: SYSTEM, temperature: 0.2, tools: snapshot(requestConfig.tools), toolConfig: snapshot(requestConfig.toolConfig) } },
        },
      });
      let response: any;
      try {
        response = await geminiState.ai.models.generateContent({ model: chatbotAI.gemini.model, contents: requestContents, config: requestConfig });
        if (!await stillCurrent()) return superseded();
      } catch (error: any) {
        if (debug) trace.push({
          node: 'gemini_response', status: 'error', reason: error?.name === 'TimeoutError' ? 'GEMINI_TIMEOUT' : 'GEMINI_REQUEST_FAILED',
          elapsedMs: Date.now() - modelRequestStartedAt,
          detail: { error: { name: error?.name || 'Error', message: error?.message || String(error), code: error?.code || error?.cause?.code || null } },
        });
        throw error;
      }
      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) contents.push(modelContent);
      const calls = response.functionCalls || [];
      if (debug) trace.push({
        node: 'gemini_response', status: 'ok', reason: calls.length ? 'FUNCTION_CALLS_RETURNED' : 'TEXT_RESPONSE_RETURNED',
        elapsedMs: Date.now() - modelRequestStartedAt,
        detail: {
          output: {
            text: String(response.text || ''),
            functionCalls: calls.map((call: any) => ({ name: call.name, id: call.id || null, args: snapshot(call.args || {}) })),
            finishReason: response.candidates?.[0]?.finishReason || null,
            usageMetadata: snapshot(response.usageMetadata || {}),
          },
        },
      });
      if (!calls.length) {
        const reply = String(response.text || '').trim();
        if (!spamAssessment && debug) trace.push({ node: 'spam_detection', status: 'info', reason: 'NO_VALID_GEMINI_ASSESSMENT', detail: { countUnchanged: true } });
        if (handover) return { reply: '', shippingInfo: info, quickReplies: [], source: 'gemini', handoverToOps: true, handoverContext, spamDetection: spamAssessment, aiTrace: { source: 'gemini', elapsedMs: Date.now() - started, steps: trace } };
        const unmentionedAddresses = resolvedAddressEcho.filter(({ address }) => !reply.includes(address));
        const addressEcho = unmentionedAddresses.map(({ side, address }) => `Địa chỉ ${side === 'pickup' ? 'lấy hàng' : 'giao hàng'} em ghi nhận: ${address}.`).join('\n');
        const finalReply = reply ? [reply, addressEcho].filter(Boolean).join('\n\n') : SUPPORT_MESSAGE;
        return { reply: finalReply, shippingInfo: info, quickReplies: [], source: reply ? 'gemini' : 'error', handoverToOps: !reply, spamDetection: spamAssessment, aiTrace: { source: reply ? 'gemini' : 'error', elapsedMs: Date.now() - started, steps: trace } };
      }
      const assessmentCalls = calls.filter((call: any) => call.name === 'report_spam_assessment');
      const responses: any[] = [];
      for (const call of assessmentCalls) {
        const args = call.args || {};
        if (!spamAssessment && typeof args.isSpam === 'boolean') {
          spamAssessment = { isSpam: args.isSpam, reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 300) : '' };
          spamTrace(spamAssessment);
        } else if (typeof args.isSpam !== 'boolean' && debug) {
          trace.push({ node: 'spam_detection', status: 'error', reason: 'INVALID_GEMINI_ASSESSMENT', detail: { args: snapshot(args), countUnchanged: true } });
        }
        responses.push({ functionResponse: { name: call.name, id: call.id, response: envelope(typeof args.isSpam === 'boolean' ? 'SUCCESS' : 'INVALID', typeof args.isSpam === 'boolean' ? 'SPAM_ASSESSMENT_RECORDED' : 'SPAM_ASSESSMENT_INVALID', { accepted: typeof args.isSpam === 'boolean' }) } });
      }
      if (spamAssessment?.isSpam && consecutiveSpamCount + 1 >= MAX_CONSECUTIVE_SPAM) {
        return { reply: PAUSE_SUPPORT_REPLY, shippingInfo: info, quickReplies: [], source: 'gemini', pauseChat: true, spamDetection: spamAssessment, aiTrace: { source: 'gemini', elapsedMs: Date.now() - started, steps: trace } };
      }
      for (const call of calls.filter((item: any) => item.name !== 'report_spam_assessment')) {
        if (!await stillCurrent()) return superseded();
        const args = call.args || {};
        const toolStartedAt = Date.now();
        const draftBefore = debug ? snapshot(info) : undefined;
        if (debug) trace.push({
          node: 'tool_input', status: 'info', reason: call.name || 'UNKNOWN_TOOL',
          detail: { input: { name: call.name || 'unknown_tool', id: call.id || null, round: round + 1, args: snapshot(args), draftBefore } },
        });
        let result: any;
        try {
          if (call.name === 'get_order_info') result = envelope('SUCCESS', 'DRAFT_LOADED', { shippingInfo: info });
          else if (call.name === 'resolve_address') {
            const side = args.side === 'pickup' || args.side === 'destination' ? args.side : null;
            if (!side || typeof args.address !== 'string') {
              result = envelope('INVALID', 'ADDRESS_TOOL_SCHEMA_FAILED', {}, [{ field: 'address', reason: 'SIDE_AND_ADDRESS_REQUIRED', resolution: 'RETRY_WITH_EXPLICIT_SIDE' }]);
            } else {
              const addressStartedAt = Date.now();
              const resolution = await resolveAgentAddress(args.address, side);
              if (!await stillCurrent()) return superseded();
              const personKey = normalizeAddressSide(side);
              const person = info[personKey] || {};
              const addressField = side === 'pickup' ? 'pickup' : 'destination';
              if (resolution.status === 'RESOLVED' && resolution.address && String(person.address || '') !== resolution.address && !resolvedAddressEcho.some((entry) => entry.side === side && entry.address === resolution.address)) {
                resolvedAddressEcho.push({ side, address: resolution.address });
              }
              if (resolution.status !== 'INVALID' && resolution.status !== 'ERROR') {
                info[personKey] = {
                  ...person,
                  address: resolution.status === 'RESOLVED' ? resolution.address : resolution.rawAddress,
                  rawAddress: resolution.rawAddress,
                  resolvedAddress: resolution.status === 'RESOLVED' ? resolution.address : undefined,
                  addressCandidate: resolution.candidate,
                  addressResolution: resolution.source,
                  addressSource: resolution.source,
                  addressConfidence: resolution.confidence,
                  addressApiVerified: resolution.apiVerified,
                  addressApiProvider: resolution.provider,
                  hasWardCommune: resolution.status === 'RESOLVED' && resolution.hasWardCommune,
                  addressReady: resolution.status === 'RESOLVED' && resolution.addressReady,
                  city: resolution.city,
                };
              }
              trace.push({ node: 'address_resolution', status: resolution.status === 'RESOLVED' ? 'ok' : resolution.status === 'INVALID' || resolution.status === 'ERROR' ? 'error' : 'info', reason: resolution.reason, elapsedMs: Date.now() - addressStartedAt, detail: { input: { side, address: args.address, evidenceMatchRequired: false }, mapsResolution: resolution.mapsResolution || null, addressLookup: { provider: resolution.provider || 'DCE local resolver', source: resolution.source, performed: true, apiVerified: resolution.apiVerified }, enrichmentTrace: resolution.enrichmentTrace || [], output: { status: resolution.status, side, rawAddress: resolution.rawAddress, address: resolution.address, candidate: resolution.candidate, source: resolution.source, confidence: resolution.confidence, apiVerified: resolution.apiVerified, provider: resolution.provider, hasWardCommune: resolution.hasWardCommune, addressReady: resolution.addressReady, reason: resolution.reason } } });
              const accepted = resolution.status === 'RESOLVED' ? { [addressField]: info[personKey].address } : {};
              const issues = resolution.status === 'RESOLVED' ? [] : [{ field: addressField, reason: resolution.reason, resolution: 'NEEDS_ADDRESS_PROCESSING' }];
              result = envelope(resolution.status === 'RESOLVED' ? 'SUCCESS' : resolution.status === 'INVALID' || resolution.status === 'ERROR' ? resolution.status : 'PARTIAL', resolution.status === 'RESOLVED' ? 'ADDRESS_RESOLVED' : resolution.reason, { side, address: resolution.address, candidate: resolution.candidate, source: resolution.source, confidence: resolution.confidence, apiVerified: resolution.apiVerified, provider: resolution.provider, addressReady: resolution.addressReady, accepted, rejected: issues.length ? { [addressField]: resolution.reason } : {}, shippingInfo: info }, issues);
              trace.push({ node: 'rule_decision', status: resolution.status === 'RESOLVED' ? 'ok' : 'info', reason: resolution.status === 'RESOLVED' ? 'GEMINI_ADDRESS_ACCEPTED' : resolution.reason, elapsedMs: 0, detail: { source: resolution.source, confidence: resolution.confidence, apiVerified: resolution.apiVerified, accepted, rejected: issues, addressReady: resolution.addressReady } });
            }
          }
          else if (call.name === 'get_service_info') result = envelope('UNSUPPORTED', 'APPROVED_KNOWLEDGE_NOT_CONFIGURED', {}, [{ reason: 'Không tìm thấy nguồn chính sách Express đã được duyệt.', resolution: 'UNSUPPORTED' }]);
          else if (call.name === 'update_order_info') {
            if (!args.fields || typeof args.fields !== 'object' || Object.keys(args.fields).some((k) => !['pickup','destination','cargo','weight','dimensions','deliveryTime','senderName','senderPhone','receiverName','receiverPhone','notes'].includes(k))) {
              result = envelope('INVALID', 'SCHEMA_VALIDATION_FAILED', {}, [{ reason: 'Field không hợp lệ.', resolution: 'RECOVERABLE' }]);
            } else {
              const fields = { ...args.fields };
              const addressAccepted: Record<string, unknown> = {};
              for (const [field, personKey] of [['pickup', 'sender'], ['destination', 'receiver']] as const) {
                const person = info[personKey];
                if (fields[field] && person?.addressReady && person?.resolvedAddress && addressIsSameAsOtherSide(String(fields[field]), String(person.resolvedAddress))) {
                  addressAccepted[field] = person.address;
                  delete fields[field];
                }
              }
              const applied = applyExpressChanges(info, message, { intent: 'collect', operation: 'SET', fields, items: [], reply: '' }, { cargo: customerEvidence, weight: customerEvidence, mergeCargoFieldsIndependently: true });
              info = applied.info;
              const accepted = { ...addressAccepted, ...applied.accepted };
              result = Object.keys(applied.rejected).length ? envelope('PARTIAL', 'FIELD_VALIDATION', { accepted, rejected: applied.rejected, shippingInfo: info }, Object.entries(applied.rejected).map(([field, reason]) => ({ field, reason, resolution: 'NEED_USER_INPUT' }))) : envelope('SUCCESS', Object.keys(accepted).length ? 'DRAFT_UPDATED' : 'NO_NEW_FIELDS', { accepted, rejected: {}, shippingInfo: info });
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
        } catch (error: any) {
          result = envelope('ERROR', 'TOOL_EXECUTION_FAILED', {}, [{ reason: error?.message || 'Tool execution failed.', resolution: 'RECOVERABLE' }], true);
        }
        const toolTraceDetail = debug ? {
          input: { name: call.name || 'unknown_tool', id: call.id || null, round: round + 1, args: snapshot(args), draftBefore },
          output: snapshot(result),
          draftAfter: snapshot(info),
        } : undefined;
        trace.push({ node: 'tool_result', status: traceStatus(result.status), reason: result.code, elapsedMs: Date.now() - toolStartedAt, detail: toolTraceDetail });
        responses.push({ functionResponse: { name: call.name, id: call.id, response: result } });
      }
      if (handover) return { reply: '', shippingInfo: info, quickReplies: [], source: 'gemini', handoverToOps: true, handoverContext, spamDetection: spamAssessment, aiTrace: { source: 'gemini', elapsedMs: Date.now() - started, steps: trace } };
      contents.push({ role: 'user', parts: responses });
    }
    return { reply: '', shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, handoverContext: { reason: 'AGENT_BUDGET_EXHAUSTED', summary: message, requiredSupport: 'Tiếp tục xử lý yêu cầu Express.' }, spamDetection: spamAssessment, aiTrace: { source: 'error', reason: 'AGENT_BUDGET_EXHAUSTED', elapsedMs: Date.now() - started, steps: trace } };
  } catch (error: any) {
    if (!await stillCurrent().catch(() => false)) return superseded();
    return { reply: SUPPORT_MESSAGE, shippingInfo: info, quickReplies: [], source: 'error', handoverToOps: true, handoverContext: { reason: 'GEMINI_UNAVAILABLE', summary: message, requiredSupport: 'Nhân viên tiếp quản yêu cầu Express.' }, spamDetection: spamAssessment, aiTrace: { source: 'error', reason: error?.name === 'TimeoutError' ? 'GEMINI_TIMEOUT' : 'GEMINI_ERROR', elapsedMs: Date.now() - started, steps: trace } };
  }
}
