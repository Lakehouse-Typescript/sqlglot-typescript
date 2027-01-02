import { key } from './analysis/identifiers.js';
import * as e from './expression-nodes.js';
import { OptimizeError } from './errors.js';
import { selectAliases } from './transforms/select-aliases.js';
import { lambdaBinding } from './lambda.js';
import { buildScope, expressionOf, type AnalysisOptions } from './analysis/scope.js';
import { projections, sourceIdentifier } from './analysis/projections.js';
import { isPredicate } from './types.js';

export interface OptimizeOptions extends AnalysisOptions {
  expandStars?: boolean;
  qualify?: boolean;
}

export function qualify<T extends e.Expression>(input: T, options?: OptimizeOptions): T;
export function qualify(input: e.Sql, options?: OptimizeOptions): e.Expression;
export function qualify(input: e.Sql, options: OptimizeOptions = {}): e.Expression {
  const { statement, scopes } = buildScope(input, options);
  for (const scope of scopes) {
    const query = scope.expression;
    if (!(query instanceof e.Select)) continue;
    for (const source of scope.relations) {
      if (
        !source.relation.alias &&
        (source.relation instanceof e.Subquery || source.relation instanceof e.Values)
      ) {
        source.relation.set('alias', new e.TableAlias({ this: e.toIdentifier(source.alias) }));
      }
    }
    if (options.expandStars !== false) {
      const expanded = projections(scope, true).map((item) => item.expression);
      if (!expanded.length) throw new OptimizeError('Star expansion produced an empty projection');
      query.set('expressions', expanded);
    }
    const aliases = new Set(query.expressions.filter((p) => p.alias).map((p) => key(p.alias)));
    const references = selectAliases(scope);
    for (const col of scope.columns) {
      if (references.has(col)) continue;
      if (!col.table && aliases.has(key(col.name))) {
        const filter = col.findAncestor(e.Qualify);
        // DuckDB resolves QUALIFY against input columns first, while ORDER BY prefers aliases.
        if (filter?.parent === query && filter.text('read') === 'duckdb') {
          const name = key(col.name);
          if (![...scope.sources.values()].some((s) => s.columnIndex?.has(name))) continue;
        } else if (
          filter ||
          (col.parent === query && col.argKey === 'distinctOn') ||
          col.findAncestor(e.Order)?.parent === query ||
          col.findAncestor(e.Group) ||
          col.findAncestor(e.Having)
        )
          continue;
      }
      const matches = scope.resolve(col, options.validate ?? true);
      if (!col.table && matches.length === 1 && !lambdaBinding(col, matches[0]!.alias)) {
        col.set('table', sourceIdentifier(matches[0]!));
      }
    }
  }
  return statement;
}

function integer(node: e.Expression): bigint | undefined {
  if (node instanceof e.Literal && node.isNumber && /^-?\d{1,16}$/.test(node.name)) return BigInt(node.name);
  if (node instanceof e.Neg && node.this instanceof e.Literal) {
    const value = integer(node.this);
    if (value !== undefined) return -value;
  }
  return undefined;
}

function changesLiteralMeaning(node: e.Expression, folded: e.Expression): boolean {
  if (!(folded instanceof e.BooleanLiteral || (folded instanceof e.Literal && folded.isNumber))) return false;
  while (
    node.parent instanceof e.Paren ||
    node.parent instanceof e.Neg ||
    (node.parent instanceof e.Binary && node.parent.text('op') === 'COLLATE' && node.argKey === 'this')
  )
    node = node.parent;
  // SQLite treats IS TRUE as a truth test, and integer sort and group keys as column positions.
  if (folded instanceof e.BooleanLiteral) return node.parent instanceof e.Is && node.argKey === 'expression';
  return node.parent instanceof e.Ordered || node.parent instanceof e.Group;
}

/** Fold exact integers and identities that preserve SQL three-valued logic. */
function fold(node: e.Expression): e.Expression {
  if (node.comments.length) return node;
  if (node instanceof e.Not && node.this instanceof e.BooleanLiteral) return e.convert(!node.this.args.this);
  if (node instanceof e.Paren && (node.this instanceof e.Literal || node.this instanceof e.BooleanLiteral))
    return node.this.copy();
  if (!(node instanceof e.Binary)) return node;
  const { left, right } = node;
  if (node instanceof e.And || node instanceof e.Or) {
    const constant = left instanceof e.BooleanLiteral ? left : right;
    if (!(constant instanceof e.BooleanLiteral)) return node;
    const other = left === constant ? right : left;
    const isAnd = node instanceof e.And;
    const identity = constant.args.this === isAnd;
    if (other instanceof e.BooleanLiteral || other instanceof e.Null)
      return (identity ? other : constant).copy();
    // Discarding a branch can remove an aggregate or change positional parameter bindings.
    if (!identity) return node;
    // A scalar such as 2 becomes 1 in SQLite's boolean expressions.
    return isPredicate(other) ||
      node.parent instanceof e.Where ||
      node.parent instanceof e.Having ||
      node.parent instanceof e.Qualify
      ? other.copy()
      : node;
  }
  const x = integer(left),
    y = integer(right);
  if (x === undefined || y === undefined) return node;
  if (node instanceof e.EQ) return e.convert(x === y);
  if (node instanceof e.NEQ) return e.convert(x !== y);
  if (node instanceof e.LT) return e.convert(x < y);
  if (node instanceof e.LTE) return e.convert(x <= y);
  if (node instanceof e.GT) return e.convert(x > y);
  if (node instanceof e.GTE) return e.convert(x >= y);
  const result =
    node instanceof e.Add ? x + y : node instanceof e.Sub ? x - y : node instanceof e.Mul ? x * y : undefined;
  return result !== undefined && result <= Number.MAX_SAFE_INTEGER && result >= Number.MIN_SAFE_INTEGER
    ? e.convert(result)
    : node;
}

export function simplify(input: e.Sql, options: AnalysisOptions = {}): e.Expression {
  let root = expressionOf(input, options);
  const nodes = [...root.walk(false)].reverse();
  for (const node of nodes) {
    const folded = fold(node);
    if (folded !== node && !changesLiteralMeaning(node, folded)) {
      if (node === root) root = folded;
      else node.replace(folded);
    }
    if (
      node instanceof e.Select &&
      node.child('where')?.child('this') instanceof e.BooleanLiteral &&
      node.child('where')!.child('this')!.args.this === true
    )
      node.set('where', undefined);
  }
  return root;
}

export function optimize(input: e.Sql, options: OptimizeOptions = {}): e.Expression {
  const qualifyColumns = options.qualify ?? !!options.schema;
  return simplify(qualifyColumns ? qualify(input, options) : input, options);
}
