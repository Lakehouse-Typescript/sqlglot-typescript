import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lineage } from 'sqlglot-typescript';

const root = process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url));
const load = (repo) => import(pathToFileURL(resolve(root, repo, 'dist/index.js')).href);
const { loadProject, discoverProject, compileProject } = await load('dbt-typescript');
const { createJobEvent, withStandardFacetMetadata } = await load('openlineage-typescript');

async function compileProfiles() {
  const dir = await mkdtemp(join(tmpdir(), 'sqlglot-profiles-'));
  try {
    await mkdir(join(dir, 'models'));
    await writeFile(join(dir, 'dbt_project.yml'), "name: customers\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      join(dir, 'models', 'sources.yml'),
      `version: 2
sources:
  - name: raw
    schema: raw
    tables: [{name: profiles}]
`,
    );
    await writeFile(
      join(dir, 'models', 'staged_profiles.sql'),
      `
      SELECT customer_id AS id, LOWER(email) AS email, backup_email
      FROM {{ source('raw', 'profiles') }}
    `,
    );
    const project = await loadProject(dir);
    const discovered = await discoverProject(project, { partialParse: false });
    const result = await compileProject({ project, discovered, select: 'staged_profiles' });
    if (result.errors.length) throw result.errors[0].error;
    const model = result.compiled.find((node) => node.name === 'staged_profiles');
    assert.ok(model?.compiledCode);
    return model.compiledCode;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const merge = `MERGE INTO mart.customers AS d USING staged_profiles AS p ON d.id = p.id
  WHEN MATCHED THEN UPDATE SET email = p.email
  WHEN NOT MATCHED THEN INSERT (id, email) VALUES (p.id, COALESCE(p.email, p.backup_email))`;
const columns = lineage(null, merge, { sources: { staged_profiles: await compileProfiles() } });

const namespace = 'warehouse';
const producer = 'https://github.com/Lakehouse-Typescript/sqlglot-typescript';
const inputs = new Set();
const fields = Object.fromEntries(
  [...columns].map(([output, graph]) => {
    // Keep quoted names intact and deduplicate inputs shared by both MERGE branches.
    const refs = new Map();
    for (const { table, column } of graph.walk()) {
      if (!table || !column) continue;
      inputs.add(table);
      refs.set(JSON.stringify([table, column]), { namespace, name: table, field: column });
    }
    return [output, { inputFields: [...refs.values()] }];
  }),
);

const columnLineage = withStandardFacetMetadata('dataset', 'columnLineage', { fields }, producer);
const event = createJobEvent({
  producer,
  job: { namespace, name: 'merge_customers' },
  inputs: [...inputs].map((name) => ({ namespace, name })),
  outputs: [{ namespace, name: 'mart.customers', facets: { columnLineage } }],
});
assert.deepEqual(
  fields.id.inputFields.map((input) => input.field),
  ['customer_id'],
);
assert.deepEqual(
  fields.email.inputFields.map((input) => input.field),
  ['email', 'backup_email'],
);
assert.deepEqual([...inputs], ['raw.profiles']);
console.log(JSON.stringify(event, null, 2));
