import * as e from './expressions.js';
import { OptimizeError } from './errors.js';
import { buildScope, expressionOf, key, type AnalysisOptions, type Scope } from './scope.js';

export interface OptimizeOptions extends AnalysisOptions {
  expandStars?: boolean;
  qualify?: boolean;
}
function expand(scope: Scope, projection: e.Expression): e.Expression[] {
  if (!projection.isStar) return [projection];
  const star = projection instanceof e.Star ? projection : projection.child('this')!;
  const bindings = projection instanceof e.Column ? scope.resolve(projection) : [...scope.sources.values()];
  if (!bindings.length || bindings.some((b) => !b.columns?.length || b.columns.includes('*')))
    return [projection];
  const exclude = new Set(star.list('except').map((c) => key(c.name)));
  const replace = new Map(star.list('replace').map((c) => [key(c.alias), c]));
  const rename = new Map(star.list('rename').map((c) => [key(c.name), c.alias]));
  const cols: e.Expression[] = [];
  const merged = projection instanceof e.Star ? scope.using : new Set<string>();
  for (const name of merged) {
    if (!exclude.has(name)) cols.push(replace.get(name) ?? e.column(name));
  }
  for (const source of bindings) {
    for (const name of source.columns!) {
      const field = key(name);
      if (exclude.has(field) || merged.has(field)) continue;
      const col = e.column(name, source.alias);
      cols.push(replace.get(field) ?? (rename.has(field) ? col.as(rename.get(field)!) : col));
    }
  }
  return cols;
}

export function qualify<T extends e.Expression>(input: T, options?: OptimizeOptions): T;
export function qualify(input: e.Sql, options?: OptimizeOptions): e.Expression;
export function qualify(input: e.Sql, options: OptimizeOptions = {}): e.Expression {
  const { statement, scopes } = buildScope(input, options);
  for (const scope of scopes) {
    const query = scope.expression;
    if (!(query instanceof e.Select)) continue;
    for (const source of scope.sources.values()) {
      if (source.scope && !source.explicitColumns) source.columns = source.scope.outputNames;
      if (!source.relation.alias && source.relation instanceof e.Subquery) {
        source.relation.set('alias', new e.TableAlias({ this: e.toIdentifier(source.alias) }));
      }
    }
    if (options.expandStars !== false) {
      const expanded = query.expressions.flatMap((item) => expand(scope, item));
      if (!expanded.length) throw new OptimizeError('Star expansion produced an empty projection');
      query.set('expressions', expanded);
    }
    const aliases = new Set(query.expressions.filter((p) => p.alias).map((p) => key(p.alias)));
    for (const col of scope.columns) {
      if (col.findAncestor(e.Lambda)) continue;
      if (
        !col.table &&
        aliases.has(key(col.name)) &&
        (col.findAncestor(e.Order) ||
          col.findAncestor(e.Group) ||
          col.findAncestor(e.Having) ||
          col.findAncestor(e.Qualify))
      )
        continue;
      const matches = scope.resolve(col, options.validate ?? true);
      if (!col.table && matches.length === 1) {
        const source = matches[0]!;
        const id = source.relation.child('alias')?.child('this') ?? source.relation.child('this');
        col.set('table', id instanceof e.Identifier ? id.copy() : e.toIdentifier(source.alias));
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
/** Fold exact integers and identities that preserve SQL three-valued logic. */
function fold(node: e.Expression): e.Expression {
  if (node.comments.length) return node;
  if (node instanceof e.Not && node.this instanceof e.BooleanLiteral) return e.convert(!node.this.args.this);
  if (node instanceof e.Paren && (node.this instanceof e.Literal || node.this instanceof e.BooleanLiteral))
    return node.this.copy();
  if (!(node instanceof e.Binary)) return node;
  const { left, right } = node;
  if (node instanceof e.And || node instanceof e.Or) {
    const isAnd = node instanceof e.And;
    if (left instanceof e.BooleanLiteral) return (left.args.this === isAnd ? right : left).copy();
    if (right instanceof e.BooleanLiteral) return (right.args.this === isAnd ? left : right).copy();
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
    if (folded !== node) {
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
