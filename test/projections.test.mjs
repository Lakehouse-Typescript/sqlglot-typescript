import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateTypes, buildScope, exp, lineage, parseOne, qualify, transpile } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const schema = { l: { a: 'INT[]', b: 'JSON' }, r: { x: 'INT[]', y: 'JSON' } };

test('wildcards have physical positions across CTE column lists, sets and explicit projections', () => {
  const sql = 'SELECT 1 AS n, l.* FROM l UNION ALL SELECT 2, r.* FROM r';
  assert.deepEqual(buildScope(sql, { schema }).root.outputNames, ['n', 'a', 'b']);
  assert.deepEqual(lineage(1, sql, { schema }).leaves, ['l.a', 'r.x']);
  assert.deepEqual(lineage('b', sql, { schema }).leaves, ['l.b', 'r.y']);
  assert.deepEqual(lineage(0, sql, { schema }).leaves, []);
  const renamed = 'WITH c(first, second) AS (SELECT * FROM l) SELECT c.* FROM c';
  const outputs = lineage(null, renamed, { schema });
  assert.deepEqual([...outputs.keys()], ['first', 'second']);
  assert.deepEqual(outputs.get('second').leaves, ['l.b']);
  assert.deepEqual(lineage(1, 'SELECT l.*, r.* FROM l CROSS JOIN r', { schema }).leaves, ['l.b']);
  assert.throws(() => lineage('x', sql, { schema }), /Unknown projection/);
});

test('wildcard replacements and renames agree across scope, lineage and qualification', () => {
  const sql = 'SELECT * EXCLUDE (b) RENAME (a AS "Group") FROM l';
  const tree = parseOne(sql, 'duckdb');
  const before = tree.dump();
  assert.deepEqual(qualify(tree, { schema }).namedSelects, ['Group']);
  assert.equal(qualify(tree, { schema }).sql(), 'SELECT l.a AS "Group" FROM l');
  assert.deepEqual([...lineage(null, tree, { schema }).keys()], ['Group']);
  assert.deepEqual(lineage('Group', tree, { schema }).leaves, ['l.a']);
  assert.throws(() => lineage('a', tree, { schema }), /Unknown projection/);
  assert.deepEqual(tree.dump(), before);
  const replaced = 'WITH c AS (SELECT * REPLACE (b AS a) FROM l) SELECT a FROM c';
  assert.deepEqual(lineage(0, replaced, { schema }).leaves, ['l.b']);
  assert.deepEqual(lineage('a', 'SELECT * FROM l').leaves, ['l.a']);
  assert.deepEqual(lineage('a', 'SELECT * FROM l', { schema }).leaves, ['l.a']);
});

test('annotation follows wildcard types without rewriting the original projections', () => {
  const sql = 'WITH c(xs, j) AS (SELECT * FROM l) SELECT xs[1], j[1] FROM (SELECT * FROM c) AS t';
  const options = { schema, read: 'duckdb', write: 'bigquery' };
  const result = annotateTypes(sql, options);
  assert.equal(result.findAll(exp.Star).length, 2);
  assert.equal(result.find(exp.Bracket).type, 'INT');
  assert.equal(transpile(sql, options)[0], sql.replace('xs[1]', 'xs[0]'));
  const replaced = 'WITH c AS (SELECT * REPLACE (b AS a) FROM l) SELECT a[1] FROM c';
  assert.equal(transpile(replaced, options)[0], replaced);
});

test('BY NAME matches reordered columns and includes fields supplied by a single branch', () => {
  const sql = 'SELECT a, b FROM l UNION ALL BY NAME SELECT y AS b, x AS a, y AS c FROM r';
  const result = lineage(null, sql, { schema, read: 'duckdb' });
  assert.deepEqual([...result.keys()], ['a', 'b', 'c']);
  assert.deepEqual(result.get('a').leaves, ['l.a', 'r.x']);
  assert.deepEqual(result.get('b').leaves, ['l.b', 'r.y']);
  assert.deepEqual(lineage(2, sql, { schema }).leaves, ['r.y']);
  assert.throws(() => lineage('missing', sql, { schema }), /Unknown projection/);
});

test('merged join columns keep order, aliases and physical dependencies', () => {
  const tables = { u: [{ label: 'left', id: 1 }], v: [{ id: 1, value: 7 }] };
  const schema = { u: ['label', 'id'], v: ['id', 'value'] };
  for (const read of ['sqlite', 'duckdb']) {
    for (const join of ['JOIN v USING (id)', 'NATURAL JOIN v']) {
      const sql = 'SELECT * FROM u AS "Group" ' + join;
      const tree = parseOne(sql, read);
      const result = qualify(tree, { schema });
      assert.deepEqual(result.namedSelects, ['label', 'id', 'value']);
      assert.deepEqual(execute(result, { tables }), execute(sql, { tables, read }));
      assert.deepEqual(lineage('id', tree, { schema }).leaves, ['u.id', 'v.id']);
      assert.deepEqual([...lineage(null, tree, { schema }).keys()], result.namedSelects);
    }
  }
  assert.equal(
    qualify('SELECT * FROM u JOIN v USING (id)', { schema, read: 'postgres' }).sql(),
    'SELECT id, u.label, v.value FROM u JOIN v USING (id)',
  );
  assert.equal(
    qualify('SELECT v.* FROM u JOIN v USING (id)', { schema }).sql(),
    'SELECT v.id, v.value FROM u JOIN v USING (id)',
  );
});

test('wildcard requests remain useful with complete or partial schema information', () => {
  assert.deepEqual(lineage('*', 'SELECT * FROM l', { schema }).leaves, ['l.a', 'l.b']);
  assert.deepEqual(lineage('*', 'SELECT * EXCLUDE (a) FROM l', { schema }).leaves, ['l.b']);
  const sql = 'SELECT * FROM l UNION ALL SELECT * FROM mystery';
  assert.deepEqual(lineage('b', sql, { schema }).leaves, ['l.b', 'mystery.*']);
  assert.deepEqual(lineage(0, sql, { schema }).leaves, ['l.a', 'mystery.*']);
  assert.deepEqual(lineage('*', sql, { schema }).leaves, ['l.a', 'mystery.*', 'l.b']);
  assert.throws(() => lineage(3, sql, { schema }), /Unknown projection/);
  const invalid = 'SELECT * FROM l JOIN r USING (missing)';
  assert.throws(() => qualify(invalid, { schema }), /Unknown column missing in USING/);
  assert.doesNotThrow(() => qualify(invalid, { schema, validate: false }));
});

test('qualification preserves quoted and implicit output names through derived tables', () => {
  const options = { schema: { t: ['a', 'b'] }, tables: { t: [{ a: 1, b: 2 }] } };
  for (const sql of [
    'WITH c AS (SELECT a AS "Group" FROM t) SELECT * FROM c',
    'WITH c("Group") AS (SELECT a FROM t) SELECT * FROM c',
    'SELECT * FROM (SELECT COUNT(*) FROM t) s',
    'WITH c AS (SELECT a AS dup, b AS dup FROM t) SELECT * FROM c',
    'SELECT * FROM (SELECT 1, t.a + t.b FROM t) s',
  ]) {
    const qualified = qualify(sql, options);
    assert.deepEqual(execute(qualified, options), execute(sql, options), qualified.sql());
  }
  const renamed = 'WITH c AS (SELECT * RENAME (a AS "Group") FROM t) SELECT * FROM c';
  assert.equal(
    qualify(renamed, options).sql(),
    'WITH c AS (SELECT t.a AS "Group", t.b FROM t) SELECT c."Group", c.b FROM c',
  );
  const duplicates = 'WITH c AS (SELECT a AS dup, b AS dup FROM t) SELECT * FROM c';
  assert.deepEqual(lineage(1, duplicates, options).leaves, ['t.b']);
  assert.throws(() => lineage('dup', duplicates, options), /Ambiguous projection/);
});

test('a later join can introduce a separate column with the same name as a merged key', () => {
  const schema = { t: ['a', 'b'], u: ['a', 'c'], v: ['a', 'd'] };
  const options = { schema, read: 'sqlite' };
  const sql = 'SELECT * FROM t NATURAL JOIN u CROSS JOIN v';
  assert.deepEqual(buildScope(sql, options).root.outputNames, ['a', 'b', 'c', 'a', 'd']);
  assert.deepEqual(lineage(0, sql, options).leaves, ['t.a', 'u.a']);
  assert.deepEqual(lineage(3, sql, options).leaves, ['v.a']);
  assert.throws(() => qualify('SELECT a FROM t NATURAL JOIN u CROSS JOIN v', options), /Ambiguous/);
  const tables = { t: [{ a: 1, b: 2 }], u: [{ a: 1, c: 3 }], v: [{ a: 4, d: 5 }] };
  for (const query of [sql, qualify(sql, options).sql()]) {
    assert.throws(() => execute(query, { tables }), /Duplicate result column/);
    assert.deepEqual(execute(`WITH q(first_a, b, c, last_a, d) AS (${query}) SELECT * FROM q`, { tables }), [
      { first_a: 1, b: 2, c: 3, last_a: 4, d: 5 },
    ]);
  }
});

test('wildcard type inference reconciles set branches by position or name', () => {
  const options = { schema, read: 'duckdb', write: 'bigquery' };
  for (const [branch, index] of [
    ['UNION ALL SELECT * FROM r', 0],
    ['UNION ALL SELECT y, x FROM r', 1],
    ['UNION ALL BY NAME SELECT y AS b, x AS a FROM r', 0],
    ['UNION ALL BY NAME SELECT y AS b FROM r', 0],
  ]) {
    const sql = 'WITH v AS (SELECT * FROM l ' + branch + ') SELECT a[1], b[1] FROM v';
    assert.equal(transpile(sql, options)[0], sql.replace('a[1]', 'a[' + index + ']'));
  }
});

test('partial relation aliases retain the physical column names, types and trailing fields', () => {
  const sql = 'SELECT * FROM l AS t(xs)';
  const options = { schema, read: 'duckdb', write: 'bigquery' };
  const traced = lineage(null, sql, options);
  assert.deepEqual([...traced.keys()], ['xs', 'b']);
  assert.deepEqual(traced.get('xs').leaves, ['l.a']);
  assert.deepEqual(traced.get('b').leaves, ['l.b']);
  assert.equal(qualify(sql, options).sql(), 'SELECT t.xs, t.b FROM l AS t(xs)');
  assert.equal(transpile('SELECT xs[1] FROM l AS t(xs)', options)[0], 'SELECT xs[0] FROM l AS t(xs)');
  const nested = 'WITH x(first) AS (SELECT * FROM l) SELECT * FROM x AS t(xs)';
  assert.deepEqual(lineage('xs', nested, options).leaves, ['l.a']);
  assert.deepEqual(lineage('b', nested, options).leaves, ['l.b']);
});
