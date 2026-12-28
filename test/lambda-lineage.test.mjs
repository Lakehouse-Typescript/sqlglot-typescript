import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateTypes, buildScope, exp, lineage, parseOne, qualify } from 'sqlglot-typescript';

test('lambda parameters are local while captured columns resolve through the source schema', () => {
  const sql = 'SELECT transform(prices, x -> x * rate) AS adjusted FROM orders';
  const schema = { orders: { prices: 'INT[]', rate: 'INT' } };
  for (const read of ['spark', 'trino', 'databricks']) {
    const tree = parseOne(sql, { read });
    const before = tree.dump();
    for (const options of [{}, { schema }, { validate: false }]) {
      const node = lineage('adjusted', tree, options);
      assert.deepEqual(node.leaves, ['orders.prices', 'orders.rate']);
      assert.deepEqual(
        node.downstream.map((n) => n.name),
        node.leaves,
      );
      assert.deepEqual(
        buildScope(tree, options).root.columns.map((c) => c.name),
        ['prices', 'rate'],
      );
      assert.equal(
        qualify(tree, options).sql(),
        'SELECT TRANSFORM(orders.prices, x -> x * orders.rate) AS adjusted FROM orders',
      );
    }
    assert.deepEqual(tree.dump(), before);
  }
});

test('nested lambdas bind tuples, field paths and outer parameters through a positional write', () => {
  const sql = `INSERT INTO report (adjusted)
    WITH src AS (SELECT items, rate AS tax FROM orders)
    SELECT transform(items, (item, i) -> transform(item.parts,
      (p) -> p.detail.price * tax + item.fee + i)) FROM src`;
  const options = { read: 'spark', schema: { orders: ['items', 'rate'] } };
  assert.deepEqual(lineage(null, sql, options).get('adjusted').leaves, ['orders.items', 'orders.rate']);
  const qualified = qualify(sql, options);
  assert.match(qualified.sql(), /p\.detail\.price \* src\.tax \+ item\.fee \+ i/);
  assert.deepEqual(lineage(0, qualified, options).leaves, ['orders.items', 'orders.rate']);
});

test('local names can shadow columns and a table alias without capturing other inputs', () => {
  const sql = 'SELECT transform(xs, o -> o + rate) AS prices, o.o FROM orders o';
  const options = { read: 'trino', schema: { orders: { xs: 'INT[]', o: 'TEXT', rate: 'INT' } } };
  const qualified = qualify(sql, options);
  assert.match(qualified.sql(), /o -> o \+ rate/);
  assert.deepEqual(lineage('prices', qualified, options).leaves, ['orders.xs', 'orders.rate']);
  assert.deepEqual(lineage(1, qualified, options).leaves, ['orders.o']);
  const typed = annotateTypes(sql, options).find(exp.Lambda).findAll(exp.Column);
  assert.deepEqual(
    typed.map((c) => [c.name, c.type]),
    [
      ['o', undefined],
      ['o', undefined],
      ['rate', 'INT'],
    ],
  );
});

test('captured inputs still validate, and sibling lambdas have independent scopes', () => {
  const sql = 'SELECT reduce(xs, seed, (acc, x) -> acc + x, y -> y * x) AS v FROM orders';
  const options = { read: 'trino', schema: { orders: ['xs', 'seed'] } };
  assert.throws(() => lineage('v', sql, options), /Unknown column x/);
  assert.throws(() => qualify(sql, options), /Unknown column x/);
  assert.deepEqual(lineage('v', sql, { read: 'trino' }).leaves, ['orders.xs', 'orders.seed', 'orders.x']);
  assert.deepEqual(lineage(0, 'SELECT transform(array(1, 2), x -> x + 1)', { read: 'spark' }).leaves, []);
});

test('JSON arrows keep their input column, including inside DuckDB functions', () => {
  for (const read of ['postgres', 'mysql', 'sqlite', 'duckdb', 'generic', 'materialize', 'risingwave']) {
    const sql = "SELECT payload -> 'price' AS p FROM orders";
    assert.deepEqual(lineage(0, sql, { read }).leaves, ['orders.payload']);
    const fallback = "SELECT coalesce(payload -> 'price', fallback) FROM orders o";
    assert.deepEqual(lineage(0, fallback, { read }).leaves, ['orders.payload', 'orders.fallback']);
  }
  const options = { read: 'duckdb', schema: { orders: ['payload', 'rate'] } };
  const sql =
    "SELECT list_transform(payload -> 'prices', x -> x * rate), json_extract(payload -> 'key', '$.id') FROM orders";
  assert.deepEqual(lineage(0, sql, options).leaves, ['orders.payload', 'orders.rate']);
  assert.deepEqual(lineage(1, sql, options).leaves, ['orders.payload']);
});

test('DuckDB resolves a matching table field first and falls back to lambda fields', () => {
  const sql = 'SELECT list_transform(xs, x -> x.rate) FROM orders x';
  const options = { read: 'duckdb', schema: { orders: ['xs', 'rate'] } };
  assert.deepEqual(lineage(0, sql, options).leaves, ['orders.xs', 'orders.rate']);
  assert.deepEqual(lineage(0, sql.replace('x.rate', 'x.rate.net'), options).leaves, [
    'orders.xs',
    'orders.rate',
  ]);
  assert.deepEqual(lineage(0, sql.replace('x.rate', 'x.amount'), options).leaves, ['orders.xs']);
  assert.deepEqual(lineage(0, sql, { read: 'duckdb', schema: { orders: ['xs', 'x'] } }).leaves, [
    'orders.xs',
    'orders.x',
  ]);
});

test('ClickHouse lambda names are case sensitive', () => {
  const sql = 'SELECT arrayMap(x -> x + X, xs) FROM orders';
  const options = { read: 'clickhouse', schema: { orders: ['xs', 'X'] } };
  assert.deepEqual(lineage(0, sql, options).leaves, ['orders.X', 'orders.xs']);
  assert.match(qualify(sql, options).sql(), /x -> x \+ orders.X/);
});

test('generic SQL distinguishes JSON arguments from callbacks', () => {
  const sql = `SELECT upper(payload -> 'name'), max(payload -> 'id'), custom(xs, x -> x + rate),
    transform(xs, x -> 1), list_transform(payload -> 'items', x -> x + rate) FROM orders`;
  const expected = [
    ['orders.payload'],
    ['orders.payload'],
    ['orders.xs', 'orders.rate'],
    ['orders.xs'],
    ['orders.payload', 'orders.rate'],
  ];
  expected.forEach((leaves, i) => assert.deepEqual(lineage(i, sql).leaves, leaves));
});
