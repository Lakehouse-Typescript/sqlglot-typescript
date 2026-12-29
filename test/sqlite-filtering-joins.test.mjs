import assert from 'node:assert/strict';
import test from 'node:test';
import { Expression, Generator, parseOne, transpile, UnsupportedError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const options = { read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise' };
const tables = {
  orders: [
    { id: 10, account: 1, region: 'north' },
    { id: 20, account: 2, region: 'south' },
    { id: 30, account: null, region: 'west' },
    { id: 40, account: 1, region: 'south' },
  ],
  blocked: [
    { account: 1, region: 'north' },
    { account: 1, region: 'north' },
    { account: null, region: 'west' },
  ],
  flags: [
    { id: 10, score: 3 },
    { id: 20, score: 2 },
    { id: 30, score: 1 },
  ],
};
const run = (sql, extra = {}) => execute(sql, { read: 'duckdb', tables, ...extra });
const ids = (sql, extra) => run(sql, extra).map((r) => r.id);

test('SEMI and ANTI keep the left rows, including duplicates, and use SQL null equality', () => {
  for (const kind of ['SEMI', 'LEFT SEMI', 'ANTI', 'LEFT ANTI']) {
    const semi = kind.endsWith('SEMI');
    const query = 'SELECT * FROM orders ' + kind + ' JOIN blocked USING (account) ORDER BY id';
    const tree = parseOne(query, 'duckdb');
    const original = tree.dump();
    for (const input of [tree, tree.copy(), Expression.load(original)]) {
      const sql = input.sql(options);
      assert.match(sql, semi ? /WHERE EXISTS\(/ : /WHERE NOT EXISTS\(/);
      assert.deepEqual(
        run(sql, { read: 'sqlite' }),
        semi ? [tables.orders[0], tables.orders[3]] : tables.orders.slice(1, 3),
      );
      assert.deepEqual(ids(input), semi ? [10, 40] : [20, 30]);
    }
    assert.deepEqual(tree.dump(), original);
    assert.match(tree.sql('duckdb'), new RegExp(kind + ' JOIN'));
    assert.deepEqual(
      ids(
        `SELECT id FROM orders o ${kind} JOIN blocked b ON o.account IS NOT DISTINCT FROM b.account ORDER BY id`,
      ),
      semi ? [10, 30, 40] : [20],
    );
    assert.deepEqual(
      ids(`SELECT id FROM orders ${kind} JOIN blocked USING (account, region) ORDER BY id`),
      semi ? [10] : [20, 30, 40],
    );
    const repeated = {
      orders: [tables.orders[0], tables.orders[0], tables.orders[1], tables.orders[1]],
      blocked: tables.blocked,
    };
    assert.deepEqual(ids(query, { tables: repeated }), semi ? [10, 10] : [20, 20]);
    assert.deepEqual(
      ids(query, { tables: { ...tables, blocked: [] }, schema: { blocked: ['account'] } }),
      semi ? [] : [10, 20, 30, 40],
    );
  }
});

test('filtering joins preserve quoted identifiers, subqueries and surrounding OR conditions', () => {
  const query = `WITH skip("Key", area) AS (SELECT account, region FROM blocked)
    SELECT "My orders".id FROM (SELECT id, account AS "Key", region AS area FROM orders) "My orders"
    ANTI JOIN skip AS "Block list" USING ("Key", area) WHERE id = 10 OR id = 40`;
  assert.deepEqual(ids(query), [40]);
  assert.deepEqual(
    ids(
      'SELECT id FROM (SELECT id, account FROM orders) SEMI JOIN (SELECT account FROM blocked) USING (account) ORDER BY id',
    ),
    [10, 40],
  );
  assert.deepEqual(
    ids('SELECT id FROM orders ANTI JOIN (VALUES (1), (NULL)) b(account) USING (account) ORDER BY id'),
    [20, 30],
  );
  assert.deepEqual(
    ids(
      'SELECT o.id FROM orders o SEMI JOIN blocked b JOIN flags f ON b.account = f.score ON o.account = b.account ORDER BY o.id',
    ),
    [10, 40],
  );
  assert.deepEqual(
    ids(
      'SELECT o.id FROM orders o SEMI JOIN blocked b ON o.account = b.account OR o.region = b.region WHERE o.id < 40 ORDER BY o.id',
    ),
    [10, 30],
  );
});

test('chained filters use the original inputs and retain aggregate, window and pagination semantics', () => {
  assert.deepEqual(
    ids(`SELECT * FROM orders SEMI JOIN flags USING (id)
    ANTI JOIN blocked USING (account) ORDER BY id`),
    [20, 30],
  );
  assert.deepEqual(
    run(`SELECT region, COUNT(*) AS n FROM orders SEMI JOIN blocked USING (account)
    GROUP BY ALL ORDER BY region`),
    [
      { region: 'north', n: 1 },
      { region: 'south', n: 1 },
    ],
  );
  assert.deepEqual(
    ids(`SELECT o.id FROM orders o ANTI JOIN blocked b ON o.account = b.account
    JOIN flags b ON o.id = b.id QUALIFY ROW_NUMBER() OVER (ORDER BY o.id) = 1 LIMIT 1`),
    [20],
  );
  assert.deepEqual(
    ids(`SELECT o.id FROM orders o JOIN flags f ON o.id = f.id
    ANTI JOIN blocked b USING (account) ORDER BY o.id`),
    [20, 30],
  );
  const full = `SELECT account AS id FROM (SELECT 1 AS account) a FULL JOIN (SELECT 2 AS account) b
    USING (account) ANTI JOIN (SELECT 2 AS account) c USING (account)`;
  assert.deepEqual(ids(full), [1]);
});

test('bound filters keep source positions when moved past another join', () => {
  const query = `SELECT o.id FROM orders o
    ANTI JOIN blocked b ON o.account = b.account AND b.region = ?
    JOIN flags f ON o.id = f.id AND f.score >= ? WHERE o.id < ? ORDER BY o.id`;
  const parameters = ['north', 2, 30];
  const tree = parseOne(query, options);
  const translated = new Generator(options).generate(tree);
  assert.match(translated, /score >= \?2.*region = \?1.*id < \?3/);
  for (const sql of [query, tree, Expression.load(tree.dump()), parseOne(translated, 'sqlite')]) {
    assert.deepEqual(ids(sql, { parameters }), [20]);
  }
  const numbered = query.replace('?', '$3').replace('?', '$1').replace('?', '$2');
  assert.deepEqual(ids(numbered, { parameters: [2, 30, 'north'] }), [20]);
  const pair = transpile(query + ';' + query, options);
  assert.deepEqual(pair, [translated, translated]);
  // Both orders and the later flags input have an id. Bind the predicate before moving it.
  const bare = 'SELECT o.id FROM orders o SEMI JOIN blocked b ON id = 10 JOIN flags f ON o.id = f.id';
  assert.deepEqual(ids(bare), [10]);
  assert.deepEqual(
    ids('SELECT o.id FROM orders o SEMI JOIN flags f ON o.account = score ORDER BY o.id'),
    [10, 20, 40],
  );
  assert.throws(
    () => run('SELECT * FROM orders o ANTI JOIN blocked b ON account = b.account'),
    UnsupportedError,
  );
  assert.throws(
    () => run('SELECT * FROM orders o SEMI JOIN blocked b ON unknown = b.account'),
    UnsupportedError,
  );
});

test('SQLite diagnoses unsafe join rewrites through the regular unsupported-level contract', () => {
  const [fallback] = transpile('SELECT * FROM orders ANTI JOIN blocked ON account = blocked.account', {
    ...options,
    unsupportedLevel: 'ignore',
  });
  assert.match(fallback, /LEFT ANTI JOIN/);
  for (const from of [
    'orders RIGHT SEMI JOIN blocked USING (account)',
    'orders o SEMI JOIN blocked b ON o.id = unknown',
    'orders o ANTI JOIN blocked b ON account = b.account',
    'orders o ANTI JOIN blocked b ON other.account = b.account',
    'orders NATURAL ANTI JOIN blocked',
    'orders SEMI JOIN blocked',
    'orders ANTI JOIN blocked b ON RANDOM() > 0.5',
    'orders SEMI JOIN blocked USING (account) FULL JOIN flags USING (id)',
    'orders ANTI JOIN blocked USING (account) RIGHT JOIN flags USING (id)',
    'orders o JOIN flags f ON o.id = f.id ANTI JOIN blocked b USING (account)',
    'orders o SEMI JOIN blocked b ON id = 10 JOIN flags f ON o.id = f.id',
    'orders o ANTI JOIN (SELECT account FROM blocked) b(k) ON o.account = b.k',
  ]) {
    const query = 'SELECT * FROM ' + from;
    assert.throws(() => transpile(query, options), UnsupportedError, query);
    const warnings = [];
    transpile(query, { ...options, unsupportedLevel: 'warn', onWarning: (m) => warnings.push(m) });
    assert.equal(warnings.length, 1, query);
    assert.match(warnings[0], /SEMI or ANTI JOIN/);
  }
});
