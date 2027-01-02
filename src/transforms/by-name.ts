import { unionKey } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';
import { outputName, projections } from '../analysis/projections.js';
import { buildScope, type Scope } from '../analysis/scope.js';
import type { Schema } from '../schema.js';

function fields(branch: Scope): Map<string, string> | undefined {
  const result = new Map<string, string>();
  for (const [i, item] of projections(branch, true).entries()) {
    const value = item.expression;
    if (value.isStar || !(value instanceof e.Alias || value instanceof e.Column || value instanceof e.Values))
      return;
    const name = outputName(item, i);
    const key = unionKey(name);
    if (result.has(key)) return;
    result.set(key, name);
  }
  return result.size ? result : undefined;
}

/** Leave branch-local ordering, limits and positional parameters inside their original queries. */
export function alignByName(
  input: e.Expression,
  schema: Schema | undefined,
  report: (message: string) => void,
) {
  const { statement, scopes } = buildScope(input, { schema, validate: false });
  // Visit the outer sets first, while each child still exposes its original output names.
  for (const scope of scopes.reverse()) {
    const query = scope.expression;
    if (!(query instanceof e.Union && query.args.byName)) continue;
    const [left, right] = scope.branches.map(fields);
    if (!left || !right) {
      report(
        'SQLite needs unique column names for UNION BY NAME. Alias expressions and supply a schema for wildcards.',
      );
      continue;
    }
    const names = new Map(left);
    for (const [key, name] of right) if (!names.has(key)) names.set(key, name);
    for (const [slot, source] of [
      ['this', left],
      ['expression', right],
    ] as const) {
      const branch = query.child(slot)!.pop();
      const from = branch instanceof e.Subquery ? branch : new e.Subquery({ this: branch });
      from.set('alias', new e.TableAlias({ this: e.toIdentifier('_u') }));
      const expressions = Array.from(names, ([key, name]) => {
        const field = source.get(key);
        const value =
          field === undefined
            ? new e.Null()
            : new e.Column({ this: e.toIdentifier(field, true), table: e.toIdentifier('_u') });
        return new e.Alias({ this: value, alias: e.toIdentifier(name, true) });
      });
      query.set(slot, new e.Select({ expressions, from: new e.From({ this: from }) }));
    }
    query.set('byName', false);
  }
  return statement;
}
