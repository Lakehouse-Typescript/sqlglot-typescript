import assert from 'node:assert/strict';
import test from 'node:test';
import {
  annotateTypes,
  Expression,
  Generator,
  lineage,
  parseOne,
  qualify,
  transpile,
  UnsupportedError,
} from 'sqlglot-typescript';
import { execute, executeRows } from 'sqlglot-typescript/executor';

const tables = {
  orders: [
    { price: 100, qty: 2, tax: 10 },
    { price: 15, qty: 2, tax: 5 },
    { price: null, qty: 4, tax: 2 },
  ],
};
const schema = { orders: { price: 'INT', qty: 'INT', tax: 'INT' } };
const options = { read: 'duckdb', schema, tables };
const sqlite = { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise', schema };
const expected = ['orders.price', 'orders.qty', 'orders.tax'];

test('a calculated order total traces through the earlier alias and executes in SQLite', () => {
  const sql = 'SELECT price * qty AS subtotal, subtotal + tax AS total FROM orders';
  const tree = parseOne(sql, 'duckdb');
  const original = tree.dump();
  const rows = [
    { subtotal: 200, total: 210 },
    { subtotal: 30, total: 35 },
    { subtotal: null, total: null },
  ];
  for (const input of [sql, tree, Expression.load(original)]) {
    const graph = lineage(null, input, options);
    assert.deepEqual(graph.get('total').leaves, expected);
    assert.equal(graph.get('total').downstream[0], graph.get('subtotal'));
    assert.deepEqual(
      annotateTypes(input, options).expressions.map((e) => e.type),
      ['INT', 'INT'],
    );
    const qualified = qualify(input, options);
    assert.equal(
      qualified.sql('duckdb'),
      'SELECT orders.price * orders.qty AS subtotal, subtotal + orders.tax AS total FROM orders',
    );
    assert.deepEqual(execute(input, { read: 'duckdb', tables }), rows);
    assert.deepEqual(execute(qualified, options), rows);
  }
  assert.deepEqual(lineage('total', sql, { read: 'duckdb' }).leaves, expected);
  const [translated] = transpile(sql, sqlite);
  assert.equal(translated, new Generator(sqlite).generate(tree));
  assert.deepEqual(execute(translated, { tables }), rows);
  assert.equal(tree.sql('duckdb'), sql);
  assert.deepEqual(tree.dump(), original);
});

test('alias chains retain precedence, quoted names, filters and numbered parameter slots', () => {
  const sql = `WITH src AS (SELECT * FROM orders WHERE qty >= ?)
    SELECT price + ? AS "Base cost", "BASE cost" * qty AS gross, gross - ? AS net
    FROM src WHERE net > ? ORDER BY net`;
  const parameters = [2, 3, 5, 40];
  const tree = parseOne(sql, options);
  const [translated, again] = transpile(sql + ';' + sql, sqlite);
  assert.equal(translated, again);
  assert.match(translated, /\?1.*\?2.*\?2.*\?3.*\?4/);
  for (const input of [
    sql,
    tree,
    Expression.load(tree.dump()),
    qualify(sql, options),
    parseOne(translated, 'sqlite'),
  ]) {
    assert.deepEqual(execute(input, { ...options, parameters }), [
      { 'Base cost': 103, gross: 206, net: 201 },
    ]);
  }
  for (const [expr, values, row] of [
    ['? AS a, a+a AS b', [6], { a: 6, b: 12 }],
    ['$2 AS a, a+$1 AS b', [8, 3], { a: 3, b: 11 }],
    ['?2 AS a, a+?1 AS b', [8, 3], { a: 3, b: 11 }],
    ['? AS a, a+? AS b', [8, 3], { a: 8, b: 11 }],
    ['$1 AS a, a+? AS b', [8, 3], { a: 8, b: 11 }],
  ])
    assert.deepEqual(execute('SELECT ' + expr, { read: 'duckdb', parameters: values }), [row]);
});

test('source fields win over matching aliases and a nested query owns its names', () => {
  const sql = 'SELECT price + tax AS price, price * qty AS total FROM orders';
  assert.deepEqual(lineage('total', sql, options).leaves, ['orders.price', 'orders.qty']);
  assert.deepEqual(
    execute(sql, options).map((r) => r.total),
    [200, 30, null],
  );
  assert.deepEqual(lineage('total', sql, { read: 'duckdb' }).leaves, ['orders.price', 'orders.qty']);
  const shadow = 'SELECT tax AS price, price * qty AS total FROM orders';
  assert.deepEqual(lineage('total', shadow, options).leaves, ['orders.price', 'orders.qty']);
  assert.deepEqual(
    execute(shadow, options).map((r) => r.total),
    [200, 30, null],
  );
  const scoped = `SELECT price * qty AS base, base + tax AS total,
    (SELECT MAX(base) FROM extra) AS other FROM orders`;
  const local = {
    ...options,
    schema: { ...schema, extra: ['base'] },
    tables: { ...tables, extra: [{ base: 19 }] },
  };
  assert.deepEqual(lineage('other', scoped, local).leaves, ['extra.base']);
  assert.deepEqual(execute(scoped, local)[0], { base: 200, total: 210, other: 19 });
  const qualified = 'SELECT price AS p, orders.p AS real_p FROM orders';
  assert.throws(() => lineage('real_p', qualified, options), /Unknown column/);
  for (const read of ['postgres', 'sqlite', 'generic']) {
    assert.throws(
      () => qualify('SELECT price AS p, p + tax AS total FROM orders', { schema, read }),
      /Unknown column/,
    );
  }
  for (const query of ['SELECT p AS n, price AS p FROM orders', 'SELECT price AS p, p+1 AS p FROM orders']) {
    assert.throws(() => qualify(query, options), /Unknown column/);
  }
});

test('stars, CTEs, writes, aggregate aliases and windows keep the right projection slots', () => {
  const body = 'SELECT *, price * qty AS subtotal, subtotal + tax AS total FROM orders';
  const sql = 'WITH lines AS (' + body + ') SELECT SUM(total) AS gross, gross - SUM(tax) AS net FROM lines';
  assert.deepEqual(lineage('net', sql, options).leaves, expected);
  assert.deepEqual(lineage('income', 'INSERT INTO report (amount, income) ' + sql, options).leaves, expected);
  assert.deepEqual(execute(sql, options), [{ gross: 245, net: 228 }]);
  assert.deepEqual(execute(qualify(sql, options), options), [{ gross: 245, net: 228 }]);
  const window =
    'SELECT price * qty AS p, ROW_NUMBER() OVER (ORDER BY p) AS rn, rn + 1 AS next_rn FROM orders ORDER BY rn';
  assert.deepEqual(lineage('next_rn', window, options).leaves, ['orders.price', 'orders.qty']);
  assert.deepEqual(executeRows(window, options).rows, [
    [30, 1, 2],
    [200, 2, 3],
    [null, 3, 4],
  ]);
  assert.deepEqual(executeRows('SELECT 1 AS x, x, x+1 AS y', options), {
    columns: ['x', 'x', 'y'],
    rows: [[1, 1, 2]],
  });
});

test('strict translation protects volatile expressions, subqueries and explosive alias chains', () => {
  for (const expr of ['random()', 'uuid()', 'next_reading()', '(SELECT MAX(qty) FROM orders)']) {
    const sql = 'SELECT ' + expr + ' AS x, x AS y';
    assert.throws(() => transpile(sql, sqlite), UnsupportedError);
    const warnings = [];
    const [out] = transpile(sql, { ...sqlite, unsupportedLevel: 'warn', onWarning: (s) => warnings.push(s) });
    assert.equal(warnings.length, 1);
    assert.match(out, /, x AS y/);
  }
  const chain = [
    'price AS a0',
    ...Array.from({ length: 22 }, (_, i) => 'a' + i + ' + a' + i + ' AS a' + (i + 1)),
  ];
  const sql = 'SELECT ' + chain.join(', ') + ' FROM orders';
  assert.deepEqual(lineage('a22', sql, options).leaves, ['orders.price']);
  assert.throws(() => transpile(sql, sqlite), /chain/);
});
