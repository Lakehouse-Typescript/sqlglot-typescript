import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOne,
  findTables,
  qualify,
  optimize,
  simplify,
  lineage,
  MappingSchema,
  SchemaError,
  OptimizeError,
  exp,
} from '../dist/index.js';

const schema = {
  sales: {
    orders: { id: 'BIGINT', customer_id: 'INT', quantity: 'INT', price: 'DECIMAL(10,2)' },
    customers: { id: 'INT', name: 'TEXT' },
  },
};
const query = `WITH revenue AS (
  SELECT customer_id, SUM(quantity * price) AS amount
  FROM sales.orders GROUP BY customer_id
) SELECT c.name, r.amount AS total
FROM revenue AS r JOIN sales.customers AS c ON r.customer_id = c.id`;

test('table discovery respects nested CTE visibility, shadowing and physical names', () => {
  assert.deepEqual([...findTables(query)].sort(), ['sales.customers', 'sales.orders']);
  assert.deepEqual([...findTables('WITH t AS (SELECT * FROM t) SELECT * FROM t')], ['t']);
  assert.deepEqual(
    [...findTables('WITH q AS (SELECT a FROM t) SELECT q.a FROM q JOIN db.q AS r ON q.a=r.a')].sort(),
    ['db.q', 't'],
  );
  assert.deepEqual(
    [...findTables('SELECT * FROM x JOIN (WITH x AS (SELECT 1) SELECT * FROM x) y ON TRUE')],
    ['x'],
  );
  assert.deepEqual(
    [...findTables('WITH RECURSIVE r AS (SELECT 1 UNION ALL SELECT * FROM r) SELECT * FROM r')],
    [],
  );
  assert.deepEqual([...findTables('INSERT INTO target SELECT * FROM input')].sort(), ['input', 'target']);
});

test('nested WITH clauses respect the declaration order at each level', () => {
  const nested = 'WITH c AS (WITH x AS (SELECT * FROM c) SELECT * FROM x) SELECT * FROM c';
  assert.deepEqual([...findTables(nested)], ['c']);
  assert.deepEqual([...findTables(nested.replace('WITH c', 'WITH RECURSIVE c'))], []);
  assert.deepEqual(
    [
      ...findTables(`WITH a AS (SELECT * FROM t),
      b AS (WITH x AS (SELECT * FROM a JOIN c ON TRUE) SELECT * FROM x),
      c AS (SELECT * FROM u) SELECT * FROM b`),
    ].sort(),
    ['c', 't', 'u'],
  );
  assert.deepEqual([...findTables('WITH 1 AS x SELECT * FROM x', { read: 'clickhouse' })], ['x']);
});

test('CTE names hide source references and preserve physical write targets', () => {
  for (const sql of [
    'INSERT INTO dst SELECT * FROM src',
    'SELECT * INTO dst FROM src',
    'UPDATE dst SET id = src.id FROM src',
    'DELETE FROM dst USING src WHERE dst.id = src.id',
    'MERGE INTO dst USING src ON dst.id = src.id WHEN MATCHED THEN DELETE',
  ]) {
    const query = 'WITH dst AS (SELECT * FROM input), src AS (SELECT * FROM dst) ' + sql;
    assert.deepEqual([...findTables(query)].sort(), ['dst', 'input'], sql);
  }
});

test('column lineage follows projections through CTEs and joins without mutating the tree', () => {
  const ast = parseOne(query);
  const before = ast.sql();
  const result = lineage('total', ast, { schema });
  assert.deepEqual(result.leaves, ['sales.orders.quantity', 'sales.orders.price']);
  assert.deepEqual(lineage('name', ast, { schema }).leaves, ['sales.customers.name']);
  assert.equal(result.expression.alias, 'total');
  assert.equal(result.downstream[0].name, 'r.amount');
  assert.equal(ast.sql(), before);
  assert.deepEqual(lineage('total', 'CREATE VIEW v AS ' + query, { schema }).leaves, result.leaves);
  assert.deepEqual(lineage('total', 'INSERT INTO t ' + query, { schema }).leaves, result.leaves);
});

test('nested stars, unions, explicit column names, correlated subqueries and external sources', () => {
  const all = lineage(null, 'WITH x AS (SELECT * FROM sales.orders) SELECT x.* FROM x', { schema });
  assert.deepEqual([...all.keys()], ['id', 'customer_id', 'quantity', 'price']);
  assert.deepEqual(all.get('price').leaves, ['sales.orders.price']);
  assert.deepEqual(
    lineage('v', 'WITH x(v) AS (SELECT a FROM foo UNION ALL SELECT b FROM bar) SELECT v FROM x').leaves,
    ['foo.a', 'bar.b'],
  );
  assert.deepEqual(
    lineage('a', 'SELECT a FROM z', { sources: { z: 'SELECT * FROM y', y: 'SELECT orig AS a FROM x' } })
      .leaves,
    ['x.orig'],
  );
  assert.deepEqual(
    lineage('n', 'SELECT (SELECT max(o.amount) FROM orders o WHERE o.id=u.id) AS n FROM users u').leaves,
    ['orders.amount'],
  );
  assert.deepEqual(lineage('id', 'SELECT id FROM a JOIN b USING (id)').leaves, ['a.id', 'b.id']);
  assert.deepEqual(lineage('n', 'SELECT 1 AS n').leaves, []);
  assert.throws(() => lineage('a', 'SELECT a FROM z', { sources: { z: 'SELECT a FROM z' } }), /Circular/);
  assert.throws(() => lineage('id', 'SELECT id FROM a JOIN b ON a.id=b.id'), /Ambiguous/);
  assert.throws(() => lineage('missing', query), OptimizeError);
});

test('schema resolution handles suffixes, expansion, projection aliases and validation', () => {
  const mapping = new MappingSchema(schema);
  assert.equal(mapping.getColumnType('orders', 'PRICE'), 'DECIMAL(10,2)');
  assert.equal(mapping.getColumnType('orders', 'other'), 'UNKNOWN');
  mapping.addTable('old.orders', ['id', 'cost']);
  assert.throws(() => mapping.get('orders'), SchemaError);
  assert.equal(
    qualify('SELECT * FROM sales.customers AS c', { schema }).sql(),
    'SELECT c.id, c.name FROM sales.customers AS c',
  );
  assert.equal(
    qualify('SELECT * EXCEPT (price, quantity) FROM sales.orders', { schema }).sql(),
    'SELECT orders.id, orders.customer_id FROM sales.orders',
  );
  assert.equal(
    qualify('SELECT name AS n FROM sales.customers ORDER BY n', { schema }).sql(),
    'SELECT customers.name AS n FROM sales.customers ORDER BY n',
  );
  assert.throws(() => qualify('SELECT unknown FROM sales.orders', { schema }), /Unknown column/);
  assert.throws(
    () => qualify('SELECT id FROM sales.orders o JOIN sales.customers c ON o.customer_id=c.id', { schema }),
    /Ambiguous/,
  );
});

test('optimizer folds exact arithmetic, respects SQL NULL and leaves source intact', () => {
  const q = parseOne('SELECT id, 3 * 4 AS size FROM sales.orders WHERE 1 = 1 AND price > 1 + 2');
  const optimized = optimize(q, { schema });
  assert.equal(optimized.sql(), 'SELECT orders.id, 12 AS size FROM sales.orders WHERE orders.price > 3');
  assert.ok(q.find(exp.Mul));
  assert.equal(
    simplify('SELECT NULL AND TRUE, NULL OR FALSE, NULL = NULL, 1 / 0').sql(),
    'SELECT NULL, NULL, NULL = NULL, 1 / 0',
  );
  assert.equal(simplify('SELECT 9007199254740991 + 1').sql(), 'SELECT 9007199254740991 + 1');
  assert.equal(simplify('SELECT 1 WHERE TRUE').sql(), 'SELECT 1');
});

test('schema-aware indexing preserves JSON offsets and follows projected array aliases', async () => {
  const { annotateTypes, transpile } = await import('../dist/index.js');
  const query = 'WITH c AS (SELECT nums AS xs, j FROM t) SELECT xs[1], j[1] FROM c';
  const options = { schema: { t: { nums: 'INT[]', j: 'JSON' } }, read: 'duckdb', write: 'bigquery' };
  assert.equal(
    transpile(query, options)[0],
    'WITH c AS (SELECT nums AS xs, j FROM t) SELECT xs[0], j[1] FROM c',
  );
  const typed = annotateTypes(query, options);
  assert.equal(typed.find(exp.Bracket).type, 'INT');
  assert.equal(typed.find(exp.Column).type, 'INT[]');
  assert.equal(
    transpile('SELECT arr[1] FROM t', { read: 'duckdb', write: 'bigquery' })[0],
    'SELECT arr[1] FROM t',
  );
});

test('qualification keeps statement targets, RETURNING and explicit CTE column names', () => {
  const source = parseOne(
    'WITH src(k) AS (SELECT id FROM sales.orders) INSERT INTO dest (k) SELECT k FROM src WHERE TRUE RETURNING k',
  );
  const optimized = optimize(source, { schema });
  assert.ok(optimized instanceof exp.Insert);
  assert.equal(
    optimized.sql(),
    'WITH src(k) AS (SELECT orders.id FROM sales.orders) INSERT INTO dest (k) SELECT src.k FROM src RETURNING k',
  );
  assert.equal(optimized.child('with').parent, optimized);
  assert.deepEqual(lineage('k', optimized, { schema }).leaves, ['sales.orders.id']);
  assert.ok(source.find(exp.Where));
  assert.equal(
    optimize('CREATE TABLE out_table AS SELECT id, 2 * 3 AS n FROM sales.orders', { schema }).sql(),
    'CREATE TABLE out_table AS SELECT orders.id, 6 AS n FROM sales.orders',
  );
  assert.equal(
    qualify('WITH src(k) AS (SELECT id FROM sales.orders) SELECT * FROM src', { schema }).sql(),
    'WITH src(k) AS (SELECT orders.id FROM sales.orders) SELECT src.k FROM src',
  );
  assert.equal(
    qualify(
      'WITH x AS (SELECT id FROM sales.orders) INSERT INTO dest WITH y AS (SELECT id FROM x) SELECT * FROM y',
      { schema },
    ).sql(),
    'WITH x AS (SELECT orders.id FROM sales.orders) INSERT INTO dest WITH y AS (SELECT x.id FROM x) SELECT y.id FROM y',
  );
});
