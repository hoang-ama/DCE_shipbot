import { parseGoogleMapsLocation } from './vnAdministrative';

const ALLOWED_MAP_HOSTS = new Set([
  'maps.app.goo.gl', 'goo.gl', 'maps.google.com', 'www.google.com', 'www.google.com.vn',
  'maps.google.com.vn', 'google.com', 'google.com.vn',
]);

/** Validate a customer-supplied HTTPS Google Maps URL without performing network I/O. */
export function isAllowedGoogleMapsUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !ALLOWED_MAP_HOSTS.has(url.hostname.toLowerCase())) return false;
    return ['maps.app.goo.gl', 'goo.gl'].includes(url.hostname.toLowerCase())
      ? url.pathname.length > 1
      : url.pathname.toLowerCase().startsWith('/maps');
  } catch {
    return false;
  }
}

/** Safely expand only allowlisted HTTPS Google Maps short links. */
export async function expandMapsUrl(raw: string): Promise<{ url: URL; followed: string[] } | null> {
  const match = raw.match(/https:\/\/[^\s<>()[\]]+/iu);
  if (!match) return null;
  let url: URL;
  try { url = new URL(match[0].replace(/[),.!?]+$/u, '')); } catch { return null; }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.port
    || !ALLOWED_MAP_HOSTS.has(url.hostname.toLowerCase())
    || !(/maps/i.test(url.pathname) || url.hostname.toLowerCase().startsWith('maps.'))
  ) return null;

  const followed = [url.href];
  if (parseGoogleMapsLocation(url.href)) return { url, followed };
  if (!['maps.app.goo.gl', 'goo.gl'].includes(url.hostname.toLowerCase())) return { url, followed };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  try {
    for (let i = 0; i < 3; i++) {
      let response = await fetch(url.href, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
      if (!response.headers.get('location') && [405, 501].includes(response.status)) {
        response = await fetch(url.href, { method: 'GET', headers: { range: 'bytes=0-0' }, redirect: 'manual', signal: controller.signal });
      }
      const location = response.headers.get('location');
      try { await response.body?.cancel(); } catch { /* no response body is needed */ }
      if (!location) break;
      const next = new URL(location, url);
      if (next.protocol !== 'https:' || next.username || next.password || next.port || !ALLOWED_MAP_HOSTS.has(next.hostname.toLowerCase())) break;
      url = next;
      followed.push(url.href);
      if (parseGoogleMapsLocation(url.href)) break;
    }
  } catch {
    // Use the final allowlisted URL seen so far; the caller can request city clarification.
  } finally {
    clearTimeout(timer);
  }
  return { url, followed };
}
