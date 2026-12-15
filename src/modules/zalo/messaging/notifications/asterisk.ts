import { sendZaloOAReply } from '../sender';

export const sendCallGreeting: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendCallOpsNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
