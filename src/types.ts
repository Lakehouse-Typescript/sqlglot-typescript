import * as e from './expressions.js';
import { buildScope, expressionOf, key, localNodes, type AnalysisOptions, type Scope } from './scope.js';

function infer(node: e.Expression): string | undefined {
  const left = node.child('this')?.type;
  if (node instanceof e.Alias || node instanceof e.Paren || node instanceof e.Neg || node instanceof e.Window)
    return left;
  if (node instanceof e.Literal)
    return node.isString ? 'TEXT' : /^-?\d+$/.test(node.name) ? 'BIGINT' : 'DOUBLE';
  if (
    node instanceof e.BooleanLiteral ||
    node instanceof e.Not ||
    node instanceof e.Between ||
    node instanceof e.In ||
    node instanceof e.Exists ||
    (node instanceof e.Binary &&
      ['and', 'or', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is'].includes(node.key))
  )
    return 'BOOLEAN';
  if (node instanceof e.Cast) return node.child('to')?.sql();
  if (node instanceof e.ArrayExpr && !node.args.map && !node.args.dictionary)
    return 'ARRAY<' + (node.expressions[0]?.type ?? 'UNKNOWN') + '>';
  if (node instanceof e.Bracket && left)
    return /^ARRAY[<(](.*)[>)]$/i.exec(left)?.[1] ?? /^(.*)\[\]$/.exec(left)?.[1];
  if (node instanceof e.Count || node instanceof e.RowNumber) return 'BIGINT';
  if (node instanceof e.Avg) return 'DOUBLE';
  if (node instanceof e.Func) {
    if (['UPPER', 'LOWER', 'TRIM', 'SUBSTRING', 'CONCAT', 'TIME_TO_STR'].includes(node.sqlName))
      return 'TEXT';
    if (node instanceof e.AggFunc || node instanceof e.Coalesce)
      return node.expressions.find((v) => v.type)?.type;
  }
  if (node instanceof e.Add || node instanceof e.Sub || node instanceof e.Mul || node instanceof e.Mod) {
    const right = node.right.type;
    if (left && left === right) return left;
    if (left && right && [left, right].every((t) => /^(INT|SMALLINT|BIGINT|TINYINT)$/i.test(t)))
      return 'BIGINT';
  }
  return undefined;
}

function fieldType(
  scope: Scope,
  col: e.Column,
  schema: ReturnType<typeof buildScope>['schema'],
): string | undefined {
  const matches = scope.resolve(col, false);
  if (matches.length !== 1) return undefined;
  const source = matches[0]!;
  if (source.physical) {
    const type = schema.getColumnType(source.physical, col.name);
    return type === 'UNKNOWN' ? undefined : type;
  }
  if (source.scope) {
    const index = source.columns?.findIndex((name) => key(name) === key(col.name)) ?? -1;
    return source.scope.expression.selects[index]?.type;
  }
  return undefined;
}

/** Annotate a copy. Unknown and ambiguous column types remain undefined. */
export function annotateTypes(input: e.Sql, options: AnalysisOptions = {}): e.Expression {
  const expr = expressionOf(input, options);
  if (
    expr instanceof e.Query ||
    ((expr instanceof e.Insert || expr instanceof e.Create) && expr.expression instanceof e.Query)
  ) {
    const { statement, scopes, schema } = buildScope(expr, options);
    for (const scope of scopes) {
      for (const node of [...localNodes(scope.expression)].reverse()) {
        if (node instanceof e.Query) continue;
        node.type = node instanceof e.Column ? fieldType(scope, node, schema) : infer(node);
      }
    }
    return statement;
  }
  for (const node of [...expr.walk(false)].reverse()) node.type = infer(node);
  return expr;
}
