import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parse,
  parseOne,
  exp,
  tokenize,
  transpile,
  select,
  column,
  cast,
  diff,
  format,
  Dialect,
  DialectError,
  ParseError,
  TokenError,
  UnsupportedError,
  ErrorLevel,
  convert,
  func,
  toTable,
  toColumn,
} from '../dist/index.js';

test('tokens retain Unicode positions, comments and escaped delimiters', () => {
  const sql = '/* select */ SELECT \'🍊\',\n  "a""b" FROM t -- table';
  const tokens = tokenize(sql, 'postgres');
  assert.equal(tokens[0].comments[0].trim(), 'select');
  assert.equal(tokens[3].line, 2);
  assert.equal(tokens[3].col, 3);
  assert.equal(tokens[3].value, 'a"b');
  assert.equal(sql.slice(tokens[3].start, tokens[3].end), '"a""b"');
  assert.equal(tokens.at(-1).comments[0].trim(), 'table');
  assert.equal(tokenize("SELECT '🍊', foo")[3].col, 13);
  assert.equal(parseOne(sql).sql({ comments: false }), 'SELECT \'🍊\', "a""b" FROM t');
});

test('statement boundaries ignore literal contents and comments', () => {
  assert.equal(parse('').length, 0);
  assert.equal(parse(';; ;').length, 0);
  const sql = "SELECT $tag$a;b$tag$; /* ; */ SELECT ';' AS semi;";
  assert.deepEqual(transpile(sql, { read: 'postgres' }), ["SELECT 'a;b'", "/* ; */ SELECT ';' AS semi"]);
  assert.ok(parseOne(sql, 'postgres') instanceof exp.Block);
  assert.equal(parse("SELECT ';'; -- rest\nSELECT 'it''s'").length, 2);
  assert.equal(format('select a,b from t where x=1'), 'SELECT\n  a,\n  b\nFROM t\nWHERE\n  x = 1');
  assert.equal(format("select 'a\nb'"), "SELECT\n  'a\nb'");
});

test('structured diagnostics and resource limits', () => {
  for (const query of [
    '',
    'SELECT FROM t',
    'SELECT x FROM',
    'SELECT (1',
    'SELECT x FROM t WHERE x =',
    'SELECT 1 +',
    'SELECT x FROM a JOIN b ON',
    'SELECT a FROM b GROUP BY',
    'SELECT x WHERE x IN (1, 2',
    'WITH x AS (SELECT 1)',
    'SELECT CASE WHEN x THEN 1',
    'SELECT 1 garbage extra',
    'SELECT 1; SELECT x FROM (SELECT 2',
  ]) {
    assert.throws(() => parseOne(query), ParseError, query);
  }
  assert.throws(
    () => parseOne('SELECT a\nFROM (SELECT 1'),
    (err) => {
      assert.ok(err instanceof ParseError);
      assert.equal(err.errors[0].line, 2);
      assert.equal(err.errors[0].highlight, '1');
      return true;
    },
  );
  for (const sql of ["SELECT 'incomplete", 'SELECT /* open', 'SELECT "x', 'SELECT $tag$a'])
    assert.throws(() => tokenize(sql), TokenError);
  assert.throws(() => parseOne('SELECT (((((1)))))', { maxDepth: 4 }), /nesting limit/);
  assert.throws(() => tokenize('SELECT a FROM t', { maxTokens: 3 }), /Token limit/);
  assert.throws(() => Dialect.get('unknown'), DialectError);
  assert.equal(Dialect.get('PostgreSQL'), Dialect.get('postgres'));
});

test('typed tree traversal, metadata, parent pointers and persistent edits', () => {
  const q = parseOne('SELECT a, b + 1 AS c FROM db.t WHERE b > 1');
  assert.ok(q instanceof exp.Select);
  assert.deepEqual(q.namedSelects, ['a', 'c']);
  assert.equal(q.find(exp.Table).db, 'db');
  assert.equal(q.find(exp.Add).left.name, 'b');
  assert.equal(q.find(exp.Add).right.name, '1');
  assert.equal(q.find(exp.Add).findAncestor(exp.Select), q);
  assert.equal(q.find(exp.Column).meta.start, 7);
  const result = q.transform((node) =>
    node instanceof exp.Column && node.name === 'b' ? column('amount', 't') : node,
  );
  assert.equal(result.sql(), 'SELECT a, t.amount + 1 AS c FROM db.t WHERE t.amount > 1');
  assert.equal(q.sql(), 'SELECT a, b + 1 AS c FROM db.t WHERE b > 1');
  const first = result.expressions[0];
  first.replace(parseOne('9 AS id'));
  assert.equal(first.parent, undefined);
  assert.equal(result.expressions[0].parent, result);
  result.expressions[0].pop();
  assert.equal(result.expressions[0].index, 0);
  assert.throws(() => result.set('self', result), /Cyclic/);
  assert.equal(q.copy().sql(), q.sql());
});

test('rejected edits preserve child ownership and subsequent appends copy shared nodes', () => {
  const q = parseOne('SELECT a, b');
  const [a, b] = q.expressions;
  const next = column('c');
  assert.throws(() => q.set('expressions', [next, q]), /Cyclic/);
  assert.equal(next.parent, undefined);
  assert.equal(a.parent, q);
  assert.equal(b.index, 1);
  assert.throws(() => a.set('this', q), /Cyclic/);
  assert.equal(a.this.parent, a);
  assert.throws(() => q.append('expressions', q), /Cyclic/);
  q.append('expressions', next).append('expressions', a);
  assert.equal(q.sql(), 'SELECT a, b, c, a');
  assert.equal(q.expressions[0], a);
  assert.equal(q.expressions[2], next);
  assert.notEqual(q.expressions[3], a);
  q.expressions.forEach((node, index) => {
    assert.equal(node.index, index);
    assert.equal(node.parent, q);
    assert.equal(node.argKey, 'expressions');
  });
});

test('walk visits wide child lists in order in both traversal modes', () => {
  const q = new exp.Select();
  for (let i = 0; i < 2048; i++) q.append('expressions', new exp.Star());
  for (const bfs of [true, false]) {
    let index = -1;
    for (const node of q.walk(bfs)) {
      assert.equal(node, index < 0 ? q : q.expressions[index]);
      index++;
    }
    assert.equal(index, q.expressions.length);
  }
});

test('builders keep earlier versions and group boolean expressions', () => {
  const base = select('region', func('sum', 'amount').as('total')).from('sales AS s');
  const q = base
    .where('a OR b')
    .where('paid = TRUE')
    .groupBy('region')
    .having('SUM(amount)>0')
    .orderBy('total DESC')
    .limit(3);
  assert.equal(
    q.sql(),
    'SELECT region, SUM(amount) AS total FROM sales AS s WHERE (a OR b) AND paid = TRUE GROUP BY region HAVING SUM(amount) > 0 ORDER BY total DESC LIMIT 3',
  );
  assert.equal(base.sql(), 'SELECT region, SUM(amount) AS total FROM sales AS s');
  assert.equal(
    select('*').from('a').join('b', 'a.id = b.id', 'LEFT').sql(),
    'SELECT * FROM a LEFT JOIN b ON a.id = b.id',
  );
  assert.equal(
    select('x').from('s').with('s', select('1 AS x')).sql(),
    'WITH s AS (SELECT 1 AS x) SELECT x FROM s',
  );
  assert.equal(convert("O'Reilly").sql(), "'O''Reilly'");
  assert.equal(convert(9007199254740993n).sql(), '9007199254740993');
  assert.equal(cast('a', 'decimal(9,2)').sql(), 'CAST(a AS DECIMAL(9, 2))');
  assert.equal(toTable('lake.sales.orders').catalog, 'lake');
  assert.equal(toColumn('sales.orders.id').table, 'orders');
  assert.throws(() => exp.Literal.number('1 + 2'), TypeError);
});

test('dialect translations cover SQLGlot examples, null ordering, limits and identifiers', () => {
  const pairs = [
    ['duckdb', 'hive', "SELECT STRFTIME(x, '%y-%-m-%S')", "SELECT DATE_FORMAT(x, 'yy-M-ss')"],
    ['duckdb', 'hive', 'SELECT EPOCH_MS(1618088028295)', 'SELECT FROM_UNIXTIME(1618088028295 / POW(10, 3))'],
    [
      'mysql',
      'postgres',
      'SELECT `a`, IFNULL(b, 0) FROM `x` LIMIT 2, 10',
      'SELECT "a", COALESCE(b, 0) FROM "x" LIMIT 10 OFFSET 2',
    ],
    [
      'postgres',
      'mysql',
      "SELECT a::text, x ILIKE 'a%' FROM t",
      "SELECT CAST(a AS CHAR), LOWER(x) LIKE LOWER('a%') FROM t",
    ],
    [
      'postgres',
      'spark',
      'SELECT "id"::real FROM "t" ORDER BY "id"',
      'SELECT CAST(`id` AS FLOAT) FROM `t` ORDER BY `id` NULLS LAST',
    ],
    [
      'bigquery',
      'duckdb',
      'SELECT SAFE_CAST(x AS INT64), a[OFFSET(0)] FROM `p.d.t`',
      'SELECT TRY_CAST(x AS BIGINT), a[1] FROM "p"."d"."t"',
    ],
    ['tsql', 'postgres', 'SELECT TOP (3) [id] FROM [people]', 'SELECT "id" FROM "people" LIMIT 3'],
    [
      'trino',
      'spark',
      'SELECT id FROM t FOR VERSION AS OF 123 LIMIT 3',
      'SELECT id FROM t VERSION AS OF 123 LIMIT 3',
    ],
    [
      'spark',
      'trino',
      "SELECT x FROM t TIMESTAMP AS OF '2025-02-01'",
      "SELECT x FROM t FOR TIMESTAMP AS OF '2025-02-01'",
    ],
    [
      'spark',
      'bigquery',
      'SELECT CAST(a AS STRING), CAST(x AS BIGINT) FROM t',
      'SELECT SAFE_CAST(a AS STRING), SAFE_CAST(x AS INT64) FROM t',
    ],
    ['postgres', 'tsql', 'SELECT id FROM x LIMIT 5', 'SELECT TOP 5 id FROM x'],
  ];
  for (const [read, write, input, expected] of pairs) {
    assert.deepEqual(transpile(input, { read, write }), [expected]);
    assert.doesNotThrow(() => parseOne(expected, write));
  }
  assert.equal(parseOne('select a from t').sql({ identify: true, dialect: 'mysql' }), 'SELECT `a` FROM `t`');
});

test('explicit warnings and strict unsupported behavior', () => {
  const q = 'SELECT APPROX_DISTINCT(a,0.1) FROM foo';
  const warnings = [];
  assert.deepEqual(transpile(q, { read: 'presto', write: 'hive', onWarning: (m) => warnings.push(m) }), [
    'SELECT APPROX_COUNT_DISTINCT(a) FROM foo',
  ]);
  assert.equal(warnings.length, 1);
  assert.throws(() => transpile(q, { write: 'hive', unsupportedLevel: ErrorLevel.RAISE }), UnsupportedError);
  assert.throws(
    () => transpile('SELECT TRY_CAST(x AS INT)', { write: 'mysql', unsupportedLevel: 'raise' }),
    UnsupportedError,
  );
});

test('DML and DDL preserve editable columns, table paths and query sources', () => {
  const ddl = parseOne('create table lake.items (id bigint, name varchar(50))');
  assert.equal(ddl.findAll(exp.ColumnDef).length, 2);
  assert.equal(ddl.sql(), 'CREATE TABLE lake.items (id BIGINT, name VARCHAR(50))');
  for (const sql of [
    'INSERT INTO t (id) SELECT id FROM u RETURNING id',
    'UPDATE t AS a SET x = b.x FROM src AS b WHERE a.id = b.id',
    'DELETE FROM t WHERE id = 1',
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET x = s.x WHEN NOT MATCHED THEN INSERT (id, x) VALUES (s.id, s.x)',
  ])
    assert.equal(parseOne(sql).sql(), sql);
});

test('diff identifies edits and moves, independent of whitespace', () => {
  assert.deepEqual(diff('select a,b from t', 'SELECT a, b FROM t'), []);
  assert.deepEqual(
    diff('select a,b from t', 'select b,a from t').map((e) => e.action),
    ['move', 'move'],
  );
  assert.deepEqual(
    diff('select a from t', 'select c from t where a=1').map((e) => e.action),
    ['update', 'insert'],
  );
});

test('diff reserves repeated projections before pairing replacements in source order', () => {
  const before = parseOne('SELECT a, b, b, c, d');
  const edits = diff(before, 'SELECT b, e, b, a', { includeUnchanged: true });
  assert.equal(edits[0].source.index, 1);
  assert.equal(edits[2].source.index, 2);
  assert.deepEqual(
    edits.map(({ action, path, source, target }) => [action, path, source?.sql(), target?.sql()]),
    [
      ['move', '$.expressions[0]', 'b', 'b'],
      ['update', '$.expressions[1].this', 'c', 'e'],
      ['keep', '$.expressions[2]', 'b', 'b'],
      ['move', '$.expressions[3]', 'a', 'a'],
      ['remove', '$.expressions[4]', 'd', undefined],
    ],
  );
  assert.deepEqual(
    diff('SELECT a, a, b', 'SELECT c, b, d, a, a').map((edit) => edit.action),
    ['insert', 'move', 'insert', 'move', 'move'],
  );
});

test('date formats, filtered aggregates, negation and explicit SQL NULL order', () => {
  const check = (sql, read, write, expected) => assert.equal(transpile(sql, { read, write })[0], expected);
  check(
    "SELECT DATE_FORMAT(ts, 'yyyy-MM-dd') FROM t",
    'spark',
    'postgres',
    "SELECT TO_CHAR(CAST(ts AS TIMESTAMP), 'YYYY-MM-DD') FROM t",
  );
  check(
    "SELECT TO_CHAR(ts, 'YYYY-MM-DD') FROM t",
    'postgres',
    'duckdb',
    "SELECT STRFTIME(ts, '%Y-%m-%d') FROM t",
  );
  check("SELECT x NOT ILIKE 'A%' FROM t", 'postgres', 'mysql', "SELECT LOWER(x) NOT LIKE LOWER('A%') FROM t");
  check('SELECT COUNT(*) FILTER (WHERE paid) FROM t', 'postgres', 'bigquery', 'SELECT COUNTIF(paid) FROM t');
  check(
    'SELECT x FROM t ORDER BY x DESC',
    'postgres',
    'duckdb',
    'SELECT x FROM t ORDER BY x DESC NULLS FIRST',
  );
  check(
    'SELECT a, b FROM t QUALIFY ROW_NUMBER() OVER (ORDER BY a) = 1',
    'snowflake',
    'postgres',
    'SELECT a, b FROM (SELECT a, b, ROW_NUMBER() OVER (ORDER BY a) AS _w FROM t) AS _t WHERE _w = 1',
  );
});

test('representative queries from the lakehouse packages stay stable across parse and render', () => {
  for (const [dialect, sql] of [
    [
      'trino',
      'SELECT match_id FROM items MATCH_RECOGNIZE (ORDER BY value MEASURES MATCH_NUMBER() AS match_id ONE ROW PER MATCH PATTERN (A+ B) DEFINE A AS value < 3, B AS value = 3)',
    ],
    ['spark', 'SELECT a FROM t GROUP BY ROLLUP(a) GROUPING SETS ((a))'],
    [
      'clickhouse',
      'SELECT any(x), quantiles(0.5,0.9)(x) FROM t SAMPLE 0.3 OFFSET 0.1 SETTINGS max_threads=2 FORMAT JSONEachRow',
    ],
    ['clickhouse', 'SELECT * FROM a LEFT JOIN b USING k SETTINGS join_use_nulls=1'],
    ['duckdb', "SELECT {{ var('a') }} AS a FROM {{ ref('orders') }}"],
    ['duckdb', "SELECT {'key': 1, 'other': [1, 2]} AS obj"],
    ['generic', "SELECT size(MAP {'x': 2})"],
  ]) {
    const result = parseOne(sql, dialect).sql(dialect);
    assert.equal(parseOne(result, dialect).sql(dialect), result);
  }
});

test('parseOne accepts an expected expression type and rejects unconsumed input', () => {
  assert.equal(parseOne('sales.orders o', { into: exp.Table }).sql(), 'sales.orders AS o');
  assert.equal(parseOne('ARRAY<DECIMAL(10, 2)>', { into: exp.DataType }).sql('postgres'), 'DECIMAL(10, 2)[]');
  assert.equal(parseOne('"a.b"', { into: exp.Identifier }).name, 'a.b');
  assert.equal(
    parseOne('SELECT a FROM x', { into: exp.Select }).where('a = 3').sql(),
    'SELECT a FROM x WHERE a = 3',
  );
  assert.throws(() => parseOne('a + 1', { into: exp.Column }), ParseError);
  assert.throws(() => parseOne('a FROM b', { into: exp.Table }), ParseError);
  assert.throws(() => parseOne('SELECT 1; SELECT 2', { into: exp.Select }), ParseError);
});

test('escaped strings, Unicode escape syntax and dialect-specific delimiters', () => {
  assert.equal(tokenize(String.raw`SELECT E'\x41\101\u03bb\U0001F642'`, 'postgres')[1].value, 'AAλ🙂');
  assert.equal(tokenize(String.raw`SELECT U&'\03bb\+01F642'`, 'postgres')[1].value, 'λ🙂');
  assert.equal(tokenize(String.raw`SELECT 'a\nb\t'`, 'mysql')[1].value, 'a\nb\t');
  assert.equal(tokenize('select [a]]b]', 'tsql')[1].value, 'a]b');
  assert.equal(tokenize('select 1_000_002', 'duckdb')[1].value, '1000002');
  assert.throws(() => tokenize(String.raw`SELECT E'\uD800'`, 'postgres'), TokenError);
  assert.throws(() => tokenize(String.raw`SELECT U&'\+110000'`, 'postgres'), TokenError);
  assert.throws(() => tokenize('SELECT {{ ref("t")'), TokenError);
});

test('Trino timestamps retain the fractional precision and time zone', () => {
  for (const [literal, type] of [
    ['2024-03-31 00:30:00.123456789 UTC', 'TIMESTAMP(9) WITH TIME ZONE'],
    ['2026-10-25 02:30:00 Europe/Berlin', 'TIMESTAMP(0) WITH TIME ZONE'],
    ['2024-03-31 00:30:00.123', 'TIMESTAMP(3)'],
  ]) {
    const sql = "SELECT TIMESTAMP '" + literal + "'";
    const expected = "SELECT CAST('" + literal + "' AS " + type + ')';
    assert.deepEqual(transpile(sql, { read: 'trino' }), [expected]);
    assert.deepEqual(transpile(expected, { read: 'trino' }), [expected]);
  }
  assert.equal(parseOne('SELECT interval + 1 FROM t').sql(), 'SELECT interval + 1 FROM t');
});
