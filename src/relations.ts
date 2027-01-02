import { reading, type ParseOptions } from './dialects.js';
import { OptimizeError } from './errors.js';
import { Identifier, Table } from './expression-nodes.js';
import { parseOne } from './parser.js';

/** Preserve the boundary between raw."orders.main" and raw.orders.main in paths. */
export function tableName(table: Table): string {
  return table.parts
    .map(({ name }) => (/[."]/.test(name) ? '"' + name.replaceAll('"', '""') + '"' : name))
    .join('.');
}

// Parse rendered relation names with the same quoting rules as their queries.
// Plain paths and row keys containing a literal quote keep their existing spelling.
export function quotedTable(name: string, options: ParseOptions = {}) {
  if (!name.includes('"') && !name.includes('`') && !name.includes('[')) {
    return;
  }
  const quote = reading(options).quote;
  if (!name.startsWith(quote) && !name.includes('.' + quote)) {
    return;
  }
  const table = parseOne(name, { ...options, into: Table });
  if (!(table.this instanceof Identifier) || table.alias) {
    throw new OptimizeError('Expected a table name: ' + name);
  }
  return table;
}

export function relationPath(name: string | Table, options: ParseOptions): string {
  if (typeof name !== 'string') {
    return tableName(name);
  }
  const table = quotedTable(name, options);
  return table ? tableName(table) : name;
}
