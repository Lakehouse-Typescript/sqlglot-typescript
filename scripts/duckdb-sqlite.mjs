import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { transpile } from '../dist/index.js';

const require = createRequire(import.meta.url);
const { DuckDBInstance } = require(process.env.DUCKDB_REFERENCE ?? '@duckdb/node-api');
const duck = await DuckDBInstance.create(':memory:');
const connection = await duck.connect();
const sqlite = new DatabaseSync(':memory:');
const schema = {
  sales: { id: 'INT', region: 'TEXT', revenue: 'INT', orders: 'INT', entered: 'TEXT' },
  exclusions: { region: 'TEXT', orders: 'INT' },
  samples: { id: 'INT', label: 'TEXT', start_day: 'DATE', end_day: 'DATE' },
};

// SQLite returns booleans as integers. Keep values beyond the safe number range exact in both engines.
function comparable(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value);
  return value;
}

async function duckRows(sql) {
  return (await connection.runAndReadAll(sql)).getRowsJS().map((row) => row.map(comparable));
}

function sqliteRows(sql) {
  const statement = sqlite.prepare(sql);
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  return statement.all().map((row) => row.map(comparable));
}

const queries = [
  'SELECT 5 / 2, -5 // 2, 1 / NULL, 8 / (5 / 2)',
  'SELECT DISTINCT ON (region) region, id FROM sales ORDER BY region, revenue DESC, id',
  'SELECT DISTINCT ON (region) id FROM sales ORDER BY revenue DESC, id LIMIT 2 OFFSET 1',
  'SELECT DISTINCT ON (region) * FROM sales ORDER BY ALL DESC',
  'SELECT DISTINCT ON (1) region AS area, -revenue AS cost FROM sales ORDER BY 1, 2 NULLS FIRST',
  'SELECT DISTINCT ON (region) region, id FROM sales QUALIFY ROW_NUMBER() OVER (ORDER BY id) > 1 ORDER BY region, id',
  'SELECT DISTINCT ON (area) UPPER(region) AS area, id AS _rank FROM sales ORDER BY area, id DESC',
  'SELECT DISTINCT ON (id) region AS id, * EXCLUDE (region, id) FROM sales ORDER BY id, revenue DESC',
  'SELECT DISTINCT ON (region, orders) id FROM sales ORDER BY id DESC',
  'SELECT DISTINCT ON (region) region, SUM(revenue) AS total FROM sales GROUP BY region, orders ORDER BY region, total DESC',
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
for (const kind of ['SEMI', 'ANTI']) {
  queries.push(
    `SELECT * FROM sales ${kind} JOIN exclusions USING (region) ORDER BY id`,
    `SELECT * FROM sales ${kind} JOIN exclusions USING (region, orders) ORDER BY id`,
    `SELECT s.id FROM sales s ${kind} JOIN exclusions x ON s.region IS NOT DISTINCT FROM x.region ORDER BY s.id`,
    `SELECT s.id FROM sales s ${kind} JOIN exclusions x ON s.region = x.region AND s.orders >= x.orders WHERE s.id = 1 OR s.id >= 3 ORDER BY s.id`,
    `SELECT s.id FROM sales s ${kind} JOIN (SELECT region FROM exclusions WHERE orders > 99) x USING (region) ORDER BY s.id`,
    `SELECT region, COUNT(*) AS n FROM sales ${kind} JOIN exclusions USING (region) GROUP BY ALL ORDER BY ALL`,
    `SELECT s.id FROM sales s ${kind} JOIN exclusions e USING (region) JOIN samples x ON s.id = x.id ORDER BY s.id`,
    `SELECT s.id FROM sales s ${kind} JOIN exclusions e USING (region) ANTI JOIN exclusions f USING (region, orders) ORDER BY s.id`,
    `WITH chosen AS (SELECT * FROM sales ${kind} JOIN exclusions USING (region)) SELECT * FROM chosen ORDER BY id LIMIT 2`,
    `SELECT s.id FROM sales s ${kind} JOIN exclusions e USING (region) QUALIFY ROW_NUMBER() OVER (ORDER BY s.id) = 1`,
  );
}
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
queries.push(
  "SELECT 'Paris' LIKE 'p%', 'Paris' NOT LIKE 'p%', 'Paris' LIKE 'P_ris'",
  "SELECT id, label LIKE 'P%', label NOT LIKE '%a%', label LIKE '_' FROM samples ORDER BY id",
  "SELECT id, label LIKE '%[*?]%', label LIKE '%[a-z]%', label NOT LIKE '%?%' FROM samples ORDER BY id",
  "SELECT 'a*b' LIKE 'a*b', 'axb' LIKE 'a*b', 'x' LIKE '[xyz]', 'x' LIKE '?'",
  "SELECT '80%_!' LIKE '80!%!_!!' ESCAPE '!', '80ab!' NOT LIKE '80!%!_!!' ESCAPE '!'",
  "SELECT 'a''b' LIKE 'a''_', '🦆é' LIKE '_é', 'a' LIKE 'A' ESCAPE ''",
  "SELECT '' LIKE '', '' NOT LIKE '%', NULL LIKE '%', NULL NOT LIKE '%'",
  "SELECT id FROM samples WHERE label LIKE 'P%' OR label NOT LIKE '%_%' ORDER BY id",
  "SELECT ('100' LIKE '%')::INT, (NULL LIKE '%')::INT, (2 BETWEEN 3 AND 5)::SMALLINT",
  "SELECT SUM((label LIKE 'P%')::INT), SUM((label IS NULL)::BIGINT) FROM samples",
  'SELECT CAST(2.5 AS INTEGER), CAST(-2.5 AS INTEGER), CAST(0.5 AS INTEGER), CAST(-0.5 AS INTEGER)',
  'SELECT 1.49::INT, (-1.49)::INT, 1.51::INT, (-1.51)::INT, NULL::INT',
  'SELECT CAST(-127.5 AS TINYINT), CAST(32766.5 AS SMALLINT), CAST(2147483646.5 AS INT)',
  'SELECT CAST(2.4999999999999999999 AS INTEGER), CAST(-2.4999999999999999999 AS INTEGER)',
  'SELECT CAST(9007199254740992.5 AS BIGINT), CAST(-9007199254740992.5 AS BIGINT)',
  'SELECT CAST(9223372036854775806.5 AS BIGINT), CAST(-9223372036854775807.5 AS BIGINT)',
);
for (const text of ['T', 'True', 'tRuE', '1', 'yes', 'Y', 'FaLSe', '0', 'No', 'F', 'n']) {
  queries.push("SELECT CAST('" + text + "' AS BOOLEAN), CAST('" + text + "' AS BOOL)::INTEGER");
}
for (const a of ['5.5', '-5.5', '14.5', '0', '9223372036854775805']) {
  for (const b of ['2', '-2', '0.3']) {
    queries.push('SELECT ' + a + ' % ' + b + ', MOD(' + a + ', ' + b + ')');
  }
}
for (const day of [-731, -1, 0, 1, 366]) {
  queries.push(
    'SELECT id, start_day + (' +
      day +
      '), (' +
      day +
      ') + start_day, start_day - (' +
      day +
      '), DATE_ADD(start_day, ' +
      day +
      '), end_day - start_day FROM samples ORDER BY id',
  );
}
queries.push(
  'SELECT id, CAST(revenue AS BOOLEAN), revenue % orders, GREATEST(revenue, orders, NULL), LEAST(NULL, revenue, orders) FROM sales ORDER BY id',
  'SELECT TRUE::BOOLEAN, NULL::BOOLEAN, (-0.25)::BOOLEAN, 0::BOOLEAN, 17::BOOLEAN',
  "SELECT DATE '2024-02-28' + 1, DATE '2024-02-29' - 1, DATE '2025-02-04' + 2, DATE '2023-12-31' + 1 + 1",
  "SELECT GREATEST(NULL, NULL), LEAST('x', NULL, 'y'), GREATEST(-2, 3, 5, 1)",
  'SELECT CAST(12.75 AS DOUBLE) % 2, MOD(CAST(-3.25 AS DOUBLE), CAST(1.0 AS DOUBLE))',
);
queries.push(
  'SELECT MOD(4+6,1+2), MOD(2+1,3*2), -MOD(-5.5,2), (12.5+2) % 0.3, MOD(2.5*3, 1.2 - 0.9)',
  'SELECT id, MOD(revenue + orders, orders * 3), MOD(revenue - 2, orders + 1) FROM sales ORDER BY id',
);
for (const divisor of ['0.1', '0.3', '-0.3', '0.0025', '3.125', '-7.625']) {
  queries.push('SELECT id, revenue % ' + divisor + ', MOD(' + divisor + ', orders) FROM sales ORDER BY id');
}
for (const unit of ['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND']) {
  for (const day of ['1969-12-31', '2000-02-29', '2023-01-31', '2024-01-31', '2024-03-31', '2024-12-31']) {
    const date = "DATE '" + day + "'";
    const interval = 'INTERVAL 1 ' + unit;
    const values = [
      date + ' + ' + interval,
      date + ' - ' + interval,
      interval + ' + ' + date,
      'DATE_ADD(' + date + ', ' + interval + ')',
    ];
    queries.push('SELECT ' + values.map((x) => 'CAST((' + x + ') AS VARCHAR)').join(', '));
  }
}
for (const fn of ['STARTS_WITH', 'PREFIX', 'ENDS_WITH', 'SUFFIX', 'CONTAINS']) {
  for (const needle of ["'🦆'", "'Paris'", "''", 'NULL', "'::'", "'[*?]'"])
    queries.push('SELECT id, ' + fn + '(label, ' + needle + ') FROM samples ORDER BY id');
}
for (const separator of ["','", "'::'", "''", "'🦆'", 'NULL']) {
  for (const index of [-20, -3, -2, -1, 0, 1, 2, 3, 20]) {
    queries.push(`SELECT id, SPLIT_PART(label, ${separator}, ${index}) FROM samples ORDER BY id`);
  }
}
for (const fn of ['DATE_DIFF', 'DATEDIFF']) {
  for (const unit of ['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']) {
    const diff = (start, end) => `${fn}('${unit}', ${start}, ${end})`;
    queries.push(
      `SELECT id, ${diff('start_day', 'end_day')}, ${diff('end_day', 'start_day')} FROM samples ORDER BY id`,
      `SELECT ${diff("DATE '1969-12-25'", "DATE '1970-01-01'")}, ${diff("DATE '2024-02-29'", "DATE '2023-02-28'")}`,
      `SELECT ${diff("TIMESTAMP '1969-12-31 23:59:59.999999'", "TIMESTAMP '1970-01-01 00:00:00'")}, ${diff("TIMESTAMP '2001-08-08 02:00:00'", "TIMESTAMP '2001-08-01 23:00:00'")}`,
    );
  }
}
try {
  for (const sql of [
    'CREATE TABLE sales (id INTEGER PRIMARY KEY, region VARCHAR, revenue INTEGER, orders INTEGER, entered VARCHAR)',
    "INSERT INTO sales VALUES (1,'north',5,2,'2025-09-08'), (2,'south',7,4,'2026-01-13'), (3,'north',-17,3,'2026-01-21'), (4,NULL,NULL,1,NULL), (5,'west',9,NULL,'2024-02-29')",
    'CREATE TABLE exclusions (region VARCHAR, orders INTEGER)',
    "INSERT INTO exclusions VALUES ('north', 2), ('north', 2), ('east', 4), (NULL, 1)",
    'CREATE TABLE samples (id INTEGER PRIMARY KEY, label VARCHAR, start_day DATE, end_day DATE)',
    `INSERT INTO samples VALUES
      (1, 'Paris', '1969-12-31', '1970-01-01'),
      (2, 'paris', '1960-03-01', '1960-03-07'),
      (3, 'a::b::::c::', '1999-12-31', '2000-01-08'),
      (4, ',a,,b,', '2024-02-29', '2024-03-01'),
      (5, '🦆é🦆山', '2020-01-01', '2020-01-01'),
      (6, '[*?][a-z]', '2000-02-29', '2001-02-28'),
      (7, '', '2025-03-08', NULL),
      (8, NULL, NULL, '2025-12-31'),
      (9, '🦆', '1969-12-30', '1970-01-05')`,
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
    assert.deepEqual(sqliteRows(translated), await duckRows(sql), sql + ' -> ' + translated);
  }
  // Pass through unresolved wildcards, including a projected window alias on either side.
  const wildcardQueries = [
    'SELECT s.*, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM sales s QUALIFY rn <= 2 ORDER BY id',
    'SELECT ROW_NUMBER() OVER (ORDER BY id) AS rn, *, revenue + 1 AS total FROM sales QUALIFY rn > 1 ORDER BY id',
  ];
  for (const sql of wildcardQueries) {
    const [translated] = transpile(sql, { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise' });
    const expected = await connection.runAndReadAll(sql);
    assert.deepEqual(
      sqlite
        .prepare(translated)
        .columns()
        .map((column) => column.name),
      expected.columnNames(),
    );
    assert.deepEqual(
      sqliteRows(translated),
      expected.getRowsJS().map((row) => row.map(comparable)),
      sql,
    );
  }
  console.log(wildcardQueries.length + ' wildcard QUALIFY queries match in column names, order and values.');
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
    assert.deepEqual(await duckRows(translated), sqliteRows(sql), sql + ' -> ' + translated);
  }
  console.log(reverse.length + ' SQLite queries agree with their DuckDB translations.');
  console.log(queries.length + ' DuckDB queries agree with their SQLite translations.');
} finally {
  sqlite.close();
  connection.closeSync();
  duck.closeSync();
}
