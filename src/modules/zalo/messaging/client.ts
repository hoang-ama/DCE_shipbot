import { liveZalo } from '../../../config/env';
import { canSendZaloOA, type TestSendContext } from './policy';
import { getLinkedZaloIds } from './outbound-tracking';
import { markBotSentMessage } from './outbound-tracking';
import { getHumanPauseUntil } from '../../../chatbot/conversation/handover/pause';
import { isAutomatedConversationPaused } from '../../../chatbot/conversation/service';
import { getTestSessionById } from '../../../chatbot/conversation/test-session';

export type ZaloSendPurpose = 'AI_REPLY' | 'AI_FOLLOW_UP' | 'AI_PAUSE_NOTICE' | 'TEST_CONTROL' | 'MANUAL_CRM' | 'BUSINESS_NOTIFICATION';
async function activeHumanPause(userId: string): Promise<number | undefined> {
  const pauseUntil = await getHumanPauseUntil(getLinkedZaloIds(userId));
  return pauseUntil && pauseUntil > Date.now() ? pauseUntil : undefined;
}

export async function canSendByPurpose(userId: string, purpose: ZaloSendPurpose, context?: TestSendContext): Promise<boolean> {
  // MANUAL_CRM is an intentional staff action from the CRM. All other purposes
  // are automated and must be suppressed during human handover, including
  // test-control and business/booking notifications.
  if (purpose !== 'MANUAL_CRM' && await activeHumanPause(userId)) {
    return false;
  }
  if (context) {
    const test = getTestSessionById(context.testSessionId);
    if (!test || (test.isPaused && purpose === 'AI_REPLY') || !['TEST_CONTROL', 'AI_REPLY', 'AI_PAUSE_NOTICE'].includes(purpose)) return false;
  } else if ((purpose === 'AI_REPLY' || purpose === 'AI_FOLLOW_UP') && isAutomatedConversationPaused(getLinkedZaloIds(userId))) return false;
  return canSendZaloOA(userId, context);
}

// The only HTTP transport for Zalo OA customer-service text messages.
async function postText(authToken: string, userId: string, text: string): Promise<Response> {
  return fetch('https://openapi.zalo.me/v3.0/oa/message/cs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: authToken },
    body: JSON.stringify({ recipient: { user_id: userId }, message: { text } }),
  });
}

export async function sendZaloOATextRequest(authToken: string, userId: string, text: string, purpose: ZaloSendPurpose = 'BUSINESS_NOTIFICATION', context?: TestSendContext): Promise<Response> {
  // Check on every request, including retries after token refresh.
  if (purpose !== 'MANUAL_CRM') {
    const pauseUntil = await activeHumanPause(userId);
    if (pauseUntil) {
      console.info(`[HUMAN_PAUSE_SEND_BLOCKED] customer=${userId} purpose=${purpose} until=${new Date(pauseUntil).toISOString()}`);
      throw new Error('ZALO_HUMAN_PAUSE_BLOCKED');
    }
  }
  if (!context && (purpose === 'AI_REPLY' || purpose === 'AI_FOLLOW_UP') && isAutomatedConversationPaused(getLinkedZaloIds(userId))) {
    console.info(`[CHAT_PAUSE_SEND_BLOCKED] customer=${userId} purpose=${purpose}`);
    throw new Error('ZALO_CONVERSATION_PAUSED');
  }
  if (!await canSendByPurpose(userId, purpose, context)) throw new Error(context ? 'ZALO_TEST_SEND_BLOCKED' : 'ZALO_OA_SEND_BLOCKED');
  const response = await postText(authToken, userId, text);
  if (response.ok) {
    try {
      const payload = await response.clone().json();
      if (payload?.error === 0) markBotSentMessage(userId, text);
    } catch { /* sender handles response parsing and reports its own error */ }
  }
  return response;
}

// Legacy status probe. Fixed recipient and payload; never accepts customer IDs.
export async function probeZaloOAToken(authToken: string): Promise<Response> {
  if (!liveZalo) throw new Error('ZALO_OA_STATUS_PROBE_BLOCKED');
  return postText(authToken, 'test_health_check_user', 'ping');
}
