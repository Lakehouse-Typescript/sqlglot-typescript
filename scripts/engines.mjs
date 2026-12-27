import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseOne, transpile, optimize } from '../dist/index.js';
import { execute } from '../dist/executor.js';

const root = process.argv[2] ?? '..';
const load = (repo) => import(pathToFileURL(resolve(root, repo, 'dist/index.js')).href);
const events = [
  [1, 'view'],
  [2, 'purchase'],
  [3, 'view'],
  [4, 'purchase'],
];
const names = [
  { name: 'id', type: 'integer' },
  { name: 'category', type: 'string' },
];
const rows = events.map(([id, category]) => ({ id, category }));
const engines = [];
for (const name of ['iceberg-sql', 'spark-sql']) {
  const { SqlSession, memorySource } = await load(name);
  const session = new SqlSession().register('events', memorySource(names, events));
  engines.push({
    name,
    dialect: name === 'spark-sql' ? 'spark' : 'generic',
    query: async (sql) => (await session.query(sql)).rows,
  });
}
const { SessionContext } = await load('datafusion-typescript');
const ctx = new SessionContext();
ctx.register('events', ctx.fromRows(rows));
engines.push({
  name: 'datafusion-typescript',
  dialect: 'generic',
  query: async (sql) => (await ctx.sql(sql).toRows()).map((row) => Object.values(row)),
});

const cases = [
  'SELECT category, COUNT(*) AS total FROM events WHERE id >= 2 GROUP BY category ORDER BY category',
  'SELECT id, category FROM events WHERE id IN (2, 3) ORDER BY id DESC',
  'SELECT id, ROW_NUMBER() OVER (PARTITION BY category ORDER BY id) AS rn FROM events ORDER BY id',
  'WITH counted AS (SELECT category, COUNT(*) AS n FROM events GROUP BY category) SELECT category, n FROM counted WHERE n >= 2 ORDER BY category',
  'SELECT a.id, b.id AS other FROM events a JOIN events b ON a.category = b.category AND a.id < b.id ORDER BY a.id',
  "SELECT id, CASE WHEN category = 'view' THEN 1 ELSE 0 END AS viewed FROM events ORDER BY id",
];
const canonical = (values) => values.map((row) => row.map((v) => (typeof v === 'bigint' ? Number(v) : v)));
for (const text of cases) {
  const expected = execute(text, { tables: { events: rows } }).map((row) => Object.values(row));
  for (const engine of engines) {
    const [translated] = transpile(text, {
      read: 'postgres',
      write: engine.dialect,
      unsupportedLevel: 'raise',
    });
    for (const sql of [translated, optimize(parseOne(translated, engine.dialect)).sql(engine.dialect)]) {
      const actual = await engine.query(sql);
      assert.deepEqual(canonical(actual), expected, engine.name + ' ' + sql);
    }
  }
}
console.log(
  `${cases.length} queries before and after optimization agree across SQLite and ${engines.map((e) => e.name).join(', ')}.`,
);
