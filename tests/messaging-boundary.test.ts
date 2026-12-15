import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
}

test('single OA HTTP endpoint; business callers cannot import the low-level sender', () => {
  const source = [join(root, 'server.ts'), ...files(join(root, 'src'))].filter(f => /\.[jt]sx?$/.test(f));
  const hits = source.filter(f => readFileSync(f, 'utf8').includes('/v3.0/oa/message/cs')).map(f => relative(root, f));
  assert.deepEqual(hits, ['src/modules/zalo/messaging/client.ts']);
  for (const file of source) {
    const rel = relative(root, file);
    if (rel.startsWith('src/modules/zalo/messaging/')) continue;
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\bsendZaloOAReply(?:WithMeta)?\s*\(/, rel);
  }
});
