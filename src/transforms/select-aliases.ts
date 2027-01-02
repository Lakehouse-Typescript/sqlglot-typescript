import { key, unionKey } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';
import { inputColumn } from '../lambda.js';
import { buildScope, localNodes, type Scope } from '../analysis/scope.js';
import type { Schema } from '../schema.js';

/** DuckDB resolves input fields first, then the last explicit alias with this name. */
export function selectAliases(scope: Scope): Map<e.Column, e.Alias> {
  const refs = new Map<e.Column, e.Alias>();
  const query = scope.expression;
  if (!(query instanceof e.Select) || query.args.read !== 'duckdb') return refs;
  const names = new Map<string, e.Alias>();
  for (const item of query.expressions) {
    if (item instanceof e.Alias) names.set(unionKey(item.alias), item);
  }
  if (!names.size) return refs;
  const sources = [...scope.sources.values()];
  const inputs = new Set<string>();
  const bind = (value: e.Expression, before: number) => {
    for (const col of localNodes(value)) {
      if (!(col instanceof e.Column) || col.isStar) continue;
      const name = unionKey(col.name);
      const alias = names.get(name);
      if (!alias || !inputColumn(scope, col)) continue;
      // Even without a schema, a field used to define its own alias is an input.
      if (col.table || alias.index! >= before) {
        if (!col.table || scope.sources.has(key(col.table))) inputs.add(name);
        continue;
      }
      if (inputs.has(name) || sources.some((source) => source.columnIndex?.has(key(col.name)))) continue;
      refs.set(col, alias);
    }
  };
  query.expressions.forEach(bind);
  const where = query.child('where');
  if (where) bind(where, query.expressions.length);
  return refs;
}

// Only inline known built-ins. A user-defined call can have side effects.
const stableFunctions = new Set(
  [
    'ABS CEIL CEILING FLOOR ROUND SIGN POWER POW SQRT EXP LN LOG LOG10 MOD',
    'COUNT COUNT_IF COUNTIF SUM AVG MIN MAX ROW_NUMBER RANK DENSE_RANK LAG LEAD FIRST_VALUE LAST_VALUE',
    'COALESCE NULLIF IF IFNULL IIF GREATEST LEAST',
    'UPPER LOWER LENGTH CHAR_LENGTH TRIM LTRIM RTRIM SUBSTR SUBSTRING CONCAT REPLACE',
    'STARTS_WITH ENDS_WITH PREFIX SUFFIX CONTAINS SPLIT_PART',
    'DATE_DIFF DATEDIFF DATE_ADD DATE_TRUNC DATE_PART EXTRACT TIME_TO_STR',
  ]
    .join(' ')
    .split(' '),
);

function safeToRepeat(node: e.Expression): boolean {
  if (node instanceof e.Query || (node instanceof e.Var && node.args.opaque)) return false;
  if (node instanceof e.Func) return stableFunctions.has(node.sqlName);
  return !(node instanceof e.Placeholder && node.name === '?');
}

/** SQLite projections cannot refer to other names in the same SELECT list. */
export function lowerSelectAliases(
  input: e.Expression,
  schema: Schema | undefined,
  report: (reason: string) => void,
): e.Expression {
  const { statement, scopes } = buildScope(input, { schema, validate: false });
  let numbered = false;
  let remaining = 10000;
  for (const scope of scopes) {
    const refs = selectAliases(scope);
    if (!refs.size) continue;
    // Repeated placeholders must keep their original slot across CTEs and nested queries.
    if (!numbered) {
      for (const param of statement.findAll(e.Placeholder)) {
        if (param.name === '?' && param.args.slot) param.set('this', '?' + param.args.slot);
        if (/^\$\d+$/.test(param.name)) param.set('this', '?' + param.name.slice(1));
      }
      numbered = true;
    }
    // References are visited in projection order, so each definition already contains its inputs.
    for (const [column, alias] of refs) {
      const value = alias.child('this')!;
      // Repeated references in a chain can grow exponentially even for a short source query.
      for (const node of value.walk()) {
        if (!safeToRepeat(node)) {
          report(
            'Project ' +
              alias.alias +
              ' in a subquery before reusing an expression that may change when repeated',
          );
          return input;
        }
        if (--remaining < 0 || node.depth > 160) {
          report('Use a subquery to shorten the chain of DuckDB projection aliases');
          return input;
        }
      }
      const wrapped = new e.Paren({ this: value.copy() });
      wrapped.type = value.type;
      const replacement =
        column.parent instanceof e.Select
          ? new e.Alias({ this: wrapped, alias: column.child('this')!.copy() })
          : wrapped;
      replacement.comments = column.comments;
      column.replace(replacement);
    }
  }
  return statement;
}
