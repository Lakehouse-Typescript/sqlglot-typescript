import { key } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';
import { sourceIdentifier } from '../analysis/projections.js';
import type { Schema } from '../schema.js';
import { buildScope, localNodes, type Binding, type Scope } from '../analysis/scope.js';

function qualifier(source: Binding) {
  const relation = source.relation;
  // A derived table can be anonymous until a USING key needs an explicit qualifier.
  if (!relation.alias && (relation instanceof e.Subquery || relation instanceof e.Values))
    relation.set('alias', new e.TableAlias({ this: e.toIdentifier(source.alias) }));
  return sourceIdentifier(source);
}

function usingCondition(inputs: Scope, join: e.Join): e.Expression | undefined {
  const sources = [...inputs.sources.values()];
  const right = sources.find((s) => s.relation === join.this);
  if (!right || join.args.nested) return;
  let condition: e.Expression | undefined;
  for (const field of join.list('using')) {
    const name = key(field.name);
    const hasKey = (s: Binding) => !s.columnIndex || s.columnIndex.has(name) || s.columnIndex.has('*');
    const left = sources.filter((s) => s !== right && hasKey(s));
    if (!left.length || !hasKey(right) || sources.some((s) => s.columnIndex?.get(name) === -1)) return;
    // Earlier USING joins have one visible key, including rows supplied by either
    // side of a FULL JOIN. Other multiple matches need an explicit ON condition.
    if (left.length > 1 && !left.every((s) => inputs.merged.get(name)?.includes(s))) return;
    const column = (s: Binding) => new e.Column({ this: field.copy(), table: qualifier(s) });
    const keys = left.map(column);
    const equality = new e.EQ({
      this: keys.length === 1 ? keys[0] : new e.Coalesce({ name: 'COALESCE', expressions: keys }),
      expression: column(right),
    });
    condition = condition ? new e.And({ this: condition, expression: equality }) : equality;
  }
  return condition;
}

function conditionFor(inputs: Scope, join: e.Join, followedByJoin: boolean) {
  const on = join.child('on');
  if (!on) return usingCondition(inputs, join);
  if (on.findAll(e.Func).some((fn) => /^(RAND|RANDOM|UUID|UUIDV4|UUIDV7|NEWID|NEXTVAL)$/i.test(fn.sqlName)))
    return;
  // SQLite resolves names inside EXISTS against the inner table first. Bind
  // a bare predicate column to its original side before changing its scope.
  for (const node of localNodes(on)) {
    if (node instanceof e.Query && followedByJoin) return;
    if (!(node instanceof e.Column) || node.isStar) continue;
    const matches = inputs.resolve(node, false);
    if (matches.length !== 1 || matches[0]!.columnIndex?.get(key(node.name)) === -1) return;
    if (!node.table) node.set('table', qualifier(matches[0]!));
  }
  return on;
}

/** A filtering join tests for a match, preserving each surviving input row exactly once. */
export function lowerFilteringJoins(input: e.Expression, schema: Schema | undefined) {
  const { statement, scopes } = buildScope(input, { schema, validate: false });
  for (const scope of scopes) {
    const query = scope.expression;
    if (!(query instanceof e.Select)) continue;
    const joins = query.list('joins');
    const kept: e.Expression[] = [];
    const conditions: e.Expression[] = [];
    for (const [i, join] of joins.entries()) {
      if (!(join instanceof e.Join && join.isFiltering)) {
        kept.push(join);
        continue;
      }
      const kind = join.text('kind');
      const inputs = scope.joinInputs.get(join)!;
      const later = joins.slice(i + 1).filter((j) => !(j instanceof e.Join && j.isFiltering));
      // A later RIGHT or FULL JOIN adds unmatched rows after the filter. Applying
      // it in WHERE would also filter those rows. Leave unsafe forms for diagnostics.
      const condition =
        /^(LEFT )?(SEMI|ANTI)$/.test(kind) &&
        !later.some((j) => /\b(RIGHT|FULL)\b/.test(j.text('kind'))) &&
        ![...inputs.sources.values()].some(
          ({ relation }) =>
            relation.args.lateral ||
            (relation.child('alias')?.args.columns &&
              !(relation instanceof e.Values || relation.this instanceof e.Values)),
        ) &&
        conditionFor(inputs, join, !!later.length);
      if (!condition) {
        kept.push(join);
        continue;
      }
      const subquery = new e.Select({
        expressions: [e.Literal.number(1)],
        from: new e.From({ this: join.child('this') }),
        joins: join.args.nested,
        where: new e.Where({ this: condition }),
      });
      const exists = new e.Exists({ this: subquery });
      const predicate = kind.endsWith('ANTI') ? new e.Not({ this: exists }) : exists;
      predicate.comments = join.comments;
      conditions.push(predicate);
    }
    if (!conditions.length) continue;
    query.set('joins', kept);
    const where = query.child('where') ?? new e.Where();
    if (where.this instanceof e.Expression) conditions.push(where.this);
    query.set(
      'where',
      where.set(
        'this',
        conditions.reduce((a, b) => new e.And({ this: a, expression: b })),
      ),
    );
  }
  return statement;
}
