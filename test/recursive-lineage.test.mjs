import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScope, findTables, lineage, parseOne, qualify } from 'sqlglot-typescript';

test('a recursive output inherits the physical values of earlier columns by position', () => {
  const sql = `WITH RECURSIVE paths(node, parent, depth) AS (
    SELECT id, manager_id, 0 FROM employees
    UNION ALL
    SELECT parent, NULL, depth + 1 FROM paths WHERE depth < 1
  ) SELECT * FROM paths`;
  const tree = parseOne(sql);
  const before = tree.dump();
  const fields = lineage(null, tree);
  assert.deepEqual(fields.get('node').leaves, ['employees.id', 'employees.manager_id']);
  assert.deepEqual(fields.get('parent').leaves, ['employees.manager_id']);
  assert.deepEqual(fields.get('depth').leaves, []);
  assert.deepEqual(lineage(0, tree).leaves, fields.get('node').leaves);
  assert.deepEqual([...findTables(tree)], ['employees']);
  assert.deepEqual(tree.dump(), before);
});

test('cycles across columns terminate and keep unrelated inputs separate', () => {
  const sql = `WITH RECURSIVE rotation AS (
    SELECT x AS a, y AS b, z AS c, tag FROM seed
    UNION ALL
    SELECT r.b, r.c, r.a, r.tag FROM rotation AS r
  ) SELECT * FROM rotation`;
  const fields = lineage(null, sql);
  for (const [name, expected] of [
    ['a', ['seed.x', 'seed.y', 'seed.z']],
    ['b', ['seed.y', 'seed.z', 'seed.x']],
    ['c', ['seed.z', 'seed.x', 'seed.y']],
    ['tag', ['seed.tag']],
  ]) {
    const node = fields.get(name);
    assert.deepEqual(node.leaves, expected);
    assert.deepEqual(lineage(name, sql).leaves, expected);
    const nodes = [...node.walk()];
    assert.equal(nodes.length, new Set(nodes).size);
  }
  assert.throws(() => lineage('a', sql.replace('r.b,', 'r.unknown,')), /Unknown column r.unknown/);
});

test('recursive terms use anchor fields for star expansion and local column aliases', () => {
  const sql = `WITH RECURSIVE carry(first_value) AS (
    SELECT * FROM seed
    UNION ALL
    SELECT c.previous, c.previous, c.tag FROM carry AS c(current_value, previous)
  ) SELECT * FROM carry`;
  const options = { schema: { seed: ['x', 'y', 'tag'] }, read: 'postgres' };
  const fields = lineage(null, sql, options);
  assert.deepEqual(fields.get('first_value').leaves, ['seed.x', 'seed.y']);
  assert.deepEqual(fields.get('y').leaves, ['seed.y']);
  assert.deepEqual(fields.get('tag').leaves, ['seed.tag']);
  const { root } = buildScope(sql, options);
  const definition = root.ctes.get('carry').scope;
  const reference = definition.branches[1].sources.get('c');
  assert.equal(reference.scope, definition);
  assert.deepEqual(reference.columns, ['current_value', 'previous', 'tag']);
  assert.deepEqual(lineage('first_value', qualify(sql, options), options).leaves, ['seed.x', 'seed.y']);
});

test('every recursive arm can reach values introduced by a later arm', () => {
  const sql = `WITH RECURSIVE paths(id, parent, depth) AS (
    SELECT id, parent_id, 0 FROM roots
    UNION ALL SELECT parent, NULL, depth + 1 FROM paths WHERE depth < 2
    UNION ALL SELECT p.id, e.dst, p.depth + 1 FROM paths p JOIN edges e ON e.src = p.id WHERE p.depth < 2
  ) SELECT id AS node FROM paths`;
  assert.deepEqual(lineage('node', sql).leaves, ['roots.id', 'roots.parent_id', 'edges.dst']);
});

test('recursive and physical sources with the same name stay scoped to their queries', () => {
  const sql = `WITH RECURSIVE paths(a, b) AS (
    SELECT x, y FROM raw.paths UNION ALL SELECT b, NULL FROM paths
  ) SELECT a, (WITH paths AS (SELECT v FROM archive) SELECT v FROM paths) AS elsewhere FROM paths`;
  const fields = lineage(null, sql);
  assert.deepEqual(fields.get('a').leaves, ['raw.paths.x', 'raw.paths.y']);
  assert.deepEqual(fields.get('elsewhere').leaves, ['archive.v']);
  assert.deepEqual(lineage('a', 'WITH paths(a) AS (SELECT x FROM paths) SELECT a FROM paths').leaves, [
    'paths.x',
  ]);
});

test('qualifying a recursive star in UNION BY NAME terminates and preserves each field', () => {
  const sql = `WITH RECURSIVE rows_cte AS (
    SELECT a, b FROM seed
    UNION ALL BY NAME SELECT r.* FROM rows_cte r
  ) SELECT * FROM rows_cte`;
  const options = { read: 'duckdb' };
  const qualified = qualify(sql, options);
  assert.match(qualified.sql(), /UNION ALL BY NAME SELECT r.a, r.b FROM rows_cte/);
  const fields = lineage(null, qualified, options);
  assert.deepEqual(fields.get('a').leaves, ['seed.a']);
  assert.deepEqual(fields.get('b').leaves, ['seed.b']);
});
