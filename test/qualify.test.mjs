import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../dist/executor.js';
import { Expression, parseOne, qualify, transpile, UnsupportedError } from '../dist/index.js';

const tables = {
  t: [1, 2, 3].map((x) => ({ x, y: 4 - x, _w: 0, _c: 0, _col_0: 0 })),
};
const options = { read: 'duckdb', tables };

test('QUALIFY keeps bound windows distinct and preserves the original argument order', () => {
  const window = 'ROW_NUMBER() OVER (ORDER BY ABS(x - ?), x)';
  const inputs = { ...options, tables: { t: [1, 2, 3, 4, 5].map((x) => ({ x })) } };
  for (const [sql, parameters, expected] of [
    [`SELECT x FROM t WHERE x > ? QUALIFY ${window} = 1`, [1, 4], [{ x: 4 }]],
    [`SELECT x FROM t QUALIFY x > ? AND ${window} = 1`, [1, 4], [{ x: 4 }]],
    [`SELECT x, ${window} AS rn FROM t QUALIFY ${window} = 1`, [1, 4], [{ x: 4, rn: 4 }]],
    [
      `WITH q AS (SELECT x FROM t WHERE x > ?) SELECT x, ? AS label FROM q
        WHERE x < ? QUALIFY ${window} = ? ORDER BY x LIMIT ?`,
      [1, 'chosen', 5, 3, 1, 2],
      [{ x: 3, label: 'chosen' }],
    ],
  ]) {
    const tree = parseOne(sql, inputs);
    const original = tree.sql('duckdb');
    const translated = tree.sql({ dialect: 'sqlite', unsupportedLevel: 'raise' });
    for (const query of [sql, tree, Expression.load(tree.dump()), parseOne(translated, 'sqlite')]) {
      assert.deepEqual(execute(query, { ...inputs, parameters }), expected, sql);
    }
    assert.equal(tree.sql('duckdb'), original);
  }
});

test('QUALIFY resets argument positions per statement and diagnoses unsafe anonymous bindings', () => {
  const sql = 'SELECT x FROM t WHERE x > ? QUALIFY ROW_NUMBER() OVER (ORDER BY x + ?) = 1';
  const [first, second] = transpile(sql + '; ' + sql, { read: 'duckdb', write: 'sqlite' });
  assert.match(first, /x \+ \?2.*WHERE x > \?1/);
  assert.equal(first, second);
  assert.throws(
    () => transpile(sql, { read: 'duckdb', write: 'postgres', unsupportedLevel: 'raise' }),
    UnsupportedError,
  );
});

test('QUALIFY helper names stay distinct from input columns used in filters and ordering', () => {
  const first = 'ROW_NUMBER() OVER (ORDER BY x) = 1';
  assert.deepEqual(execute(`SELECT x FROM t QUALIFY ${first} OR "_W" > 1`, options), [{ x: 1 }]);
  assert.deepEqual(
    execute('SELECT x FROM t QUALIFY ROW_NUMBER() OVER (ORDER BY x) <= 3 ORDER BY _w, x DESC', options),
    [{ x: 3 }, { x: 2 }, { x: 1 }],
  );
  assert.deepEqual(
    execute(`SELECT x FROM t GROUP BY x, _c QUALIFY ${first} OR SUM(y) < 0 OR _c > 0`, options),
    [{ x: 1 }],
  );
  assert.deepEqual(
    execute(`WITH q(v) AS (SELECT x + 1 FROM t QUALIFY ${first} OR _col_0 > 1) SELECT v FROM q`, options),
    [{ v: 2 }],
  );
  assert.deepEqual(execute(`SELECT x AS _w FROM t QUALIFY ${first} OR t._w > 1`, options), [{ _w: 1 }]);
});

test('QUALIFY preserves both positions of repeated output names and qualified order keys', () => {
  const sql = `SELECT t.x, s.x FROM t JOIN t s ON t.x = s.y
    QUALIFY ROW_NUMBER() OVER (ORDER BY t.x) = 1 OR s.x = 1 ORDER BY s.x`;
  const [translated] = transpile(sql, { read: 'duckdb', write: 'sqlite' });
  assert.deepEqual(parseOne(translated).namedSelects, ['x', 'x']);
  assert.deepEqual(execute(`WITH q(a, b) AS (${sql}) SELECT * FROM q`, options), [
    { a: 3, b: 1 },
    { a: 1, b: 3 },
  ]);
  const aliases = `SELECT x AS "A", y AS "A" FROM t
    QUALIFY ROW_NUMBER() OVER (ORDER BY x) <= 3 AND "A" > 1 ORDER BY "A"`;
  assert.deepEqual(execute(`WITH q(a, b) AS (${aliases}) SELECT * FROM q`, options), [
    { a: 2, b: 2 },
    { a: 1, b: 3 },
  ]);
});

test('DuckDB QUALIFY prefers a known input column while ORDER BY prefers the output alias', () => {
  const sql = `SELECT x, ROW_NUMBER() OVER (ORDER BY x) AS "Rank"
    FROM t AS "Data" QUALIFY "Rank" = 1 ORDER BY "Rank" DESC`;
  const tables = {
    t: [
      { x: 1, Rank: 0 },
      { x: 2, Rank: 1 },
      { x: 3, Rank: 1 },
    ],
  };
  const schema = { t: ['x', 'Rank'] };
  const read = 'duckdb';
  const tree = parseOne(sql, read);
  const qualified = qualify(tree, { schema });
  assert.match(qualified.sql(read), /QUALIFY "Data"\."Rank" = 1 ORDER BY "Rank" DESC/);
  for (const query of [sql, tree, Expression.load(tree.dump()), qualified]) {
    assert.deepEqual(execute(query, { read, tables }), [
      { x: 3, Rank: 3 },
      { x: 2, Rank: 2 },
    ]);
  }
  assert.deepEqual(execute(tree, options), [{ x: 1, Rank: 1 }]);
  assert.equal(tree.child('qualify').sql(), 'QUALIFY "Rank" = 1');
  assert.deepEqual(
    execute(
      'WITH u(x, n) AS (VALUES (1, 0), (2, 0)) SELECT x, ROW_NUMBER() OVER (ORDER BY x) AS n FROM u QUALIFY n = 1',
      { read },
    ),
    [],
  );
});
