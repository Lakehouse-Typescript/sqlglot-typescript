import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { lineage, parseOne, ParseError, qualify } from 'sqlglot-typescript';

test('CREATE TABLE AS takes names from the destination and types from its query', () => {
  const sql = 'CREATE TABLE report ("Order ID", total) AS (SELECT k, price * qty FROM orders)';
  const tree = parseOne(sql, 'postgres');
  const original = tree.dump();
  assert.equal(tree.sql(), sql);
  assert.deepEqual(
    [...lineage(null, tree)].map(([name, node]) => [name, node.leaves]),
    [
      ['Order ID', ['orders.k']],
      ['total', ['orders.price', 'orders.qty']],
    ],
  );
  assert.deepEqual(tree.dump(), original);
  const cli = execFileSync(process.execPath, [
    'dist/cli.js',
    '--read',
    'postgres',
    '--lineage',
    'total',
    sql,
  ]);
  assert.deepEqual(JSON.parse(cli.toString()), ['orders.price', 'orders.qty']);
  assert.throws(() => parseOne('CREATE TABLE report (id, total)'), ParseError);
  assert.throws(() => parseOne('CREATE TABLE report (id INT, total) AS SELECT * FROM orders'), ParseError);
});

test('named models expose each write’s destination columns and statement CTEs', () => {
  const sources = {
    daily: 'CREATE VIEW daily ("Order ID", amount) AS SELECT k, price * qty FROM orders',
    sales: 'WITH d AS (SELECT * FROM daily) INSERT INTO sales (net, id) SELECT amount, "Order ID" FROM d',
    totals: 'CREATE TABLE totals (customer, revenue) AS SELECT id, SUM(net) FROM sales GROUP BY id',
  };
  const sql = 'INSERT INTO mart (value, account) SELECT revenue, customer FROM totals';
  assert.deepEqual(lineage('value', sql, { sources }).leaves, ['orders.price', 'orders.qty']);
  assert.deepEqual(lineage(1, sql, { sources }).leaves, ['orders.k']);
  assert.equal(
    qualify('SELECT * FROM daily', { sources }).sql(),
    'SELECT daily."Order ID", daily.amount FROM daily',
  );
});

test('model definitions and top-level writes use the same destination order and width checks', () => {
  const options = {
    read: 'postgres',
    schema: { sales: ['item', 'net', 'created_at'] },
    sources: {
      daily: 'CREATE VIEW daily (id) AS SELECT k, price FROM orders',
      sales: 'INSERT INTO sales SELECT id, price FROM daily',
    },
  };
  assert.deepEqual(lineage('net', 'SELECT net FROM sales', options).leaves, ['orders.price']);
  assert.deepEqual([...lineage(null, 'SELECT * FROM sales', options).keys()], ['item', 'net']);
  for (const source of [
    'INSERT INTO sales (net) SELECT price, qty FROM orders',
    'CREATE VIEW sales (net) AS SELECT price FROM orders UNION ALL SELECT a, b FROM archive',
    'INSERT INTO sales (net) VALUES (1), (2, 3)',
  ]) {
    assert.throws(
      () => lineage('net', 'SELECT net FROM sales', { sources: { sales: source } }),
      /column count mismatch/,
    );
  }
});

test('nested wildcard aliases require a schema before identifying physical fields by position', () => {
  for (const sql of [
    'WITH c(x) AS (SELECT * FROM orders) INSERT INTO report (total) SELECT x FROM c',
    'INSERT INTO report (total) SELECT * FROM (SELECT * FROM orders) AS c(x)',
  ]) {
    assert.throws(() => lineage('total', sql), /schema.*wildcard/i);
    assert.deepEqual(lineage('total', sql, { schema: { orders: ['amount'] } }).leaves, ['orders.amount']);
  }
  const stable = 'WITH c(x) AS (SELECT id, o.* FROM orders o) INSERT INTO report (id) SELECT x FROM c';
  assert.deepEqual(lineage('id', stable).leaves, ['orders.id']);
});

test('COUNT(*) follows all source positions when a model renames duplicate projections', () => {
  const sources = { daily: 'CREATE VIEW daily (sku, amount) AS SELECT k AS x, price AS x FROM orders' };
  const sql = 'INSERT INTO metrics (row_count) SELECT COUNT(*) FROM daily';
  assert.deepEqual(lineage('row_count', sql, { sources }).leaves, ['orders.k', 'orders.price']);
  const derived = 'SELECT COUNT(*) AS n FROM (SELECT k AS x, price AS x FROM orders) d';
  assert.deepEqual(lineage('n', derived).leaves, ['orders.k', 'orders.price']);
});
