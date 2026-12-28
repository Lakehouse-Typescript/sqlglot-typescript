import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateTypes, buildScope, exp, Expression, lineage, parseOne, qualify } from 'sqlglot-typescript';

test('named arguments expose only their values to scope, qualification and lineage', () => {
  for (const [read, op] of [
    ['duckdb', ':='],
    ['postgres', ':='],
    ['postgres', '=>'],
    ['snowflake', '=>'],
    ['bigquery', '=>'],
  ]) {
    const sql = `SELECT fn(id, customer ${op} name, price ${op} price * units) AS payload FROM orders o`;
    const options = { read, schema: { orders: { id: 'INT', name: 'TEXT', price: 'INT', units: 'INT' } } };
    const fields = ['id', 'name', 'price', 'units'];
    const tree = parseOne(sql, read);
    const before = tree.dump();
    for (const source of [tree, tree.copy(), Expression.load(before)]) {
      assert.deepEqual(
        buildScope(source, options).root.columns.map((c) => c.name),
        fields,
      );
      assert.deepEqual(
        lineage('payload', source, { read }).leaves,
        fields.map((c) => 'orders.' + c),
      );
      const qualified = qualify(source, options);
      assert.equal(
        qualified.sql(read),
        `SELECT FN(o.id, customer ${op} o.name, price ${op} o.price * o.units) AS payload FROM orders AS o`,
      );
      assert.deepEqual(
        lineage(0, qualified, options).leaves,
        fields.map((c) => 'orders.' + c),
      );
    }
    assert.deepEqual(tree.dump(), before);
    const typed = annotateTypes(tree, options);
    const named = typed.find(exp.Func).expressions[2];
    assert.ok(named.left instanceof exp.Identifier);
    assert.equal(named.left.type, undefined);
    assert.equal(named.right.type, 'INT');
  }
});

test('quoted labels and nested named arguments survive a projected write', () => {
  const sql = `INSERT INTO archive (payload) SELECT struct_pack("Order ID" := /* key */ id,
    customer := struct_pack("display name" := name, active := true)) FROM orders`;
  const options = { read: 'duckdb', schema: { orders: ['id', 'name'] } };
  assert.deepEqual(lineage('payload', sql, options).leaves, ['orders.id', 'orders.name']);
  const qualified = qualify(sql, options);
  assert.match(qualified.sql('duckdb'), /"Order ID" := \/\* key \*\/ orders\.id/);
  assert.match(qualified.sql('bigquery'), /`display name` := orders\.name/);
  assert.deepEqual(lineage('payload', qualified.sql('duckdb'), options).leaves, ['orders.id', 'orders.name']);
});

test('named values retain JSON inputs, lambda captures and validation', () => {
  const sql = `SELECT struct_pack(tag := payload -> 'tag',
    items := list_transform(xs, x -> struct_pack(cost := x * rate))) AS data FROM orders`;
  const options = { read: 'duckdb', schema: { orders: ['payload', 'xs', 'rate'] } };
  assert.deepEqual(lineage('data', sql, options).leaves, ['orders.payload', 'orders.xs', 'orders.rate']);
  assert.match(qualify(sql, options).sql('duckdb'), /cost := x \* orders\.rate/);
  const missing = sql.replace('x * rate', 'x * missing');
  assert.throws(() => lineage('data', missing, options), /Unknown column missing/);
  assert.throws(() => qualify(missing, options), /Unknown column missing/);
});

test('table function options stay local while comparisons keep both input columns', () => {
  const sql = "SELECT * FROM read_csv('orders.csv', header => true, delim => ';')";
  assert.deepEqual(buildScope(sql, { read: 'duckdb' }).root.columns, []);
  assert.equal(
    qualify(sql, { read: 'duckdb' }).sql(),
    sql.replace('read_csv', 'READ_CSV').replace('true', 'TRUE'),
  );
  const comparison = 'SELECT f(price = discount, amount => total) AS result FROM orders';
  assert.deepEqual(lineage(0, comparison, { read: 'postgres' }).leaves, [
    'orders.price',
    'orders.discount',
    'orders.total',
  ]);
});
