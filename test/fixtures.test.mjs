import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { exp, parseOne, transpile } from '../dist/index.js';

const fixture = (name) =>
  readFileSync(new URL('./fixtures/' + name + '.sql', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line && !line.startsWith('--'))
    .join('\n');

test('all 980 SQLGlot identity examples regenerate exactly, including after serialization', () => {
  const cases = fixture('identity').split('\n');
  assert.equal(cases.length, 980);
  for (const sql of cases) {
    const tree = parseOne(sql);
    assert.equal(tree.sql(), sql);
    const copy = exp.Expression.load(JSON.parse(JSON.stringify(tree)));
    assert.equal(copy.sql(), sql);
    for (const node of copy.walk()) {
      if (node === copy) continue;
      assert.equal(node.root, copy);
      const arg = node.parent.args[node.argKey];
      assert.equal(node.index === undefined ? arg : arg[node.index], node);
    }
  }
});

test('all 30 SQLGlot pretty examples match and reparse', () => {
  const parts = fixture('pretty')
    .split(';')
    .map((s) => s.trim());
  assert.equal(parts.pop(), '');
  assert.equal(parts.length, 60);
  for (let i = 0; i < parts.length; i += 2) {
    const [actual] = transpile(parts[i], { pretty: true });
    assert.equal(actual, parts[i + 1]);
    assert.equal(parseOne(actual).sql(), parseOne(parts[i]).sql());
  }
});
