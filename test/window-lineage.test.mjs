import assert from 'node:assert/strict';
import test from 'node:test';
import { lineage, OptimizeError, parseOne } from 'sqlglot-typescript';

test('named, inherited and inline windows have the same column dependencies', () => {
  const measure = (over, windows = '') =>
    `SELECT sum(amount) OVER ${over} AS total, id FROM orders ${windows}`;
  const inline = measure('(PARTITION BY region ORDER BY ts ROWS BETWEEN lookback PRECEDING AND CURRENT ROW)');
  const expected = ['orders.amount', 'orders.region', 'orders.ts', 'orders.lookback'];
  const order = 'ORDER BY ts ROWS BETWEEN lookback PRECEDING AND CURRENT ROW';
  for (const sql of [
    inline,
    measure('w', `WINDOW w AS (PARTITION BY region ${order}), unused AS (ORDER BY customer)`),
    measure(`(base ${order})`, 'WINDOW base AS (PARTITION BY region)'),
    measure('W', `WINDOW base AS (PARTITION BY region), w AS (base ${order})`),
    measure('"window name"', `WINDOW "window name" AS (PARTITION BY region ${order})`),
  ]) {
    const tree = parseOne(sql);
    const before = tree.dump();
    const all = lineage(null, tree);
    assert.deepEqual(all.get('total').leaves, expected, sql);
    assert.deepEqual(all.get('id').leaves, ['orders.id']);
    assert.deepEqual(tree.dump(), before);
  }
});

test('each query resolves its own windows through aliases, writes and joins', () => {
  const sql = `INSERT INTO report (rolling)
    WITH daily AS (
      SELECT SUM(o.amount) OVER w AS net, o.ts AS day
      FROM orders o JOIN stores s ON s.id = o.store_id
      WINDOW w AS (PARTITION BY s.region)
    )
    SELECT MAX(net) OVER w + MIN(net) OVER w FROM daily WINDOW w AS (ORDER BY day)`;
  assert.deepEqual(lineage(0, sql).leaves, ['orders.amount', 'stores.region', 'orders.ts']);
  const star = 'SELECT * REPLACE (SUM(amount) OVER w AS amount) FROM orders WINDOW w AS (ORDER BY ts)';
  for (const schema of [undefined, { orders: ['amount', 'ts'] }]) {
    assert.deepEqual(lineage('amount', star, { schema }).leaves, ['orders.amount', 'orders.ts']);
  }
});

test('window references validate only the selected projection and respect permissive analysis', () => {
  const select = 'SELECT id, SUM(amount) OVER w AS total FROM orders ';
  for (const [windows, problem] of [
    ['', /Unknown window/i],
    ['WINDOW w AS (missing)', /Unknown window/i],
    ['WINDOW w AS (x), x AS (w)', /Cyclic window/i],
    ['WINDOW w AS (), W AS ()', /Ambiguous window/i],
  ]) {
    assert.deepEqual(lineage('id', select + windows).leaves, ['orders.id']);
    assert.throws(() => lineage('total', select + windows), { name: 'OptimizeError', message: problem });
    assert.deepEqual(lineage('total', select + windows, { validate: false }).leaves, ['orders.amount']);
  }
  const sql = select + 'WINDOW w AS (ORDER BY unknown_col)';
  assert.throws(() => lineage('total', sql, { schema: { orders: ['id', 'amount'] } }), OptimizeError);
});
