import { sendZaloOAReply } from '../sender';

export const sendCustomerDispatch: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendOpsDispatch: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendSupplierDispatch: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
