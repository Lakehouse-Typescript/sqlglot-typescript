import assert from 'node:assert/strict';
import test from 'node:test';
import { exp, parseOne, ParseError } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const read = 'clickhouse';

test('ClickHouse CAST keeps a quoted type editable through nested types and serialization', () => {
  const sql = "SELECT CAST(a, 'Array(Tuple(UInt64, Array(Float64)))')";
  const tree = parseOne(sql, read);
  assert.equal(tree.sql(read), sql);
  const edited = exp.Expression.load(tree.dump());
  const nested = edited.findAll(exp.DataType).find((t) => t.name === 'DOUBLE');
  nested.set('this', 'BIGINT');
  assert.equal(edited.sql(read), sql.replace('Float64', 'Int64'));
  assert.equal(tree.sql(read), sql);
  assert.equal(parseOne('SELECT CAST(a AS Int8)', read).sql(read), 'SELECT CAST(a AS Int8)');
  assert.throws(() => parseOne(sql, { read, maxDepth: 5 }), /nesting limit/);
  assert.throws(() => parseOne("SELECT CAST(a, 'Int8 extra')", read), ParseError);
});

test('quoted ClickHouse types preserve quotes and control characters through reparsing', () => {
  const sql = "SELECT CAST('a', 'Enum8(''a'' = 3)'), 'a\\tb\\0c'";
  const tree = parseOne(sql, read);
  assert.equal(tree.sql(read), sql);
  assert.deepEqual(parseOne(tree.sql(read), read).dump(), tree.dump());
  assert.equal(tree.expressions[1].name, 'a\tb\0c');
});

test('ClickHouse storage wrappers translate to their underlying scalar types in casts', () => {
  const sql =
    "SELECT CAST(12, 'Nullable(Int8)') AS n, CAST(NULL AS Nullable(Int16)) AS m, CAST('a', 'LowCardinality(Nullable(String))') AS s";
  const tree = parseOne(sql, read);
  assert.equal(
    tree.sql('postgres'),
    "SELECT CAST(12 AS SMALLINT) AS n, CAST(NULL AS SMALLINT) AS m, CAST('a' AS TEXT) AS s",
  );
  assert.deepEqual(execute(tree), [{ n: 12, m: null, s: 'a' }]);
});
