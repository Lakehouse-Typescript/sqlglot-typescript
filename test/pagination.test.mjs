import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, optimize, parseOne, select, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const tables = { t: [{ id: 4 }, { id: 2 }, { id: 1 }, { id: 3 }] };
const base = 'SELECT id FROM t ORDER BY id';

test('SQLite supports unbounded offsets and standard row counts', () => {
  for (const [read, suffix, ids] of [
    ['duckdb', 'OFFSET 2', [3, 4]],
    ['postgres', 'LIMIT all OFFSET 2 ROWS', [3, 4]],
    ['postgres', 'LIMIT ALL', [1, 2, 3, 4]],
    ['postgres', 'FETCH FIRST ROW ONLY', [1]],
    ['duckdb', 'FETCH NEXT 0 ROWS ONLY', []],
    ['tsql', 'OFFSET 1 ROW FETCH NEXT 2 ROWS ONLY', [2, 3]],
    ['oracle', 'OFFSET 1 ROWS FETCH FIRST ROW ONLY', [2]],
  ]) {
    const sql = base + ' ' + suffix;
    const tree = parseOne(sql, read);
    const original = tree.sql(read);
    assert.deepEqual(
      execute(tree, { tables }),
      ids.map((id) => ({ id })),
      suffix,
    );
    assert.equal(tree.sql(read), original);
  }
  assert.equal(select('id').from('t').offset(0).sql('sqlite'), 'SELECT id FROM t LIMIT -1 OFFSET 0');
  assert.equal(select('id').from('t').limit('ALL').sql('sqlite'), 'SELECT id FROM t');
  assert.equal(parseOne('SELECT 1 LIMIT "ALL"', 'postgres').sql('sqlite'), 'SELECT 1 LIMIT "ALL"');
  const tree = optimize(base + ' LIMIT ALL OFFSET 3', { read: 'postgres', schema: { t: ['id'] } });
  assert.deepEqual(execute(tree, { tables }), [{ id: 4 }]);
});

test('SQLite keeps positional parameters in their source order through serialization and reparsing', () => {
  for (const [read, suffix, parameters] of [
    ['sqlite', 'LIMIT ? OFFSET ?', [1, 2]],
    ['mysql', 'LIMIT ?, ?', [2, 1]],
    ['trino', 'OFFSET ? LIMIT ?', [2, 1]],
    ['tsql', 'OFFSET ? ROWS FETCH NEXT ? ROWS ONLY', [2, 1]],
    ['postgres', 'OFFSET (? + 1) ROWS FETCH FIRST (? * 1) ROWS ONLY', [1, 1]],
  ]) {
    const tree = parseOne(base + ' ' + suffix, read);
    const sql = Expression.load(tree.dump()).sql('sqlite');
    assert.deepEqual(execute(tree, { tables, parameters }), [{ id: 3 }], suffix);
    assert.deepEqual(execute(sql, { read: 'sqlite', tables, parameters }), [{ id: 3 }], sql);
    assert.equal(parseOne(sql, 'sqlite').sql('sqlite'), sql);
  }
});

test('SQLite reports unsupported FETCH options before approximating the row count', () => {
  for (const clause of ['2 ROWS WITH TIES', '50 PERCENT ROWS ONLY']) {
    const sql = base + ' FETCH FIRST ' + clause;
    const options = { read: 'oracle', write: 'sqlite' };
    assert.throws(() => transpile(sql, { ...options, unsupportedLevel: 'raise' }), UnsupportedError);
    const warnings = [];
    const [translated] = transpile(sql, { ...options, onWarning: (w) => warnings.push(w) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /FETCH/);
    assert.match(translated, /LIMIT (2|50)$/);
  }
});

test('set operations keep branch-local sorting, limits and CTEs separate from the result', () => {
  const first = select('id').from('t').orderBy('id').limit(2);
  const last = select('id').from('t').orderBy('id DESC').limit(1);
  const both = first.union(last, false).orderBy('id');
  assert.deepEqual(execute(both, { tables }), [{ id: 1 }, { id: 2 }, { id: 4 }]);
  assert.deepEqual(execute(both.offset(1).limit(1), { tables }), [{ id: 2 }]);
  assert.deepEqual(execute(both.limit(1).union('SELECT 9 AS id', false), { tables }), [{ id: 1 }, { id: 9 }]);
  const cte = (id) =>
    select('id')
      .from('v')
      .with('v', 'SELECT ' + id + ' AS id');
  assert.deepEqual(execute(cte(3).union(cte(8), false)), [{ id: 3 }, { id: 8 }]);
  const pg = both.sql('postgres');
  assert.match(pg, /^\(SELECT .* LIMIT 2\) UNION ALL \(SELECT .* LIMIT 1\) ORDER BY/);
  assert.equal(parseOne(pg, 'postgres').sql('postgres'), pg);
});

test('SQLite paginates VALUES and whole compound queries', () => {
  const read = 'duckdb';
  assert.deepEqual(execute('VALUES (3), (1), (2) ORDER BY 1 OFFSET 1', { read }), [
    { column1: 2 },
    { column1: 3 },
  ]);
  assert.deepEqual(
    execute('SELECT 4 AS id UNION ALL VALUES (2), (3) ORDER BY 1 FETCH FIRST 2 ROWS ONLY', { read }),
    [{ id: 2 }, { id: 3 }],
  );
  assert.deepEqual(execute('(SELECT 1 AS id UNION ALL SELECT 2 AS id) ORDER BY id DESC LIMIT 1', { read }), [
    { id: 2 },
  ]);
});
