import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateTypes, exp, transpile } from '../dist/index.js';

const options = { read: 'duckdb', write: 'bigquery', schema: { t: { xs: 'INT[]' } } };

test('untyped NULL branches inherit array types by position and name', () => {
  for (const [branch, element] of [
    ['SELECT xs FROM t UNION ALL SELECT NULL AS xs', 'INT'],
    ['SELECT (NULL) AS xs UNION ALL BY NAME SELECT xs FROM t', 'INT'],
    ['SELECT NULL AS xs UNION ALL SELECT NULL UNION ALL SELECT xs FROM t', 'INT'],
    ['SELECT xs FROM t UNION ALL SELECT * FROM (VALUES (NULL)) AS missing(xs)', 'INT'],
    ['VALUES ([1, 2]) UNION ALL BY NAME VALUES (NULL), ((NULL))', 'BIGINT'],
  ]) {
    const sql = 'WITH q(xs) AS (' + branch + ') SELECT xs[1] FROM q';
    const tree = annotateTypes(sql, options);
    assert.equal(tree.find(exp.Bracket).type, element, branch);
    assert.equal(tree.find(exp.Null).type, undefined, branch);
    assert.match(transpile(sql, options)[0], /SELECT xs\[0\] FROM q$/, branch);
  }
});

test('unknown, incompatible and all-NULL branches leave the type unresolved', () => {
  for (const branch of [
    'SELECT xs FROM t UNION ALL SELECT x FROM mystery',
    'SELECT xs FROM t UNION ALL SELECT CAST(NULL AS JSON)',
    'SELECT xs FROM t UNION ALL VALUES (NULL), ((SELECT x FROM mystery))',
    'SELECT NULL AS xs UNION ALL VALUES (NULL)',
  ]) {
    const sql = 'WITH q(xs) AS (' + branch + ') SELECT xs[1] FROM q';
    const tree = annotateTypes(sql, options);
    assert.equal(tree.find(exp.Bracket).child('this').type, undefined, branch);
    assert.match(transpile(sql, options)[0], /SELECT xs\[1\] FROM q$/, branch);
  }
});
