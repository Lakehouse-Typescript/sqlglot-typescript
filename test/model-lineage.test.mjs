import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { buildScope, findTables, lineage, parseOne, ParseError, qualify } from 'sqlglot-typescript';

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

test('quoted relation parts remain distinct across model definitions, physical schemas and CTEs', () => {
  const sources = {
    '"raw"."orders.main"': 'SELECT a AS id FROM item_source',
    'raw.orders.main': 'SELECT b AS id FROM table_source',
  };
  const sql =
    'SELECT x.id AS item_id, y.id AS table_id FROM "raw"."orders.main" x CROSS JOIN raw.orders.main y';
  assert.deepEqual([...findTables(sql)], ['raw."orders.main"', 'raw.orders.main']);
  const outputs = lineage(null, sql, { sources });
  assert.deepEqual(outputs.get('item_id').leaves, ['item_source.a']);
  assert.deepEqual(outputs.get('table_id').leaves, ['table_source.b']);
  const schema = { '"raw"."orders.main"': ['sku'], 'raw.orders.main': ['price'] };
  assert.deepEqual([...lineage(null, 'SELECT * FROM raw."orders.main"', { schema }).keys()], ['sku']);
  const cte = 'WITH "orders.main" AS (SELECT sku FROM products) SELECT sku FROM "orders.main"';
  assert.deepEqual(lineage('sku', cte, { sources: { '"orders.main"': 'SELECT k FROM other' } }).leaves, [
    'products.sku',
  ]);
});

test('model names follow the input dialect for quoting and case folding', () => {
  for (const read of ['postgres', 'snowflake']) {
    const options = { read, sources: { sales: 'SELECT id FROM folded', '"Sales"': 'SELECT id FROM mixed' } };
    assert.deepEqual(lineage('id', 'SELECT id FROM "Sales"', options).leaves, ['mixed.id']);
    assert.deepEqual(lineage('id', 'SELECT id FROM Sales', options).leaves, ['folded.id']);
  }
  for (const [read, name] of [
    ['mysql', '`db`.`sales.q1`'],
    ['tsql', '[db].[sales.q1]'],
    ['bigquery', '`project.dataset.sales`'],
    ['duckdb', '"db"."sales.""q1"'],
  ]) {
    const schema = { [name]: ['id'] };
    assert.deepEqual([...lineage(null, 'SELECT * FROM ' + name, { read, schema }).keys()], ['id']);
    const options = { read, sources: { [name]: 'SELECT key_col AS id FROM raw' } };
    assert.deepEqual(lineage('id', 'SELECT id FROM ' + name, options).leaves, ['raw.key_col']);
  }
  assert.throws(
    () =>
      buildScope('SELECT * FROM sales', {
        read: 'duckdb',
        sources: { sales: 'SELECT 1', '"Sales"': 'SELECT 2' },
      }),
    /Ambiguous SQL source/,
  );
});

test('shared models use one scope per definition and retain per-reference aliases', () => {
  const sources = { s0: 'SELECT id FROM raw.inputs' };
  for (let i = 1; i <= 16; i++) {
    const prev = 's' + (i - 1);
    sources['s' + i] = `SELECT a.x + b.y AS id FROM ${prev} a(x) CROSS JOIN ${prev} b(y)`;
  }
  const sql = 'SELECT id FROM s16';
  const tree = buildScope(sql, { sources });
  assert.equal(tree.scopes.length, 18);
  assert.equal(tree.tables.length, 1);
  const graph = lineage('id', sql, { sources });
  assert.deepEqual(graph.leaves, ['raw.inputs.id']);
  const [left, right] = graph.downstream[0].downstream;
  assert.deepEqual([left.name, right.name], ['a.id', 'b.id']);
  assert.equal(left.downstream[0], right.downstream[0]);
  assert.throws(
    () => buildScope(sql, { sources: { ...sources, s0: 'SELECT id FROM s16' } }),
    /Circular SQL source/,
  );
});
