import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, parseOne, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const options = { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise' };
const run = (sql, extra = {}) => execute(sql, { read: 'duckdb', ...extra });

test('DuckDB LIKE keeps case, escaping, Unicode wildcards and literal GLOB characters', () => {
  const sql =
    "SELECT 'Paris' LIKE 'p%' AS a, 'Paris' NOT LIKE 'p%' AS b, '山🦆' LIKE '山_' AS c, " +
    "'%_*?[]' LIKE '!%!_*?[]' ESCAPE '!' AS d, NULL LIKE '%' AS e, 'a' LIKE '[abc]' AS f";
  const tree = parseOne(sql, 'duckdb');
  const expected = [{ a: 0, b: 1, c: 1, d: 1, e: null, f: 0 }];
  for (const query of [tree, tree.copy(), Expression.load(tree.dump())]) {
    assert.deepEqual(run(query), expected);
    assert.deepEqual(execute(query.sql(options), { read: 'sqlite' }), expected);
    assert.match(query.sql('duckdb'), /NOT LIKE/);
  }
  assert.deepEqual(execute("SELECT 'Paris' LIKE 'p%' AS x", { read: 'sqlite' }), [{ x: 1 }]);
  assert.deepEqual(run('SELECT ? LIKE ? AS x, ? NOT LIKE ? AS y', { parameters: ['P?[', 'P?[', 'Q', 'q'] }), [
    { x: 1, y: 1 },
  ]);
});

test('DuckDB integer casts round exact positive and negative decimal literals before SQLite evaluates them', () => {
  const sql =
    'SELECT CAST(-1.75 AS INTEGER) AS a, 2.5::INT + 2 AS b, (-2.5)::INT AS c, ' +
    "CAST('2.499999999999999999' AS SMALLINT) AS d, 9007199254740992.5::BIGINT AS e, " +
    'CAST(-9223372036854775807.5 AS BIGINT) AS f, NULL::INTEGER AS g';
  const tree = parseOne(sql, 'duckdb');
  for (const input of [tree, tree.copy(), Expression.load(tree.dump())])
    assert.deepEqual(run(input, { readBigInts: true }), [
      { a: -2n, b: 5n, c: -3n, d: 2n, e: 9007199254740993n, f: -9223372036854775808n, g: null },
    ]);
  assert.deepEqual(
    run('SELECT x::BIGINT AS v FROM t', { schema: { t: { x: 'INT' } }, tables: { t: [{ x: 42 }] } }),
    [{ v: 42 }],
  );
  assert.deepEqual(execute('SELECT CAST(-1.75 AS INTEGER) AS v', { read: 'sqlite' }), [{ v: -1 }]);
});

test('DuckDB casts predicates and typed boolean columns to signed integers', () => {
  const [sql] = transpile(
    "SELECT ('100' LIKE '%')::INT AS a, (NULL LIKE '%')::INT AS b, (2 > 3)::INT AS c",
    options,
  );
  assert.deepEqual(execute(sql, { read: 'sqlite' }), [{ a: 1, b: null, c: 0 }]);
  for (const type of ['BOOLEAN', 'BOOL']) {
    const rows = run('SELECT flag::INT AS v FROM t', {
      schema: { t: { flag: type } },
      tables: { t: [{ flag: true }, { flag: false }, { flag: null }] },
    });
    assert.deepEqual(rows, [{ v: 1 }, { v: 0 }, { v: null }]);
  }
});

test('SPLIT_PART binds correlated values once and supports empty fields and negative indexes', () => {
  const tables = {
    t: [
      { s: 'a::b::::c', d: '::', n: -2 },
      { s: 'a🦆b', d: '', n: 2 },
      { s: 'aa', d: 'a', n: 5 },
      { s: null, d: '', n: 1 },
    ],
  };
  const query = 'SELECT SPLIT_PART(s,d,n) AS v FROM t';
  assert.deepEqual(run(query, { tables }), [{ v: '' }, { v: '🦆' }, { v: '' }, { v: null }]);
  assert.deepEqual(
    run("SELECT SPLIT_PART(?,?,?) AS a, SPLIT_PART('a,b', ',', 0) AS b, SPLIT_PART('x', NULL, 1) AS c", {
      parameters: ['EU/Paris', '/', 2],
    }),
    [{ a: 'Paris', b: '', c: null }],
  );
  assert.deepEqual(run("SELECT SPLIT_PART(SPLIT_PART('a b,c', ',', 1), ' ', 2) AS v"), [{ v: 'b' }]);
});

test('DATE_DIFF counts calendar boundaries without rounding fractional seconds or reversing bindings', () => {
  const a = "TIMESTAMP '1969-12-31 23:59:59.999999'";
  const b = "TIMESTAMP '1970-01-01 00:00:00'";
  for (const unit of ['year', 'quarter', 'month', 'day', 'hour', 'minute', 'second'])
    assert.deepEqual(
      run(
        "SELECT DATEDIFF('" +
          unit +
          "', " +
          a +
          ', ' +
          b +
          ") AS x, DATE_DIFF('" +
          unit +
          "', " +
          b +
          ', ' +
          a +
          ') AS y',
      ),
      [{ x: 1, y: -1 }],
    );
  assert.deepEqual(
    run("SELECT DATE_DIFF('month', ?, ?) AS a, DATE_DIFF('week', ?, ?) AS b, DATEDIFF('day', NULL, ?) AS c", {
      parameters: ['2023-01-31', '2024-02-01', '2024-02-29', '2024-02-20', '2026-01-01'],
    }),
    [{ a: 13, b: -1, c: null }],
  );
  assert.deepEqual(
    run("SELECT DATE_DIFF('day', a, MAX(a) OVER ()) AS n FROM t ORDER BY a", {
      tables: { t: [{ a: '2024-02-28' }, { a: '2024-03-01' }] },
    }),
    [{ n: 2 }, { n: 0 }],
  );
});

test('strict diagnostics flag unsupported variants and leave other dialects and qualified calls alone', () => {
  for (const expression of [
    "x LIKE pattern ESCAPE '!'",
    "x LIKE 'abc!' ESCAPE '!'",
    "x COLLATE NOCASE LIKE 'ABC'",
    'CAST(127.5 AS TINYINT)',
    'CAST(2.5e0 AS INT)',
    'CAST(x AS INT)',
    'CAST(2.5::DOUBLE AS INT)',
    "DATE_DIFF('century',a,b)",
    'DATEDIFF(unit,a,b)',
    'SPLIT_PART(s,d)',
    'SPLIT_PART(s,d,1.5)',
    "SPLIT_PART(MAX(s) OVER (), ',', 1)",
  ]) {
    const sql = 'SELECT ' + expression;
    assert.throws(() => transpile(sql, options), UnsupportedError, sql);
    const messages = [];
    transpile(sql, { ...options, unsupportedLevel: 'warn', onWarning: (message) => messages.push(message) });
    assert.equal(messages.length, 1, sql);
  }
  for (const sql of ["SELECT ext.SPLIT_PART(s, ',', 1)", "SELECT ext.DATE_DIFF('day', a, b)"])
    assert.equal(transpile(sql, options)[0], sql);
});

test('boolean literals, decimal remainders and calendar math retain DuckDB semantics across AST copies', () => {
  const sql =
    "SELECT CAST('true' AS BOOLEAN) AS yes_value, CAST('n' AS BOOL) AS no_value, " +
    "5.5 % 2 AS r, MOD(-14.5,0.3) AS s, DATE '2025-02-04' + 2 AS d, " +
    "DATE '2024-03-01' - DATE '2024-02-28' AS days, DATE '2024-02-29' + INTERVAL 1 DAY AS next_day";
  const tree = parseOne(sql, 'duckdb');
  for (const query of [tree, tree.copy(), Expression.load(tree.dump())]) {
    assert.deepEqual(run(query), [
      {
        yes_value: 1,
        no_value: 0,
        r: 1.5,
        s: -0.1,
        d: '2025-02-06',
        days: 2,
        next_day: '2024-03-01 00:00:00',
      },
    ]);
  }
  assert.deepEqual(execute("SELECT CAST('true' AS INTEGER) AS v, 5.5 % 2 AS r", { read: 'sqlite' }), [
    { v: 0, r: 1 },
  ]);
});

test('date modifiers and scalar functions evaluate parameters in source order and propagate nulls', () => {
  assert.deepEqual(
    run(
      "SELECT ? + CAST(? AS DATE) AS d, DATE '2024-01-01' - ? AS del, GREATEST(?, NULL, ?) AS g, ENDS_WITH(?,?) AS e, STARTS_WITH(?,?) AS p",
      {
        parameters: [1, '2024-02-28', -1, 12, 8, '山🦆', '🦆', 'Hi', 'h'],
      },
    ),
    [{ d: '2024-02-29', del: '2024-01-02', g: 12, e: 1, p: 0 }],
  );
  assert.deepEqual(
    run('SELECT d + i AS shifted, CAST(i AS BOOL) AS b, i % 2 AS n, LEAST(i, NULL, 1) AS v FROM t', {
      schema: { t: { d: 'DATE', i: 'INTEGER' } },
      tables: {
        t: [
          { d: '2023-12-31', i: 2 },
          { d: '2024-01-01', i: null },
        ],
      },
    }),
    [
      { shifted: '2024-01-02', b: 1, n: 0, v: 1 },
      { shifted: null, b: null, n: null, v: 1 },
    ],
  );
});

test('strict DuckDB diagnostics cover ambiguous conversions, unsupported operators and built-ins', () => {
  for (const expression of [
    "'off'::BOOLEAN",
    'value::BOOLEAN',
    'x % y',
    '1 % 0',
    "DATE '2024-01-01' + 1.5",
    "DATE '2024-01-31' + INTERVAL 1 MILLISECOND",
    "REGEXP_MATCHES(s, 'x')",
    "STRPTIME(s, '%Y')",
    'GREATEST(MAX(x),2)',
    'STARTS_WITH(x)',
  ]) {
    const sql = 'SELECT ' + expression;
    assert.throws(() => transpile(sql, options), UnsupportedError, sql);
    const warnings = [];
    transpile(sql, { ...options, unsupportedLevel: 'warn', onWarning: (m) => warnings.push(m) });
    assert.equal(warnings.length, 1, sql);
  }
  assert.equal(transpile('SELECT ext.GREATEST(x, y)', options)[0], 'SELECT ext.GREATEST(x, y)');
});

test('calendar intervals clip month ends, keep parameter order and accept whole weeks', () => {
  assert.deepEqual(
    run(
      'SELECT CAST(? AS DATE) + INTERVAL 1 MONTH AS a, ' +
        "INTERVAL 1 YEAR + DATE '2024-02-29' AS b, DATE '2024-03-31' - INTERVAL '1 month' AS c, " +
        "DATE_ADD(DATE '2023-12-31', INTERVAL 1 QUARTER) AS d, DATE '2024-01-01' + INTERVAL 2 WEEKS AS e, " +
        "CAST(? AS DATE) + INTERVAL 1 MONTH AS f, DATE '2024-01-31' + (DATE '2024-02-29' - DATE '2024-02-28') AS g",
      { parameters: ['2024-01-31', null] },
    ),
    [
      {
        a: '2024-02-29 00:00:00',
        b: '2025-02-28 00:00:00',
        c: '2024-02-29 00:00:00',
        d: '2024-03-31 00:00:00',
        e: '2024-01-15 00:00:00',
        f: null,
        g: '2024-02-01',
      },
    ],
  );
});
test('MOD preserves expression grouping and exact fixed-point intermediate values', () => {
  assert.deepEqual(
    run(
      'SELECT MOD(4+6,1+2) AS a, MOD(2+1,3*2) AS b, -MOD(-5.5,2) AS c, (12.5+2) % 0.3 AS d, MOD(2.5*3, 1.2 - 0.9) AS e',
    ),
    [{ a: 1, b: 3, c: 1.5, d: 0.1, e: 0 }],
  );
});

test('remainders use scaled integer columns within the SQLite range', () => {
  const sql = 'SELECT i % 0.3 AS a, MOD(-5.5,i) AS b FROM t';
  assert.deepEqual(
    run(sql, {
      schema: { t: { i: 'INTEGER' } },
      tables: { t: [{ i: 3 }, { i: -2 }, { i: null }] },
    }),
    [
      { a: 0, b: -2.5 },
      { a: -0.2, b: -1.5 },
      { a: null, b: null },
    ],
  );
  assert.throws(() => transpile(sql, { ...options, schema: { t: { i: 'BIGINT' } } }), UnsupportedError);
  assert.throws(() => transpile('SELECT 3.5 % (0.3 - 0.3)', options), UnsupportedError);
});
