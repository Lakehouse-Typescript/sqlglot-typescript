import test from 'node:test';
import assert from 'node:assert/strict';
import { optimize, simplify } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const tables = { t: [{ id: 3 }, { id: 1 }, { id: 2 }] };

test('constant predicates preserve aggregates and positional parameters', () => {
  const aggregate = 'SELECT COUNT(*) > 0 AND FALSE AS a, TRUE OR SUM(id) > 0 AS b FROM t';
  for (const rows of [tables.t, []]) {
    const options = { tables: { t: rows }, schema: { t: ['id'] } };
    assert.deepEqual(execute(optimize(aggregate, options), options), [{ a: 0, b: 1 }]);
  }
  const bound = simplify('SELECT FALSE AND ? AS a, ? OR TRUE AS b, ? AS c');
  assert.deepEqual(execute(bound, { parameters: [1, 0, 42] }), [{ a: 0, b: 1, c: 42 }]);
});

test('boolean simplification preserves SQLite truth conversion and three-valued logic', () => {
  const query = simplify('SELECT x AND TRUE AS a, FALSE OR x AS b FROM t ORDER BY n');
  const rows = [2, -3, 0, null, 'abc'].map((x, n) => ({ x, n }));
  assert.deepEqual(execute(query, { tables: { t: rows } }), [
    { a: 1, b: 1 },
    { a: 1, b: 1 },
    { a: 0, b: 0 },
    { a: null, b: null },
    { a: 0, b: 0 },
  ]);
  assert.equal(
    simplify('SELECT NULL AND FALSE, TRUE OR NULL, NULL OR FALSE, TRUE AND NULL').sql(),
    'SELECT FALSE, TRUE, NULL, NULL',
  );
  assert.equal(
    simplify('SELECT x = 1 AND TRUE AS a, FALSE OR x > 0 AS b FROM t').sql(),
    'SELECT x = 1 AS a, x > 0 AS b FROM t',
  );
  assert.deepEqual(execute(simplify('SELECT 2 IS (1 = 1) AS a, 2 IS NOT (TRUE OR FALSE) AS b')), [
    { a: 0, b: 1 },
  ]);
});

test('folding arithmetic keeps constant sort and group keys distinct from column positions', () => {
  const grouped = simplify('SELECT COUNT(*) AS n FROM t GROUP BY (2 - 1)');
  assert.deepEqual(execute(grouped, { tables }), [{ n: 3 }]);
  for (const key of ['2 - 1', '-(1 + 1)', '(1 + 1) COLLATE NOCASE']) {
    const ordered = simplify(`SELECT id FROM t ORDER BY ${key}, id DESC`);
    assert.deepEqual(execute(ordered, { tables }), [{ id: 3 }, { id: 2 }, { id: 1 }]);
  }
  assert.equal(
    simplify('SELECT 1 + 2 AS a, id FROM t ORDER BY 2, id + (1 + 2)').sql(),
    'SELECT 3 AS a, id FROM t ORDER BY 2, id + 3',
  );
});
