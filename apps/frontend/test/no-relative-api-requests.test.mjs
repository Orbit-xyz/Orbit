import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('frontend source does not call relative /api/* endpoints', () => {
  const srcRoot = path.resolve('src');
  const files = walk(srcRoot);
  const offenders = [];
  const re = /fetch\(\s*["'`]\/api\//g;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (re.test(text)) offenders.push(path.relative(process.cwd(), file));
  }
  assert.deepEqual(offenders, []);
});
