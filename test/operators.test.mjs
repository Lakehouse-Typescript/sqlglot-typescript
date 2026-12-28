import assert from 'node:assert/strict';
import test from 'node:test';
import { convert, exp, parseOne, select, simplify, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

test('MySQL double pipes group like OR before other operators are parsed', () => {
  const sql = 'SELECT 0 AND 0 || 1 AS a, 1 = 1 || 2 = 2 AS b, 1 || 0 AND 0 AS c';
  assert.deepEqual(execute(sql, { read: 'mysql' }), [{ a: 1, b: 1, c: 1 }]);
  assert.equal(
    transpile(sql, { read: 'mysql', write: 'sqlite' })[0],
    'SELECT 0 AND 0 OR 1 AS a, 1 = 1 OR 2 = 2 AS b, 1 OR 0 AND 0 AS c',
  );
});

test('SQLite concatenation binds above arithmetic when reading and writing', () => {
  const sql = 'SELECT 1 + 2 || 4 AS a, 4 || 2 * 3 AS b';
  const sqlite = parseOne(sql, 'sqlite');
  const duck = parseOne(sql, 'duckdb');
  assert.equal(sqlite.sql('duckdb'), 'SELECT 1 + (2 || 4) AS a, (4 || 2) * 3 AS b');
  assert.equal(duck.sql('sqlite'), 'SELECT (1 + 2) || 4 AS a, 4 || (2 * 3) AS b');
  assert.deepEqual(execute(sqlite), [{ a: 25, b: 126 }]);
  assert.deepEqual(execute(simplify(sqlite)), execute(sqlite));
  assert.deepEqual(execute(duck), [{ a: '34', b: '46' }]);
  assert.deepEqual(execute(simplify(duck)), execute(duck));
});

test('CONCAT retains argument grouping and dialect-specific NULL behavior on SQLite', () => {
  const sql = "SELECT CONCAT('x', NULL, 'y') AS a, CONCAT(1 + 2, 4) AS b, CONCAT('x', 2 * 3) AS c";
  for (const read of ['sqlite', 'postgres', 'duckdb', 'mysql', 'spark', 'bigquery']) {
    const a = ['sqlite', 'postgres', 'duckdb'].includes(read) ? 'xy' : null;
    const parsed = parseOne(sql, read);
    assert.deepEqual(execute(exp.Expression.load(parsed.dump())), [{ a, b: '34', c: 'x6' }]);
  }
  assert.deepEqual(execute("SELECT -CONCAT('2', '3') AS n", { read: 'mysql' }), [{ n: -23 }]);
});

test('rewritten predicate operands and negative literals preserve their grouping', () => {
  const q = parseOne('SELECT x IN (0) AS a, x BETWEEN 0 AND 0 AS b, 0 BETWEEN x AND y AS c');
  const changed = q.transform((node) => (node instanceof exp.Column ? parseOne('1 OR 0') : node));
  assert.deepEqual(execute(changed), [{ a: 0, b: 0, c: 0 }]);
  assert.deepEqual(execute(simplify('SELECT -(1 - 2) AS n, 42 AS answer')), [{ n: 1, answer: 42 }]);
  assert.deepEqual(execute(select(new exp.Neg({ this: convert(-3) }).as('n'))), [{ n: 3 }]);
});

test('SQLite time formatting preserves modifiers and warns before cross-dialect translation', () => {
  const sql = "SELECT STRFTIME('%Y-%m', '1970-01-01', '+1 year', '+3 months') AS t";
  assert.equal(parseOne(sql, 'sqlite').sql('sqlite'), sql);
  assert.deepEqual(execute(sql, { read: 'sqlite' }), [{ t: '1971-04' }]);
  assert.throws(
    () => transpile(sql, { read: 'sqlite', write: 'duckdb', unsupportedLevel: 'raise' }),
    UnsupportedError,
  );
  assert.equal(parseOne("SELECT STRFTIME('%Y')", 'sqlite').sql('sqlite'), "SELECT STRFTIME('%Y')");
});

test('named windows survive QUALIFY regardless of source clause order', () => {
  const options = { tables: { t: [{ x: 2 }, { x: 1 }] } };
  const window = 'WINDOW w AS (ORDER BY x)';
  const filter = 'QUALIFY ROW_NUMBER() OVER w = 1';
  for (const read of ['duckdb', 'bigquery']) {
    const sql = 'SELECT x FROM t ' + (read === 'duckdb' ? window + ' ' + filter : filter + ' ' + window);
    const parsed = parseOne(sql, read);
    assert.deepEqual(execute(parsed, options), [{ x: 1 }]);
    assert.match(parsed.sql('duckdb'), /WINDOW w AS .* QUALIFY ROW_NUMBER/);
    assert.match(parsed.sql('bigquery'), /QUALIFY ROW_NUMBER.* WINDOW w AS/);
  }
});

test('CONCAT groups predicates and retains a single nullable argument', () => {
  const sql =
    "SELECT CONCAT('x', 2 BETWEEN 1 AND 3) AS a, CONCAT(2 IN (1, 2), 'y') AS b, CONCAT(NOT 0, 'z') AS c, CONCAT(NULL) AS d";
  assert.deepEqual(execute(sql, { read: 'mysql' }), [{ a: 'x1', b: '1y', c: '1z', d: null }]);
});
