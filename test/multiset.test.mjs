import assert from 'node:assert/strict';
import test from 'node:test';
import { execute } from '../dist/executor.js';
import { exp, parseOne, transpile, UnsupportedError } from '../dist/index.js';

const read = 'duckdb';
const tables = {
  l: [1, 1, 1, 2, null, null].map((id) => ({ id })),
  r: [1, 1, null].map((other) => ({ other })),
};

test('set operations compare copies, including nulls, and preserve the parsed query', () => {
  for (const [op, expected] of [
    ['EXCEPT ALL', [1, 2, null]],
    ['INTERSECT ALL', [1, 1, null]],
    ['EXCEPT', [2]],
    ['INTERSECT', [1, null]],
  ]) {
    const tree = parseOne('SELECT * FROM l ' + op + ' SELECT * FROM r ORDER BY ALL', read);
    const before = tree.dump();
    const rows = expected.map((id) => ({ id }));
    assert.deepEqual(execute(tree, { tables }), rows);
    for (const pretty of [true, false]) {
      const sql = exp.Expression.load(before).sql({
        dialect: 'sqlite',
        pretty,
        schema: { l: ['id'], r: ['other'] },
        unsupportedLevel: 'raise',
      });
      assert.doesNotMatch(sql, /(?:EXCEPT|INTERSECT) ALL/);
      assert.deepEqual(execute(sql, { tables, read: 'sqlite' }), rows);
    }
    assert.deepEqual(tree.dump(), before);
    assert.match(tree.sql('duckdb'), new RegExp(op));
  }
});

test('slots stay positional with repeated labels, reserved words, partial nulls and user CTEs', () => {
  const sql = `WITH "_BAG0"("group", _v0) AS (VALUES (1,NULL),(1,NULL),(2,NULL),(2,3)),
      diff(a, b) AS (
        SELECT "group" AS x, _v0 AS x FROM "_BAG0"
        EXCEPT ALL VALUES (1,NULL),(2,3),(2,3)
      ) SELECT * FROM diff ORDER BY a`;
  assert.deepEqual(execute(sql, { read }), [
    { a: 1, b: null },
    { a: 2, b: null },
  ]);
  assert.deepEqual(execute('VALUES (1),(1) EXCEPT ALL VALUES (1)', { read }), [{ col0: 1 }]);
  assert.deepEqual(execute('SELECT 1 EXCEPT ALL SELECT 2', { read }), [{ 1: 1 }]);
  assert.deepEqual(execute('SELECT NULL INTERSECT ALL SELECT NULL', { read }), [{ NULL: null }]);
});

test('nested operands keep their own limits and parameter order before global pagination', () => {
  const sql = `WITH q AS (SELECT id FROM l WHERE id >= ?)
    (SELECT id AS "Order" FROM q ORDER BY id LIMIT ?)
    EXCEPT ALL (SELECT other FROM r WHERE other = ? LIMIT ?)
    INTERSECT ALL SELECT ? AS x ORDER BY "Order" DESC LIMIT ? OFFSET ?`;
  const parameters = [1, 4, 1, 2, 1, 2, 1];
  assert.deepEqual(execute(sql, { read, tables, parameters }), [{ Order: 1 }, { Order: 1 }]);
  assert.deepEqual(
    execute('SELECT id FROM l INTERSECT ALL SELECT other FROM r EXCEPT ALL SELECT id FROM l', {
      read,
      tables,
    }),
    [],
  );
  assert.deepEqual(
    execute('SELECT 2 AS a UNION ALL BY NAME SELECT 1 AS a EXCEPT ALL SELECT 2 AS b', { read }),
    [{ a: 1 }],
  );
});

test('unresolved output columns have a diagnostic and other dialects retain the original operation', () => {
  for (const sql of [
    'SELECT * FROM l EXCEPT ALL SELECT * FROM r',
    'SELECT id+1 FROM l INTERSECT ALL SELECT other FROM r',
  ]) {
    const messages = [];
    transpile(sql, { read, write: 'sqlite', onWarning: (reason) => messages.push(reason) });
    assert.equal(messages.length, 1);
    assert.throws(
      () => transpile(sql, { read, write: 'sqlite', unsupportedLevel: 'raise' }),
      UnsupportedError,
    );
    assert.match(transpile(sql, { read, write: 'postgres' })[0], /(?:EXCEPT|INTERSECT) ALL/);
  }
});

test('DuckDB conditional counts preserve distinct booleans and all-null groups', () => {
  const sql = `SELECT COUNTIF(DISTINCT id = 1) AS n, COUNT_IF(DISTINCT NULL) AS missing FROM l`;
  assert.deepEqual(execute(sql, { read, tables }), [{ n: 1, missing: null }]);
  assert.deepEqual(execute("SELECT count_if(('YES')) AS n, countif('f') AS f FROM l", { read, tables }), [
    { n: 6, f: 0 },
  ]);
});

test('DuckDB compares integer and string slots as text before counting copies', () => {
  assert.deepEqual(execute("SELECT 1 AS x EXCEPT ALL SELECT '1' AS x", { read }), []);
  assert.deepEqual(execute("SELECT '1' AS x INTERSECT ALL SELECT 1", { read }), [{ x: '1' }]);
  const sql = `WITH a(x) AS (VALUES (1),(1),(2))
    SELECT CAST(x AS VARCHAR) AS x FROM a INTERSECT ALL VALUES (1)`;
  assert.deepEqual(execute(sql, { read }), [{ x: '1' }]);
  const [typed] = transpile('SELECT * FROM l EXCEPT ALL SELECT * FROM r ORDER BY id', {
    read,
    write: 'sqlite',
    schema: { l: { id: 'INTEGER' }, r: { other: 'VARCHAR' } },
  });
  assert.deepEqual(
    execute(typed, { read: 'sqlite', tables: { l: tables.l, r: [{ other: '1' }] } }),
    ['1', '1', '2', null, null].map((id) => ({ id })),
  );
  assert.throws(
    () =>
      transpile("SELECT 1.5 AS x EXCEPT ALL SELECT '1.5'", {
        read,
        write: 'sqlite',
        unsupportedLevel: 'raise',
      }),
    /common type/,
  );
});

test('compound ORDER BY can refer to projections from either input', () => {
  for (const field of ['b', 'l.x', 'x', 'k', 'r.k']) {
    const sql = `WITH l(x) AS (VALUES (3),(3),(2)), r(k) AS (VALUES (3))
      SELECT x AS a FROM l EXCEPT ALL SELECT k AS b FROM r ORDER BY ${field} DESC`;
    assert.deepEqual(execute(sql, { read }), [{ a: 3 }, { a: 2 }], field);
  }
});
