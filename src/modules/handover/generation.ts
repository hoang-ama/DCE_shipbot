const generations = new Map<string, number>();
function key(ids: string[]): string { return Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))).sort().join('|'); }
export function getConversationGeneration(ids: string[]): number { return generations.get(key(ids)) || 0; }
export function invalidateConversationGeneration(ids: string[]): number {
  const identity = key(ids);
  const next = (generations.get(identity) || 0) + 1;
  generations.set(identity, next);
  return next;
}
