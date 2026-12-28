import assert from 'node:assert/strict';
import test from 'node:test';
import { lineage, OptimizeError, parseOne } from 'sqlglot-typescript';

const merge = `MERGE INTO mart.customers AS d USING stage.profiles AS p ON d.id = p.id
  WHEN MATCHED AND p.active THEN UPDATE SET d.email = COALESCE(p.email, d.email), changed = TRUE
  WHEN MATCHED THEN DELETE
  WHEN NOT MATCHED THEN INSERT (id, email, changed) VALUES (p.id, p.backup, FALSE)`;

test('merge combines assigned values by target and excludes row-selection predicates', () => {
  const tree = parseOne(merge);
  const original = tree.dump();
  const all = lineage(null, tree);
  assert.deepEqual([...all.keys()], ['email', 'changed', 'id']);
  assert.deepEqual(all.get('email').leaves, [
    'stage.profiles.email',
    'mart.customers.email',
    'stage.profiles.backup',
  ]);
  assert.deepEqual(all.get('id').leaves, ['stage.profiles.id']);
  assert.deepEqual(all.get('changed').leaves, []);
  assert.deepEqual(lineage(0, tree).leaves, lineage('EMAIL', merge).leaves);
  assert.deepEqual(tree.dump(), original);
  assert.throws(() => lineage('active', tree), /Unknown projection/);
});

test('values from subqueries, CTEs and joins follow their source columns', () => {
  const sql = `WITH people AS (SELECT person_id, lower(email) AS addr FROM raw.profiles)
    UPDATE customers AS d SET email = p.addr, status = flags.status, total = d.total + 1
    FROM people AS p JOIN flags ON flags.id = p.person_id WHERE d.id = p.person_id`;
  assert.deepEqual(lineage('email', sql).leaves, ['raw.profiles.email']);
  assert.deepEqual(lineage('status', sql).leaves, ['flags.status']);
  assert.deepEqual(lineage('total', sql).leaves, ['customers.total']);
  const nested = `MERGE INTO dim AS d USING (SELECT id, nickname AS label FROM people) AS p ON p.id=d.id
    WHEN MATCHED THEN UPDATE SET name = p.label
    WHEN NOT MATCHED THEN INSERT (id, name) VALUES (id, label)`;
  assert.deepEqual(
    lineage('name', nested, { sources: { people: 'SELECT id, code AS nickname FROM raw' } }).leaves,
    ['raw.code'],
  );
  assert.deepEqual(lineage('id', nested).leaves, ['people.id']);
});

test('schema resolves implicit INSERT order and validates known target fields', () => {
  const sql = `MERGE INTO catalog.dim d USING src s ON d.id=s.k
    WHEN NOT MATCHED THEN INSERT VALUES (s.k, s.v)`;
  const schema = { 'catalog.dim': ['id', 'name'], src: ['k', 'v'] };
  assert.deepEqual(lineage('name', sql, { schema }).leaves, ['src.v']);
  assert.throws(() => lineage('name', sql), /target columns or a target schema/);
  assert.throws(() => lineage('name', sql.replace('s.k, s.v', 's.k'), { schema }), /column count/);
  assert.throws(() => lineage('bad', 'UPDATE catalog.dim SET bad = 1', { schema }), /Unknown target/);
  assert.throws(() => lineage(null, 'UPDATE t SET x = 1, x = 2'), /Duplicate assignment/);
  assert.throws(() => lineage('x', 'UPDATE t SET x = id FROM src'), OptimizeError);
  assert.deepEqual(lineage('name', 'UPDATE catalog.dim SET name = v FROM src', { schema }).leaves, ['src.v']);
});

test('target-only updates and delete-only merges have the expected outputs', () => {
  const sql = 'MERGE INTO dst d USING src s ON d.id=s.id WHEN NOT MATCHED BY SOURCE THEN UPDATE SET n=n+1';
  assert.deepEqual(lineage('n', sql).leaves, ['dst.n']);
  assert.equal(lineage(null, 'MERGE INTO dst d USING src s ON d.id=s.id WHEN MATCHED THEN DELETE').size, 0);
  assert.deepEqual(lineage('x', 'UPDATE t SET x = x + 1').leaves, ['t.x']);
});
