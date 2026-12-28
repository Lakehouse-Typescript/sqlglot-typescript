import assert from 'node:assert/strict';
import test from 'node:test';
import { lineage, MappingSchema, OptimizeError, parseOne } from 'sqlglot-typescript';

test('INSERT and CREATE trace the destination order even when source labels also exist on the target', () => {
  for (const prefix of [
    'INSERT INTO fact (amount, id)',
    'CREATE VIEW fact (amount, id) AS',
    'CREATE TABLE fact (amount, id) AS',
    'CREATE TABLE fact (amount DOUBLE, id BIGINT, PRIMARY KEY (id)) AS',
  ]) {
    const tree = parseOne(prefix + ' SELECT id, amount FROM orders');
    const before = tree.dump();
    const result = lineage(null, tree);
    assert.deepEqual([...result.keys()], ['amount', 'id']);
    assert.deepEqual(result.get('amount').leaves, ['orders.id']);
    assert.deepEqual(result.get('id').leaves, ['orders.amount']);
    assert.equal(result.get('amount').name, 'amount');
    assert.equal(result.get('amount').expression.sql(), 'id');
    assert.equal(result.get('amount').source.sql(), tree.sql());
    assert.deepEqual(lineage('AMOUNT', tree).leaves, lineage(0, tree).leaves);
    assert.throws(() => lineage(2, tree), /Unknown projection/);
    assert.deepEqual(tree.dump(), before);
  }
});

test('PostgreSQL fills implicit INSERT columns from the left and keeps trailing CREATE labels', () => {
  const schema = { dest: ['order_id', 'price', 'created_at'] };
  const select = 'SELECT id, amount FROM orders';
  const insert = parseOne('INSERT INTO dest ' + select, 'postgres');
  const result = lineage(null, insert, { schema });
  assert.deepEqual([...result.keys()], ['order_id', 'price']);
  assert.deepEqual(result.get('price').leaves, ['orders.amount']);
  for (const kind of ['VIEW', 'TABLE']) {
    const sql = 'CREATE ' + kind + ' dest (order_id) AS ' + select;
    const traced = lineage(null, sql, { schema, read: 'postgres' });
    assert.deepEqual([...traced.keys()], ['order_id', 'amount']);
    assert.deepEqual(traced.get('order_id').leaves, ['orders.id']);
    assert.deepEqual(traced.get('amount').leaves, ['orders.amount']);
  }
  assert.throws(
    () => lineage(null, 'INSERT INTO dest (order_id) ' + select, { schema, read: 'postgres' }),
    /column count mismatch/,
  );
});

test('explicit destinations distinguish repeated projection labels across CTEs and named sources', () => {
  const sql = `WITH daily AS (SELECT units, price FROM orders)
    INSERT INTO mart.sales ("Order Count", revenue)
    SELECT units AS x, units * price AS x FROM daily RETURNING revenue`;
  const options = {
    schema: { mart: { sales: ['revenue', 'Order Count', 'updated_at'] } },
    sources: { orders: 'SELECT quantity AS units, list_price AS price FROM raw.orders' },
  };
  const result = lineage(null, sql, options);
  assert.deepEqual([...result.keys()], ['Order Count', 'revenue']);
  assert.deepEqual(lineage('order count', sql, options).leaves, ['raw.orders.quantity']);
  assert.deepEqual(result.get('revenue').leaves, ['raw.orders.quantity', 'raw.orders.list_price']);
  assert.throws(() => lineage('x', sql, options), /Unknown projection/);
});

test('implicit INSERT uses schema order and expands wildcards on both sides of a union', () => {
  const schema = new MappingSchema({
    mart: { sales: ['id', 'total'] },
    sales: { live: ['k', 'v'], old: ['no', 'amt'] },
  });
  const sql = 'INSERT INTO mart.sales SELECT * FROM sales.live UNION ALL SELECT * FROM sales.old';
  const result = lineage(null, sql, { schema });
  assert.deepEqual([...result.keys()], ['id', 'total']);
  assert.deepEqual(result.get('total').leaves, ['sales.live.v', 'sales.old.amt']);
  assert.deepEqual(lineage(0, sql, { schema }).leaves, ['sales.live.k', 'sales.old.no']);
  const named =
    'INSERT INTO mart.sales SELECT k FROM sales.live UNION ALL BY NAME SELECT amt, no AS k FROM sales.old';
  assert.deepEqual(lineage('total', named, { schema, read: 'duckdb' }).leaves, ['sales.old.amt']);
});

test('VALUES collects dependencies from every row at the same destination position', () => {
  const sql = `INSERT INTO summaries (day, total)
    VALUES (1, (SELECT SUM(amount) FROM a)), (2, (SELECT SUM(price) FROM b))`;
  assert.deepEqual(lineage('day', sql).leaves, []);
  assert.deepEqual(lineage('total', sql).leaves, ['a.amount', 'b.price']);
});

test('inferred INSERT columns account for static and dynamic partitions', () => {
  const sql = `INSERT OVERWRITE TABLE logs PARTITION (day = '2026-01-02', region)
    SELECT message, country FROM events`;
  const schema = { logs: ['day', 'region', 'body'] };
  const result = lineage(null, sql, { schema, read: 'spark' });
  assert.deepEqual([...result.keys()], ['body', 'region']);
  assert.deepEqual(result.get('body').leaves, ['events.message']);
  assert.deepEqual(result.get('region').leaves, ['events.country']);
});

test('query labels remain available when the statement defines its own schema or the target is unknown', () => {
  const query = 'SELECT qty * price AS revenue FROM orders';
  const options = { schema: { totals: ['old_name'] } };
  for (const prefix of [
    'INSERT INTO new_totals ',
    'CREATE OR REPLACE VIEW totals AS ',
    'CREATE TABLE totals AS ',
  ]) {
    assert.deepEqual(lineage('revenue', prefix + query, options).leaves, ['orders.qty', 'orders.price']);
  }
});

test('positional writes diagnose invalid destinations and uncertain source widths', () => {
  const schema = { target: ['id', 'total'] };
  const invalid = 'INSERT INTO target (x) SELECT a FROM src';
  assert.throws(() => lineage('x', invalid, { schema }), /Unknown target column x/);
  assert.deepEqual(lineage('x', invalid, { schema, validate: false }).leaves, ['src.a']);
  for (const sql of [
    'INSERT INTO target (id, ID) VALUES (1, 2)',
    'CREATE VIEW target (x, x) AS SELECT a, b FROM src',
  ])
    assert.throws(() => lineage(null, sql), /Duplicate assignment/);
  for (const sql of [
    'INSERT INTO target SELECT x FROM src',
    'INSERT INTO target (id) SELECT x, y FROM src',
    'CREATE VIEW target (a, b) AS SELECT x FROM src',
    'INSERT INTO target VALUES (1, 2), (3)',
    'INSERT INTO target SELECT x, y FROM src UNION ALL SELECT a, b, c FROM other',
  ])
    assert.throws(() => lineage(0, sql, { schema }), /column count mismatch/);
  assert.throws(() => lineage('id', 'INSERT INTO target SELECT * FROM src', { schema }), /schema.*wildcard/i);
  assert.throws(() => lineage('missing', 'INSERT INTO target (id) SELECT a FROM src'), OptimizeError);
});
