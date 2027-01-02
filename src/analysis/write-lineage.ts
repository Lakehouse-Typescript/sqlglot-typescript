import { key } from './identifiers.js';
import * as e from '../expression-nodes.js';
import { checkTargets } from './write-targets.js';
import { OptimizeError } from '../errors.js';
import { MappingSchema } from '../schema.js';
import { buildScope, type AnalysisOptions, type Scope } from './scope.js';

export interface WriteColumn {
  name: string;
  values: { scope: Scope; position: number }[];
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
