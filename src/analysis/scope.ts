import * as e from '../expressions.js';
import { type ParseOptions } from '../dialects.js';
import { OptimizeError } from '../errors.js';
import { inputColumn } from '../lambda.js';
import { projections, outputName, indexColumns, physicalColumn } from './projections.js';
import { parseOne } from '../parser.js';
import { MappingSchema, tableName, type Schema } from '../schema.js';
import { modelSources } from './models.js';
import { queryTargets } from './write-lineage.js';

export interface AnalysisOptions extends ParseOptions {
  schema?: Schema;
  sources?: Readonly<Record<string, e.Sql>>;
  validate?: boolean;
}
export interface Binding {
  alias: string;
  relation: e.Expression;
  columns?: string[];
  columnIndex?: ReadonlyMap<string, number>;
  declaredColumns?: e.Expression[];
  explicitColumns?: boolean;
  scope?: Scope;
  unnest?: { inputs: Scope; call: e.Func; slots: e.Expression[] };
  physical?: string;
  physicalColumns?: string[];
}

export function key(name: string): string {
  return name.toLowerCase();
}

export function queryOf(expr: e.Expression): e.Query {
  if (expr instanceof e.Subquery && expr.this instanceof e.Query) return queryOf(expr.this);
  if (expr instanceof e.Query) return expr;
  if ((expr instanceof e.Create || expr instanceof e.Insert) && expr.expression)
    return queryOf(expr.expression);
  throw new OptimizeError('Expected a query, CREATE AS or INSERT query');
}

export function expressionOf(input: e.Sql, options: ParseOptions): e.Expression {
  return typeof input === 'string' ? parseOne(input, options) : input.copy();
}

function aliases(relation: e.Expression): string[] | undefined {
  const names = relation
    .child('alias')
    ?.list('columns')
    .map((c) => c.name);
  return names?.length ? names : undefined;
}
function withAliases(declared: string[] | undefined, names: string[]): string[] {
  return declared ? declared.concat(names.slice(declared.length)) : names;
}

export function localNodes(node: e.Expression): IterableIterator<e.Expression> {
  return node.walk(false, (v) => v !== node && (v instanceof e.Query || v instanceof e.With));
}

// UNNEST sees its preceding inputs. A join condition sees both operands, even when only one is projected.
function inputScope(scope: Scope, node: e.Expression): Scope {
  const table = node.findAncestor(e.Table);
  if (table)
    for (const source of scope.relations)
      if (source.relation === table && source.unnest) return source.unnest.inputs;
  if (scope.joinInputs.size) {
    const join = node.findAncestor(e.Join);
    if (join) return scope.joinInputs.get(join) ?? scope;
  }
  return scope;
}

function addInputs(target: Scope, source: Scope) {
  for (const [name, binding] of source.sources) {
    if (target.sources.has(name)) throw new OptimizeError('Duplicate table alias ' + binding.alias);
    target.sources.set(name, binding);
  }
  for (const [field, group] of source.merged) target.merged.set(field, group);
  for (const field of source.using) target.using.add(field);
}

function snapshot(scope: Scope): Scope {
  const inputs = new Scope(scope.expression, scope.parent);
  addInputs(inputs, scope);
  return inputs;
}

// A map supplies a key and a value. Ordinary arrays supply one output each.
function unnestSlots(inputs: Scope, call: e.Func, schema: MappingSchema): e.Expression[] {
  return call.expressions.flatMap((arg) => {
    if (arg instanceof e.Column) {
      const sources = inputs.resolve(arg, false);
      const source = sources.length === 1 ? sources[0] : undefined;
      if (source?.physical) {
        const type = schema.getColumnType(source.physical, physicalColumn(source, arg.name));
        if (/^MAP\s*[<(]/i.test(type)) return [arg, arg];
      }
    }
    return [arg];
  });
}

export class Scope {
  /** All FROM inputs in declaration order, including the filtering side of SEMI and ANTI joins. */
  readonly relations: Binding[] = [];
  readonly joinInputs = new Map<e.Join, Scope>();
  /** Relations visible to projections and later clauses. */
  readonly sources = new Map<string, Binding>();
  readonly using = new Set<string>();
  readonly merged = new Map<string, Binding[]>();
  readonly branches: Scope[] = [];
  readonly subqueries = new Map<e.Expression, Scope>();
  readonly ctes = new Map<string, Binding>();
  readonly children: Scope[] = [];
  constructor(
    readonly expression: e.Query,
    readonly parent?: Scope,
  ) {}
  get columns(): e.Column[] {
    return [...localNodes(this.expression)].filter(
      (v): v is e.Column => v instanceof e.Column && !!inputColumn(inputScope(this, v), v),
    );
  }
  get outputNames(): string[] {
    return projections(this).map(outputName);
  }
  resolve(column: e.Column, validate = true): Binding[] {
    const visible = inputScope(this, column);
    if (visible !== this) return visible.resolve(column, validate);
    const input = inputColumn(this, column);
    if (!input) return [];
    column = input;
    const qualifier = key(column.table);
    const name = key(column.name);
    const candidates = qualifier
      ? [this.sources.get(qualifier)].filter((v) => v !== undefined)
      : [...this.sources.values()];
    const matches = candidates.filter(
      (v) => !v.columnIndex || column.isStar || v.columnIndex.has(name) || v.columnIndex.has('*'),
    );
    if (!matches.length && this.parent && (!qualifier || !candidates.length))
      return this.parent.resolve(column, validate);
    if (validate && !matches.length) throw new OptimizeError('Unknown column ' + column.sql());
    if (
      validate &&
      !column.isStar &&
      (matches.some((v) => v.columnIndex?.get(name) === -1) ||
        (matches.length > 1 && matches.some((v) => !this.merged.get(name)?.includes(v))))
    )
      throw new OptimizeError('Ambiguous column ' + column.sql());
    return matches;
  }
}

export interface ScopeTree {
  statement: e.Expression;
  root: Scope;
  scopes: Scope[];
  tables: e.Table[];
  schema: MappingSchema;
}

/** The CTE namespace follows declaration order. Only correlated subqueries see outer columns. */
export function buildScope(input: e.Sql, options: AnalysisOptions = {}): ScopeTree {
  const expression = expressionOf(input, options);
  const schema =
    options.schema instanceof MappingSchema ? options.schema : new MappingSchema(options.schema, options);
  const sources = modelSources(options.sources, options);
  // Models have their own namespace. Reuse their scopes and keep aliases local to each reference.
  type Definition = { scope: Scope; columns: string[]; declaredColumns?: e.Expression[] };
  const definitions = new Map<string, Definition>();
  const resolving = new Set<string>();
  const scopes: Scope[] = [];
  const tables: e.Table[] = [];
  function resolveModel(name: string, sql: e.Sql): Definition {
    const cached = definitions.get(name);
    if (cached) {
      return cached;
    }
    if (resolving.has(name)) {
      throw new OptimizeError('Circular SQL source ' + name);
    }
    resolving.add(name);
    const statement = expressionOf(sql, options);
    const body = queryOf(statement);
    const root = build(body, new Map(), undefined, body === statement ? undefined : statement.child('with'));
    const names = queryTargets({ statement, schema, root }, options);
    const definition: Definition = { scope: root, columns: names.length ? names : root.outputNames };
    if (names.length) {
      definition.declaredColumns = statement
        .list('columns')
        .map((column) => (column instanceof e.ColumnDef ? column.child('this') : column))
        .filter((column) => column instanceof e.Identifier);
    }
    resolving.delete(name);
    definitions.set(name, definition);
    return definition;
  }
  const build = (
    query: e.Query,
    outer: Map<string, Binding>,
    parent?: Scope,
    statementWith?: e.Expression,
    recursive?: Binding,
  ): Scope => {
    const scope = new Scope(query, parent);
    const ctes = new Map(outer);
    // A WITH before INSERT belongs to the statement. Its source query can also have a local WITH.
    for (const withNode of [statementWith, query.child('with')]) {
      for (const cte of withNode?.expressions ?? []) {
        if (!(cte instanceof e.CTE)) continue;
        const name = key(cte.alias);
        const binding: Binding = { alias: cte.alias, relation: cte, columns: aliases(cte) };
        binding.explicitColumns = !!binding.columns;
        const self = withNode?.args.recursive ? binding : undefined;
        if (self) ctes.set(name, self);
        binding.scope = build(queryOf(cte.child('this')!), ctes, undefined, undefined, self);
        binding.columns = withAliases(binding.columns, binding.scope.outputNames);
        scope.children.push(binding.scope);
        scope.ctes.set(name, binding);
        ctes.set(name, binding);
      }
    }
    if (query instanceof e.Select) {
      const bind = (rel: e.Expression, left: Scope, target: Scope) => {
        const alias = rel.alias || (rel instanceof e.Table ? rel.name : '') || '_q_' + scope.relations.length;
        const declared = aliases(rel);
        const source: Binding = { alias, relation: rel, explicitColumns: !!declared };
        if (rel instanceof e.Values || (rel instanceof e.Subquery && rel.this instanceof e.Query)) {
          source.scope = build(queryOf(rel), ctes, rel.args.lateral ? snapshot(left) : undefined);
          scope.children.push(source.scope);
        } else if (
          rel instanceof e.Table &&
          !rel.db &&
          rel.this instanceof e.Func &&
          rel.this.sqlName === 'UNNEST'
        ) {
          const inputs = snapshot(left);
          const width = (declared?.length ?? 0) - Number(!!rel.args.ordinality);
          const args = rel.this.expressions;
          const slots = width > args.length && args.length > 1 ? unnestSlots(inputs, rel.this, schema) : args;
          source.unnest = { inputs, call: rel.this, slots };
        } else if (rel instanceof e.Table && rel.this instanceof e.Identifier) {
          const path = tableName(rel);
          const cte = !rel.db ? ctes.get(key(rel.name)) : undefined;
          const model = sources?.(rel);
          if (cte) {
            source.scope = cte.scope;
            source.explicitColumns ||= cte.explicitColumns;
            if (cte.explicitColumns) source.declaredColumns = cte.relation.child('alias')?.list('columns');
            source.columns = cte.columns;
          } else if (model) {
            const definition = resolveModel(model.name, model.sql);
            source.scope = definition.scope;
            source.columns = definition.columns;
            source.explicitColumns ||= !!definition.declaredColumns;
            source.declaredColumns = definition.declaredColumns;
            scope.children.push(definition.scope);
          } else {
            tables.push(rel);
            source.physical = path;
            if (schema.get(path)) {
              source.columns = schema.columnNames(path);
              if (declared) source.physicalColumns = source.columns;
            }
          }
        }
        source.columns ??= source.scope?.outputNames;
        if (declared) source.columns = withAliases(declared, source.columns ?? []);
        if (source.columns) source.columnIndex = indexColumns(source.columns);
        if (target.sources.has(key(alias))) throw new OptimizeError('Duplicate table alias ' + alias);
        scope.relations.push(source);
        target.sources.set(key(alias), source);
      };
      const joinTo = (left: Scope, join: e.Expression) => {
        const rel = join.child('this');
        if (!rel) return;
        if (!(join instanceof e.Join)) return bind(rel, left, left);
        const right = new Scope(query, parent);
        bind(rel, left, right);
        for (const nested of join.list('nested')) joinTo(right, nested);

        const kind = join.text('kind');
        const filtering = join.isFiltering;
        if (filtering || left !== scope || hasRightFilter) {
          const inputs = snapshot(left);
          addInputs(inputs, right);
          scope.joinInputs.set(join, inputs);
        }
        const keys = new Set(join.list('using').map((id) => key(id.name)));
        const previous = [...left.sources.values()];
        const next = [...right.sources.values()];
        if (kind.includes('NATURAL')) {
          for (const source of previous)
            for (const field of source.columnIndex?.keys() ?? [])
              if (field !== '*' && next.some((s) => s.columnIndex?.has(field))) keys.add(field);
        }
        const keepRight = filtering && kind.includes('RIGHT');
        if (keepRight) {
          left.sources.clear();
          left.merged.clear();
          left.using.clear();
        }
        if (!filtering || keepRight) addInputs(left, right);
        for (const field of keys) {
          const hasField = (v: Binding) =>
            !v.columnIndex || v.columnIndex.has(field) || v.columnIndex.has('*');
          const a = previous.filter(hasField);
          const b = next.filter(hasField);
          if (!a.length || !b.length) {
            if (options.validate !== false) throw new OptimizeError('Unknown column ' + field + ' in USING');
            continue;
          }
          if (!filtering) {
            left.using.add(field);
            left.merged.set(field, [...a, ...b]);
          }
        }
      };
      const from = query.child('from')?.child('this');
      if (from) bind(from, scope, scope);
      const joins = query.list('joins');
      const hasRightFilter = joins.some((join) => /\bRIGHT (?:SEMI|ANTI)\b/.test(join.text('kind')));
      for (const join of joins) joinTo(scope, join);
    } else if (query instanceof e.Union || query instanceof e.Except || query instanceof e.Intersect) {
      // All arms of a left-associated UNION refer to the whole CTE. The anchor
      // supplies its column positions before the first recursive arm is bound.
      if (recursive) recursive.scope ??= scope;
      const left = build(queryOf(query.child('this')!), ctes, parent, undefined, recursive);
      if (recursive) recursive.columns = withAliases(recursive.columns, left.outputNames);
      const right = build(queryOf(query.expression!), ctes, parent);
      scope.branches.push(left, right);
      scope.children.push(left, right);
    }
    if (query instanceof e.Select || query instanceof e.Values) {
      for (const sub of localNodes(query)) {
        if (
          sub === query ||
          !(sub instanceof e.Query) ||
          sub.parent instanceof e.From ||
          sub.parent instanceof e.Join
        )
          continue;
        const visible = inputScope(scope, sub);
        const child = build(queryOf(sub), ctes, visible);
        visible.subqueries.set(sub, child);
        scope.subqueries.set(sub, child);
        scope.children.push(child);
      }
    }
    scopes.push(scope);
    return scope;
  };
  const rootQuery = queryOf(expression);
  const root = build(
    rootQuery,
    new Map(),
    undefined,
    rootQuery === expression ? undefined : expression.child('with'),
  );
  return { statement: expression, root, scopes, tables, schema };
}

export function findTables(input: e.Sql, options: AnalysisOptions = {}): Set<string> {
  const expression = expressionOf(input, options);
  const tables = new Set<string>();
  for (const node of expression.findAll(e.Table)) {
    if (!(node.this instanceof e.Identifier)) continue;
    const source = node.parent instanceof e.From || node.parent instanceof e.Join || node.argKey === 'using';
    if (source && !node.db) {
      const name = key(node.name);
      let child: e.Expression = node;
      let shadowed = false;
      for (let p = node.parent; p; child = p, p = p.parent) {
        const withNode = p instanceof e.With ? p : p.child('with');
        if (!withNode || child === withNode) continue;
        // Inside a nonrecursive WITH, only declarations before the containing CTE are visible.
        const visible =
          p === withNode && !p.args.recursive ? p.expressions.slice(0, child.index) : withNode.expressions;
        if (visible.some((c) => c instanceof e.CTE && key(c.alias) === name)) {
          shadowed = true;
          break;
        }
      }
      if (shadowed) continue;
    }
    tables.add(tableName(node));
  }
  return tables;
}
