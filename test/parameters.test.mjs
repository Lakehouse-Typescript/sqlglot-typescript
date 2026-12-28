import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exp,
  Expression,
  parseOne,
  tokenize,
  TokenError,
  transpile,
  UnsupportedError,
} from '../dist/index.js';

const family = ['spark', 'spark2', 'hive', 'databricks'];

test('Spark variables retain bindings across dialects, AST edits and serialization', () => {
  const sql = 'SELECT $1, ${01}, $_key, ${MixedCase} FROM t WHERE region = $region LIMIT $2';
  const spark = 'SELECT ${1}, ${01}, ${_key}, ${MixedCase} FROM t WHERE region = ${region} LIMIT ${2}';
  const postgres = 'SELECT $1, $01, $_key, $MixedCase FROM t WHERE region = $region LIMIT $2';
  for (const read of family) {
    const tree = parseOne(sql, read);
    for (const copy of [tree, tree.copy(), Expression.load(JSON.parse(JSON.stringify(tree)))]) {
      for (const write of family) assert.equal(copy.sql(write), spark);
      assert.equal(copy.sql('postgres'), postgres);
      assert.equal(copy.sql('duckdb'), postgres);
      assert.equal(copy.findAll(exp.Placeholder).length, 6);
    }
    assert.deepEqual(parseOne(spark, read).dump(), tree.dump());
    const edited = tree.transform((node) =>
      node instanceof exp.Placeholder && node.name === '$region' ? exp.Literal.string('west') : node,
    );
    assert.equal(edited.sql(read), spark.replace('${region}', "'west'"));
    assert.equal(tree.sql(read), spark);
  }
});

test('Spark variables work in qualified table names, aliases, columns and time travel', () => {
  const sql = 'SELECT t.${field} AS $output, ${obj}.$key FROM $catalog.${db}.$table AS t';
  const tree = parseOne(sql, 'spark');
  assert.equal(
    tree.sql('hive'),
    'SELECT t.${field} AS ${output}, ${obj}.${key} FROM ${catalog}.${db}.${table} AS t',
  );
  assert.equal(tree.sql('postgres'), 'SELECT t.$field AS $output, $obj.$key FROM $catalog.$db.$table AS t');
  assert.ok(tree.find(exp.Column).this instanceof exp.Placeholder);
  assert.ok(tree.find(exp.Table).parts.every((p) => p instanceof exp.Placeholder));
  assert.equal(
    parseOne('SELECT * FROM ${db}.orders AS ${t}', 'spark').sql('spark'),
    'SELECT * FROM ${db}.orders AS ${t}',
  );
  assert.equal(
    parseOne('SELECT id FROM events VERSION AS OF $1', 'spark').sql('spark'),
    'SELECT id FROM events VERSION AS OF ${1}',
  );
});

test('namespaced and dotted Hive variables preserve the complete configuration key', () => {
  const sql =
    'SELECT ${hiveconf:region}, ${system:java.io.tmpdir}, ${spark.sql.shuffle.partitions}, $env:USER';
  const expected = sql.replace('$env:USER', '${env:USER}');
  const tree = parseOne(sql, 'hive');
  assert.equal(tree.sql('spark'), expected);
  assert.equal(Expression.load(tree.dump()).sql('hive'), expected);
  assert.equal(tree.sql({ dialect: 'postgres', unsupportedLevel: 'ignore' }), expected);
  assert.throws(() => tree.sql({ dialect: 'postgres', unsupportedLevel: 'raise' }), UnsupportedError);
  assert.equal(parseOne('SELECT ${ hivevar: region }', 'hive').sql('hive'), 'SELECT ${hivevar:region}');
});

test('Spark variable tokens keep positions and stay separate from quotes and templates', () => {
  const sql = 'SELECT\n  ${hiveconf:region}, $1';
  const [, token, , last] = tokenize(sql, 'spark');
  assert.deepEqual(
    [token.kind, token.line, token.col, token.value],
    ['placeholder', 2, 3, '${hiveconf:region}'],
  );
  assert.equal(sql.slice(token.start, token.end), token.value);
  assert.equal(sql.slice(last.start, last.end), '$1');
  for (const bad of ['${', '${}', '${foo', '${a + b}', '${x:y:z}', '${hiveconf:}', '${.name}', '$'])
    assert.throws(() => tokenize('SELECT ' + bad, 'spark'), TokenError, bad);
  for (const read of ['postgres', 'sqlite', 'duckdb', 'generic'])
    assert.deepEqual(transpile('SELECT $1, $foo, ?', { read, write: 'spark' }), ['SELECT $1, $foo, ?']);
  const quoted = "SELECT '${x}', '$1', `$key`, {{ var('x') }}, ? FROM {{ ref('sales') }}";
  assert.equal(parseOne(quoted, 'spark').sql('spark'), quoted);
  assert.equal(parseOne('SELECT $$${a}$$, $tag$$foo$tag$', 'spark').sql('spark'), "SELECT '${a}', '$foo'");
});
