import * as e from './expression-nodes.js';
import type { Scope } from './analysis/scope.js';

const duckListFunctions = new Set([
  'APPLY',
  'FILTER',
  'REDUCE',
  'LIST_APPLY',
  'LIST_FILTER',
  'LIST_REDUCE',
  'LIST_TRANSFORM',
  'ARRAY_APPLY',
  'ARRAY_FILTER',
  'ARRAY_REDUCE',
  'ARRAY_TRANSFORM',
]);
const higherOrder = new Set([
  ...duckListFunctions,
  'AGGREGATE',
  'ARRAY_SORT',
  'EXISTS',
  'FORALL',
  'INVOKE',
  'MAP_FILTER',
  'MAP_ZIP_WITH',
  'REGEXP_REPLACE',
  'TRANSFORM',
  'TRANSFORM_KEYS',
  'TRANSFORM_VALUES',
  'ZIP_WITH',
]);

function parameters(lambda: e.Lambda): e.Expression[] {
  // The parser also represents low-precedence JSON arrows as Lambda nodes.
  let arg: e.Expression = lambda;
  while (arg.parent instanceof e.Paren) arg = arg.parent;
  if (!(arg.parent instanceof e.Func)) return [];
  const fn = arg.parent.sqlName;
  if (
    lambda.args.read === 'duckdb' &&
    !(fn === 'INVOKE' ? arg.index === 0 : arg.index === 1 && duckListFunctions.has(fn))
  )
    return [];
  let params = lambda.child('this');
  while (params instanceof e.Paren) params = params.child('this');
  // Without a source dialect, an arrow in a scalar function can be JSON access.
  // A tuple or a reference to the parameter in the body identifies a callback.
  const callbackPosition = fn === 'INVOKE' ? arg.index === 0 : arg.index !== 0 && higherOrder.has(fn);
  if (lambda.args.read === 'generic' && params instanceof e.Column && !callbackPosition) {
    const name = params.name.toLowerCase();
    if (!lambda.expression?.findAll(e.Column).some((col) => col.parts[0]?.name.toLowerCase() === name))
      return [];
  }
  return params instanceof e.Tuple ? params.expressions : params ? [params] : [];
}

/** Find the closest binding for a path, including in nested lambdas. */
export function lambdaBinding(column: e.Column, qualifier?: string): e.Lambda | undefined {
  for (let node = column.parent; node && !(node instanceof e.Query); node = node.parent) {
    if (!(node instanceof e.Lambda)) continue;
    const name = qualifier ?? column.parts[0]?.name;
    for (const param of parameters(node)) {
      if (!(param instanceof e.Column) || param.table) continue;
      if (
        node.args.read === 'clickhouse'
          ? param.name === name
          : param.name.toLowerCase() === name?.toLowerCase()
      )
        return node;
    }
  }
}

/** Return the physical reference, or undefined for a lambda parameter or its fields. */
export function inputColumn(scope: Scope, column: e.Column): e.Column | undefined {
  const binding = lambdaBinding(column);
  if (!binding) return column;
  if (binding.args.read !== 'duckdb' || !column.table) return;
  // DuckDB resolves a qualified table column before a field on a lambda parameter.
  const [root, field] = column.parts;
  const name = root!.name.toLowerCase();
  const source = scope.sources.get(name);
  if (
    source &&
    (!source.columnIndex || source.columnIndex.has(field!.name.toLowerCase()) || source.columnIndex.has('*'))
  )
    return column.db ? e.column(field!.name, root!.name) : column;
  for (const source of scope.sources.values()) {
    if (source.columnIndex?.has(name)) return e.column(root!.name);
  }
}
