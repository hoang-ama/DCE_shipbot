import { Type, ThinkingLevel } from '@google/genai';
import { geminiState } from '../models/gemini';
import { chatbotAI } from '../../config/chatbot-ai';
import { ChainError, errorDetail } from '../chains/trace';
export { Type, ThinkingLevel };
export type GeminiThinkingLevel = (typeof ThinkingLevel)[keyof typeof ThinkingLevel];
export interface ModelCallOptions { thinkingLevel?: GeminiThinkingLevel; model?: string; timeoutMs?: number }
export type ModelCall = (system: string, input: unknown, schema: any, options?: GeminiThinkingLevel | ModelCallOptions) => Promise<{ value: any; detail: Record<string, unknown> }>;
export const callGemini: ModelCall = async (system, input, schema, options) => {
  // The positional level remains accepted for callers compiled against the older signature.
  const thinkingLevel = typeof options === 'string'
    ? options as GeminiThinkingLevel
    : options?.thinkingLevel ?? ThinkingLevel.LOW;
  const model = typeof options === 'string' ? chatbotAI.gemini.model : options?.model ?? chatbotAI.gemini.model;
  const timeoutMs = typeof options === 'string' ? chatbotAI.gemini.timeoutMs : options?.timeoutMs ?? chatbotAI.gemini.timeoutMs;
  const contents = JSON.stringify(input);
  const requestConfig = { model, thinkingLevel, timeoutMs, temperature: 0.1, responseMimeType: 'application/json' };
  const detail: Record<string, unknown> = { ...requestConfig, systemPrompt: system, input: contents, requestConfig };
  if (!geminiState.ai) throw new ChainError('GEMINI_NO_CLIENT', detail);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = geminiState.ai.models.generateContent({ model, contents, config: { systemInstruction: system, temperature: 0.1, thinkingConfig: { thinkingLevel }, abortSignal: controller.signal, responseMimeType: 'application/json', responseSchema: schema } });
    const result = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new ChainError('GEMINI_TIMEOUT', detail)); controller.abort(); }, timeoutMs); })]);
    detail.rawOutput = result.text;
    detail.metadata = result.usageMetadata;
    const value = JSON.parse(result.text || '');
    detail.parsedJSON = value;
    return { value, detail };
  } catch (error) {
    if (error instanceof ChainError) throw error;
    throw new ChainError('GEMINI_ERROR', { ...detail, error: errorDetail(error) });
  } finally { if (timer) clearTimeout(timer); }
};
export function recentHistory(history: any[], message: string) {
  const normalized = history.map(item => ({ role: item.role || item.sender, content: item.content || item.text || '' }));
  if (normalized.at(-1)?.role === 'user' && normalized.at(-1)?.content === message) normalized.pop();
  return normalized.slice(-chatbotAI.gemini.historyMessages);
}
