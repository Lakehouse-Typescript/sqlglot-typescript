import type { Schema } from './schema.js';
import { DialectError, type ErrorLevel } from './errors.js';

export const dialects = [
  'generic',
  'athena',
  'bigquery',
  'clickhouse',
  'databricks',
  'doris',
  'drill',
  'druid',
  'duckdb',
  'dune',
  'fabric',
  'hive',
  'materialize',
  'mysql',
  'oracle',
  'postgres',
  'presto',
  'redshift',
  'risingwave',
  'snowflake',
  'spark',
  'spark2',
  'sqlite',
  'starrocks',
  'teradata',
  'trino',
  'tsql',
] as const;
export type DialectName = (typeof dialects)[number];
export type DialectInput = string | Dialect;
export interface ParseOptions {
  read?: DialectInput;
  dialect?: DialectInput;
  maxDepth?: number;
  maxTokens?: number;
}
export interface GenerateOptions {
  schema?: Schema;
  dialect?: DialectInput;
  write?: DialectInput;
  identify?: boolean;
  pretty?: boolean;
  indent?: number;
  comments?: boolean;
  normalize?: boolean;
  unsupportedLevel?: ErrorLevel | 'warn' | 'raise' | 'ignore' | 'immediate';
  onWarning?: (message: string) => void;
}
export type TranspileOptions = ParseOptions & GenerateOptions & { identity?: boolean };
const aliases = new Map<string, DialectName>(
  Object.entries({
    '': 'generic',
    sqlglot: 'generic',
    postgresql: 'postgres',
    pg: 'postgres',
    mssql: 'tsql',
    sqlserver: 'tsql',
    sparksql: 'spark',
    starburst: 'trino',
    bq: 'bigquery',
  }),
);
const cache = new Map<string, Dialect>();

export class Dialect {
  readonly name: DialectName;
  readonly quote: string;
  readonly close: string;
  readonly backslash: boolean;
  readonly doubleStrings: boolean;
  readonly nulls: 'small' | 'large' | 'last';
  readonly offset: number;

  private constructor(name: DialectName) {
    this.name = name;
    this.quote = this.is('tsql', 'fabric')
      ? '['
      : this.is('mysql', 'bigquery', 'spark', 'spark2', 'hive', 'databricks', 'doris', 'starrocks', 'drill')
        ? '`'
        : '"';
    this.close = this.quote === '[' ? ']' : this.quote;
    this.doubleStrings = this.quote === '`' && !this.is('drill');
    this.backslash = this.doubleStrings || this.is('snowflake', 'clickhouse');
    this.nulls = this.is('presto', 'trino', 'athena', 'dune', 'duckdb', 'clickhouse', 'drill')
      ? 'last'
      : this.is('postgres', 'redshift', 'oracle', 'snowflake', 'materialize', 'risingwave')
        ? 'large'
        : 'small';
    this.offset = this.is('postgres', 'redshift', 'duckdb', 'presto', 'trino', 'athena', 'dune', 'clickhouse')
      ? 1
      : 0;
    Object.freeze(this);
  }
  is(...names: DialectName[]): boolean {
    return names.includes(this.name);
  }
  get supportsQualify(): boolean {
    return this.is(
      'generic',
      'bigquery',
      'snowflake',
      'duckdb',
      'databricks',
      'redshift',
      'clickhouse',
      'teradata',
    );
  }
  static get(value: DialectInput = ''): Dialect {
    if (value instanceof Dialect) return value;
    const key = value.toLowerCase().trim();
    const name = aliases.get(key) ?? key;
    if (!cache.has(name)) {
      if (!dialects.some((d) => d === name))
        throw new DialectError(`Unknown dialect '${value}'. Choose from ${dialects.join(', ')}`);
      cache.set(name, new Dialect(name as DialectName));
    }
    return cache.get(name)!;
  }
}
export function reading(options: ParseOptions | DialectInput = {}): Dialect {
  return Dialect.get(
    typeof options === 'string' || options instanceof Dialect ? options : (options.read ?? options.dialect),
  );
}
