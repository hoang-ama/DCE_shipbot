import { sendZaloOAReplyWithMeta } from '../sender';

export const sendPartnerDispatch: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendOrderCustomerMessage: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerClarification: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendDriverPhoneAck: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendDriverPhoneRetry: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerEscalation: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerRejectionAck: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerQuestionAck: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerQuoteAck: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPartnerAnswerAck: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPostQuoteOpsNotice: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
