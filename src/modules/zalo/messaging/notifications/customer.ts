import { sendZaloOAReply } from '../sender';

export const sendQuoteCompletionPrompt: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendManualCustomerMessage: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text, 'MANUAL_CRM');
export const sendOrderBill: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
