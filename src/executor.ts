import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import type { ParseOptions } from './dialects.js';
import { Query, type Sql } from './expressions.js';
import { UnsupportedError } from './errors.js';
import { expressionOf } from './scope.js';
import { MappingSchema, type Schema } from './schema.js';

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

/** Run a single query against fresh, in-memory SQLite tables. */
export function execute(sql: Sql, options: ExecuteOptions = {}): Record<string, SQLOutputValue>[] {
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
    return statement.all(...(options.parameters ?? [])).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
