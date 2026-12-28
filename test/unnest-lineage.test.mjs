import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScope, exp, findTables, lineage, parseOne, qualify } from 'sqlglot-typescript';

const trino = { read: 'trino' };
const leaves = (sql, options = trino) =>
  [...lineage(null, sql, options)].map(([name, node]) => [name, node.leaves]);

test('correlated UNNEST traces each output to its input and ordinality to all inputs', () => {
  const sql = `SELECT u.* FROM orders o
    CROSS JOIN UNNEST(o.products, o.quantities) WITH ORDINALITY AS u(sku, qty, pos)`;
  const tree = parseOne(sql, trino);
  const before = tree.dump();
  for (const query of [sql, tree, tree.copy(), exp.Expression.load(before), qualify(tree)]) {
    assert.deepEqual(leaves(query), [
      ['sku', ['orders.products']],
      ['qty', ['orders.quantities']],
      ['pos', ['orders.products', 'orders.quantities']],
    ]);
    assert.deepEqual(lineage(1, query, trino).leaves, ['orders.quantities']);
    assert.deepEqual([...findTables(query, trino)], ['orders']);
  }
  assert.deepEqual(lineage('*', tree, trino).leaves, ['orders.products', 'orders.quantities']);
  assert.deepEqual(tree.dump(), before);
  const sku = lineage('sku', tree);
  assert.deepEqual(
    [...sku.walk()].map((n) => n.name),
    ['sku', 'u.sku', 'o.products'],
  );
  assert.equal(sku.downstream[0].expression.sql(), 'o.products');
});

test('alias names resolve against preceding sources for comma, cross and left joins', () => {
  const options = { ...trino, schema: { orders: ['tags'], inventory: ['tags'] } };
  for (const join of [
    ', UNNEST(tags) AS u(tags)',
    'CROSS JOIN UNNEST(tags) AS u(tags)',
    'LEFT JOIN UNNEST(tags) AS u(tags) ON TRUE',
  ]) {
    const sql = 'SELECT u.tags FROM orders o ' + join + ' JOIN inventory i ON TRUE';
    assert.deepEqual(lineage(0, sql, options).leaves, ['orders.tags']);
    assert.match(qualify(sql, options).sql(), /UNNEST\(o\.tags\)/);
    assert.deepEqual(lineage(0, sql).leaves, ['orders.tags']);
  }
  const sql = 'SELECT * FROM orders o CROSS JOIN UNNEST(o.tags) AS u(tag)';
  assert.deepEqual(leaves(sql, options), [
    ['tags', ['orders.tags']],
    ['tag', ['orders.tags']],
  ]);
  assert.deepEqual(lineage('tag', sql.replace('SELECT *', 'SELECT tag'), options).leaves, ['orders.tags']);
});

test('CTEs, named models, writes and consecutive expansions preserve physical leaves', () => {
  const sql = `INSERT INTO report (item, charge)
    WITH x AS (SELECT nested, tax FROM daily)
    SELECT u.sku, v.cents FROM x
    CROSS JOIN UNNEST(x.nested) AS u(sku)
    CROSS JOIN UNNEST(transform(u.sku, n -> n * x.tax)) AS v(cents)`;
  const options = { ...trino, sources: { daily: 'SELECT products AS nested, rate AS tax FROM raw.orders' } };
  assert.deepEqual(leaves(sql, options), [
    ['item', ['raw.orders.products']],
    ['charge', ['raw.orders.products', 'raw.orders.rate']],
  ]);
  assert.deepEqual(leaves(qualify(sql, options), options), leaves(sql, options));
});

test('aliases on maps and arrays of rows retain all fields and narrow mixed widths with a schema', () => {
  const sql = 'SELECT u.* FROM orders o CROSS JOIN UNNEST(o.attrs, o.skus) AS u(k, v, sku)';
  assert.deepEqual(leaves(sql), [
    ['k', ['orders.attrs']],
    ['v', ['orders.attrs', 'orders.skus']],
    ['sku', ['orders.skus']],
  ]);
  const schema = { orders: { attrs: 'map(varchar, bigint)', skus: 'array(varchar)' } };
  assert.deepEqual(leaves(sql, { ...trino, schema }), [
    ['k', ['orders.attrs']],
    ['v', ['orders.attrs']],
    ['sku', ['orders.skus']],
  ]);
  const rows = 'SELECT u.* FROM orders o CROSS JOIN UNNEST(o.lines) WITH ORDINALITY AS u(sku, qty, pos)';
  assert.deepEqual(leaves(rows), [
    ['sku', ['orders.lines']],
    ['qty', ['orders.lines']],
    ['pos', ['orders.lines']],
  ]);
});

test('UNNEST accepts constants, subqueries, qualified names and captured lambda inputs', () => {
  const sql = `SELECT u.* FROM orders o CROSS JOIN UNNEST(
    ARRAY[1, 2], (SELECT x.skus FROM sku_sets x), transform(o.prices, x -> x * o.rate)
  ) AS u(n, sku, total)`;
  assert.deepEqual(leaves(sql), [
    ['n', []],
    ['sku', ['sku_sets.skus']],
    ['total', ['orders.prices', 'orders.rate']],
  ]);
  const correlated = 'SELECT u.tag FROM orders o CROSS JOIN UNNEST((SELECT o.tags)) AS u(tag)';
  assert.deepEqual(lineage('tag', correlated, trino).leaves, ['orders.tags']);
  assert.deepEqual(
    lineage('tag', 'SELECT u.tag FROM orders o CROSS JOIN vendor.unnest(o.tags) AS u(tag)', trino).leaves,
    [],
  );
});

test('a new binding and later joins stay outside the argument scope', () => {
  for (const ref of ['u.tag', 'i.tags', '(SELECT u.tag)', '(SELECT i.tags)']) {
    const sql = `SELECT u.tag FROM orders o CROSS JOIN UNNEST(${ref}) AS u(tag) CROSS JOIN inventory i`;
    assert.throws(() => lineage(0, sql, trino), /Unknown column/);
    assert.throws(() => qualify(sql, trino), /Unknown column/);
    assert.deepEqual(lineage(0, sql, { ...trino, validate: false }).leaves, []);
  }
  const ambiguous = 'SELECT u.tag FROM orders a CROSS JOIN orders b CROSS JOIN UNNEST(tags) AS u(tag)';
  assert.throws(() => lineage(0, ambiguous, trino), /Ambiguous column tags/);
  const alias = 'SELECT u.tag FROM orders o CROSS JOIN UNNEST(o.x, o.y) AS u(tag, tag)';
  assert.throws(() => lineage(0, alias, trino), /Ambiguous column u.tag/);
  assert.deepEqual(buildScope(alias, trino).root.outputNames, ['tag']);
});

test('repeated references to an expanded column share the same dependency graph', () => {
  const sql = `SELECT v.a, v.b FROM events e CROSS JOIN UNNEST(e.tags) AS u(tag)
    CROSS JOIN UNNEST(u.tag, u.tag) AS v(a,b)`;
  const results = lineage(null, sql, trino);
  const [a, b] = [...results.values()];
  assert.deepEqual(a.leaves, ['events.tags']);
  assert.deepEqual(b.leaves, ['events.tags']);
  assert.equal(a.downstream[0].downstream[0], b.downstream[0].downstream[0]);
});
