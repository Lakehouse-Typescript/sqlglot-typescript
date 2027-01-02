import { key, unionKey } from './analysis/identifiers.js';
import * as e from './expression-nodes.js';
import { selectAliases } from './transforms/select-aliases.js';
import { indexColumns, physicalColumn, projections } from './analysis/projections.js';
import { buildScope, expressionOf, localNodes, type AnalysisOptions, type Scope } from './analysis/scope.js';

export function isPredicate(node: e.Expression): boolean {
  return (
    node instanceof e.BooleanLiteral ||
    node instanceof e.Not ||
    node instanceof e.Between ||
    node instanceof e.In ||
    node instanceof e.Exists ||
    (node instanceof e.Binary &&
      ['and', 'or', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is'].includes(node.key))
  );
}

function infer(node: e.Expression): string | undefined {
  const left = node.child('this')?.type;
  if (node instanceof e.Alias || node instanceof e.Paren || node instanceof e.Neg || node instanceof e.Window)
    return left;
  if (node instanceof e.Literal)
    return node.isString ? 'TEXT' : /^-?\d+$/.test(node.name) ? 'BIGINT' : 'DOUBLE';
  if (isPredicate(node)) return 'BOOLEAN';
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

// Internally, null is an untyped SQL NULL. An unknown type still prevents a safe rewrite.
export type OutputType = string | null | undefined;

function mergeTypes(x: OutputType, y: OutputType): OutputType {
  if (x === null) return y;
  return y === null || x === y ? x : undefined;
}

function fieldType(
  scope: Scope,
  col: e.Column,
  schema: ReturnType<typeof buildScope>['schema'],
  types: Map<Scope, OutputType[]>,
): OutputType {
  const matches = scope.resolve(col, false);
  if (matches.length !== 1) return undefined;
  const source = matches[0]!;
  if (source.physical) {
    const type = schema.getColumnType(source.physical, physicalColumn(source, col.name));
    return type === 'UNKNOWN' ? undefined : type;
  }
  if (source.scope) {
    const index = source.columnIndex?.get(key(col.name)) ?? -1;
    return types.get(source.scope)?.[index];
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
    const tree = buildScope(expr, { ...options, validate: false });
    annotateScopeTypes(tree);
    return tree.statement;
  }
  for (const node of [...expr.walk(false)].reverse()) node.type = infer(node);
  return expr;
}

/** Keep positional types for rewrites that also need the query's source bindings. */
export function annotateScopeTypes({ scopes, schema, root }: ReturnType<typeof buildScope>) {
  const types = new Map<Scope, OutputType[]>();
  const nullColumns = new WeakSet<e.Expression>();
  const outputType = (node: e.Expression | undefined): OutputType => {
    while (node instanceof e.Alias || node instanceof e.Paren) node = node.child('this');
    return node instanceof e.Null || (node && nullColumns.has(node)) ? null : node?.type;
  };
  for (const scope of scopes) {
    const aliases = selectAliases(scope);
    const annotate = (expr: e.Expression) => {
      for (const node of [...localNodes(expr)].reverse()) {
        if (node instanceof e.Query) continue;
        const alias = node instanceof e.Column ? aliases.get(node) : undefined;
        const type = alias
          ? outputType(alias.child('this'))
          : node instanceof e.Column
            ? fieldType(scope, node, schema, types)
            : infer(node);
        if (type === null) nullColumns.add(node);
        node.type = type ?? undefined;
      }
    };
    // Make preceding aliases available before inferring the expressions that use them.
    if (aliases.size) {
      for (const item of scope.expression.iterExpressions()) {
        if (!(item instanceof e.With || item instanceof e.Query)) annotate(item);
      }
    } else annotate(scope.expression);
    if (scope === root) continue;
    if (scope.branches.length) {
      const [left, right] = scope.branches;
      const byName = scope.expression.args.byName;
      const names = byName ? indexColumns(left!.outputNames, unionKey) : undefined;
      const other = byName ? indexColumns(right!.outputNames, unionKey) : undefined;
      types.set(
        scope,
        scope.outputNames.map((name, index) => {
          const a = names ? (names.get(unionKey(name)) ?? -1) : index;
          const b = other ? (other.get(unionKey(name)) ?? -1) : index;
          const x = types.get(left!)?.[a],
            y = types.get(right!)?.[b];
          return a < 0 ? y : b < 0 ? x : mergeTypes(x, y);
        }),
      );
    } else {
      types.set(
        scope,
        projections(scope).map(({ expression: item, values }) => {
          if (values)
            return values.reduce<OutputType>((type, value) => mergeTypes(type, outputType(value)), null);
          // Generated wildcard columns are separate from the annotated SQL tree.
          if (!item.parent) annotate(item);
          return outputType(item);
        }),
      );
    }
  }
  return types;
}
