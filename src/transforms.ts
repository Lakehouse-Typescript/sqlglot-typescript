import type { Dialect } from './dialects.js';

const types: Record<string, Record<string, string>> = {
  postgres: {
    TINYINT: 'SMALLINT',
    DOUBLE: 'DOUBLE PRECISION',
    FLOAT: 'REAL',
    BINARY: 'BYTEA',
    VARBINARY: 'BYTEA',
    TIMESTAMPTZ: 'TIMESTAMPTZ',
  },
  duckdb: { FLOAT: 'REAL', BINARY: 'BLOB', VARBINARY: 'BLOB' },
  mysql: { TIMESTAMP: 'DATETIME', TIMESTAMPTZ: 'TIMESTAMP' },
  bigquery: {
    TINYINT: 'INT64',
    SMALLINT: 'INT64',
    INT: 'INT64',
    BIGINT: 'INT64',
    DOUBLE: 'FLOAT64',
    FLOAT: 'FLOAT64',
    TEXT: 'STRING',
    VARCHAR: 'STRING',
    CHAR: 'STRING',
    BOOLEAN: 'BOOL',
    BINARY: 'BYTES',
    VARBINARY: 'BYTES',
    TIMESTAMP: 'DATETIME',
    TIMESTAMPTZ: 'TIMESTAMP',
    DECIMAL: 'NUMERIC',
  },
  spark: { TEXT: 'STRING', VARBINARY: 'BINARY' },
  trino: {
    TEXT: 'VARCHAR',
    INT: 'INTEGER',
    FLOAT: 'REAL',
    BINARY: 'VARBINARY',
    TIMESTAMPTZ: 'TIMESTAMP WITH TIME ZONE',
    STRUCT: 'ROW',
  },
  snowflake: { TEXT: 'VARCHAR' },
  tsql: {
    INT: 'INTEGER',
    BOOLEAN: 'BIT',
    TEXT: 'VARCHAR(MAX)',
    DOUBLE: 'FLOAT',
    TIMESTAMP: 'DATETIME2',
    TIMESTAMPTZ: 'DATETIMEOFFSET',
    DECIMAL: 'NUMERIC',
  },
  sqlite: {
    DECIMAL: 'REAL',
    INT: 'INTEGER',
    BIGINT: 'INTEGER',
    TINYINT: 'INTEGER',
    SMALLINT: 'INTEGER',
    FLOAT: 'REAL',
    DOUBLE: 'REAL',
    BINARY: 'BLOB',
    VARCHAR: 'TEXT',
    BOOLEAN: 'INTEGER',
  },
  oracle: { TEXT: 'CLOB', VARCHAR: 'VARCHAR2', INT: 'INT', BIGINT: 'NUMBER', DOUBLE: 'DOUBLE PRECISION' },
  clickhouse: {
    TINYINT: 'Int8',
    SMALLINT: 'Int16',
    DECIMAL: 'Decimal',
    INT: 'Int32',
    BIGINT: 'Int64',
    DOUBLE: 'Float64',
    FLOAT: 'Float32',
    BOOLEAN: 'Bool',
    TEXT: 'String',
    TIMESTAMP: 'DateTime',
    DATE: 'Date',
    ARRAY: 'Array',
    MAP: 'Map',
    TUPLE: 'Tuple',
    NULLABLE: 'Nullable',
    LOWCARDINALITY: 'LowCardinality',
    VARIANT: 'Variant',
  },
};
export function typeName(name: string, d: Dialect, cast: boolean): string {
  if (d.is('mysql') && cast) {
    if (['TINYINT', 'SMALLINT', 'INT', 'BIGINT', 'BOOLEAN'].includes(name)) return 'SIGNED';
    if (['TEXT', 'VARCHAR'].includes(name)) return 'CHAR';
  }
  const key = d.is('spark2', 'databricks', 'hive')
    ? 'spark'
    : d.is('presto', 'athena', 'dune')
      ? 'trino'
      : d.is('redshift', 'materialize', 'risingwave')
        ? 'postgres'
        : d.is('fabric')
          ? 'tsql'
          : d.name;
  const mapping = types[key];
  return mapping && Object.hasOwn(mapping, name) ? mapping[name]! : name;
}

const java: Record<string, string> = {
  '%Y': 'yyyy',
  '%y': 'yy',
  '%m': 'MM',
  '%-m': 'M',
  '%d': 'dd',
  '%-d': 'd',
  '%H': 'HH',
  '%I': 'hh',
  '%M': 'mm',
  '%S': 'ss',
  '%b': 'MMM',
  '%B': 'MMMM',
  '%a': 'EEE',
  '%A': 'EEEE',
  '%p': 'a',
  '%f': 'SSSSSS',
};
const postgres: Record<string, string> = {
  '%Y': 'YYYY',
  '%y': 'YY',
  '%m': 'MM',
  '%-m': 'FMMM',
  '%d': 'DD',
  '%-d': 'FMDD',
  '%H': 'HH24',
  '%I': 'HH12',
  '%M': 'MI',
  '%S': 'SS',
  '%b': 'Mon',
  '%B': 'Month',
  '%a': 'Dy',
  '%A': 'Day',
  '%p': 'AM',
  '%f': 'US',
};
export function formatTime(input: string, d: Dialect): string {
  if (d.is('bigquery')) return input.replaceAll('%Y-%m-%d', '%F');
  const mapping = d.is('spark', 'spark2', 'hive', 'databricks')
    ? java
    : d.is('postgres', 'snowflake', 'oracle', 'redshift')
      ? postgres
      : undefined;
  return mapping ? input.replace(/%-?[a-zA-Z]/g, (token) => mapping[token] ?? token) : input;
}

/** Normalize common Java and SQL datetime patterns into strftime directives. */
export function parseTime(input: string, dialect: Dialect): string {
  if (dialect.is('bigquery')) return input.replaceAll('%F', '%Y-%m-%d');
  const isJava = dialect.is('spark', 'spark2', 'hive', 'databricks');
  const tokens = isJava ? java : postgres;
  const entries = Object.entries(tokens).sort((a, b) => b[1].length - a[1].length);
  const quote = isJava ? "'" : '"';
  let out = '';
  for (let i = 0; i < input.length;) {
    if (input[i] === quote) {
      const end = input.indexOf(quote, i + 1);
      if (end < 0) return input;
      out += input.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    const found = entries.find(([, part]) =>
      isJava
        ? input.startsWith(part, i)
        : input.slice(i, i + part.length).toUpperCase() === part.toUpperCase(),
    );
    if (found) {
      out += found[0];
      i += found[1].length;
    } else out += input[i++]!;
  }
  return out;
}
