import * as e from '../expression-nodes.js';
import { reading } from '../dialects.js';
import { OptimizeError } from '../errors.js';
import { key } from './identifiers.js';
import { projections, type Projection } from './projections.js';
import type { AnalysisOptions, Scope, ScopeTree } from './scope.js';

export function checkTargets(names: string[], known: Set<string>, validate = true) {
  const seen = new Set<string>();
  for (const name of names) {
    const id = key(name);
    if (seen.has(id)) throw new OptimizeError('Duplicate assignment to ' + name);
    if (validate && known.size && !known.has(id)) throw new OptimizeError('Unknown target column ' + name);
    seen.add(id);
  }
}

/** A CREATE defines a new schema. Only INSERT can inherit the existing table's column order. */
export function queryTargets(
  { statement, schema, root }: Pick<ScopeTree, 'statement' | 'schema' | 'root'>,
  options: AnalysisOptions,
  project: (scope: Scope) => Projection[] = projections,
): string[] {
  const target = statement.child('this');
  if (!(target instanceof e.Table)) return [];
  const partial = statement.args.read === 'postgres' || reading(options).is('postgres');
  let names: string[];
  let fields: string[] = [];
  if (statement instanceof e.Create) {
    // Table constraints share the column list with the actual field definitions.
    names = statement
      .list('columns')
      .filter((c) => c instanceof e.ColumnDef)
      .map((c) => c.name);
    if (partial && names.length) names.push(...root.outputNames.slice(names.length));
  } else if (statement instanceof e.Insert) {
    fields = schema.columnNames(target);
    names = statement.list('columns').map((c) => c.name);
    if (!names.length && fields.length) {
      // Static partitions supply their own values. Dynamic keys follow the data columns.
      const partitions = statement.list('partition');
      const keys = new Set(partitions.map((p) => key(p.name)));
      names = fields.filter((name) => !keys.has(key(name)));
      for (const part of partitions) if (part instanceof e.Column) names.push(part.name);
      if (partial) names = names.slice(0, root.outputNames.length);
    }
  } else return [];
  checkTargets(names, new Set(fields.map(key)), options.validate);
  // A positional write needs a known width for every branch, including later VALUES rows.
  function checkWidth(scope: Scope, expected?: number) {
    const items = project(scope);
    const width = expected ?? items.length;
    if (items.some((item) => item.expression.isStar))
      throw new OptimizeError('Supply a source schema to resolve wildcard positions in a write');
    if (
      items.length !== width ||
      (scope.expression instanceof e.Values &&
        scope.expression.expressions.some((row) => row.expressions.length !== width))
    )
      throw new OptimizeError('Write column count mismatch');
    for (const branch of scope.branches) checkWidth(branch, scope.expression.args.byName ? undefined : width);
  }
  if (names.length) checkWidth(root, names.length);
  return names;
}
