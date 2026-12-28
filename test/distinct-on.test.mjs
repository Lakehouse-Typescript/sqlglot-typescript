import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, parseOne, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const tables = {
  events: [
    { id: 1, city: 'Oslo', amount: 7 },
    { id: 2, city: 'Rome', amount: null },
    { id: 3, city: 'Oslo', amount: 8 },
    { id: 4, city: 'Rome', amount: 5 },
    { id: 5, city: null, amount: 9 },
    { id: 6, city: null, amount: 9 },
  ],
};
const options = { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise' };

test('DISTINCT ON keeps chosen rows in the requested order and hides unselected keys', () => {
  const sql = 'SELECT DISTINCT ON (city) id FROM events ORDER BY amount DESC, id DESC';
  const tree = parseOne(sql, options);
  const before = tree.dump();
  for (const query of [tree, tree.copy(), Expression.load(before)]) {
    assert.deepEqual(execute(query, { tables }), [{ id: 6 }, { id: 3 }, { id: 4 }]);
    assert.deepEqual(execute(query.limit(1).offset(1), { tables }), [{ id: 3 }]);
  }
  assert.deepEqual(tree.dump(), before);
  assert.match(tree.sql('duckdb'), /^SELECT DISTINCT ON/);
  assert.match(tree.sql('postgres'), /^SELECT DISTINCT ON/);
  assert.deepEqual(execute(transpile(sql, options)[0], { tables }), [{ id: 6 }, { id: 3 }, { id: 4 }]);
});

test('DISTINCT ON resolves aliased expressions, positions and column names before ranking', () => {
  for (const [key, order] of [
    ['1', '1, 2, 3'],
    ['"Group"', '"Group", _rank, _key'],
  ]) {
    const sql = `SELECT DISTINCT ON (${key}) city AS "Group", -amount AS _rank, id AS _key
      FROM events ORDER BY ${order}`;
    assert.deepEqual(execute(sql, { read: 'duckdb', tables }), [
      { Group: 'Oslo', _rank: -8, _key: 3 },
      { Group: 'Rome', _rank: -5, _key: 4 },
      { Group: null, _rank: -9, _key: 5 },
    ]);
  }
  const alias = 'SELECT DISTINCT ON (id) city AS id, events.id AS original FROM events ORDER BY id, original';
  assert.deepEqual(execute(alias, { read: 'duckdb', tables }), [
    { id: 'Oslo', original: 1 },
    { id: 'Rome', original: 2 },
    { id: null, original: 5 },
  ]);
  const wildcard =
    'SELECT DISTINCT ON (id) city AS id, * EXCLUDE (city, id) FROM events ORDER BY id, amount DESC';
  assert.deepEqual(execute(wildcard, { read: 'duckdb', tables }), [
    { id: 'Oslo', amount: 8 },
    { id: 'Rome', amount: 5 },
    { id: null, amount: 9 },
  ]);
});

test('DISTINCT ON follows QUALIFY and preserves wildcard order, CTEs and bound parameters', () => {
  const sql = `WITH filtered AS (SELECT * FROM events WHERE id >= ?)
    SELECT DISTINCT ON (city) f.* FROM filtered f
    QUALIFY ROW_NUMBER() OVER (PARTITION BY city ORDER BY id) > 1
    ORDER BY f.city, f.amount DESC LIMIT ? OFFSET ?`;
  assert.deepEqual(execute(sql, { read: 'duckdb', tables, parameters: [1, 1, 1] }), [
    { id: 4, city: 'Rome', amount: 5 },
  ]);
  const bound =
    'SELECT DISTINCT ON (city) city, amount + ? AS n FROM events WHERE id > ? ORDER BY city, n DESC LIMIT ?';
  assert.deepEqual(execute(bound, { read: 'duckdb', tables, parameters: [100, 1, 2] }), [
    { city: 'Oslo', n: 108 },
    { city: 'Rome', n: 105 },
  ]);
});

test('SQLite reports DISTINCT ON keys that need an explicit projection', () => {
  for (const sql of [
    'SELECT DISTINCT ON (city) * FROM events',
    'SELECT DISTINCT ON (city) id, amount + 1 FROM events',
    'SELECT DISTINCT ON (city) id, amount AS id FROM events',
    'SELECT DISTINCT ON (city) id FROM events ORDER BY 2',
    'SELECT DISTINCT ON (city) id FROM events ORDER BY amount + ?',
    'SELECT DISTINCT ON (city) id FROM events ORDER BY RANDOM()',
    'SELECT DISTINCT ON (city) RANDOM() AS r FROM events ORDER BY r',
    'SELECT DISTINCT ON (city) amount AS score FROM events ORDER BY score + 1',
  ]) {
    assert.throws(() => transpile(sql, options), UnsupportedError, sql);
    const warnings = [];
    transpile(sql, { ...options, unsupportedLevel: 'warn', onWarning: (message) => warnings.push(message) });
    assert.equal(warnings.length, 1, sql);
    assert.match(warnings[0], /DISTINCT ON/);
  }
});

test('a CTE can supply DISTINCT ON wildcard names without an external schema', () => {
  const sql = `WITH t AS (SELECT city, id FROM events)
    SELECT DISTINCT ON (city) * FROM t ORDER BY city, id DESC`;
  const [translated] = transpile(sql, { ...options, read: 'postgres' });
  assert.deepEqual(execute(translated, { tables }), [
    { city: 'Oslo', id: 3 },
    { city: 'Rome', id: 4 },
    { city: null, id: 6 },
  ]);
});
