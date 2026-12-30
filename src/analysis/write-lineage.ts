import * as e from '../expressions.js';
import { reading } from '../dialects.js';
import { OptimizeError } from '../errors.js';
import { projections, type Projection } from './projections.js';
import { MappingSchema } from '../schema.js';
import { buildScope, key, type AnalysisOptions, type Scope, type ScopeTree } from './scope.js';

export interface WriteColumn {
  name: string;
  values: { scope: Scope; position: number }[];
}

function checkTargets(names: string[], known: Set<string>, validate = true) {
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

/** Each action has its own visible relations. Reuse SELECT resolution for its value expressions. */
export function writeColumns(statement: e.Merge | e.Update, options: AnalysisOptions): WriteColumn[] {
  const target = statement.child('this');
  if (!(target instanceof e.Table)) throw new OptimizeError('Expected a write target table');
  const schema =
    options.schema instanceof MappingSchema ? options.schema : new MappingSchema(options.schema, options);
  const fields = schema.columnNames(target);
  const known = new Set(fields.map(key));
  const outputs = new Map<string, WriteColumn>();

  function action(assignments: [string, e.Expression][], relation: e.Expression, joins: e.Expression[]) {
    const query = new e.Select({
      with: statement.child('with')?.copy(),
      from: new e.From({ this: relation.copy() }),
      joins: joins.map((join) => join.copy()),
      expressions: assignments.map(([name, value]) => e.alias(value, name)),
    });
    const { root } = buildScope(query, { ...options, schema });
    checkTargets(
      assignments.map(([name]) => name),
      known,
      options.validate,
    );
    assignments.forEach(([name], position) => {
      const id = key(name);
      const column = outputs.get(id) ?? { name, values: [] };
      column.values.push({ scope: root, position });
      outputs.set(id, column);
    });
  }

  function updates(update: e.Update): [string, e.Expression][] {
    return update.expressions.map((assignment) => {
      const column = assignment.child('this');
      if (!(column instanceof e.Column) || column.isStar || !assignment.expression)
        throw new OptimizeError('Expected a column assignment');
      if (options.validate !== false && column.table && key(column.table) !== key(target!.aliasOrName))
        throw new OptimizeError('Unknown target qualifier ' + column.table);
      return [column.name, assignment.expression];
    });
  }

  const join = (source: e.Expression) => new e.Join({ this: source.copy(), comma: true });
  if (statement instanceof e.Update) {
    const joins = [...statement.list('joins')];
    const from = statement.child('from');
    const first = from?.child('from')?.child('this');
    if (first) joins.push(join(first), ...from!.list('joins'));
    action(updates(statement), target, joins);
  } else {
    const source = statement.child('using');
    if (!source) throw new OptimizeError('Expected a MERGE source');
    for (const branch of statement.list('whens')) {
      const then = branch.child('true');
      if (then instanceof e.Update) {
        action(updates(then), target, branch.args.by === 'SOURCE' ? [] : [join(source)]);
      } else if (then instanceof e.Insert) {
        const explicit = then.list('columns').map((column) => column.name);
        const names = explicit.length ? explicit : fields;
        if (!names.length) throw new OptimizeError('MERGE INSERT needs target columns or a target schema');
        const values = then.expression?.expressions ?? [];
        if (values.length !== names.length) throw new OptimizeError('MERGE INSERT column count mismatch');
        action(
          names.map((name, i) => [name, values[i]!]),
          source,
          [],
        );
      }
    }
  }
  return [...outputs.values()];
}
