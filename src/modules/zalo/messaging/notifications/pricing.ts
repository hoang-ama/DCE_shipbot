import { sendZaloOAReply } from '../sender';

export const sendCustomerQuote: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendOpsQuoteAck: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
