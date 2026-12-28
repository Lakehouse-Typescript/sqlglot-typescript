import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScope, exp, lineage, parseOne, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const read = 'duckdb';

test('UNION BY NAME aligns after evaluation and preserves parameter positions and identifier spelling', () => {
  const sql =
    'SELECT ? AS "Group", ? AS y UNION ALL BY NAME SELECT ? AS Y, ? AS "group", ? AS z ORDER BY "Group"';
  const tree = parseOne(sql, read);
  const before = tree.dump();
  const parameters = [10, 20, 30, 40, 50];
  const expected = [
    { Group: 10, y: 20, z: null },
    { Group: 40, y: 30, z: 50 },
  ];
  assert.deepEqual(execute(tree, { parameters }), expected);
  for (const pretty of [false, true]) {
    const sqlite = exp.Expression.load(before).sql({ dialect: 'sqlite', pretty });
    assert.doesNotMatch(sqlite, /BY NAME/);
    assert.deepEqual(execute(sqlite, { read: 'sqlite', parameters }), expected);
    assert.equal(parseOne(sqlite, 'sqlite').sql({ dialect: 'sqlite', pretty }), sqlite);
  }
  assert.deepEqual(tree.dump(), before);
  assert.match(tree.sql(read), /UNION ALL BY NAME/);
  const distinct = 'SELECT 1 AS a, 2 AS b UNION BY NAME SELECT 2 AS b, 1 AS a';
  assert.deepEqual(execute(distinct, { read }), [{ a: 1, b: 2 }]);
});

test('named unions keep branch-local filters, CTE wildcards and final pagination', () => {
  const tables = {
    l: [
      { a: 2, b: 3 },
      { a: 1, b: 4 },
    ],
    r: [{ b: 7, c: 8 }],
  };
  const sql =
    'WITH v AS (SELECT * FROM l) (SELECT * FROM v ORDER BY a LIMIT 1) UNION ALL BY NAME SELECT * FROM r UNION ALL BY NAME SELECT 9 AS a ORDER BY ALL';
  const expected = [
    { a: 1, b: 4, c: null },
    { a: 9, b: null, c: null },
    { a: null, b: 7, c: 8 },
  ];
  assert.deepEqual(execute(sql, { read, tables }), expected);
  assert.deepEqual(execute(sql + ' LIMIT 1 OFFSET 1', { read, tables }), expected.slice(1, 2));
  const unicode = 'SELECT a AS "é" FROM l UNION ALL BY NAME SELECT c AS "É" FROM r';
  assert.deepEqual([...lineage(null, unicode, { read }).keys()], ['é', 'É']);
  assert.deepEqual(execute(unicode, { read, tables }), [
    { é: 2, É: null },
    { é: 1, É: null },
    { é: null, É: 8 },
  ]);
});

test('wildcards retain reserved names and fields from both sides of a derived union', () => {
  const sql =
    'WITH v AS (SELECT * FROM t UNION ALL BY NAME SELECT 2 AS b) SELECT * FROM v UNION ALL BY NAME SELECT 3 AS "Group"';
  assert.deepEqual(execute(sql, { read, tables: { t: [{ Group: 1 }] } }), [
    { Group: 1, b: null },
    { Group: null, b: 2 },
    { Group: 3, b: null },
  ]);
});

test('VALUES output names stay local to their original branch in nested named unions', () => {
  const tables = { l: [{ a: 1, b: 2 }], r: [{ x: 3 }] };
  const sql =
    'SELECT a FROM l UNION ALL BY NAME (VALUES ((SELECT x FROM r)) UNION ALL BY NAME SELECT b AS col0 FROM l)';
  assert.deepEqual(buildScope(sql, { read }).root.outputNames, ['a', 'col0']);
  assert.deepEqual(lineage(1, sql, { read }).leaves, ['r.x', 'l.b']);
  assert.deepEqual(execute(sql, { read, tables }), [
    { a: 1, col0: null },
    { a: null, col0: 3 },
    { a: null, col0: 2 },
  ]);
  const reordered = 'SELECT x AS col1 FROM r UNION ALL BY NAME VALUES ((SELECT a FROM l), (SELECT b FROM l))';
  assert.deepEqual(
    [...lineage(null, reordered, { read })].map(([k, v]) => [k, v.leaves]),
    [
      ['col1', ['r.x', 'l.b']],
      ['col0', ['l.a']],
    ],
  );
  assert.deepEqual(execute('VALUES (1,2) UNION ALL BY NAME VALUES (3,4,5)', { read }), [
    { col0: 1, col1: 2, col2: null },
    { col0: 3, col1: 4, col2: 5 },
  ]);
});

test('implicit aggregates have separate lineage and SQLite asks for stable output names', () => {
  const aggregate = 'SELECT SUM(a) FROM l UNION ALL BY NAME SELECT SUM(x) FROM r';
  const result = lineage(null, aggregate, { read });
  assert.deepEqual(result.get('sum(a)').leaves, ['l.a']);
  assert.deepEqual(result.get('sum(x)').leaves, ['r.x']);
  for (const sql of [
    aggregate,
    'SELECT * FROM l UNION ALL BY NAME SELECT * FROM r',
    'SELECT 1 AS a, 2 AS A UNION BY NAME SELECT 3 AS b',
  ]) {
    const warnings = [];
    const [out] = transpile(sql, { read, write: 'sqlite', onWarning: (message) => warnings.push(message) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /UNION BY NAME/);
    assert.match(out, /BY NAME/);
    assert.throws(() => execute(sql, { read }), UnsupportedError);
  }
});
