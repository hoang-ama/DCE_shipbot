import { isIP } from 'node:net';

export const EXPRESS_REPLIES = {
  greeting: 'Xin chào anh/chị! Em có thể hỗ trợ gì cho mình về dịch vụ chuyển phát nhanh ạ?',
  serviceRequest: 'Dạ, anh/chị vui lòng cung cấp thông tin vận chuyển để em hỗ trợ báo giá ạ.',
  formSuggestion: 'Anh/chị cũng có thể cung cấp thông tin qua biểu mẫu sau:',
  formAlreadySent: 'Anh/chị có thể tiếp tục điền thông tin tại biểu mẫu em đã gửi trước đó ạ.',
  informationAccepted: 'Dạ, em đã ghi nhận thông tin anh/chị cung cấp ạ.',
  informationRejected: 'Dạ, thông tin vừa cung cấp chưa đủ rõ ạ.',
  unknown: 'Anh/chị có thể nói rõ hơn nhu cầu của mình giúp em được không ạ?',
  fallback: 'Dạ, hiện tại em chưa xử lý được yêu cầu. Anh/chị vui lòng thử lại ạ.',
  closing: 'Cảm ơn anh/chị đã liên hệ Đi Chung ạ.',
} as const;
export const EXPRESS_FORM_PATH = '/form/express';

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  const version = isIP(host);
  if (version === 4) return isPrivateIpv4(host);
  if (version === 6) return /^(?:fc|fd|fe[89ab])/iu.test(host) || host.startsWith('::ffff:127.');
  return false;
}

/** Validates APP_URL before a token is created; HTTP is restricted to local development. */
export function getExpressFormBaseUrl(
  configured = process.env.APP_URL,
  nodeEnv = process.env.NODE_ENV,
): string {
  const raw = configured?.trim() || (nodeEnv === 'production' ? '' : 'http://localhost:2700');
  if (!raw) throw new Error('EXPRESS_FORM_APP_URL_REQUIRED');

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('EXPRESS_FORM_APP_URL_INVALID');
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('EXPRESS_FORM_APP_URL_INVALID');
  }
  const localOrPrivate = isLocalOrPrivateHost(url.hostname);
  if (nodeEnv === 'production' && (url.protocol !== 'https:' || localOrPrivate)) {
    throw new Error('EXPRESS_FORM_APP_URL_MUST_BE_PUBLIC_HTTPS');
  }
  if (url.protocol === 'http:' && !localOrPrivate) {
    throw new Error('EXPRESS_FORM_APP_URL_MUST_BE_HTTPS');
  }

  return url.origin;
}
