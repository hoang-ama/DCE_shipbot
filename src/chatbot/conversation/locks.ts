export const conversationLocks = new Map<string, Promise<void>>();

const conversationGenerations = new Map<string, number>();
let generationSequence = 0;
function normalizedIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean)));
}
export function getConversationGeneration(ids: string[]): number {
  // A generation captured for any alias must become stale when *any* linked
  // alias is invalidated. The sequence is global and monotonic, so max() is a
  // stable scalar token for the whole alias set.
  return normalizedIds(ids).reduce((latest, id) => Math.max(latest, conversationGenerations.get(id) || 0), 0);
}
export function invalidateConversationGeneration(ids: string[]): number {
  const next = ++generationSequence;
  for (const id of normalizedIds(ids)) conversationGenerations.set(id, next);
  return next;
}
