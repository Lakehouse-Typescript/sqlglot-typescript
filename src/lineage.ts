import * as e from './expressions.js';
import {
  indexColumns,
  outputName,
  physicalColumn,
  projections,
  unionKey,
  usesByName,
} from './projections.js';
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

function tracer(options: AnalysisOptions) {
  function describe(scope: Scope) {
    const items = projections(scope);
    const names = items.map(outputName);
    const normalize = usesByName(scope.expression) ? unionKey : key;
    return {
      items,
      names,
      normalize,
      indices: indexColumns(names, normalize),
      nodes: new Map<string, LineageNode>(),
    };
  }
  const cache = new Map<Scope, ReturnType<typeof describe>>();
  function outputs(scope: Scope) {
    let info = cache.get(scope);
    if (!info) {
      info = describe(scope);
      cache.set(scope, info);
    }
    return info;
  }
  const validate = options.validate ?? true;
  function visit(scope: Scope, output: string | number, prefix = ''): LineageNode {
    const { items, names, indices, nodes, normalize } = outputs(scope);
    const name = typeof output === 'number' ? names[output] : output;
    if (name === undefined) throw new OptimizeError('Unknown projection ' + output);
    const id = prefix + name;
    const ix = typeof output === 'number' ? output : indices.get(normalize(name));
    if (ix === -1) throw new OptimizeError('Ambiguous projection ' + name);
    const cacheKey = JSON.stringify([prefix, ix ?? name]);
    const cached = nodes.get(cacheKey);
    if (cached) return cached;
    if (name === '*' && ix === undefined) {
      const star = items.find((item) => item.star)?.star;
      if (!star) throw new OptimizeError('Unknown projection ' + name);
      const node = new LineageNode(id, star, scope.expression);
      nodes.set(cacheKey, node);
      items.forEach((item, i) => {
        if (item.star) node.downstream.push(visit(scope, i, prefix));
      });
      return node;
    }
    if (scope.branches.length) {
      if (ix === undefined && !indices.has('*')) throw new OptimizeError('Unknown projection ' + name);
      const node = new LineageNode(id, scope.expression, scope.expression);
      nodes.set(cacheKey, node);
      for (const child of scope.branches) {
        const branch = outputs(child);
        if (scope.expression.args.byName) {
          if (branch.indices.has(branch.normalize(name)) || branch.indices.has('*'))
            node.downstream.push(visit(child, name));
        } else {
          // A wildcard of unknown width makes later ordinal positions uncertain.
          const wildcard = branch.indices.get('*');
          const target =
            ix === undefined || name === '*' ? name : wildcard !== undefined && wildcard <= ix ? '*' : ix;
          node.downstream.push(visit(child, target));
        }
      }
      return node;
    }
    const projection =
      ix === undefined
        ? items.find(({ expression: v }) => {
            if (!v.isStar) return false;
            const star = v instanceof e.Star ? v : v.child('this')!;
            if (star.list('except').some((col) => key(col.name) === key(name))) return false;
            if (v instanceof e.Column) {
              const binding = scope.sources.get(key(v.table));
              return (
                binding &&
                (!binding.columnIndex || binding.columnIndex.has('*') || binding.columnIndex.has(key(name)))
              );
            }
            return true;
          })
        : items[ix];
    if (!projection) throw new OptimizeError('Unknown projection ' + name);
    const item = projection.expression;
    const node = new LineageNode(id, item, scope.expression);
    nodes.set(cacheKey, node);
    const children = new Map<string, LineageNode>();
    const add = (binding: Binding, field: string, position?: number) => {
      const ref = binding.alias + '.' + field;
      if (children.has(ref)) return;
      if (binding.scope && field === '*') {
        for (const output of outputs(binding.scope).names) {
          const name = binding.alias + '.' + output;
          children.set(name, visit(binding.scope, output, binding.alias + '.'));
        }
      } else if (binding.scope) {
        const index = position ?? binding.columnIndex?.get(key(field)) ?? -1;
        const target = index >= 0 && !outputs(binding.scope).items[index]?.expression.isStar ? index : field;
        children.set(ref, visit(binding.scope, target, binding.alias + '.'));
      } else {
        children.set(
          ref,
          new LineageNode(
            ref,
            binding.relation,
            binding.relation,
            binding.physical,
            physicalColumn(binding, field),
          ),
        );
      }
    };
    const follow = (col: e.Column) => {
      const matches = scope.resolve(col, validate);
      if (!matches.length) children.set(col.sql(), new LineageNode(col.sql(), col, scope.expression));
      for (const binding of matches) add(binding, col.name);
    };
    if (projection.sources) {
      const field = item instanceof e.Alias ? item.name : item.outputName;
      for (const source of projection.sources) add(source, field, projection.position);
    } else if (item.isStar) {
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
      for (const value of projection.values ?? [item])
        for (const part of localNodes(value)) {
          if (part instanceof e.Query) {
            const child = scope.subqueries.get(part);
            if (child)
              for (const field of outputs(child).names)
                children.set('sub:' + children.size, visit(child, field));
          } else if (part instanceof e.Column) follow(part);
          else if (part instanceof e.Star && part.parent instanceof e.Count) {
            for (const binding of scope.sources.values()) add(binding, '*');
          }
        }
    }
    node.downstream.push(...children.values());
    return node;
  }
  return { visit, outputs };
}

export function lineage(column: string | number, sql: e.Sql, options?: AnalysisOptions): LineageNode;
export function lineage(column: null, sql: e.Sql, options?: AnalysisOptions): Map<string, LineageNode>;
export function lineage(
  column: string | number | null,
  sql: e.Sql,
  options: AnalysisOptions = {},
): LineageNode | Map<string, LineageNode> {
  const { root } = buildScope(sql, options);
  const { visit, outputs } = tracer(options);
  if (column !== null) return visit(root, column);
  return new Map(outputs(root).names.map((name) => [name, visit(root, name)]));
}
