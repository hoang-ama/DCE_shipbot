import { liveZalo } from '../../../config/env';
import { getTestSessionById } from '../../../chatbot/conversation/test-session';

export interface TestSendContext {
  testSessionId: string;
  oaId: string;
  stillValid?: () => boolean;
}

/** A sandbox exception is valid only when each outbound request carries its owning session context. */
export function canSendZaloOA(userId: string, context?: TestSendContext): boolean {
  if (!context) return liveZalo;
  const test = getTestSessionById(context.testSessionId);
  return Boolean(test && test.oaId === context.oaId && test.recipientUserId === userId && (!context.stillValid || context.stillValid()));
}
