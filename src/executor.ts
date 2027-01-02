import { key } from './analysis/identifiers.js';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type { ParseOptions } from './dialects.js';
import { Identifier, Query, Table, toIdentifier, type Sql } from './expressions.js';
import { UnsupportedError } from './errors.js';
import { buildScope, expressionOf, type Scope } from './analysis/scope.js';
import { MappingSchema, type Schema } from './schema.js';
import { quotedTable, tableName } from './relations.js';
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

// Tables live in one in-memory database, each under its full input key. Keep
// dotted keys quoted and use main so a same-named CTE cannot hide a qualified
// source. Rebind column qualifiers in their own SELECT, including correlations.
function bindPaths(query: Query, names: Set<string>, schema: MappingSchema) {
  if (!names.size) return query;
  const paths = new Map<string, string[]>();
  for (const table of query.findAll(Table)) {
    if (!table.db || !(table.this instanceof Identifier)) continue;
    let path = tableName(table);
    // Keep accepting the original flat keys for inputs with quoted dots.
    if (!names.has(key(path))) {
      path = table.parts.map((part) => part.name).join('.');
    }
    if (!names.has(key(path))) continue;
    paths.set(
      key(path),
      table.parts.map((part) => key(part.name)),
    );
    table
      .set('prefix', undefined)
      .set('catalog', undefined)
      .set('db', toIdentifier('main'))
      .set('this', toIdentifier(path, true));
    schema.addTable(table, Object.fromEntries(schema.get(path)!));
  }
  if (!paths.size) return query;
  const tree = buildScope(query, { validate: false });
  for (const scope of tree.scopes) {
    for (const column of scope.columns) {
      if (!column.table) continue;
      const parts = column.parts.slice(0, -1).map((part) => key(part.name));
      const qualifier = parts.join('.');
      for (let current: Scope | undefined = scope; current; current = current.parent) {
        const matches = current.relations.filter(({ relation, alias }) => {
          if (key(alias) === qualifier) return true;
          if (!(relation instanceof Table) || relation.alias || relation.db !== 'main') return false;
          const path = paths.get(key(relation.name));
          return (
            path &&
            parts.length <= path.length &&
            parts.every((part, i) => part === path[path.length - parts.length + i])
          );
        });
        if (!matches.length) continue;
        if (matches.length > 1) throw new UnsupportedError('Ambiguous table qualifier ' + column.table);
        const { relation } = matches[0]!;
        if (
          relation instanceof Table &&
          !relation.alias &&
          relation.db === 'main' &&
          paths.has(key(relation.name))
        ) {
          column
            .set('prefix', undefined)
            .set('catalog', undefined)
            .set('db', undefined)
            .set('table', toIdentifier(relation.name, true));
        }
        break;
      }
    }
  }
  return tree.statement;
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
  const schema =
    options.schema instanceof MappingSchema ? options.schema : new MappingSchema(options.schema, options);
  const inputSchema = new MappingSchema();
  const names = new Set<string>();
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('BEGIN');
    for (const [input, rows] of Object.entries(options.tables ?? {})) {
      const table = quotedTable(input, options);
      const name = table?.db ? tableName(table) : (table?.name ?? input);
      if (name.includes('.')) names.add(key(name));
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
      bindPaths(query, names, inputSchema).sql({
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
