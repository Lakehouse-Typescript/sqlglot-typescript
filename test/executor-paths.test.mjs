import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { parseOne } from '../dist/index.js';
import { execute, executeRows } from '../dist/executor.js';

const tables = {
  'sales.orders': [
    { id: 1, amount: 10 },
    { id: 2, amount: 25 },
  ],
  'archive.orders': [{ id: 2, amount: 7 }],
  orders: [{ id: 3, amount: 90 }],
};

test('schema-qualified sources use the provided rows, wherever the table name occurs', () => {
  assert.deepEqual(execute('SELECT SUM(amount) AS total FROM sales.orders', { tables }), [{ total: 35 }]);
  const q = parseOne(`SELECT sales.orders.id, orders.amount, 'sales.orders' AS literal
    FROM sales.orders WHERE orders.amount > ?`);
  const before = q.sql();
  assert.deepEqual(execute(q, { tables, parameters: [11] }), [
    { id: 2, amount: 25, literal: 'sales.orders' },
  ]);
  assert.equal(q.sql(), before);
  assert.deepEqual(execute('SELECT * FROM orders', { tables }), [{ id: 3, amount: 90 }]);
  assert.deepEqual(
    execute('SELECT "sales.orders".* FROM "sales.orders" ORDER BY id', { tables }),
    tables['sales.orders'],
  );
  assert.throws(() => execute('SELECT * FROM unknown.orders', { tables }), /no such table/);
});

test('separate namespaces keep identically named tables distinct across joins and subqueries', () => {
  const sql = `SELECT sales.orders.id, sales.orders.amount - archive.orders.amount AS delta
    FROM sales.orders JOIN archive.orders ON sales.orders.id = archive.orders.id`;
  assert.deepEqual(execute(sql, { tables }), [{ id: 2, delta: 18 }]);
  assert.deepEqual(
    execute(
      `SELECT orders.id FROM sales.orders
    WHERE EXISTS (SELECT 1 FROM archive.orders WHERE orders.id = sales.orders.id)`,
      { tables },
    ),
    [{ id: 2 }],
  );
  assert.throws(
    () => execute('SELECT orders.id FROM sales.orders CROSS JOIN archive.orders', { tables }),
    /ambiguous/i,
  );
  assert.throws(() => execute('SELECT archive.orders.id FROM sales.orders', { tables }), /no such column/);
  const db = new DatabaseSync(':memory:');
  const arrays = typeof db.prepare('SELECT 1').setReturnArrays === 'function';
  db.close();
  if (arrays)
    assert.deepEqual(
      executeRows(
        `SELECT a.id, b.id FROM sales.orders a
    LEFT JOIN archive.orders b ON a.id = b.id ORDER BY a.id`,
        { tables },
      ),
      {
        columns: ['id', 'id'],
        rows: [
          [1, null],
          [2, 2],
        ],
      },
    );
});

test('CTEs, qualified stars and quoted dots keep their own bindings', () => {
  assert.deepEqual(
    execute(
      `WITH orders AS (SELECT 42 AS id)
    SELECT s.id, orders.id AS local_id FROM sales.orders s CROSS JOIN orders WHERE s.id = 2`,
      { tables },
    ),
    [{ id: 2, local_id: 42 }],
  );
  assert.deepEqual(
    execute(
      `WITH "sales.orders" AS (SELECT 42 AS id)
    SELECT sales.orders.* FROM sales.orders ORDER BY id`,
      { tables },
    ),
    tables['sales.orders'],
  );
  assert.deepEqual(
    execute('SELECT "odd.name"."q""x".id FROM "odd.name"."q""x"', {
      tables: { 'odd.name.q"x': [{ id: 7 }] },
    }),
    [{ id: 7 }],
  );
  assert.deepEqual(
    execute('SELECT orders.* FROM sales.orders QUALIFY ROW_NUMBER() OVER (ORDER BY id) = 1', {
      read: 'duckdb',
      tables,
    }),
    [{ id: 1, amount: 10 }],
  );
});

test('catalog paths work with empty schemas, BigQuery identifiers and wide integers', () => {
  const schema = { warehouse: { sales: { orders: { id: 'BIGINT', sku: 'TEXT' } } } };
  const name = 'warehouse.sales.orders';
  assert.deepEqual(
    execute('SELECT warehouse.sales.orders.id FROM warehouse.sales.orders', {
      schema,
      tables: { [name]: [] },
    }),
    [],
  );
  const id = 9007199254740993n;
  assert.deepEqual(
    execute('SELECT sales.orders.id FROM warehouse.sales.orders', {
      schema,
      tables: { [name]: [{ id, sku: 'tea' }] },
      readBigInts: true,
    }),
    [{ id }],
  );
  assert.deepEqual(
    execute('SELECT orders.id FROM `warehouse.sales.orders` WHERE sku = ?', {
      schema,
      tables: { [name]: [{ id, sku: 'tea' }] },
      read: 'bigquery',
      parameters: ['tea'],
      readBigInts: true,
    }),
    [{ id }],
  );
});

test('rendered relation names bind distinct tables when a component includes a dot', () => {
  const tables = { '"raw"."orders.main"': [{ id: 7 }], 'raw.orders.main': [{ id: 9 }] };
  assert.deepEqual(
    execute(
      'SELECT x.id AS line_id, y.id AS report_id FROM "raw"."orders.main" x CROSS JOIN raw.orders.main y',
      { tables },
    ),
    [{ line_id: 7, report_id: 9 }],
  );
});
