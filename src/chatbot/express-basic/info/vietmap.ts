import { verifyProvinceName } from './province-extractor';

export type VietmapResult =
  | { ok: true; address: string; city: string }
  | { ok: false; reason: string; address?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export async function reverseGeocodeWithVietmap(
  latitude: number,
  longitude: number,
): Promise<VietmapResult> {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return { ok: false, reason: 'VIETMAP_INVALID_COORDINATES' };
  }

  const apiKey = process.env.VIETMAP_API_KEY?.trim();
  if (!apiKey) return { ok: false, reason: 'VIETMAP_API_KEY_MISSING' };

  const url = new URL('https://maps.vietmap.vn/api/reverse/v4');
  url.searchParams.set('apikey', apiKey);
  url.searchParams.set('lat', String(latitude));
  url.searchParams.set('lng', String(longitude));
  url.searchParams.set('display_type', '5');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return { ok: false, reason: `VIETMAP_HTTP_${response.status}` };

    const data: unknown = await response.json();
    if (!Array.isArray(data) || !isRecord(data[0])) {
      return { ok: false, reason: 'VIETMAP_NO_RESULT' };
    }
    const result = data[0];
    const address = typeof result.display === 'string' ? result.display.trim() : '';
    const boundaries = Array.isArray(result.boundaries) ? result.boundaries : [];
    const provinces = boundaries.filter((boundary) => isRecord(boundary) && boundary.type === 0);
    const city = provinces.length === 1 && isRecord(provinces[0])
      ? verifyProvinceName(provinces[0].name)
      : null;
    if (!address || !city) {
      return { ok: false, reason: 'VIETMAP_INCOMPLETE_ADDRESS', ...(address ? { address } : {}) };
    }
    return { ok: true, address, city };
  } catch {
    return {
      ok: false,
      reason: controller.signal.aborted ? 'VIETMAP_TIMEOUT' : 'VIETMAP_REQUEST_FAILED',
    };
  } finally {
    clearTimeout(timeout);
  }
}
