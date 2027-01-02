import { reading, type ParseOptions } from './dialects.js';
import { SchemaError } from './errors.js';
import type { Table } from './expression-nodes.js';
import { relationPath } from './relations.js';
export { tableName } from './relations.js';

export interface SchemaMapping {
  readonly [key: string]: string | readonly string[] | SchemaMapping;
}
export type Schema = MappingSchema | SchemaMapping;
type Fields = ReadonlyMap<string, string>;
const normalize = (name: string) => name.toLowerCase();

/** Resolves fully qualified paths and unique suffixes, e.g. "orders" in "sales.orders". */
export class MappingSchema {
  private readonly tables = new Map<string, Fields>();
  private readonly options: ParseOptions;
  constructor(mapping: SchemaMapping = {}, options: ParseOptions = {}) {
    this.options = { read: reading(options) };
    const add = (prefix: string, item: SchemaMapping | readonly string[]): void => {
      if (Array.isArray(item)) {
        this.addTable(prefix, item);
        return;
      }
      const entries = Object.entries(item);
      if (prefix && entries.every(([, v]) => typeof v === 'string')) {
        this.addTable(prefix, item as Record<string, string>);
        return;
      }
      for (const [name, value] of entries) {
        if (typeof value === 'string' || !value || typeof value !== 'object')
          throw new SchemaError('Expected columns for ' + name);
        add(prefix ? prefix + '.' + name : name, value);
      }
    };
    add('', mapping);
  }
  addTable(name: string | Table, columns: Readonly<Record<string, string>> | readonly string[]): this {
    const key = normalize(relationPath(name, this.options));
    const fields = new Map<string, string>(
      Array.isArray(columns) ? columns.map((s) => [s, 'UNKNOWN']) : Object.entries(columns),
    );
    this.tables.set(key, fields);
    return this;
  }
  get empty(): boolean {
    return !this.tables.size;
  }
  get(name: string | Table): Fields | undefined {
    if (this.empty) {
      return;
    }
    const path = normalize(relationPath(name, this.options));
    const exact = this.tables.get(path);
    if (exact) return exact;
    const matches = [...this.tables.keys()].filter((k) => k.endsWith('.' + path) || path.endsWith('.' + k));
    if (matches.length > 1) throw new SchemaError('Ambiguous table ' + path);
    return matches.length ? this.tables.get(matches[0]!) : undefined;
  }
  columnNames(name: string | Table): string[] {
    return [...(this.get(name)?.keys() ?? [])];
  }
  getColumnType(table: string | Table, column: string): string {
    const fields = this.get(table);
    if (!fields) return 'UNKNOWN';
    const exact = fields.get(column);
    if (exact !== undefined) return exact;
    const key = normalize(column);
    for (const [name, type] of fields) if (normalize(name) === key) return type;
    return 'UNKNOWN';
  }
}
