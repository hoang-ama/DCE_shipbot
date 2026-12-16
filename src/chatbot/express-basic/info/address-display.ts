const PLUS_CODE_PREFIX = /^\s*[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}\s+/iu;
const ADMIN_PREFIX = /^(?:(?:thanh\s+pho|tp\.?|tinh|phuong|xa|quan|huyen|thi\s+xa|thi\s+tran)\s+)/u;

function comparablePlacePart(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLocaleLowerCase('vi-VN')
    .replace(ADMIN_PREFIX, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function cleanPlacePart(value: string): string {
  return value.trim().replace(/[()]/gu, '').replace(/\s+/gu, ' ');
}

function uniqueAddressParts(...values: Array<string | null | undefined>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    for (const rawPart of value.split(/\s*,\s*/u)) {
      const part = cleanPlacePart(rawPart);
      const comparable = comparablePlacePart(part);
      const alreadyMentioned = comparable && result.some((existing) => {
        const existingComparable = comparablePlacePart(existing);
        return existingComparable === comparable
          || ` ${existingComparable} `.includes(` ${comparable} `);
      });
      if (!part || !comparable || seen.has(comparable) || alreadyMentioned) continue;
      seen.add(comparable);
      result.push(part);
    }
  }
  return result;
}

/** Remove only a syntactically valid Open Location Code at the start. */
export function removeLeadingPlusCode(address: string | null | undefined): string {
  if (typeof address !== 'string') return '';
  return address.replace(PLUS_CODE_PREFIX, '').trim().replace(/\s*,\s*/gu, ', ');
}

export function formatGoogleMapsDisplayAddress(
  originalUrl: string,
  placeName?: string | null,
  vietmapAddress?: string | null,
): string {
  const cleanedVietmapAddress = removeLeadingPlusCode(vietmapAddress);
  const parts = uniqueAddressParts(placeName, cleanedVietmapAddress);
  return parts.length ? `${originalUrl} (${parts.join(', ')})` : originalUrl;
}

/** Extract the original Maps URL from a customer-facing `url (place)` value. */
export function extractGoogleMapsUrl(address: string): string | null {
  const match = address.trim().match(/https:\/\/[^\s<>()[\]]+/iu);
  if (!match) return null;
  return match[0].replace(/[),.!?]+$/u, '') || null;
}
