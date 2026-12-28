import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScope, exp, lineage, parseOne, qualify, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

test('inline values keep aliases, parameters and quoted names across translation', () => {
  for (const source of ['(VALUES (?, 2), (?, 1))', 'VALUES (?, 2), (?, 1)']) {
    const sql = 'SELECT v."Group", v.id FROM ' + source + ' AS v("Group", id) ORDER BY v.id';
    const query = parseOne(sql, 'duckdb');
    const before = query.dump();
    const expected = [
      { Group: 'b', id: 1 },
      { Group: 'a', id: 2 },
    ];
    const parameters = ['a', 'b'];
    for (const value of [query, exp.Expression.load(query.dump()), qualify(query)])
      assert.deepEqual(execute(value, { parameters }), expected);
    assert.deepEqual(
      execute(query.sql({ dialect: 'sqlite', pretty: true }), { read: 'sqlite', parameters }),
      expected,
    );
    assert.deepEqual(query.dump(), before);
    assert.deepEqual(lineage('id', query).leaves, []);
  }
  assert.throws(() => execute('SELECT * FROM (VALUES (1)) AS v(a,b)'), UnsupportedError);
});

test('VALUES columns trace all rows by position through CTE and set branches', () => {
  const sql =
    'WITH v(k, amount) AS (VALUES (1, (SELECT MAX(x) FROM a)), (2, (SELECT MIN(y) FROM b))) SELECT * FROM v';
  const traced = lineage(null, sql);
  assert.deepEqual([...traced.keys()], ['k', 'amount']);
  assert.deepEqual(traced.get('k').leaves, []);
  assert.deepEqual(traced.get('amount').leaves, ['a.x', 'b.y']);
  assert.deepEqual(execute(sql, { tables: { a: [{ x: 4 }], b: [{ y: 9 }] } }), [
    { k: 1, amount: 4 },
    { k: 2, amount: 9 },
  ]);
  assert.deepEqual(lineage('x', 'SELECT x FROM t UNION ALL VALUES (1), (2)').leaves, ['t.x']);
  assert.deepEqual(buildScope('VALUES (1, 2)', { read: 'sqlite' }).root.outputNames, ['column1', 'column2']);
  assert.deepEqual(buildScope('VALUES (1, 2)', { read: 'duckdb' }).root.outputNames, ['col0', 'col1']);
});

test('VALUES renders according to its role and stays stable after reparsing', () => {
  for (const [source, generic, spark] of [
    [
      'SELECT * FROM (VALUES (1), (2)) AS t(x)',
      'SELECT * FROM (VALUES (1), (2)) AS t(x)',
      'SELECT * FROM VALUES (1), (2) AS t(x)',
    ],
    [
      'SELECT 0 AS x UNION ALL VALUES (1), (2)',
      'SELECT 0 AS x UNION ALL SELECT * FROM (VALUES (1), (2)) AS _values',
      'SELECT 0 AS x UNION ALL SELECT * FROM VALUES (1), (2) AS _values',
    ],
    [
      'WITH v(x) AS (VALUES (1)) SELECT x FROM v',
      'WITH v(x) AS (SELECT * FROM (VALUES (1)) AS _values) SELECT x FROM v',
      'WITH v(x) AS (SELECT * FROM VALUES (1) AS _values) SELECT x FROM v',
    ],
    ['INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (1)'],
  ]) {
    for (const read of ['generic', 'spark', 'databricks']) {
      const expected = read === 'generic' ? generic : spark;
      assert.equal(transpile(source, { read })[0], expected);
      assert.equal(parseOne(expected, read).sql(read), expected);
    }
  }
});

test('ClickHouse retains right-branch WITH syntax in compound queries', () => {
  for (const sql of [
    'SELECT 1 AS x UNION ALL WITH 2 AS a SELECT a AS x',
    'SELECT 1 AS x UNION ALL WITH c AS (SELECT 2 AS x) SELECT x FROM c',
  ])
    assert.equal(parseOne(sql, 'clickhouse').sql('clickhouse'), sql);
});

test('DuckDB and Spark retain default inline column names and partial aliases on SQLite', () => {
  for (const [read, first, second] of [
    ['duckdb', 'col0', 'col1'],
    ['spark', 'col1', 'col2'],
  ]) {
    const options = { read };
    const from = ' FROM (VALUES (1, 2)) AS v';
    assert.deepEqual(execute('SELECT ' + first + ', ' + second + from, options), [
      { [first]: 1, [second]: 2 },
    ]);
    const sql = 'SELECT *' + from + '(id)';
    const expected = [{ id: 1, [second]: 2 }];
    assert.deepEqual(execute(sql, options), expected);
    assert.deepEqual(execute(qualify(sql, options)), expected);
    assert.deepEqual([...lineage(null, sql, options).keys()], ['id', second]);
  }
});

test('qualifying a bare VALUES source gives its generated column references a table alias', () => {
  const tree = qualify('SELECT * FROM VALUES (1, 2)', { read: 'spark' });
  assert.deepEqual(execute(tree), [{ col1: 1, col2: 2 }]);
});

test('inline VALUES keep pivot expressions, aliases, sampling and lateral scope', () => {
  for (const rows of ['VALUES (1, 2)', '(VALUES (1, 2))']) {
    for (const suffix of [
      'PIVOT(SUM(v) AS total, COUNT(*) AS n FOR kind IN (1 AS one, 2 AS two))',
      'UNPIVOT(val FOR name IN (kind, v)) AS p',
      'TABLESAMPLE (10 PERCENT)',
      'MATCH_RECOGNIZE (PATTERN (A) DEFINE A AS kind > 0)',
    ]) {
      const tree = parseOne('SELECT * FROM ' + rows + ' AS t(kind, v) ' + suffix, 'spark');
      const sql = 'SELECT * FROM VALUES (1, 2) AS t(kind, v) ' + suffix;
      assert.equal(tree.sql('spark'), sql);
      assert.equal(parseOne(sql, 'spark').sql('spark'), sql);
      if (tree.find(exp.Pivot)) {
        assert.equal(qualify(tree).sql('spark'), sql);
        assert.throws(() => execute(tree), UnsupportedError);
      }
    }
    const lateral = parseOne('SELECT * FROM LATERAL ' + rows + ' AS x(a,b)', 'spark');
    assert.equal(lateral.sql('spark'), 'SELECT * FROM LATERAL VALUES (1, 2) AS x(a, b)');
  }
});
