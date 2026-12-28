import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { execute } from '../dist/executor.js';
import { optimize, transpile } from '../dist/index.js';

const tables = {
  orders: [
    { id: 1, qty: 2, price: 10 },
    { id: 1, qty: 1, price: 15 },
    { id: 2, qty: 1, price: 20 },
  ],
  customers: [
    { id: 1, name: 'A' },
    { id: 2, name: "O'Neill" },
  ],
};

test('execution binds row values, parameters, booleans, NULL and bigints', () => {
  const sql =
    'SELECT name, SUM(qty * price) AS total FROM orders o JOIN customers c ON c.id=o.id WHERE price >= ? GROUP BY name ORDER BY total DESC';
  assert.deepEqual(execute(sql, { tables, parameters: [10] }), [
    { name: 'A', total: 35 },
    { name: "O'Neill", total: 20 },
  ]);
  assert.deepEqual(execute('SELECT * FROM t', { tables: { t: [] }, schema: { t: { a: 'int' } } }), []);
  assert.deepEqual(
    execute('SELECT flag, text FROM t ORDER BY flag', {
      tables: { t: [{ flag: true, text: 'a' }, { flag: false }] },
    }),
    [
      { flag: 0, text: null },
      { flag: 1, text: 'a' },
    ],
  );
  assert.deepEqual(
    execute('SELECT id FROM t', { tables: { t: [{ id: 9999999999999999n }] }, readBigInts: true }),
    [{ id: 9999999999999999n }],
  );
  assert.throws(() => execute('DELETE FROM orders', { tables }), /one query/);
  assert.throws(() => execute('SELECT 1; SELECT 2'), /one query/);
});

test('generated SQL preserves rows under transformations and dialect changes', () => {
  const input = 'SELECT `id`, IFNULL(qty, 1) AS n FROM orders WHERE TRUE AND qty > 1 + 0 ORDER BY id LIMIT 5';
  const [output] = transpile(input, { read: 'mysql', write: 'sqlite' });
  const expected = [{ id: 1, n: 2 }];
  assert.deepEqual(execute(output, { tables }), expected);
  assert.deepEqual(execute(optimize(output), { tables }), expected);
});

test('CLI supports arguments, stdin, tables, lineage and parse errors', () => {
  const cli = (...args) =>
    execFileSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8' }).trim();
  assert.equal(
    cli('-r', 'postgres', '-w', 'mysql', 'SELECT a::text FROM t'),
    'SELECT CAST(a AS CHAR) FROM t',
  );
  assert.deepEqual(JSON.parse(cli('--tables', 'WITH x AS (SELECT * FROM t) SELECT * FROM x')), ['t']);
  assert.deepEqual(JSON.parse(cli('--lineage', 'cost', 'SELECT qty * price AS cost FROM orders')), [
    'orders.qty',
    'orders.price',
  ]);
  const stdin = spawnSync(process.execPath, ['dist/cli.js', '-p'], {
    input: 'SELECT id FROM t',
    encoding: 'utf8',
  });
  assert.equal(stdin.stdout, 'SELECT\n  id\nFROM t\n');
  const invalid = spawnSync(process.execPath, ['dist/cli.js', 'SELECT ('], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr)[0].line, 1);
});

test('QUALIFY translation filters before ordering and limiting, preserving projected names', () => {
  const sql =
    'SELECT id, price FROM orders QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY price DESC) = 1 ORDER BY price DESC LIMIT 1';
  const [translated] = transpile(sql, { read: 'snowflake', write: 'sqlite', unsupportedLevel: 'raise' });
  assert.deepEqual(execute(translated, { tables }), [{ id: 2, price: 20 }]);
  assert.deepEqual(
    execute('SELECT id, ROW_NUMBER() OVER (ORDER BY price) AS n FROM orders QUALIFY n = 1', { tables }),
    [{ id: 1, n: 1 }],
  );
});

test('mixed set operations preserve the source precedence on SQLite', () => {
  const mixed = 'SELECT 1 AS id UNION SELECT 2 AS id INTERSECT SELECT 3 AS id';
  assert.deepEqual(execute(mixed, { read: 'postgres' }), [{ id: 1 }]);
  assert.deepEqual(execute(mixed, { read: 'sqlite' }), []);
  assert.equal(
    transpile(mixed, { read: 'sqlite', write: 'postgres' })[0],
    '(SELECT 1 AS id UNION SELECT 2 AS id) INTERSECT SELECT 3 AS id',
  );
  assert.equal(
    transpile(mixed, { read: 'postgres', write: 'postgres' })[0],
    'SELECT 1 AS id UNION (SELECT 2 AS id INTERSECT SELECT 3 AS id)',
  );
});

test('schema-aware QUALIFY preserves wildcard output without exposing helper columns', () => {
  const query =
    'SELECT * FROM orders QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY price DESC) = 1 ORDER BY id';
  const expected = [
    { id: 1, qty: 1, price: 15 },
    { id: 2, qty: 1, price: 20 },
  ];
  const options = { read: 'snowflake', write: 'sqlite', unsupportedLevel: 'raise' };
  assert.throws(() => transpile(query, options), /wildcard/);
  const [sql] = transpile(query, { ...options, schema: { orders: ['id', 'qty', 'price'] } });
  assert.deepEqual(execute(sql, { tables }), expected);
  assert.deepEqual(execute(query, { read: 'snowflake', tables }), expected);
  assert.deepEqual(
    execute('WITH q AS (SELECT * FROM orders) ' + query.replace('FROM orders', 'FROM q'), { tables }),
    expected,
  );
});

test('division follows the source dialect through parsing, optimization and serialization', async () => {
  const { parseOne, Expression } = await import('../dist/index.js');
  const read = 'duckdb';
  const sql =
    'SELECT id, price / qty AS ratio, price // qty AS truncated, 100 * qty / price AS pct FROM orders ORDER BY id';
  const rows = [
    { id: 1, price: 5, qty: 2 },
    { id: 2, price: -7, qty: 4 },
    { id: 3, price: null, qty: 4 },
  ];
  const expected = [
    { id: 1, ratio: 2.5, truncated: 2, pct: 40 },
    { id: 2, ratio: -1.75, truncated: -1, pct: -400 / 7 },
    { id: 3, ratio: null, truncated: null, pct: null },
  ];
  const parsed = parseOne(sql, read);
  for (const tree of [parsed, Expression.load(parsed.dump()), optimize(parsed)])
    assert.deepEqual(
      execute(tree, {
        tables: { orders: rows },
        schema: { orders: { id: 'INT', price: 'INT', qty: 'INT' } },
      }),
      expected,
    );
  assert.deepEqual(execute('SELECT 5 / 2 AS x, 20 / (5 / 2) AS y', { read }), [{ x: 2.5, y: 8 }]);
  assert.deepEqual(execute('SELECT 5 / 2 AS x', { read: 'sqlite' }), [{ x: 2 }]);
  assert.deepEqual(transpile('SELECT 5 / 2, -5 / 2', { read: 'postgres', write: 'duckdb' }), [
    'SELECT 5 // 2, -5 // 2',
  ]);
  assert.deepEqual(
    transpile('SELECT price / qty FROM orders', {
      read: 'postgres',
      write: 'duckdb',
      schema: { orders: { price: 'INT', qty: 'INT' } },
    }),
    ['SELECT price // qty FROM orders'],
  );
  assert.throws(
    () =>
      transpile('SELECT price / qty FROM orders', {
        read: 'postgres',
        write: 'duckdb',
        unsupportedLevel: 'raise',
      }),
    /operand types/,
  );
  for (const expr of ['5 / 0', '5 / (0)', '5 // (-0)'])
    assert.throws(() => execute('SELECT ' + expr, { read }), /division by zero/);
});

test('DuckDB aggregate dimensions, wildcard exclusion and ORDER BY ALL execute on SQLite', () => {
  const read = 'duckdb';
  const sql =
    'SELECT id, SUM(price) / SUM(qty) AS mean, COUNTIF(qty > 1) AS n FROM orders GROUP BY ALL ORDER BY ALL DESC';
  assert.deepEqual(execute(sql, { tables, read }), [
    { id: 2, mean: 20, n: 0 },
    { id: 1, mean: 25 / 3, n: 1 },
  ]);
  assert.deepEqual(execute('SELECT SUM(qty) AS n FROM orders GROUP BY ALL', { read, tables }), [{ n: 4 }]);
  assert.deepEqual(
    execute('SELECT * EXCLUDE (price) FROM orders GROUP BY ALL ORDER BY ALL', { read, tables }),
    [
      { id: 1, qty: 1 },
      { id: 1, qty: 2 },
      { id: 2, qty: 1 },
    ],
  );
  assert.throws(
    () =>
      transpile('SELECT * EXCLUDE (price) FROM orders', { read, write: 'sqlite', unsupportedLevel: 'raise' }),
    /schema/,
  );
  assert.throws(
    () =>
      transpile('SELECT * FROM orders GROUP BY ALL', { read, write: 'sqlite', unsupportedLevel: 'raise' }),
    /wildcard/,
  );
  assert.deepEqual(execute('SELECT COUNTIF(NULL) AS n', { read }), [{ n: null }]);
  assert.deepEqual(execute('SELECT 3 AS x UNION ALL SELECT 2 AS x ORDER BY ALL', { read }), [
    { x: 2 },
    { x: 3 },
  ]);
  assert.deepEqual(
    execute('SELECT id FROM orders QUALIFY ROW_NUMBER() OVER (ORDER BY price) = 1 ORDER BY ALL', {
      read,
      tables,
    }),
    [{ id: 1 }],
  );
});

test('conditional counts, safe arithmetic and calendar expressions use native SQLite operations', () => {
  assert.deepEqual(
    execute(
      'SELECT COUNTIF(qty > 1) AS n, SAFE_DIVIDE(5, 2) AS ratio, SAFE_DIVIDE(3, 0) AS empty FROM orders',
      { read: 'bigquery', tables },
    ),
    [{ n: 1, ratio: 2.5, empty: null }],
  );
  assert.deepEqual(
    execute(
      "SELECT DATE_TRUNC('month', TIMESTAMP '2026-12-28 17:34:55') AS m, EXTRACT(YEAR FROM DATE '2026-12-28') AS y",
      { read: 'postgres' },
    ),
    [{ m: '2026-12-01 00:00:00', y: 2026 }],
  );
  assert.deepEqual(execute("SELECT DATE_TRUNC(DATE '2026-02-12', MONTH) AS m", { read: 'bigquery' }), [
    { m: '2026-02-01' },
  ]);
  assert.deepEqual(
    execute('SELECT EXTRACT(MONTH FROM created) AS m FROM orders', {
      read: 'duckdb',
      tables: { orders: [{ created: '2026-02-12' }, { created: null }] },
    }),
    [{ m: 2 }, { m: null }],
  );
  assert.throws(
    () => execute("SELECT DATE_TRUNC('millennium', created) FROM orders", { read: 'postgres', tables }),
    /date part/,
  );
  const messages = [];
  transpile("SELECT DATE_TRUNC('millennium', created) FROM orders", {
    read: 'postgres',
    write: 'sqlite',
    onWarning: (m) => messages.push(m),
  });
  assert.equal(messages.length, 1);
});
