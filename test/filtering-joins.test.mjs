import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateTypes, buildScope, exp, findTables, lineage, qualify } from '../dist/index.js';

const schema = {
  orders: { id: 'INT', customer: 'INT', total: 'DOUBLE' },
  blocked: { customer: 'INT', reason: 'TEXT' },
  active: { customer: 'INT', region: 'TEXT' },
};
const options = { read: 'duckdb', schema };

test('SEMI and ANTI retain both table dependencies and only the projected side’s columns', () => {
  for (const kind of ['SEMI', 'ANTI', 'LEFT SEMI', 'LEFT ANTI']) {
    for (const predicate of ['ON o.customer = b.customer', 'USING (customer)']) {
      const from = `FROM orders AS o ${kind} JOIN blocked AS b ${predicate}`;
      const sql = 'SELECT * ' + from;
      const fields = lineage(null, sql, options);
      assert.deepEqual([...fields.keys()], ['id', 'customer', 'total']);
      assert.deepEqual(fields.get('customer').leaves, ['orders.customer']);
      assert.deepEqual([...findTables(sql, options)], ['orders', 'blocked']);
      assert.equal(qualify(sql, options).sql(), 'SELECT o.id, o.customer, o.total ' + from);
      assert.deepEqual(lineage('customer', 'SELECT customer ' + from, options).leaves, ['orders.customer']);
      assert.deepEqual(lineage('*', sql).leaves, ['orders.*']);
      assert.throws(() => lineage('reason', sql, options), /Unknown projection/);
      for (const invalid of ['SELECT b.* ' + from, 'SELECT b.reason ' + from, sql + ' WHERE reason IS NULL'])
        assert.throws(() => qualify(invalid, options), /Unknown column/);
    }
  }
  assert.throws(
    () => qualify('SELECT * FROM orders SEMI JOIN blocked USING (id)', options),
    /Unknown column id/,
  );
});

test('join conditions can use hidden columns and later joins can reuse the alias', () => {
  const sql =
    'SELECT * FROM orders o ANTI JOIN blocked b ON o.customer = b.customer AND reason IS NOT NULL ' +
    'JOIN active b USING (customer)';
  const qualified = qualify(sql, options);
  assert.equal(
    qualified.sql(),
    'SELECT o.id, customer, o.total, b.region FROM orders AS o ANTI JOIN blocked AS b ' +
      'ON o.customer = b.customer AND NOT b.reason IS NULL JOIN active AS b USING (customer)',
  );
  assert.deepEqual(lineage('region', sql, options).leaves, ['active.region']);
  assert.deepEqual(lineage('customer', sql, options).leaves, ['orders.customer', 'active.customer']);
  const typed = annotateTypes(sql, options);
  assert.equal(typed.findAll(exp.Column).find((col) => col.name === 'reason').type, 'TEXT');
  assert.throws(
    () =>
      qualify(
        'SELECT * FROM orders o SEMI JOIN blocked b ON o.customer = b.customer ' +
          'JOIN active a ON b.customer = a.customer',
        options,
      ),
    /Unknown column b.customer/,
  );
});

test('derived, nested and correlated inputs remain available inside a filtering join', () => {
  const derived = 'SELECT * FROM orders ANTI JOIN (SELECT customer AS k FROM blocked) ON customer = k';
  assert.equal(
    qualify(derived, options).sql(),
    'SELECT orders.id, orders.customer, orders.total FROM orders ' +
      'ANTI JOIN (SELECT blocked.customer AS k FROM blocked) AS _q_1 ON orders.customer = _q_1.k',
  );
  const nested =
    'SELECT * FROM orders o SEMI JOIN blocked b JOIN active a ON b.customer = a.customer ' +
    'ON o.customer = b.customer';
  assert.deepEqual(qualify(nested, options).namedSelects, ['id', 'customer', 'total']);
  const correlated =
    'SELECT * FROM orders o ANTI JOIN blocked b ON o.customer = b.customer AND ' +
    'EXISTS (SELECT 1 FROM active a WHERE a.customer = b.customer)';
  assert.deepEqual(qualify(correlated, options).namedSelects, ['id', 'customer', 'total']);
  const cte = 'WITH ready AS (' + correlated + ') SELECT * FROM ready';
  assert.deepEqual(lineage('total', cte, options).leaves, ['orders.total']);
});

test('RIGHT SEMI and RIGHT ANTI keep the right operand and discard earlier merged keys', () => {
  for (const kind of ['RIGHT SEMI', 'RIGHT ANTI']) {
    const sql = `SELECT * FROM orders o JOIN active a USING (customer) ${kind} JOIN blocked b USING (customer)`;
    assert.deepEqual(buildScope(sql, { schema }).root.outputNames, ['customer', 'reason']);
    assert.deepEqual(lineage('customer', sql, { schema }).leaves, ['blocked.customer']);
    assert.deepEqual(qualify(sql, { schema }).namedSelects, ['customer', 'reason']);
  }
});
