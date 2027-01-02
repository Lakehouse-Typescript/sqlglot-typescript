import { unionKey } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';
import { outputName, projections } from '../analysis/projections.js';
import type { Schema } from '../schema.js';
import { buildScope, type Scope } from '../analysis/scope.js';
import { annotateScopeTypes } from '../types.js';

export function isMultiset(query: e.Query): boolean {
  return (query instanceof e.Intersect || query instanceof e.Except) && query.args.distinct === false;
}

// The outer SELECT can only see the left labels. DuckDB also accepts a name
// or a qualified projection from another branch of the same set operation.
function resolveOrdering(scope: Scope, report: (message: string) => void) {
  function leaves(branch: Scope): Scope[] {
    return branch.branches.length ? branch.branches.flatMap(leaves) : [branch];
  }
  const order = scope.expression.child('order');
  if (!order) return;
  const branches = leaves(scope).map((branch) => ({ branch, items: projections(branch) }));
  for (const term of order.expressions) {
    const col = term.child('this');
    if (!(col instanceof e.Column)) continue;
    const name = unionKey(col.name);
    const labels = new Set<number>();
    const fields = new Set<number>();
    for (const { branch, items } of branches) {
      items.forEach((item, i) => {
        if (!col.table && unionKey(outputName(item, i)) === name) labels.add(i);
        const expr = item.expression;
        const field = expr instanceof e.Alias ? expr.child('this') : expr;
        if (!(field instanceof e.Column) || unionKey(field.name) !== name) return;
        if (
          !col.table ||
          unionKey(field.table) === unionKey(col.table) ||
          (!field.table &&
            branch.resolve(field, false).some((source) => unionKey(source.alias) === unionKey(col.table)))
        )
          fields.add(i);
      });
    }
    const positions = labels.size ? labels : fields;
    if (positions.size === 1) term.set('this', e.Literal.number([...positions][0]! + 1));
    else if (positions.size > 1) report('Use an ORDER BY position for the ambiguous column ' + col.name);
  }
}

/** Pair occurrence 1 with 1, 2 with 2, etc. SQLite's set comparison handles NULLs. */
export function lowerMultisets(
  input: e.Expression,
  schema: Schema | undefined,
  report: (message: string) => void,
) {
  const tree = buildScope(input, { schema, validate: false });
  const types = annotateScopeTypes(tree);
  let result = tree.statement;
  const used = new Set(result.findAll(e.Identifier).map((id) => unionKey(id.name)));
  let next = 0;
  function relation() {
    while (used.has('_bag' + next)) next++;
    return '_bag' + next++;
  }
  // Capture each original output before replacing the innermost operations.
  const sets = tree.scopes
    .filter((s) => isMultiset(s.expression))
    .map((scope) => ({
      scope,
      items: projections(scope),
    }));
  for (const { scope, items } of sets) {
    const query = scope.expression;
    const op = query.key.toUpperCase() + ' ALL';
    if (query.args.byName || !items.length || items.some((item) => item.expression.isStar)) {
      report('SQLite needs positional columns and a schema for table wildcards in ' + op);
      continue;
    }
    if (
      items.some(
        ({ expression: value }) =>
          !(
            value instanceof e.Alias ||
            value instanceof e.Column ||
            value instanceof e.Values ||
            value instanceof e.Literal ||
            value instanceof e.Null
          ),
      )
    ) {
      report('Give computed output columns an alias when translating ' + op + ' to SQLite');
      continue;
    }
    const names = items.map((item, i) => {
      const value = item.expression;
      if (value instanceof e.Null || value instanceof e.Literal) return value.sql({ comments: false });
      return outputName(item, i);
    });
    const slots = names.map((_, i) => '_v' + i);
    resolveOrdering(scope, report);
    // DuckDB compares integers and strings as text. SQLite compound operators
    // compare storage classes directly, so normalize before assigning row numbers.
    const asText = slots.map((_, i) => {
      if (query.args.read !== 'duckdb') return -1;
      const pair = scope.branches.map((branch) => types.get(branch)?.[i] ?? '');
      const text = pair.map((type) => /^(TEXT|VARCHAR|CHAR|STRING)\b/i.test(type));
      if (!pair.every(Boolean) || text[0] === text[1]) return -1;
      const index = text[0] ? 1 : 0;
      if (/^(U?(TINY|SMALL|BIG)?INT(EGER)?|INT[1248])$/i.test(pair[index]!)) return index;
      report('Cast column ' + (i + 1) + ' to a common type before translating ' + op + ' to SQLite');
      return -1;
    });
    const ctes: e.CTE[] = [];
    function ranked(branch: e.Expression, side: 0 | 1) {
      const name = relation();
      // CTE column lists assign slots by position even with repeated or differing labels.
      // Evaluate the original expressions once before partitioning by their values.
      const body = branch instanceof e.Subquery ? e.select(new e.Star()).from(branch) : branch;
      ctes.push(
        new e.CTE({
          alias: new e.TableAlias({
            this: e.toIdentifier(name),
            columns: slots.map((s) => e.toIdentifier(s)),
          }),
          mode: 'MATERIALIZED',
          this: body,
        }),
      );
      const field = (s: string, i: number) =>
        asText[i] === side ? e.cast(e.cast(e.column(s), 'INTEGER'), 'TEXT') : e.column(s);
      const rank = new e.Window({
        this: e.func('ROW_NUMBER'),
        spec: new e.WindowSpec({ partitionBy: slots.map(field) }),
      });
      const columns = asText.includes(side)
        ? slots.map((s, i) => new e.Alias({ this: field(s, i), alias: e.toIdentifier(s) }))
        : [new e.Star()];
      return e.select(...columns, rank).from(e.table(name));
    }
    const operation = query instanceof e.Intersect ? e.Intersect : e.Except;
    const pairs = new operation({
      this: ranked(query.child('this')!.pop(), 0),
      expression: ranked(query.expression!.pop(), 1),
      with: new e.With({ expressions: ctes }),
    });
    const select = new e.Select({
      expressions: names.map(
        (name, i) =>
          new e.Alias({
            this: e.column(slots[i]!),
            alias: e.toIdentifier(name, true),
          }),
      ),
      from: new e.From({ this: new e.Subquery({ this: pairs }) }),
    });
    for (const key of ['with', 'order', 'limit', 'offset', 'fetch']) select.set(key, query.child(key)?.pop());
    select.comments = query.comments;
    if (query === result) result = select;
    else query.replace(select);
  }
  return result;
}
