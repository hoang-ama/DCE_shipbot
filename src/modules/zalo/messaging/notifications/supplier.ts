import { sendZaloOAReply } from '../sender';

export const sendOpsLinkAck: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendSupplierLinkAck: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendSupplierQuoteAck: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendSupplierQuoteError: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
