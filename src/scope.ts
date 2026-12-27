import * as e from './expressions.js';
import { type ParseOptions } from './dialects.js';
import { OptimizeError } from './errors.js';
import { parseOne } from './parser.js';
import { MappingSchema, tableName, type Schema } from './schema.js';

export interface AnalysisOptions extends ParseOptions {
  schema?: Schema;
  sources?: Readonly<Record<string, e.Sql>>;
  validate?: boolean;
}
export interface Binding {
  alias: string;
  relation: e.Expression;
  columns?: string[];
  explicitColumns?: boolean;
  scope?: Scope;
  physical?: string;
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
export function localNodes(node: e.Expression): IterableIterator<e.Expression> {
  return node.walk(false, (v) => v !== node && (v instanceof e.Query || v instanceof e.With));
}
export class Scope {
  readonly sources = new Map<string, Binding>();
  readonly using = new Set<string>();
  readonly branches: Scope[] = [];
  readonly subqueries = new Map<e.Expression, Scope>();
  readonly ctes = new Map<string, Binding>();
  readonly children: Scope[] = [];
  constructor(
    readonly expression: e.Query,
    readonly parent?: Scope,
  ) {}
  get columns(): e.Column[] {
    return [...localNodes(this.expression)].filter((v): v is e.Column => v instanceof e.Column);
  }
  get outputNames(): string[] {
    if (this.branches.length) return this.branches[0]!.outputNames;
    return this.expression.selects.map((item, i) => item.outputName || '_col_' + i);
  }
  resolve(column: e.Column, validate = true): Binding[] {
    const qualifier = key(column.table);
    const name = key(column.name);
    const candidates = qualifier
      ? [this.sources.get(qualifier)].filter((v) => v !== undefined)
      : [...this.sources.values()];
    const matches = candidates.filter(
      (v) => !v.columns || column.isStar || v.columns.some((s) => key(s) === name || s === '*'),
    );
    if (!matches.length && this.parent && (!qualifier || !candidates.length))
      return this.parent.resolve(column, validate);
    if (validate && !matches.length) throw new OptimizeError('Unknown column ' + column.sql());
    if (validate && matches.length > 1 && !this.using.has(name) && !column.isStar)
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
  const schema = options.schema instanceof MappingSchema ? options.schema : new MappingSchema(options.schema);
  const sources = new Map(Object.entries(options.sources ?? {}).map(([k, v]) => [key(k), v]));
  const resolving = new Set<string>();
  const scopes: Scope[] = [];
  const tables: e.Table[] = [];
  const build = (
    query: e.Query,
    outer: Map<string, Binding>,
    parent?: Scope,
    statementWith?: e.Expression,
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
        if (withNode?.args.recursive) ctes.set(name, binding);
        binding.scope = build(queryOf(cte.child('this')!), ctes);
        binding.columns ??= binding.scope.outputNames;
        scope.children.push(binding.scope);
        scope.ctes.set(name, binding);
        ctes.set(name, binding);
      }
    }
    if (query instanceof e.Select) {
      const relations = [query.child('from')?.child('this')];
      for (const join of query.list('joins')) {
        relations.push(join.child('this'));
        for (const id of join.list('using')) scope.using.add(key(id.name));
        for (const nested of join.list('nested')) relations.push(nested.child('this'));
      }
      for (const rel of relations) {
        if (!rel) continue;
        const alias = rel.alias || (rel instanceof e.Table ? rel.name : '') || '_q_' + scope.sources.size;
        const source: Binding = { alias, relation: rel, columns: aliases(rel) };
        source.explicitColumns = !!source.columns;
        if (rel instanceof e.Subquery && rel.this instanceof e.Query) {
          source.scope = build(queryOf(rel), ctes, rel.args.lateral ? scope : undefined);
          scope.children.push(source.scope);
        } else if (rel instanceof e.Table && rel.this instanceof e.Identifier) {
          const path = tableName(rel);
          const cte = !rel.db ? ctes.get(key(path)) : undefined;
          const sql = sources.get(key(path));
          if (cte) {
            source.scope = cte.scope;
            source.explicitColumns ||= cte.explicitColumns;
            source.columns ??= cte.columns;
          } else if (sql !== undefined) {
            if (resolving.has(key(path))) throw new OptimizeError('Circular SQL source ' + path);
            resolving.add(key(path));
            source.scope = build(queryOf(expressionOf(sql, options)), new Map());
            resolving.delete(key(path));
            scope.children.push(source.scope);
          } else {
            tables.push(rel);
            source.physical = path;
            if (schema.get(path)) source.columns ??= schema.columnNames(path);
          }
        }
        source.columns ??= source.scope?.outputNames;
        if (scope.sources.has(key(alias))) throw new OptimizeError('Duplicate table alias ' + alias);
        scope.sources.set(key(alias), source);
      }
      for (const sub of localNodes(query)) {
        if (sub === query || !(sub instanceof e.Query) || relations.includes(sub)) continue;
        const child = build(queryOf(sub), ctes, scope);
        scope.subqueries.set(sub, child);
        scope.children.push(child);
      }
    } else if (query instanceof e.Union || query instanceof e.Except || query instanceof e.Intersect) {
      for (const branch of [query.child('this')!, query.expression!]) {
        const child = build(queryOf(branch), ctes, parent);
        scope.branches.push(child);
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
    if (!node.db) {
      let child: e.Expression = node;
      let shadowed = false;
      for (let p = node.parent; p; child = p, p = p.parent) {
        const withNode = p.child('with');
        if (!withNode) continue;
        let visible = withNode.expressions;
        if (child === withNode && !withNode.args.recursive) {
          const cte = node.findAncestor(e.CTE);
          const index = cte ? visible.indexOf(cte) : -1;
          if (index >= 0) visible = visible.slice(0, index);
        }
        if (visible.some((c) => key(c.alias) === key(node.name))) {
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
