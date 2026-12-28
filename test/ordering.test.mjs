import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, parseOne, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const tables = {
  t: [
    { id: 1, price: null },
    { id: 2, price: 7 },
    { id: 3, price: 3 },
  ],
};
const read = 'duckdb';
const unsupportedLevel = 'raise';

test('QUALIFY carries each projected column through a wildcard exactly once without a schema', () => {
  const rank = 'ROW_NUMBER() OVER (ORDER BY id) AS rn';
  for (const [projection, names, row] of [
    [`t.*, ${rank}`, 'id, price, rn', { id: 2, price: 7, rn: 2 }],
    [`${rank}, *, price + 1 AS total`, 'rn, id, price, total', { rn: 2, id: 2, price: 7, total: 8 }],
  ]) {
    const sql = `SELECT ${projection} FROM t QUALIFY rn = 2 ORDER BY id`;
    const [translated] = transpile(sql, { read, write: 'sqlite', unsupportedLevel });
    // Explicit arity catches repeated names that would collapse in an object row.
    assert.deepEqual(execute(`WITH q(${names}) AS (${translated}) SELECT * FROM q`, { tables }), [row]);
  }
});

test('positional NULL ordering tests the selected expression while keeping the sort position', () => {
  for (const write of ['mysql', 'tsql', 'fabric']) {
    for (const [projection, sort, ids] of [
      ['id, price', '2 NULLS LAST', [3, 2, 1]],
      ['id, price AS amount', '2 DESC NULLS FIRST', [1, 2, 3]],
      ['id, -price AS amount', '(2) ASC NULLS LAST', [2, 3, 1]],
      ['id, price + 1', '2 NULLS LAST, 1', [3, 2, 1]],
      ['price, t.*', '1 NULLS LAST', [3, 2, 1]],
    ]) {
      const tree = parseOne(`SELECT ${projection} FROM t ORDER BY ${sort}`, read);
      const before = tree.sql(read);
      const sql = Expression.load(tree.dump()).sql({ write, unsupportedLevel });
      assert.doesNotMatch(sql, /CASE WHEN \(?[12]\)? IS NULL/);
      const ordered =
        projection === 'price, t.*' ? `WITH q(amount, id, price) AS (${sql}) SELECT * FROM q` : sql;
      assert.deepEqual(
        execute(ordered, { read: 'sqlite', tables }).map((r) => r.id),
        ids,
        sql,
      );
      assert.equal(tree.sql(read), before);
    }
  }
});

test('ordinal NULL ordering resolves wildcard positions from a schema and flags unknown widths', () => {
  const sql = 'SELECT * FROM t ORDER BY 2 NULLS LAST';
  for (const write of ['mysql', 'tsql', 'fabric']) {
    const options = { read, write, unsupportedLevel };
    assert.throws(() => transpile(sql, options), /schema/);
    const [translated] = transpile(sql, { ...options, schema: { t: ['id', 'price'] } });
    assert.match(translated, /CASE WHEN t\.price IS NULL/);
    assert.deepEqual(
      execute(translated, { read: 'sqlite', tables }).map((r) => r.id),
      [3, 2, 1],
    );
    for (const query of [
      'SELECT * FROM (SELECT id, price FROM t) q ORDER BY 2 NULLS LAST',
      'WITH q AS (SELECT id, price FROM t) SELECT * FROM q ORDER BY 2 NULLS LAST',
    ]) {
      const [derived] = transpile(query, options);
      assert.match(derived, /CASE WHEN q\.price IS NULL/);
      assert.deepEqual(
        execute(derived, { read: 'sqlite', tables }).map((r) => r.id),
        [3, 2, 1],
      );
    }
    assert.throws(() => transpile('SELECT id FROM t ORDER BY 2 NULLS LAST', options), UnsupportedError);
    assert.throws(
      () => transpile('SELECT id, price + ? FROM t ORDER BY 2 NULLS LAST', options),
      UnsupportedError,
    );
    assert.throws(() => transpile('SELECT RANDOM() FROM t ORDER BY 1 NULLS LAST', options), /volatile/);
    assert.throws(
      () => transpile('SELECT id FROM t UNION ALL SELECT id FROM t ORDER BY 1 NULLS LAST', options),
      /compound/,
    );
    assert.equal(
      transpile('SELECT * FROM t ORDER BY 2 NULLS FIRST', options)[0],
      'SELECT * FROM t ORDER BY 2',
    );
  }
});
