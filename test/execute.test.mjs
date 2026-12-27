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
