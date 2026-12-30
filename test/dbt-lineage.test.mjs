import assert from 'node:assert/strict';
import test from 'node:test';
import { dbtQuery, lineage } from 'sqlglot-typescript';

test('compiled dbt refs reach physical source columns through aliases and inlined ephemeral models', () => {
  const model = {
    resource_type: 'model',
    language: 'sql',
    relation_name: '"memory"."main"."Net.Orders"',
    compiled_code: 'SELECT id, price * quantity AS amount FROM "memory"."sales"."order.lines"',
  };
  const manifest = {
    metadata: { adapter_type: 'duckdb' },
    nodes: {
      'model.trade.report': {
        resource_type: 'model',
        compiled_code: `WITH "__dbt__cte__copies" AS (SELECT id, amount FROM "memory"."main"."Net.Orders")
          SELECT c.id, c.amount + coalesce(p.extra, 0) AS total
          FROM "__dbt__cte__copies" c LEFT JOIN "memory"."main"."premium" p ON c.id = p.id`,
        depends_on: { nodes: ['model.trade.copies', 'seed.trade.premium'] },
      },
      'model.trade.copies': { resource_type: 'model', relation_name: null },
      'model.trade.order_values': model,
      'seed.trade.premium': { resource_type: 'seed', relation_name: '"memory"."main"."premium"' },
      'model.other.unrelated': { ...model, compiled_code: 'SELECT 0 AS amount' },
    },
    parent_map: { 'model.trade.copies': ['model.trade.order_values'] },
  };
  const { sql, ...options } = dbtQuery(manifest, 'model.trade.report');
  assert.equal(options.read, 'duckdb');
  assert.deepEqual(options.sources, { [model.relation_name]: model.compiled_code });
  const outputs = lineage(null, sql, options);
  assert.deepEqual(outputs.get('id').leaves, ['memory.sales."order.lines".id']);
  assert.deepEqual(outputs.get('total').leaves, [
    'memory.sales."order.lines".price',
    'memory.sales."order.lines".quantity',
    'memory.main.premium.extra',
  ]);
});

test('partial dbt artifacts preserve physical boundaries and require compiled SQL for the target', () => {
  const nodes = {
    report: {
      resource_type: 'model',
      compiled_code: 'SELECT price FROM staging',
      depends_on: { nodes: ['staging', 'python', 'snapshot', 'source.raw.orders'] },
    },
    staging: { resource_type: 'model', relation_name: 'staging', raw_code: "SELECT * FROM {{ ref('raw') }}" },
    python: { resource_type: 'model', language: 'python', relation_name: 'other', compiled_code: 'pass' },
    snapshot: { resource_type: 'snapshot', relation_name: 'history', compiled_code: 'SELECT id FROM raw' },
  };
  const { sql, ...options } = dbtQuery({ nodes }, 'report');
  assert.deepEqual(options, { sources: {} });
  assert.deepEqual(lineage('price', sql, options).leaves, ['staging.price']);
  for (const id of ['staging', 'missing', 'snapshot', 'python']) {
    assert.throws(() => dbtQuery({ nodes }, id), /compiled SQL model/);
  }
  const model = { resource_type: 'model', relation_name: 'staging', compiled_code: 'SELECT price FROM raw' };
  assert.throws(
    () => dbtQuery({ nodes: { ...nodes, staging: model, python: model } }, 'report'),
    /Ambiguous SQL source staging/,
  );
});
