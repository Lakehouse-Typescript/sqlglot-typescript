// Local differential check. Use a SQLGlot checkout on PYTHONPATH or an installed Python package.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { transpile } from '../dist/index.js';

const engines = [
  'postgres',
  'mysql',
  'duckdb',
  'spark',
  'trino',
  'bigquery',
  'snowflake',
  'sqlite',
  'tsql',
  'clickhouse',
];
const cases = [];
for (const read of engines) {
  for (const write of engines) {
    for (const sql of [
      'SELECT id, SUM(price * qty) AS total FROM orders WHERE qty > 0 GROUP BY id HAVING COUNT(*) > 1 ORDER BY total DESC LIMIT 5',
      'WITH q AS (SELECT user_id, amount FROM orders) SELECT q.user_id, u.name FROM q JOIN users u ON q.user_id = u.id',
      "SELECT CASE WHEN a IS NULL THEN 'empty' ELSE a END AS label FROM t",
      'SELECT id, ROW_NUMBER() OVER (PARTITION BY k ORDER BY ts DESC) AS rn FROM t',
      'SELECT CAST(id AS BIGINT), CAST(price AS DECIMAL(9, 2)) FROM orders',
      'SELECT a FROM t UNION ALL SELECT b FROM u',
      'SELECT COALESCE(a, 0), LOWER(b), UPPER(c) FROM t WHERE a BETWEEN 1 AND 3',
      'SELECT * FROM t WHERE id IN (SELECT id FROM u) AND x IS NOT NULL',
      'SELECT x, y FROM t ORDER BY x, y DESC',
      "SELECT 'a;b' AS value, 1 + 2 * 3 AS n",
    ])
      cases.push({ read, write, sql });
  }
}
const python = `
import json, logging, sys
logging.disable(logging.CRITICAL)
import sqlglot as s
result=[]
for case in json.load(sys.stdin):
    try:
        result.append(s.transpile(**case, unsupported_level=s.ErrorLevel.IGNORE)[0])
    except Exception as e:
        result.append(dict(error=str(e)))
print(json.dumps(result))
`;
const run = spawnSync(process.env.PYTHON ?? 'python3', ['-c', python], {
  encoding: 'utf8',
  input: JSON.stringify(cases),
  maxBuffer: 32 * 1024 * 1024,
});
if (run.status !== 0) throw new Error(run.stderr || run.error?.message);
const expected = JSON.parse(run.stdout);
const failures = [];
for (const [i, c] of cases.entries()) {
  let actual;
  try {
    actual = transpile(c.sql, { read: c.read, write: c.write, unsupportedLevel: 'ignore' })[0];
  } catch (err) {
    actual = { error: err.message };
  }
  if (actual !== expected[i]) failures.push({ ...c, expected: expected[i], actual });
}
console.log(
  `${cases.length - failures.length}/${cases.length} exact SQLGlot translations across ${engines.length} input and output dialects`,
);
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(failures, null, 2) + '\n');
if (failures.length) {
  console.log(failures.slice(0, 3));
  process.exitCode = 1;
}
