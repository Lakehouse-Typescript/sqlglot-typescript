import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { UnsupportedError, parseOne } from 'sqlglot-typescript';
import { execute, executeRows } from 'sqlglot-typescript/executor';

const db = new DatabaseSync(':memory:');
const arrays = typeof db.prepare('SELECT 1').setReturnArrays === 'function';
db.close();

const join = 'FROM orders o LEFT JOIN receipts r ON r.id = o.id ORDER BY o.id';
const tables = { orders: [{ id: 1 }, { id: 2 }], receipts: [{ id: 2 }] };

test('numbered parameters keep their slots through repeats, gaps and anonymous bindings', () => {
  const sql = "SELECT ?2 AS b, ?1 AS a, ?2 AS again, ? AS c, '?4' AS literal";
  const options = { read: 'sqlite', parameters: [10, 'two', 30] };
  assert.deepEqual(execute(sql, options), [{ b: 'two', a: 10, again: 'two', c: 30, literal: '?4' }]);
  assert.deepEqual(execute('SELECT ?2 AS b, ? AS c', options), [{ b: 'two', c: 30 }]);
  if (arrays) assert.deepEqual(executeRows(sql, options).rows, [['two', 10, 'two', 30, '?4']]);
});

test('object results catch repeated names before losing an unmatched left ID', () => {
  for (const projection of ['o.id, r.id', 'o.*, r.*', 'o.id AS k, r.id AS k']) {
    assert.throws(
      () => execute('SELECT ' + projection + ' ' + join, { tables }),
      (error) => {
        assert.ok(error instanceof UnsupportedError);
        assert.match(error.message, /Duplicate result column.*unique aliases/);
        assert.equal(error.message.includes('executeRows'), arrays);
        return true;
      },
    );
  }
  assert.throws(() => execute('SELECT ? AS id, ? AS id', { parameters: [1, 2] }), UnsupportedError);
  assert.deepEqual(execute('SELECT o.id AS order_id, r.id AS receipt_id ' + join, { tables }), [
    { order_id: 1, receipt_id: null },
    { order_id: 2, receipt_id: 2 },
  ]);
  assert.deepEqual(execute('SELECT 1 AS id, 2 AS ID'), [{ id: 1, ID: 2 }]);
  assert.deepEqual(execute('SELECT * FROM orders JOIN receipts USING (id)', { tables }), [{ id: 2 }]);
});

test('positional results preserve repeated names, nulls and empty result metadata', () => {
  if (!arrays) {
    assert.throws(() => executeRows('SELECT 1'), /SQLite array results/);
    assert.deepEqual(execute('SELECT 1 AS id, 2 AS id WHERE 0'), []);
    return;
  }
  assert.deepEqual(executeRows(parseOne('SELECT o.*, r.* ' + join), { tables }), {
    columns: ['id', 'id'],
    rows: [
      [1, null],
      [2, 2],
    ],
  });
  const sql = 'SELECT ? AS amount, ? AS amount WHERE ?';
  const parameters = [9007199254740993n, -10n, 1];
  assert.deepEqual(executeRows(sql, { parameters, readBigInts: true }), {
    columns: ['amount', 'amount'],
    rows: [[9007199254740993n, -10n]],
  });
  parameters[2] = 0;
  assert.deepEqual(executeRows(sql, { parameters }), { columns: ['amount', 'amount'], rows: [] });
  assert.throws(() => execute(sql, { parameters }), /Duplicate result column "amount"/);
});
