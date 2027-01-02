import { key, unionKey } from './identifiers.js';
import * as e from '../expression-nodes.js';
import { indexColumns, outputName, physicalColumn, projections, usesByName } from './projections.js';
import { OptimizeError } from '../errors.js';
import { selectAliases } from '../transforms/select-aliases.js';
import { inputColumn } from '../lambda.js';
import { parseOne } from '../parser.js';
import { queryTargets } from './write-targets.js';
import { writeColumns, type WriteColumn } from './write-lineage.js';
import { buildScope, localNodes, type Scope, type AnalysisOptions, type Binding } from './scope.js';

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

/** Visit inherited clauses at the reference, in the same order as an inline window. */
function* inputs(value: e.Expression, windows: Map<string, e.Expression | null>, validate: boolean) {
  for (const part of localNodes(value)) {
    yield part;
    if (!(part instanceof e.Identifier)) continue;
    const reference =
      (part.parent instanceof e.Window && part.argKey === 'spec') ||
      (part.parent instanceof e.WindowSpec && part.argKey === 'alias');
    if (!reference) continue;
    const chain: e.Expression[] = [];
    const seen = new Set<string>();
    let name = part.name;
    while (name) {
      const id = key(name);
      const spec = windows.get(id);
      if (!spec || seen.has(id)) {
        if (validate) {
          const reason = spec === undefined ? 'Unknown' : spec === null ? 'Ambiguous' : 'Cyclic';
          throw new OptimizeError(reason + ' window ' + name);
        }
        break;
      }
      seen.add(id);
      chain.push(spec);
      name = spec instanceof e.Identifier ? spec.name : spec.alias;
    }
    for (const spec of chain.reverse()) yield* localNodes(spec);
  }
}

function tracer(options: AnalysisOptions) {
  function describe(scope: Scope) {
    const items = projections(scope);
    const names = items.map(outputName);
    const aliases = new Map<e.Column, number>();
    const references = selectAliases(scope);
    if (references.size) {
      // Star expansion can shift the position of an alias in the output list.
      const positions = new Map(items.map((item, i) => [item.expression, i]));
      for (const [column, alias] of references) aliases.set(column, positions.get(alias)!);
    }
    const normalize = usesByName(scope.expression) ? unionKey : key;
    const windows = new Map<string, e.Expression | null>();
    for (const definition of scope.expression.list('windows')) {
      const id = key(definition.name);
      windows.set(id, windows.has(id) ? null : definition.child('spec')!);
    }
    return {
      items,
      aliases,
      names,
      normalize,
      windows,
      firstWildcard: items.findIndex((item) => item.expression.isStar),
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
    const { items, names, indices, nodes, normalize, windows } = outputs(scope);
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
    const { children, add, follow, followValue } = dependencies(scope, windows, prefix);
    if (projection.sources) {
      const field = item instanceof e.Alias ? item.name : item.outputName;
      for (const source of projection.sources) add(source, field, projection.position);
    } else if (item.isStar) {
      const star = item instanceof e.Star ? item : item.child('this')!;
      const replacement = star.list('replace').find((v) => key(v.alias) === key(name));
      if (replacement) {
        followValue(replacement);
      } else if (name === '*') {
        const bindings =
          item instanceof e.Column ? scope.resolve(item, validate) : [...scope.sources.values()];
        for (const binding of bindings) for (const col of binding.columns ?? ['*']) add(binding, col);
      } else follow(e.column(name, item instanceof e.Column ? item.table : undefined));
    } else {
      for (const value of projection.values ?? [item]) followValue(value);
    }
    node.downstream.push(...children.values());
    return node;
  }
  const expanded = new Map<Binding, Map<number | string, LineageNode>>();
  function dependencies(scope: Scope, windows: Map<string, e.Expression | null>, prefix = '') {
    const children = new Map<string, LineageNode>();
    const add = (binding: Binding, field: string, position?: number) => {
      const ref = binding.alias + '.' + field;
      if (children.has(ref)) return;
      if (binding.unnest) {
        const index = position ?? binding.columnIndex?.get(key(field)) ?? -1;
        let fields = expanded.get(binding);
        if (!fields) expanded.set(binding, (fields = new Map()));
        const slot = index < 0 ? field : index;
        const cached = fields.get(slot);
        if (cached) {
          children.set(ref, cached);
          return;
        }
        const { call, inputs, slots } = binding.unnest;
        const width = (binding.columns?.length ?? 0) - Number(!!binding.relation.args.ordinality);
        // When a collection expands into several fields, keep all possible inputs
        // for each position. The final ordinality depends on all collection lengths.
        const extra = width - slots.length;
        const values =
          index >= 0 && index < width && extra >= 0
            ? slots.slice(Math.max(0, index - extra), index + 1)
            : call.expressions;
        const node = new LineageNode(ref, values.length === 1 ? values[0]! : call, binding.relation);
        fields.set(slot, node);
        const nested = dependencies(inputs, new Map());
        for (const value of values) nested.followValue(value);
        node.downstream.push(...nested.children.values());
        children.set(ref, node);
      } else if (binding.scope && field === '*') {
        for (const [i, output] of outputs(binding.scope).names.entries()) {
          const label = binding.columns?.[i] ?? output;
          const name = binding.alias + '.' + label;
          const slot = binding.columnIndex?.get(key(label)) === -1 ? 'slot:' + i + ':' + name : name;
          children.set(slot, visit(binding.scope, i, binding.alias + '.'));
        }
      } else if (binding.scope) {
        const index = position ?? binding.columnIndex?.get(key(field)) ?? -1;
        const { items, firstWildcard } = outputs(binding.scope);
        // A declared alias identifies a slot, not the physical name inside an unresolved star.
        if (binding.explicitColumns && firstWildcard >= 0 && index >= firstWildcard)
          throw new OptimizeError('Supply a source schema to resolve wildcard positions in a column list');
        const target = index >= 0 && !items[index]?.expression.isStar ? index : field;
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
      const index = outputs(scope).aliases.get(col);
      if (index !== undefined) {
        children.set('alias:' + index, visit(scope, index, prefix));
        return;
      }
      const matches = scope.resolve(col, validate);
      if (!matches.length) children.set(col.sql(), new LineageNode(col.sql(), col, scope.expression));
      for (const binding of matches) add(binding, col.name);
    };
    const followValue = (value: e.Expression) => {
      for (const part of inputs(value, windows, validate)) {
        if (part instanceof e.Query) {
          const child = scope.subqueries.get(part);
          if (child)
            for (const field of outputs(child).names)
              children.set('sub:' + children.size, visit(child, field));
        } else if (part instanceof e.Column) {
          const input = inputColumn(scope, part);
          if (input) follow(input);
        } else if (part instanceof e.Star && part.parent instanceof e.Count) {
          for (const binding of scope.sources.values()) add(binding, '*');
        }
      }
    };
    return { children, add, follow, followValue };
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
  const statement = typeof sql === 'string' ? parseOne(sql, options) : sql;
  const { visit, outputs } = tracer(options);
  function traceWrites(columns: WriteColumn[]) {
    const trace = (i: number) => {
      const output = columns[i];
      if (!output) throw new OptimizeError('Unknown projection ' + column);
      const values = output.values.map(({ scope, position }) => visit(scope, position));
      const node = new LineageNode(
        output.name,
        values.length === 1 ? values[0]!.expression : statement,
        statement,
      );
      for (const value of values) node.downstream.push(...value.downstream);
      return node;
    };
    if (column === null) return new Map(columns.map(({ name }, i) => [name, trace(i)]));
    return trace(
      typeof column === 'number' ? column : columns.findIndex(({ name }) => key(name) === key(column)),
    );
  }
  if (statement instanceof e.Merge || statement instanceof e.Update)
    return traceWrites(writeColumns(statement, options));
  const tree = buildScope(statement, options);
  const { root } = tree;
  const targets = queryTargets(tree, options, (scope) => outputs(scope).items);
  if (targets.length)
    return traceWrites(targets.map((name, position) => ({ name, values: [{ scope: root, position }] })));
  if (column !== null) return visit(root, column);
  return new Map(outputs(root).names.map((name) => [name, visit(root, name)]));
}
