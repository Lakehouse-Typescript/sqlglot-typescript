import * as e from './expressions.js';
import { OptimizeError } from './errors.js';
import { buildScope, key, localNodes, Scope, type AnalysisOptions, type Binding } from './scope.js';

export class LineageNode {
  readonly downstream: LineageNode[] = [];
  constructor(
    readonly name: string,
    readonly expression: e.Expression,
    readonly source: e.Expression,
    readonly table?: string,
    readonly column?: string,
  ) {}
  *walk(): IterableIterator<LineageNode> {
    const seen = new Set<LineageNode>();
    const pending: LineageNode[] = [this];
    while (pending.length) {
      const item = pending.pop()!;
      if (seen.has(item)) continue;
      seen.add(item);
      yield item;
      pending.push(...item.downstream.slice().reverse());
    }
  }
  /** Physical source columns, deduplicated across aliases, CTEs and set operations. */
  get leaves(): string[] {
    const names = new Set<string>();
    for (const node of this.walk()) if (node.table && node.column) names.add(node.table + '.' + node.column);
    return [...names];
  }
}

function outputs(scope: Scope): string[] {
  if (scope.branches.length) return outputs(scope.branches[0]!);
  return scope.expression.selects.flatMap((item, i) => {
    if (!item.isStar) return [item.outputName || '_col_' + i];
    const sources = item instanceof e.Column ? scope.resolve(item, false) : [...scope.sources.values()];
    const star = item instanceof e.Star ? item : item.child('this')!;
    const skip = new Set(star.list('except').map((col) => key(col.name)));
    return sources
      .flatMap((source) => {
        if (source.scope && source.columns?.includes('*')) return outputs(source.scope);
        return source.columns ?? ['*'];
      })
      .filter((name) => !skip.has(key(name)));
  });
}
function trace(root: Scope, requested: string | number, options: AnalysisOptions): LineageNode {
  const cache = new Map<Scope, Map<string, LineageNode>>();
  const validate = options.validate ?? true;
  function visit(scope: Scope, output: string | number, prefix = ''): LineageNode {
    const names = scope.outputNames;
    const name = typeof output === 'number' ? names[output] : output;
    if (name === undefined) throw new OptimizeError('Unknown projection ' + output);
    const id = prefix + name;
    const memo = cache.get(scope) ?? new Map<string, LineageNode>();
    if (memo.has(id)) return memo.get(id)!;
    cache.set(scope, memo);
    const ix = typeof output === 'number' ? output : names.findIndex((n) => key(n) === key(name));
    if (
      typeof output === 'string' &&
      ix >= 0 &&
      names.findIndex((n, i) => i > ix && key(n) === key(name)) !== -1
    ) {
      throw new OptimizeError('Ambiguous projection ' + name);
    }
    if (scope.branches.length) {
      const node = new LineageNode(id, scope.expression, scope.expression);
      memo.set(id, node);
      for (const child of scope.branches)
        node.downstream.push(visit(child, ix < 0 || names[ix] === '*' ? name : ix));
      return node;
    }
    const items = scope.expression.selects;
    const item =
      items[ix] ??
      items.find((v) => {
        if (!v.isStar) return false;
        const star = v instanceof e.Star ? v : v.child('this')!;
        if (star.list('except').some((col) => key(col.name) === key(name))) return false;
        if (v instanceof e.Column) {
          const binding = scope.sources.get(key(v.table));
          return (
            binding && (!binding.columns || binding.columns.some((s) => s === '*' || key(s) === key(name)))
          );
        }
        return true;
      });
    if (!item) throw new OptimizeError('Unknown projection ' + name);
    const node = new LineageNode(id, item, scope.expression);
    memo.set(id, node);
    const children = new Map<string, LineageNode>();
    const add = (binding: Binding, field: string) => {
      const ref = binding.alias + '.' + field;
      if (children.has(ref)) return;
      if (binding.scope && field === '*') {
        for (const output of outputs(binding.scope)) {
          const name = binding.alias + '.' + output;
          children.set(name, visit(binding.scope, output, binding.alias + '.'));
        }
      } else if (binding.scope) {
        const index = binding.columns?.findIndex((s) => key(s) === key(field)) ?? -1;
        const target = index >= 0 && binding.scope.outputNames[index] !== '*' ? index : field;
        children.set(ref, visit(binding.scope, target, binding.alias + '.'));
      } else {
        children.set(ref, new LineageNode(ref, binding.relation, binding.relation, binding.physical, field));
      }
    };
    const follow = (col: e.Column) => {
      const matches = scope.resolve(col, validate);
      if (!matches.length) children.set(col.sql(), new LineageNode(col.sql(), col, scope.expression));
      for (const binding of matches) add(binding, col.name);
    };
    if (item.isStar) {
      const star = item instanceof e.Star ? item : item.child('this')!;
      const replacement = star.list('replace').find((v) => key(v.alias) === key(name));
      if (replacement) {
        for (const col of replacement.findAll(e.Column)) follow(col);
      } else if (name === '*') {
        const bindings =
          item instanceof e.Column ? scope.resolve(item, validate) : [...scope.sources.values()];
        for (const binding of bindings) for (const col of binding.columns ?? ['*']) add(binding, col);
      } else follow(e.column(name, item instanceof e.Column ? item.table : undefined));
    } else {
      for (const part of localNodes(item)) {
        if (part instanceof e.Query) {
          const child = scope.subqueries.get(part);
          if (child)
            for (const field of outputs(child)) children.set('sub:' + children.size, visit(child, field));
        } else if (part instanceof e.Column) follow(part);
        else if (part instanceof e.Star && part.parent instanceof e.Count) {
          for (const binding of scope.sources.values()) add(binding, '*');
        }
      }
    }
    node.downstream.push(...children.values());
    return node;
  }
  return visit(root, requested);
}

export function lineage(column: string | number, sql: e.Sql, options?: AnalysisOptions): LineageNode;
export function lineage(column: null, sql: e.Sql, options?: AnalysisOptions): Map<string, LineageNode>;
export function lineage(
  column: string | number | null,
  sql: e.Sql,
  options: AnalysisOptions = {},
): LineageNode | Map<string, LineageNode> {
  const { root } = buildScope(sql, options);
  if (column !== null) return trace(root, column, options);
  return new Map(outputs(root).map((name) => [name, trace(root, name, options)]));
}
