import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type { ParseOptions } from './dialects.js';
import { Query, type Sql } from './expressions.js';
import { UnsupportedError } from './errors.js';
import { expressionOf } from './scope.js';
import { MappingSchema, type Schema } from './schema.js';
import { tokenize } from './tokenizer.js';

export type Row = Readonly<Record<string, SQLInputValue | boolean>>;
export interface ExecuteOptions extends ParseOptions {
  tables?: Readonly<Record<string, readonly Row[]>>;
  schema?: Schema;
  parameters?: readonly SQLInputValue[];
  readBigInts?: boolean;
}
function identifier(name: string): string {
  if (!name || name.includes('\0')) throw new TypeError('Expected an identifier');
  return '"' + name.replaceAll('"', '""') + '"';
}
function affinity(type: string): string {
  if (/INT|BOOL/i.test(type)) return 'INTEGER';
  if (/REAL|FLOA|DOUB|DECIMAL|NUMERIC/i.test(type)) return 'REAL';
  if (/CHAR|TEXT|STRING/i.test(type)) return 'TEXT';
  return 'BLOB';
}

type Bindings = [Record<string, SQLInputValue>, ...SQLInputValue[]];
let numberedAreNamed: boolean | undefined;

function bindings(db: DatabaseSync, sql: string, values: readonly SQLInputValue[]): Bindings {
  if (!values.length || !/\?\d/.test(sql)) return [{}, ...values];
  // Older node:sqlite releases skip ?N slots when binding anonymous arguments.
  // Probe the driver once. Keep SQLite's numbering even after a QUALIFY rewrite.
  numberedAreNamed ??= db.prepare('SELECT ?1 AS first, ? AS second').get({ '?1': 1 }, 2)?.first === 1;
  if (!numberedAreNamed) return [{}, ...values];
  const slots = new Map<number, string>();
  for (const token of tokenize(sql, 'sqlite')) {
    if (token.kind !== 'placeholder' || !/^\?\d+$/.test(token.value)) continue;
    const index = Number(token.value.slice(1)) - 1;
    if (!slots.has(index)) slots.set(index, token.value);
  }
  const named: Record<string, SQLInputValue> = {};
  const rest: SQLInputValue[] = [];
  for (const [index, value] of values.entries()) {
    const slot = slots.get(index);
    if (slot) named[slot] = value;
    else rest.push(value);
  }
  return [named, ...rest];
}

function run<T>(
  sql: Sql,
  options: ExecuteOptions,
  read: (statement: StatementSync, db: DatabaseSync, parameters: Bindings) => T,
): T {
  const query = expressionOf(sql, options);
  if (!(query instanceof Query)) throw new UnsupportedError('Execution expects one query');
  const schema = options.schema instanceof MappingSchema ? options.schema : new MappingSchema(options.schema);
  const inputSchema = new MappingSchema();
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('BEGIN');
    for (const [name, rows] of Object.entries(options.tables ?? {})) {
      const columns = new Set(schema.columnNames(name));
      for (const row of rows) for (const field of Object.keys(row)) columns.add(field);
      if (!columns.size) throw new TypeError('Supply a schema for empty table ' + name);
      const fields = [...columns];
      inputSchema.addTable(
        name,
        Object.fromEntries(fields.map((field) => [field, schema.getColumnType(name, field)])),
      );
      const definitions = fields.map(
        (col) => identifier(col) + ' ' + affinity(schema.getColumnType(name, col)),
      );
      db.exec('CREATE TABLE ' + identifier(name) + ' (' + definitions.join(', ') + ')');
      const statement = db.prepare(
        'INSERT INTO ' + identifier(name) + ' VALUES (' + fields.map(() => '?').join(', ') + ')',
      );
      for (const row of rows)
        statement.run(
          ...fields.map((col) => {
            const value = Object.hasOwn(row, col) ? row[col] : null;
            return typeof value === 'boolean' ? Number(value) : (value ?? null);
          }),
        );
    }
    db.exec('COMMIT');
    const statement = db.prepare(
      query.sql({
        dialect: 'sqlite',
        unsupportedLevel: 'raise',
        schema: inputSchema.empty ? undefined : inputSchema,
      }),
    );
    if (options.readBigInts) statement.setReadBigInts(true);
    return read(statement, db, bindings(db, statement.sourceSQL, options.parameters ?? []));
  } finally {
    db.close();
  }
}

function duplicate(name?: string): never {
  if (name === undefined) throw new UnsupportedError('Duplicate result column. Use unique aliases.');
  throw new UnsupportedError(
    'Duplicate result column ' + JSON.stringify(name) + '. Use unique aliases or executeRows().',
  );
}

/** Return one object per row, with a distinct key for each output column. */
export function execute(sql: Sql, options: ExecuteOptions = {}): Record<string, SQLOutputValue>[] {
  return run(sql, options, (statement, db, parameters) => {
    const metadata = statement.columns?.();
    if (metadata) {
      const names = new Set<string>();
      for (const { name } of metadata) {
        if (names.has(name)) duplicate(name);
        names.add(name);
      }
    }
    const rows = statement.all(...parameters);
    if (rows.length && !metadata) {
      // Node 22.15 only exposes object rows. SQLite gives every column of a
      // derived table a unique name, so its width reveals any overwritten key.
      db.prepare('CREATE TEMP TABLE __shape AS SELECT * FROM (' + statement.sourceSQL + ') LIMIT 0').run(
        ...parameters,
      );
      if (db.prepare('PRAGMA temp.table_info(__shape)').all().length !== Object.keys(rows[0]!).length)
        duplicate();
    }
    return rows.map((row) => ({ ...row }));
  });
}

/** Preserve projected column order and repeated names, including on an empty result. */
export function executeRows(
  sql: Sql,
  options: ExecuteOptions = {},
): {
  columns: string[];
  rows: SQLOutputValue[][];
} {
  return run(sql, options, (statement, _db, parameters) => {
    if (typeof statement.setReturnArrays !== 'function' || typeof statement.columns !== 'function')
      throw new UnsupportedError('executeRows requires SQLite array results. Use Node.js 22.16+ or 24+.');
    const columns = statement.columns().map((column) => column.name);
    statement.setReturnArrays(true);
    // Node's StatementSync.all type only describes the default object mode.
    const rows = statement.all(...parameters) as unknown as SQLOutputValue[][];
    return { columns, rows };
  });
}
