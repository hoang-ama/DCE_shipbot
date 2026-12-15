import { sendZaloOAReply, sendZaloOAReplyWithMeta } from '../sender';
import type { TestSendContext } from '../policy';
import type { ZaloSendPurpose } from '../client';

export const sendTestStarted: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'TEST_CONTROL');
export const sendTestEnded: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'TEST_CONTROL');
export const sendSessionLimitNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_PAUSE_NOTICE');
export const sendExpressPreview: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendWorkflowReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_REPLY');
export const sendClosingReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_REPLY');
export const sendOpsHandoverNotice: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendOpsShippingNotice: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text, 'BUSINESS_NOTIFICATION');
export const sendPauseNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_PAUSE_NOTICE');
export const sendChatbotReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_REPLY');
export const sendNegotiationNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_REPLY');
export const sendIdleFollowUp: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'AI_FOLLOW_UP');
export function sendTestScopedReply(userId: string, text: string, purpose: ZaloSendPurpose, context: TestSendContext): Promise<boolean> {
  return sendZaloOAReply(userId, text, purpose, context);
}
