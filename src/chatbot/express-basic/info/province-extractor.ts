import { Type, ThinkingLevel, type ModelCall } from '../../services/gemini-client';
import { chatbotAI } from '../../../config/chatbot-ai';
import { ChainError } from '../../chains/trace';
import { removeVietnameseDiacritics, VN_PROVINCES } from '../../../shared/data/vnAdministrative';

export interface ProvinceConversationMessage {
  role: 'user' | 'model';
  content: string;
}

export interface ProvinceExtractionInput {
  address: string;
  history: ProvinceConversationMessage[];
}

export interface ProvinceExtractionOutput {
  city: string | null;
}

export interface ProvinceExtractionRun {
  output: ProvinceExtractionOutput | null;
  rawOutput: unknown;
  tokenUsage: Record<string, unknown> | null;
  elapsedMs: number;
  errorCode: string | null;
}

export const PROVINCE_EXTRACTION_SYSTEM = `Trích xuất tối đa một tỉnh/thành phố cấp tỉnh của địa chỉ được cung cấp, dựa trên địa chỉ và ngữ cảnh hội thoại.

Phân biệt tên tỉnh/thành phố với tên đường và các địa danh cấp dưới. Không tự suy diễn khi thiếu căn cứ.

Trả về JSON duy nhất:
{"city": "Tên tỉnh/thành phố"}

Nếu không đủ thông tin để xác định hoặc có nhiều tỉnh/thành phố mà không thể phân biệt, trả về:
{"city": null}`;

export const PROVINCE_EXTRACTION_SCHEMA = {
  type: Type.OBJECT,
  required: ['city'],
  properties: {
    city: { type: Type.STRING, nullable: true },
  },
};

function normalizeProvinceLabel(value: string): string {
  return removeVietnameseDiacritics(value)
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

/** Accept only an exact canonical province name or a curated existing alias. */
export function verifyProvinceName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = normalizeProvinceLabel(value);
  const matches = VN_PROVINCES.filter((province) =>
    [province.standardName, ...province.aliases]
      .some((name) => normalizeProvinceLabel(name) === normalized),
  );
  return matches.length === 1 ? matches[0].standardName : null;
}

function parseOutput(value: unknown): ProvinceExtractionOutput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChainError('GEMINI_INVALID_RESPONSE', { reason: 'PROVINCE_RESULT_NOT_OBJECT' });
  }
  const city = (value as Record<string, unknown>).city;
  if (city !== null && typeof city !== 'string') {
    throw new ChainError('GEMINI_INVALID_RESPONSE', { reason: 'PROVINCE_CITY_SCHEMA_MISMATCH' });
  }
  return { city: typeof city === 'string' ? city.trim() || null : null };
}

export async function extractProvinceWithGemini(
  input: ProvinceExtractionInput,
  modelCall: ModelCall,
): Promise<ProvinceExtractionRun> {
  const startedAt = Date.now();
  const request = {
    address: input.address,
    history: input.history.slice(-7).map(({ role, content }) => ({ role, content })),
  };
  const requestConfig = {
    model: chatbotAI.gemini.model,
    thinkingLevel: ThinkingLevel.MINIMAL,
    timeoutMs: chatbotAI.gemini.timeoutMs,
  };

  try {
    const result = await modelCall(
      PROVINCE_EXTRACTION_SYSTEM,
      request,
      PROVINCE_EXTRACTION_SCHEMA,
      requestConfig,
    );
    return {
      output: parseOutput(result.value),
      rawOutput: result.detail?.rawOutput ?? JSON.stringify(result.value),
      tokenUsage: result.detail?.metadata && typeof result.detail.metadata === 'object'
        ? result.detail.metadata as Record<string, unknown>
        : null,
      elapsedMs: Date.now() - startedAt,
      errorCode: null,
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') throw error;
    return {
      output: null,
      rawOutput: null,
      tokenUsage: error instanceof ChainError && error.detail.metadata && typeof error.detail.metadata === 'object'
        ? error.detail.metadata as Record<string, unknown>
        : null,
      elapsedMs: Date.now() - startedAt,
      errorCode: error instanceof ChainError ? error.code : 'GEMINI_ERROR',
    };
  }
}
