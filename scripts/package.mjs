import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'sqlglot-package-'));
const run = (exe, args) => execFileSync(exe, args, { cwd, encoding: 'utf8' });
try {
  const tarball = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .at(-1);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', './' + tarball]);
  writeFileSync(
    join(cwd, 'main.ts'),
    `
    import {exp, parseOne, lineage, select, transpile} from 'sqlglot-typescript';
    import {Column} from 'sqlglot-typescript/expressions';
    import {execute} from 'sqlglot-typescript/executor';
    const query: exp.Select = parseOne('SELECT a FROM t', {into: exp.Select});
    const filtered: exp.Select = query.where('a > 10');
    const column: Column = query.findAll(exp.Column)[0]!;
    const value: string = column.name;
    const output: string[] = transpile('SELECT 1', {write:'postgres'});
    const refs: string[] = lineage('a', query).leaves;
    if (select(value).from('t').sql() !== query.sql() || refs[0] !== 't.a' || output[0] !== 'SELECT 1') throw Error('API mismatch');
    if (execute(query,{tables:{t:[{a:42}]}})[0]?.a !== 42) throw Error('Execution mismatch');
  `,
  );
  run(process.execPath, [
    resolve('node_modules/typescript/bin/tsc'),
    '--strict',
    '--module',
    'NodeNext',
    '--target',
    'ES2023',
    '--typeRoots',
    resolve('node_modules/@types'),
    'main.ts',
  ]);
  run(process.execPath, ['main.js']);
  // Each subpath must work before the main entry has run in this process.
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      import { Expression, select } from 'sqlglot-typescript/expressions';
      const query = select('id').from('orders').where('id > 0');
      assert.equal(query.sql(), 'SELECT id FROM orders WHERE id > 0');
      const { parseOne, exp } = await import('sqlglot-typescript');
      assert.equal(Expression, exp.Expression);
      assert.ok(parseOne(query.sql()) instanceof Expression);
    `,
  ]);
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      import { execute } from 'sqlglot-typescript/executor';
      assert.deepEqual(execute('SELECT 1 AS n'), [{ n: 1 }]);
    `,
  ]);
  assert.equal(
    run(join(cwd, 'node_modules/.bin/sqlglot-typescript'), [
      '-r',
      'mysql',
      '-w',
      'postgres',
      'SELECT \`id\` FROM t',
    ]).trim(),
    'SELECT "id" FROM t',
  );
  console.log('Packed module, declarations, executor and CLI passed in a fresh offline install.');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
