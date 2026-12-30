import * as e from '../expressions.js';
import { key, type Binding, type Scope } from './scope.js';

export interface Projection {
  expression: e.Expression;
  name?: string;
  star?: e.Expression;
  sources?: Binding[];
  position?: number;
  values?: e.Expression[];
}

export function outputName(item: Projection, i: number): string {
  return item.name ?? (item.expression.outputName || '_col_' + i);
}

/** Duplicate names have positions, but a lookup by name is ambiguous. */
export function indexColumns(names: string[], normalize = key): Map<string, number> {
  const indices = new Map<string, number>();
  names.forEach((name, i) => {
    const field = normalize(name);
    indices.set(field, indices.has(field) ? -1 : i);
  });
  return indices;
}

// DuckDB and SQLite fold ASCII letters in identifiers, including quoted ones.
export function unionKey(name: string): string {
  return name.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

export function usesByName(query: e.Query): boolean {
  for (let node: e.Expression | undefined = query; node instanceof e.Query; node = node.parent) {
    if (node.args.byName) return true;
    if (node !== query && node instanceof e.Select) break;
  }
  return false;
}

export function physicalColumn(binding: Binding, name: string): string {
  const index = binding.columnIndex?.get(key(name));
  return index === undefined ? name : (binding.physicalColumns?.[index] ?? name);
}

export function sourceIdentifier(binding: Binding): e.Identifier {
  const id = binding.relation.child('alias')?.child('this') ?? binding.relation.child('this');
  return id instanceof e.Identifier ? id.copy() : e.toIdentifier(binding.alias);
}

function fieldIdentifier(binding: Binding, index: number, resolved?: Projection[]): e.Identifier | undefined {
  let id = binding.relation.child('alias')?.list('columns')[index] ?? binding.declaredColumns?.[index];
  const item = resolved ? resolved[index]?.expression : binding.scope?.expression.selects[index];
  if (!id && item instanceof e.Alias) id = item.child('alias');
  if (!id && item instanceof e.Column) id = item.child('this');
  const label = resolved?.[index]?.name;
  if (!id && item instanceof e.Values && label) id = e.toIdentifier(label);
  return id instanceof e.Identifier && id.name === binding.columns?.[index] ? id : undefined;
}

function expand(scope: Scope, item: e.Expression, nested?: Map<Scope, Projection[]>): Projection[] {
  const original = [{ expression: item }];
  if (!item.isStar) return original;
  const star = item instanceof e.Star ? item : item.child('this')!;
  const bindings = item instanceof e.Column ? scope.resolve(item, false) : [...scope.sources.values()];
  if (
    star.args.apply ||
    !bindings.length ||
    bindings.some(
      (b) => b.relation.args.pivots || b.relation.args.match || !b.columns?.length || b.columnIndex?.has('*'),
    )
  )
    return original;

  const exclude = new Set(star.list('except').map((c) => key(c.name)));
  const replace = new Map(star.list('replace').map((c) => [key(c.alias), c]));
  const rename = new Map(star.list('rename').map((c) => [key(c.name), c.child('alias')]));
  const merged = item instanceof e.Star ? scope.merged : undefined;
  const columns: Projection[] = [];
  // The SELECT list alone omits fields supplied by inner stars and right-hand named branches.
  if (nested) {
    for (const binding of bindings) {
      const child = binding.scope;
      if (
        child &&
        !nested.has(child) &&
        (child.branches.length || child.expression.selects.some((v) => v.isStar))
      ) {
        // A recursive BY NAME branch can expand a star over its own CTE.
        // Mark it in progress while resolving the available identifiers.
        nested.set(child, []);
        nested.set(child, resolveProjections(child, nested));
      }
    }
  }
  const identifier = (source: Binding, position: number) =>
    fieldIdentifier(source, position, source.scope && nested?.get(source.scope));
  const emitted = new Set<string>();
  const add = (source: Binding, name: string, position: number) => {
    const field = key(name);
    if (exclude.has(field)) return;
    const group = merged?.get(field);
    const shared = group?.includes(source);
    if (shared) {
      if (emitted.has(field)) return;
      emitted.add(field);
    }
    const replacement = replace.get(field);
    if (replacement) {
      columns.push({ expression: replacement, star: item });
      return;
    }
    const id = identifier(source, position);
    const col = new e.Column({ this: id?.quoted ? id.copy() : e.toIdentifier(name) });
    if (!shared) col.set('table', sourceIdentifier(source));
    const alias = rename.get(field);
    columns.push({
      expression: alias ? new e.Alias({ this: col, alias }) : col,
      star: item,
      sources: shared ? group : [source],
      position: shared ? undefined : position,
    });
  };
  // SQLite and DuckDB keep a merged key at its original left-hand position.
  if (merged && !scope.expression.args.keepUsingOrder) {
    for (const [field, group] of merged) {
      const source = group[0]!;
      const index = source.columnIndex?.get(field);
      if (index === undefined || index < 0) return original;
      add(source, source.columns![index]!, index);
    }
  }
  for (const source of bindings) {
    for (const [i, name] of source.columns!.entries()) {
      const field = key(name);
      // SQL needs a real, unambiguous identifier. Lineage can still address a slot by position.
      if (
        nested &&
        (source.columnIndex?.get(field) === -1 ||
          (source.scope && !(source.scope.expression instanceof e.Values) && !identifier(source, i)) ||
          (merged?.has(field) && !merged.get(field)!.includes(source)))
      )
        return original;
      add(source, name, i);
    }
  }
  return columns;
}

/** Resolve wildcard positions without changing the source SELECT list. */
export function projections(scope: Scope, forSql = false): Projection[] {
  return resolveProjections(scope, forSql ? new Map() : undefined);
}

function resolveProjections(scope: Scope, nested?: Map<Scope, Projection[]>): Projection[] {
  if (scope.expression instanceof e.Values) {
    const source = scope.expression;
    const rows = source.expressions;
    return (rows[0]?.expressions ?? []).map((_, i) => ({
      expression: source,
      name: source.columnName(i),
      values: rows.flatMap((row) => row.expressions[i] ?? []),
    }));
  }
  if (scope.branches.length) {
    const left = resolveProjections(scope.branches[0]!, nested);
    if (!scope.expression.args.byName) return left;
    const seen = indexColumns(left.map(outputName), unionKey);
    return left.concat(
      resolveProjections(scope.branches[1]!, nested).filter(
        (item, i) => !seen.has(unionKey(outputName(item, i))),
      ),
    );
  }
  const items = scope.expression.selects.flatMap((item) => expand(scope, item, nested));
  // A positional label like _col_0 would merge unrelated expressions in a named union.
  if (usesByName(scope.expression)) {
    for (const item of items) {
      const value = item.expression;
      if (value.isStar || value instanceof e.Column || value instanceof e.Alias) continue;
      const sql = value.sql({ comments: false });
      item.name = value instanceof e.Func ? sql.replace(/^\w+(?=\()/, (name) => name.toLowerCase()) : sql;
    }
  }
  return items;
}
