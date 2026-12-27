// Parse literal inputs with the TypeScript compiler. Sibling packages stay on disk.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseOne, Query, ParseError } from '../dist/index.js';
import ts from 'typescript';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const out = [];
for (const [repo, read] of Object.entries({
  'spark-sql': 'spark',
  'trino-typescript': 'trino',
  'iceberg-sql': '',
  'datafusion-typescript': '',
  'dbt-typescript': 'duckdb',
  'postgres-database': 'postgres',
  'mysql-database': 'mysql',
  'clickhouse-typescript': 'clickhouse',
  'snowflake-analytics': 'snowflake',
})) {
  const files = resolve(process.argv[2] ?? '..', repo, 'test');
  if (!existsSync(files)) continue;
  const seen = new Set();
  for (const file of readdirSync(files, { recursive: true }).sort()) {
    if (!/\.(?:m?[tj]s)$/.test(file)) continue;
    const src = ts.createSourceFile(file, readFileSync(files + '/' + file, 'utf8'), ts.ScriptTarget.Latest);
    function visit(n) {
      if (ts.isStringLiteralLike(n) && /^\s*(select\s|with\s)/i.test(n.text) && n.text.length < 2000)
        seen.add(n.text.trim());
      ts.forEachChild(n, visit);
    }
    visit(src);
  }

  for (const sql of seen) out.push({ repo, read, sql });
}

if (!out.length) throw new Error('Expected sibling SQL repositories');
const reference = spawnSync(
  process.env.PYTHON ?? 'python3',
  [
    '-c',
    `
import json, logging, sys
logging.disable(logging.CRITICAL)
import sqlglot as s
out = []
for case in json.load(sys.stdin):
    try:
        statements = s.parse(case['sql'], read=case['read'])
        if len(statements) == 1 and isinstance(statements[0], s.exp.Query):
            case['expected'] = statements[0].sql(case['read'])
            out.append(case)
    except s.errors.SqlglotError:
        pass
print(json.dumps(out))
`,
  ],
  { encoding: 'utf8', input: JSON.stringify(out), maxBuffer: 64 * 1024 * 1024 },
);
if (reference.status !== 0) throw new Error(reference.stderr || reference.error?.message);
const results = {};
const total = { inputs: 0, parsed: 0, stable: 0, exact: 0 };
const referenceQueries = JSON.parse(reference.stdout);
if (!referenceQueries.length) throw new Error('The reference parser found zero queries');
for (const { repo, read, sql, expected } of referenceQueries) {
  const stats = (results[repo] ??= { inputs: 0, parsed: 0, stable: 0, exact: 0 });
  stats.inputs++;
  let query;
  try {
    query = parseOne(sql, read);
  } catch (err) {
    if (!(err instanceof ParseError)) throw err;
    if (process.env.VERBOSE) console.warn(repo, err.message);
    continue;
  }
  if (!(query instanceof Query)) throw new Error('Expected a query for ' + sql);
  stats.parsed++;
  const options = { dialect: read, unsupportedLevel: 'ignore' };
  const actual = query.sql(options);
  if (actual === expected) stats.exact++;
  const regenerated = parseOne(actual, read).sql(options);
  if (regenerated === actual) stats.stable++;
  else {
    console.error(repo, { sql, actual, regenerated });
    process.exitCode = 1;
  }
}
for (const stats of Object.values(results)) for (const key in stats) total[key] += stats[key];
console.table({ ...results, total });
