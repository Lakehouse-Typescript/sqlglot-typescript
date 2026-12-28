import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateTypes, exp, Expression, parseOne, tokenize, transpile } from '../dist/index.js';
import { execute } from '../dist/executor.js';

test('Spark numeric suffixes produce typed literals, including exponent and lowercase forms', () => {
  const sql = 'SELECT 1L, 2s, 3Y, 4D, .5f, 6.7E-2d, 5e6F';
  const expected =
    'SELECT CAST(1 AS BIGINT), CAST(2 AS SMALLINT), CAST(3 AS TINYINT), CAST(4 AS DOUBLE), CAST(0.5 AS FLOAT), CAST(6.7E-2 AS DOUBLE), CAST(5e6 AS FLOAT)';
  for (const read of ['spark', 'spark2', 'hive', 'databricks']) {
    const tree = parseOne(sql, read);
    assert.equal(tree.sql(read), expected);
    assert.equal(tree.findAll(exp.Column).length, 0);
    assert.equal(Expression.load(tree.dump()).sql(read), expected);
    assert.equal(parseOne(expected, read).sql(read), expected);
    assert.deepEqual(
      annotateTypes(tree).expressions.map((x) => x.type),
      ['BIGINT', 'SMALLINT', 'TINYINT', 'DOUBLE', 'FLOAT', 'DOUBLE', 'FLOAT'],
    );
  }
  assert.deepEqual(transpile('SELECT 3L, 1.25F, 3e8D', { read: 'spark', write: 'duckdb' }), [
    'SELECT TRY_CAST(3 AS BIGINT), TRY_CAST(1.25 AS REAL), TRY_CAST(3e8 AS DOUBLE)',
  ]);
  assert.deepEqual(transpile('SELECT 3L, 1.25F, 3e8D', { read: 'databricks', write: 'duckdb' }), [
    'SELECT CAST(3 AS BIGINT), CAST(1.25 AS REAL), CAST(3e8 AS DOUBLE)',
  ]);
});

test('the smallest signed integers are cast with their sign and retain all 64 bits', () => {
  const sql =
    'SELECT -9223372036854775808L AS lo, 9223372036854775807L AS hi, -128y AS tiny, -32768S AS small';
  const tree = parseOne(sql, 'spark');
  assert.equal(
    tree.sql('spark'),
    'SELECT CAST(-9223372036854775808 AS BIGINT) AS lo, CAST(9223372036854775807 AS BIGINT) AS hi, CAST(-128 AS TINYINT) AS tiny, CAST(-32768 AS SMALLINT) AS small',
  );
  assert.deepEqual(execute(tree, { readBigInts: true }), [
    { lo: -9223372036854775808n, hi: 9223372036854775807n, tiny: -128n, small: -32768n },
  ]);
  assert.equal(
    parseOne('SELECT -0e1f, -1L', 'spark').sql('spark'),
    'SELECT -CAST(0e1 AS FLOAT), -CAST(1 AS BIGINT)',
  );
});

test('BD literals preserve exact decimal text, scale and the full 38-digit precision', () => {
  const sql =
    'SELECT 12345678901234567890.012345678901234567BD, .000000000000000001E-2bd, 1.20BD, 0.00BD, 1E3BD';
  const tree = parseOne(sql, 'spark');
  assert.equal(
    tree.sql('spark'),
    "SELECT CAST('12345678901234567890.012345678901234567' AS DECIMAL(38, 18)), CAST('0.000000000000000001E-2' AS DECIMAL(20, 20)), CAST('1.20' AS DECIMAL(3, 2)), CAST('0.00' AS DECIMAL(2, 2)), CAST('1E3' AS DECIMAL(4, 0))",
  );
  assert.equal(
    parseOne('SELECT 001.00BD, 0.00BD, 1.00e-2BD', 'hive').sql('hive'),
    "SELECT CAST('001.00' AS DECIMAL(1, 0)), CAST('0.00' AS DECIMAL(1, 0)), CAST('1.00e-2' AS DECIMAL(2, 2))",
  );
  for (const [read, raw] of [
    ['spark2', '1E3BD'],
    ['spark', '1E38BD'],
    ['spark', '1e-39BD'],
    ['spark', '1.2L'],
    ['spark', '9223372036854775808L'],
    ['spark', '128Y'],
    ['spark', '1e39F'],
    ['hive', '1e700D'],
  ]) {
    const literal = parseOne(raw, read);
    assert.ok(literal instanceof exp.Literal && literal.isNumber);
    assert.equal(literal.args.numericSuffix, true);
    assert.equal(literal.sql(read), raw);
    assert.throws(
      () => Expression.load(literal.dump()).sql({ dialect: 'postgres', unsupportedLevel: 'raise' }),
      /dialect-specific numeric literal/,
    );
  }
});

test('numeric suffixes respect token boundaries, source spans, comments and other dialects', () => {
  const sql = 'SELECT\n  1.25e-3F /* amount */, 2L';
  const [, token] = tokenize(sql, 'spark');
  assert.equal(sql.slice(token.start, token.end), '1.25e-3F');
  assert.deepEqual([token.line, token.col, token.kind], [2, 3, 'number']);
  const tree = parseOne(sql, 'spark');
  assert.deepEqual(tree.expressions[0].meta, { start: token.start, end: token.end, line: 2, col: 3 });
  assert.equal(tree.sql('spark'), 'SELECT CAST(1.25e-3 AS FLOAT) /* amount */, CAST(2 AS BIGINT)');
  const names = "SELECT 1day, 2Ffoo, 1L_b, 3Yextra, 4BD2, `1L`, '1f', 1 AS F";
  assert.equal(parseOne(names, 'spark').sql('spark'), names);
  assert.equal(parseOne('SELECT 1L, 1F', 'mysql').sql('mysql'), 'SELECT 1L, 1F');
  assert.equal(parseOne('SELECT 1L, 1F', 'postgres').sql('postgres'), 'SELECT 1L, 1 AS F');
});
