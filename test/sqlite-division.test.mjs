import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, parseOne, transpile } from '../dist/index.js';

const options = { read: 'sqlite', write: 'duckdb', unsupportedLevel: 'raise' };
const schema = { t: { a: 'INTEGER', b: 'INT', c: 'REAL' } };

test('SQLite division keeps NULL at zero for integer and real DuckDB operands', () => {
  assert.deepEqual(transpile('SELECT 5 / 0, 5.0 / 0, 0 / 0, 5 / NULL', options), [
    'SELECT 5 // NULLIF(0, 0), 5.0 / NULLIF(0, 0), 0 // NULLIF(0, 0), 5 / NULL',
  ]);
  const query = 'SELECT a / b, c / b, a / c, a / NULLIF(b, 0) FROM t';
  assert.deepEqual(transpile(query, { ...options, schema }), [
    'SELECT a // NULLIF(b, 0), c / NULLIF(b, 0), a / NULLIF(c, 0), a // NULLIF(b, 0) FROM t',
  ]);
  assert.throws(() => transpile('SELECT a / b FROM t', options), /operand types/);
  assert.deepEqual(transpile('SELECT a / b FROM t', { ...options, schema, read: 'postgres' }), [
    'SELECT a // b FROM t',
  ]);
});

test('nested SQLite division uses the intermediate type at each operator', () => {
  assert.deepEqual(transpile('SELECT 5 / 2 / 2, -5 / 2, 5 / (3 / 2), (5.0 / 2) / 2', options), [
    'SELECT 5 // 2 // 2, -5 // 2, 5 // NULLIF((3 // 2), 0), (5.0 / 2) / 2',
  ]);
  const tree = parseOne('SELECT (a / b + 1) / 2, a / (b - 2), (c / b) / 2 FROM t', 'sqlite');
  for (const input of [tree, tree.copy(), Expression.load(tree.dump())])
    assert.equal(
      input.sql({ dialect: 'duckdb', schema, unsupportedLevel: 'raise' }),
      'SELECT (a // NULLIF(b, 0) + 1) // 2, a // NULLIF((b - 2), 0), (c / NULLIF(b, 0)) / 2 FROM t',
    );
});

test('DuckDB constant zero diagnostics cover casts and signs', () => {
  for (const expression of ['5 / CAST(0 AS INTEGER)', '5 // CAST(-0 AS INTEGER)'])
    assert.throws(
      () => transpile('SELECT ' + expression, { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise' }),
      /division by zero/,
    );
});
