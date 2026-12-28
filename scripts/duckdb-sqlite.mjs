import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { transpile } from '../dist/index.js';

const require = createRequire(import.meta.url);
const { DuckDBInstance } = require(process.env.DUCKDB_REFERENCE ?? '@duckdb/node-api');
const duck = await DuckDBInstance.create(':memory:');
const connection = await duck.connect();
const sqlite = new DatabaseSync(':memory:');
const schema = { sales: { id: 'INT', region: 'TEXT', revenue: 'INT', orders: 'INT', entered: 'TEXT' } };
const queries = [
  'SELECT 5 / 2, -5 // 2, 1 / NULL, 8 / (5 / 2)',
  'SELECT * EXCLUDE (entered) FROM sales ORDER BY ALL',
  'SELECT 3 AS x UNION ALL SELECT 2 AS x ORDER BY ALL',
  'SELECT id FROM sales QUALIFY ROW_NUMBER() OVER (ORDER BY id) = 1 ORDER BY ALL',
  'SELECT region, COUNT(*) AS n, SUM(revenue) / SUM(orders) AS avg_price FROM sales GROUP BY ALL ORDER BY ALL',
  'SELECT UPPER(region) AS r, COUNTIF(orders > 1) AS n FROM sales GROUP BY ALL ORDER BY ALL DESC',
  "SELECT DATE_TRUNC('month', CAST(entered AS DATE))::VARCHAR AS month, SUM(revenue) AS total FROM sales GROUP BY ALL ORDER BY ALL",
  'SELECT EXTRACT(YEAR FROM CAST(entered AS DATE)) AS year, COUNT(*) AS n FROM sales GROUP BY ALL ORDER BY ALL',
  'SELECT region, COUNT(*) AS n FROM sales GROUP BY ALL HAVING COUNT(*) > 1 ORDER BY ALL',
  'SELECT region, revenue / orders AS ratio FROM sales QUALIFY ROW_NUMBER() OVER (PARTITION BY region ORDER BY id) = 1 ORDER BY region',
];
for (const expr of [
  'revenue',
  'revenue + 1',
  'revenue * 100',
  '-revenue',
  'ABS(revenue)',
  'COALESCE(revenue, 0)',
]) {
  for (const denominator of ['orders', 'NULLIF(orders, 0)', 'orders + 2']) {
    for (const op of ['/', '//'])
      queries.push(
        'SELECT id, (' + expr + ') ' + op + ' (' + denominator + ') AS result FROM sales ORDER BY id',
      );
  }
}
try {
  for (const sql of [
    'CREATE TABLE sales (id INTEGER PRIMARY KEY, region VARCHAR, revenue INTEGER, orders INTEGER, entered VARCHAR)',
    "INSERT INTO sales VALUES (1,'north',5,2,'2025-09-08'), (2,'south',7,4,'2026-01-13'), (3,'north',-17,3,'2026-01-21'), (4,NULL,NULL,1,NULL), (5,'west',9,NULL,'2024-02-29')",
  ]) {
    await connection.run(sql);
    sqlite.exec(sql);
  }
  for (const sql of queries) {
    const [translated] = transpile(sql, {
      read: 'duckdb',
      write: 'sqlite',
      unsupportedLevel: 'raise',
      schema,
    });
    const expected = (await connection.runAndReadAll(sql))
      .getRowsJS()
      .map((r) => r.map((v) => (typeof v === 'bigint' ? Number(v) : v)));
    const statement = sqlite.prepare(translated);
    statement.setReturnArrays(true);
    assert.deepEqual(statement.all(), expected, sql + ' -> ' + translated);
  }
  const reverse = [
    'SELECT 5 / 0, 5.0 / 0, -5 / 0, 0 / 0, 5 / NULL, NULL / 2',
    'SELECT 5 / 2 / 2, (5 / 2) / 2, 5 / (3 / 2), -5 / 2, 1 / (1 / 2)',
    'SELECT 7 / 2.0, (5.0 / 2) / 2, 5 / (3.0 / 2), 2 / (2 - 2)',
    'SELECT id, revenue / orders, orders / revenue, revenue / NULLIF(orders, 0) FROM sales ORDER BY id',
    'SELECT id, (revenue / orders + 1) / 2, revenue / (orders - 2) FROM sales ORDER BY id',
    'SELECT id, (revenue * 1.0) / orders, orders / (revenue / 2) FROM sales ORDER BY id',
  ];
  const zeros = "INSERT INTO sales VALUES (6,'south',5,0,NULL), (7,'north',0,2,NULL)";
  await connection.run(zeros);
  sqlite.exec(zeros);
  for (const sql of reverse) {
    const [translated] = transpile(sql, {
      read: 'sqlite',
      write: 'duckdb',
      unsupportedLevel: 'raise',
      schema,
    });
    const statement = sqlite.prepare(sql);
    statement.setReturnArrays(true);
    const actual = (await connection.runAndReadAll(translated))
      .getRowsJS()
      .map((r) => r.map((v) => (typeof v === 'bigint' ? Number(v) : v)));
    assert.deepEqual(actual, statement.all(), sql + ' -> ' + translated);
  }
  console.log(reverse.length + ' SQLite queries agree with their DuckDB translations.');
  console.log(queries.length + ' DuckDB queries agree with their SQLite translations.');
} finally {
  sqlite.close();
  connection.closeSync();
  duck.closeSync();
}
