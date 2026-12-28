import * as e from './expressions.js';
import type { Dialect } from './dialects.js';

type Report = (message: string) => void;

type NumericKind = 'integer' | 'fractional' | 'null';

function numericKind(expression: e.Expression): NumericKind | undefined {
  if (expression instanceof e.Neg || expression instanceof e.Paren)
    return numericKind(expression.child('this')!);
  if (expression instanceof e.Null) return 'null';
  if (expression instanceof e.Count || expression instanceof e.RowNumber) return 'integer';
  if (expression instanceof e.Avg) return 'fractional';
  if (expression instanceof e.Literal && expression.isNumber)
    return /^-?\d+$/.test(expression.name) ? 'integer' : 'fractional';
  if (expression instanceof e.Func && expression.sqlName === 'NULLIF' && expression.expressions.length === 2)
    return numericKind(expression.expressions[0]!);
  // Nested integer division truncates at each operator, before the enclosing expression uses it.
  if (
    (expression instanceof e.Div && truncating.has(expression.text('read'))) ||
    expression instanceof e.Add ||
    expression instanceof e.Sub ||
    expression instanceof e.Mul
  ) {
    const a = numericKind(expression.left);
    const b = numericKind(expression.right);
    if (a === 'null' || b === 'null') return 'null';
    if (a === 'fractional' || b === 'fractional') return 'fractional';
    if (a === 'integer' && b === 'integer') return 'integer';
  }
  const type = expression.type ?? (expression instanceof e.Cast ? expression.text('to') : '');
  if (/^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT(?:EGER)?|INT[248]|INT64)$/i.test(type)) return 'integer';
  if (/^(?:FLOAT(?:4|8|64)?|REAL|DOUBLE(?: PRECISION)?|DECIMAL|NUMERIC)(?:\(.*\))?$/i.test(type))
    return 'fractional';
}

function zero(expression: e.Expression): boolean {
  if (expression instanceof e.Paren || expression instanceof e.Neg || expression instanceof e.Cast)
    return zero(expression.child('this')!);
  return expression instanceof e.Literal && expression.isNumber && Number(expression.name) === 0;
}

const truncating = new Set(['postgres', 'sqlite', 'trino', 'presto', 'athena', 'tsql', 'fabric']);
const fractional = new Set([
  'duckdb',
  'bigquery',
  'spark',
  'spark2',
  'databricks',
  'hive',
  'mysql',
  'clickhouse',
  'snowflake',
]);

/** Carry division semantics on the parsed operator so copies and serialized trees keep them. */
export function division(
  n: e.Binary,
  target: Dialect,
  left: string,
  right: string,
  report: Report,
): string | undefined {
  const source = n.text('read');
  if (!source || source === target.name || target.is('generic')) return;
  const op = n.text('op');
  if (op === '/' && fractional.has(source) && truncating.has(target.name)) {
    if (source === 'duckdb' && target.is('sqlite') && zero(n.right))
      report('SQLite represents division by zero as NULL instead of a non-finite number');
    const type = target.is('sqlite')
      ? 'REAL'
      : target.is('tsql', 'fabric')
        ? 'FLOAT'
        : target.is('trino', 'presto', 'athena')
          ? 'DOUBLE'
          : 'DOUBLE PRECISION';
    const denominator =
      !target.is('sqlite') && ['mysql', 'hive', 'spark2'].includes(source)
        ? 'NULLIF(' + right + ', 0)'
        : right;
    return 'CAST(' + left + ' AS ' + type + ') / ' + denominator;
  }
  if (op === '//' && source === 'duckdb' && target.is('sqlite')) {
    if (zero(n.right)) report('SQLite cannot reproduce integer division by zero');
    // SQLite chooses integer or real division at runtime according to the operand types.
    return left + ' / ' + right;
  }
  if (op === '/' && truncating.has(source) && target.is('duckdb')) {
    const a = numericKind(n.left);
    const b = numericKind(n.right);
    if ((!a || !b) && a !== 'null' && b !== 'null')
      report('Supply numeric operand types to choose integer or floating-point division in DuckDB');
    const operator = a === 'integer' && b === 'integer' ? ' // ' : ' / ';
    // SQLite returns NULL for a zero divisor in both integer and real arithmetic.
    const safe =
      n.right instanceof e.Null ||
      (n.right instanceof e.Literal && n.right.isNumber && !zero(n.right)) ||
      (n.right instanceof e.Func &&
        n.right.sqlName === 'NULLIF' &&
        n.right.expressions.length === 2 &&
        zero(n.right.expressions[1]!));
    const denominator = source === 'sqlite' && !safe ? 'NULLIF(' + right + ', 0)' : right;
    return left + operator + denominator;
  }
}

const aggregates = new Set([
  'COUNTIF',
  'COUNT_IF',
  'BOOL_AND',
  'BOOL_OR',
  'STRING_AGG',
  'GROUP_CONCAT',
  'ARRAY_AGG',
  'LIST',
  'MEDIAN',
  'STDDEV',
  'VARIANCE',
  'ANY_VALUE',
  'TOTAL',
]);

/** Ordinals keep aliases, parameters and expressions evaluated exactly as projected. */
export function groupAll(select: e.Select, report: Report): string | undefined {
  const positions: number[] = [];
  for (const [index, projection] of select.expressions.entries()) {
    if (projection.isStar) {
      report('Expand the wildcard with a schema before translating GROUP BY ALL');
      return;
    }
    let column = false;
    let aggregate = false;
    for (const node of projection.walk(
      false,
      (item) => item instanceof e.Query || item instanceof e.Window,
    )) {
      if (node instanceof e.Column) column = true;
      if (node instanceof e.AggFunc || (node instanceof e.Func && aggregates.has(node.sqlName)))
        aggregate = true;
      if (node instanceof e.Query) {
        report('A subquery in GROUP BY ALL needs explicit grouping keys');
        return;
      }
    }
    if (column && !aggregate) positions.push(index + 1);
  }
  return positions.length ? 'GROUP BY ' + positions.join(', ') : '';
}

const extractFormat = new Map(
  Object.entries({
    YEAR: '%Y',
    MONTH: '%m',
    DAY: '%d',
    HOUR: '%H',
    MINUTE: '%M',
    DOW: '%w',
    DOY: '%j',
  }),
);
const truncFormat = new Map(
  Object.entries({
    YEAR: '%Y-01-01 00:00:00',
    MONTH: '%Y-%m-01 00:00:00',
    DAY: '%Y-%m-%d 00:00:00',
    HOUR: '%Y-%m-%d %H:00:00',
    MINUTE: '%Y-%m-%d %H:%M:00',
    SECOND: '%Y-%m-%d %H:%M:%S',
  }),
);

export function sqliteFunction(n: e.Func, args: string[], report: Report): string | undefined {
  const name = n.sqlName;
  const source = n.text('read');
  if (!source || source === 'sqlite') return;
  const [x, y] = args;
  if (name === 'SAFE_DIVIDE' && source === 'bigquery' && args.length === 2)
    return '(CAST(' + x + ' AS REAL) / NULLIF(' + y + ', 0))';
  if ((name === 'COUNTIF' || name === 'COUNT_IF') && args.length === 1) {
    if (n.args.distinct) report('DISTINCT in a conditional count requires an explicit expression');
    if (source === 'duckdb') return 'SUM(CAST((' + x + ') AS INTEGER))';
    if (source === 'snowflake') return 'NULLIF(COUNT(CASE WHEN ' + x + ' THEN 1 END), 0)';
    return 'COUNT(CASE WHEN ' + x + ' THEN 1 END)';
  }
  if (name === 'EXTRACT' || name === 'DATE_TRUNC' || name === 'DATE_PART') {
    const reversed = name === 'DATE_TRUNC' && source === 'bigquery';
    const unit = n.expressions[reversed ? 1 : 0];
    const value = reversed ? x : y;
    const part = unit?.name.toUpperCase() ?? '';
    const literal = unit instanceof e.Literal && unit.isString;
    const keyword =
      (name === 'EXTRACT' && unit instanceof e.Var) ||
      (unit instanceof e.Column && !unit.table && (reversed || source === 'snowflake'));
    if (args.length === 2 && (literal || keyword)) {
      if (name === 'DATE_TRUNC') {
        const format = truncFormat.get(part);
        if (format && (!reversed || ['YEAR', 'MONTH', 'DAY'].includes(part)))
          return "STRFTIME('" + (reversed ? format.split(' ')[0] : format) + "', " + value + ')';
      } else {
        const format = extractFormat.get(part);
        if (format) return "CAST(STRFTIME('" + format + "', " + value + ') AS INTEGER)';
      }
    }
    report(name + ' requires a supported literal date part and one date value in SQLite');
  }
}
