import { generate } from './generator.js';
import { parseOne } from './parser.js';
import type { DialectInput, GenerateOptions } from './dialects.js';

export type Arg = Expression | readonly Expression[] | string | boolean | number | undefined;
export type Args = Record<string, Arg>;
export type ExpressionClass<T extends Expression = Expression> = new (args?: Args) => T;
export type Sql = Expression | string;
export interface Serialized {
  key: string;
  args: Record<string, string | number | boolean | Serialized | Serialized[]>;
  comments?: string[];
}
export interface Location {
  start: number;
  end: number;
  line: number;
  col: number;
}

/** Each child belongs to a single parent. Use set or replace when editing a tree. */
export class Expression {
  readonly args: Args = Object.create(null);
  parent?: Expression;
  argKey?: string;
  index?: number;
  comments: string[] = [];
  meta?: Location;
  type?: string;
  constructor(args: Args = {}) {
    for (const [name, value] of Object.entries(args)) this.set(name, value);
  }
  get key(): string {
    return keys.get(this.constructor) ?? this.constructor.name.toLowerCase();
  }
  get this(): Expression | string | undefined {
    const v = this.args.this;
    return v instanceof Expression || typeof v === 'string' ? v : undefined;
  }
  get expression(): Expression | undefined {
    return this.child('expression');
  }
  get expressions(): Expression[] {
    return this.list('expressions');
  }
  get name(): string {
    if (this instanceof Star) return '*';
    return this.text('this');
  }
  get alias(): string {
    return this.text('alias');
  }
  get aliasOrName(): string {
    return this.alias || this.name;
  }
  get outputName(): string {
    return (
      this.alias ||
      (this instanceof Column || this instanceof Identifier || this instanceof Literal || this instanceof Star
        ? this.name
        : this instanceof Cast || this instanceof Paren
          ? (this.child('this')?.outputName ?? '')
          : '')
    );
  }
  get isStar(): boolean {
    return this instanceof Star || (this instanceof Column && this.this instanceof Star);
  }
  get depth(): number {
    let n = 0;
    for (let p = this.parent; p; p = p.parent) n++;
    return n;
  }
  get root(): Expression {
    let n: Expression = this;
    while (n.parent) n = n.parent;
    return n;
  }
  child(key: string): Expression | undefined {
    const value = this.args[key];
    return value instanceof Expression ? value : undefined;
  }
  list(key: string): Expression[] {
    const value = this.args[key];
    return Array.isArray(value) ? value : [];
  }
  text(key: string): string {
    const value = this.args[key];
    return typeof value === 'string' ? value : value instanceof Expression ? value.name : '';
  }
  private detach(): void {
    this.parent = undefined;
    this.argKey = undefined;
    this.index = undefined;
  }
  private checkChild(child: Expression): void {
    if (child === this || (!child.parent && this.root === child)) throw new TypeError('Cyclic expression');
  }
  private attach(key: string, child: Expression, index?: number): Expression {
    const node = child.parent ? child.copy() : child;
    node.parent = this;
    node.argKey = key;
    node.index = index;
    return node;
  }
  set(key: string, value: Arg): this {
    const prev = this.args[key];
    // Check the entire edit before detaching existing children or adopting new ones.
    if (value instanceof Expression) this.checkChild(value);
    else if (Array.isArray(value)) for (const child of value) this.checkChild(child);
    if (prev instanceof Expression) prev.detach();
    else if (Array.isArray(prev)) for (const child of prev) child.detach();
    if (value === undefined) delete this.args[key];
    else if (value instanceof Expression) this.args[key] = this.attach(key, value);
    else if (Array.isArray(value)) this.args[key] = value.map((child, i) => this.attach(key, child, i));
    else this.args[key] = value;
    return this;
  }
  append(key: string, value: Expression): this {
    const children = this.args[key];
    if (!Array.isArray(children)) return this.set(key, [value]);
    this.checkChild(value);
    children.push(this.attach(key, value, children.length));
    return this;
  }
  replace<T extends Expression | undefined>(replacement: T): T {
    const { parent, argKey, index } = this;
    if (parent && argKey !== undefined) {
      if (index === undefined) parent.set(argKey, replacement);
      else {
        const siblings = parent.list(argKey).slice();
        siblings.splice(index, 1, ...(replacement ? [replacement] : []));
        parent.set(argKey, siblings);
      }
    }
    return replacement;
  }
  pop(): this {
    this.replace(undefined);
    return this;
  }
  *iterExpressions(): IterableIterator<Expression> {
    for (const child of Object.values(this.args)) {
      if (child instanceof Expression) yield child;
      else if (Array.isArray(child)) yield* child;
    }
  }
  *walk(bfs = true, prune?: (node: Expression) => boolean): IterableIterator<Expression> {
    const pending: Expression[] = [this];
    let head = 0;
    while (head < pending.length) {
      const node = bfs ? pending[head++]! : pending.pop()!;
      yield node;
      if (prune?.(node)) continue;
      if (bfs) {
        for (const child of node.iterExpressions()) pending.push(child);
      } else {
        const children = Array.from(node.iterExpressions());
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
      }
    }
  }
  findAll<T extends Expression>(kind: ExpressionClass<T>): T[] {
    const found: T[] = [];
    for (const node of this.walk()) if (node instanceof kind) found.push(node);
    return found;
  }
  find<T extends Expression>(kind: ExpressionClass<T>): T | undefined {
    for (const node of this.walk()) if (node instanceof kind) return node;
    return undefined;
  }
  findAncestor<T extends Expression>(kind: ExpressionClass<T>): T | undefined {
    for (let n = this.parent; n; n = n.parent) if (n instanceof kind) return n;
    return undefined;
  }
  copy(): this {
    const result = new (this.constructor as ExpressionClass<this>)();
    result.comments = [...this.comments];
    result.type = this.type;
    if (this.meta) result.meta = { ...this.meta };
    for (const [k, v] of Object.entries(this.args)) {
      result.set(k, v instanceof Expression ? v.copy() : Array.isArray(v) ? v.map((e) => e.copy()) : v);
    }
    return result;
  }
  transform(fn: (node: Expression) => Expression | null, options: { copy?: boolean } = {}): Expression {
    const root = options.copy === false ? this : this.copy();
    const visit = (node: Expression): Expression | null => {
      const next = fn(node);
      if (next !== node) return next;
      for (const [key, v] of Object.entries(node.args)) {
        if (v instanceof Expression) {
          const replacement = visit(v);
          if (replacement !== v) node.set(key, replacement ?? undefined);
        } else if (Array.isArray(v)) {
          node.set(
            key,
            v.map(visit).filter((e) => e !== null),
          );
        }
      }
      return node;
    };
    const result = visit(root);
    if (!result) throw new TypeError('Transform removed the root expression');
    return result.parent && result !== root ? result.copy() : result;
  }
  dump(): Serialized {
    const args: Serialized['args'] = Object.create(null);
    for (const [k, v] of Object.entries(this.args)) {
      if (v !== undefined)
        args[k] = v instanceof Expression ? v.dump() : typeof v === 'object' ? v.map((e) => e.dump()) : v;
    }
    return { key: this.key, args, ...(this.comments.length ? { comments: [...this.comments] } : {}) };
  }
  toJSON(): Serialized {
    return this.dump();
  }
  static load(data: Serialized): Expression {
    const ctor = classes.get(data.key);
    if (!ctor) throw new TypeError('Unknown expression ' + data.key);
    const result = new ctor();
    result.comments = [...(data.comments ?? [])];
    for (const [k, v] of Object.entries(data.args)) {
      result.set(
        k,
        Array.isArray(v) ? v.map(Expression.load) : typeof v === 'object' ? Expression.load(v) : v,
      );
    }
    return result;
  }
  sql(options: DialectInput | GenerateOptions = {}): string {
    return generate(this, options);
  }
  toString(): string {
    return this.sql();
  }
  as(name: string, quoted?: boolean): Alias {
    return alias(this, name, quoted);
  }
  eq(value: Sql): EQ {
    return new EQ({ this: this.copy(), expression: maybeParse(value) });
  }
  and(value: Sql): And {
    return and(this, value);
  }
  or(value: Sql): Or {
    return or(this, value);
  }
}

export class Identifier extends Expression {
  get quoted(): boolean {
    return !!this.args.quoted;
  }
}
export class Literal extends Expression {
  get isString(): boolean {
    return !!this.args.isString;
  }
  get isNumber(): boolean {
    return !this.isString;
  }
  static string(value: string): Literal {
    return new Literal({ this: value, isString: true });
  }
  static number(value: number | string | bigint): Literal {
    const s = String(value);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s))
      throw new TypeError('Invalid numeric literal');
    return new Literal({ this: s, isString: false });
  }
}
export class Star extends Expression {}
export class Null extends Expression {}
export class BooleanLiteral extends Expression {}
export class Parameter extends Expression {}
export class Placeholder extends Expression {}
export class Alias extends Expression {}
export class TableAlias extends Expression {}
export class Column extends Expression {
  get table(): string {
    return this.text('table');
  }
  get db(): string {
    return this.text('db');
  }
  get catalog(): string {
    return this.text('catalog');
  }
  get parts(): Expression[] {
    return parts(this, ['catalog', 'db', 'table', 'this']);
  }
}
export class Table extends Expression {
  get db(): string {
    return this.text('db');
  }
  get catalog(): string {
    return this.text('catalog');
  }
  get parts(): Expression[] {
    return parts(this, ['catalog', 'db', 'this']);
  }
}
function parts(node: Expression, keys: string[]): Expression[] {
  return [...node.list('prefix'), ...keys.flatMap((k) => node.child(k) ?? [])];
}
export class Query extends Expression {
  get selects(): Expression[] {
    return this instanceof Select
      ? this.expressions
      : ((this.child('this') as Query | undefined)?.selects ?? []);
  }
  get namedSelects(): string[] {
    return this.selects.map((e) => e.outputName);
  }
  subquery(name?: string): Subquery {
    return new Subquery({
      this: this.copy(),
      alias: name ? new TableAlias({ this: toIdentifier(name) }) : undefined,
    });
  }
  union(other: Sql, distinct = true): Union {
    return new Union({ this: this.copy(), expression: maybeParse(other), distinct });
  }
  limit(value: number | Sql): this {
    return this.copy().set('limit', new Limit({ expression: amount(value) }));
  }
  offset(value: number | Sql): this {
    return this.copy().set('offset', new Offset({ expression: amount(value) }));
  }
  orderBy(...values: Sql[]): this {
    const items = values.flatMap((v) =>
      typeof v === 'string'
        ? parseOne('SELECT 1 ORDER BY ' + v).child('order')!.expressions
        : [new Ordered({ this: v.copy() })],
    );
    return this.copy().set('order', new Order({ expressions: items }));
  }
  with(name: string, query: Sql): this {
    const result = this.copy();
    const cte = new CTE({ alias: new TableAlias({ this: toIdentifier(name) }), this: maybeParse(query) });
    return result.set('with', (result.child('with') ?? new With()).append('expressions', cte));
  }
}
function amount(value: number | Sql): Expression {
  if (typeof value !== 'number') return maybeParse(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Expected a nonnegative integer');
  return Literal.number(value);
}
export class Select extends Query {
  select(...values: Sql[]): this {
    return this.copy().set('expressions', [...this.expressions, ...values.map(maybeParse)]);
  }
  distinct(value = true): this {
    return this.copy().set('distinct', value);
  }
  from(value: Sql): this {
    if (typeof value !== 'string') return this.copy().set('from', new From({ this: value.copy() }));
    const parsed = parseOne('SELECT * FROM ' + value);
    return this.copy().set('from', parsed.child('from')).set('joins', parsed.args.joins);
  }
  join(value: Sql, on?: Sql, kind = ''): this {
    const join = parseOne(
      'SELECT * FROM _ ' + kind + ' JOIN ' + (typeof value === 'string' ? value : '_'),
    ).list('joins')[0];
    if (!join) throw new TypeError('Expected a join');
    if (typeof value !== 'string') join.set('this', value.copy());
    if (on !== undefined) join.set('on', maybeParse(on));
    return this.copy().append('joins', join);
  }
  where(...conditions: Sql[]): this {
    return this.filter('where', Where, conditions);
  }
  having(...conditions: Sql[]): this {
    return this.filter('having', Having, conditions);
  }
  qualify(...conditions: Sql[]): this {
    return this.filter('qualify', Qualify, conditions);
  }
  private filter(key: string, type: ExpressionClass, conditions: Sql[]): this {
    const old = this.child(key)?.child('this');
    const items = [...(old ? [old] : []), ...conditions.map(maybeParse)];
    return items.length
      ? this.copy().set(key, new type({ this: items.reduce((a, b) => and(a, b)) }))
      : this.copy();
  }
  groupBy(...values: Sql[]): this {
    return this.copy().set('group', new Group({ expressions: values.map(maybeParse) }));
  }
}
export class Union extends Query {}
export class Except extends Query {}
export class Intersect extends Query {}
export class Values extends Query {
  columnName(index: number): string {
    const read = this.text('read');
    if (read === 'duckdb') return 'col' + index;
    return (['spark', 'spark2', 'databricks'].includes(read) ? 'col' : 'column') + (index + 1);
  }
  override get namedSelects(): string[] {
    return (this.expressions[0]?.expressions ?? []).map((_, i) => this.columnName(i));
  }
}
export class Subquery extends Query {}
export class Block extends Expression {}
export class From extends Expression {}
export class Join extends Expression {
  get isFiltering(): boolean {
    return /\b(SEMI|ANTI)\b/.test(this.text('kind'));
  }
}
export class Where extends Expression {}
export class Having extends Expression {}
export class Qualify extends Expression {}
export class Group extends Expression {}
export class Order extends Expression {}
export class Ordered extends Expression {}
export class Limit extends Expression {}
export class Offset extends Expression {}
export class Fetch extends Expression {}
export class With extends Expression {}
export class CTE extends Expression {}
export class Window extends Expression {}
export class WindowSpec extends Expression {}
export class Filter extends Expression {}
export class WithinGroup extends Expression {}
export class Case extends Expression {}
export class If extends Expression {}
export class Func extends Expression {
  get sqlName(): string {
    return this.text('name') || this.key.toUpperCase();
  }
}
export class Anonymous extends Func {}
export class AggFunc extends Func {}
export class Sum extends AggFunc {}
export class Count extends AggFunc {}
export class Avg extends AggFunc {}
export class Min extends AggFunc {}
export class Max extends AggFunc {}
export class Coalesce extends Func {}
export class RowNumber extends Func {}
export class Cast extends Expression {}
export class TryCast extends Cast {}
export class DataType extends Expression {}
export class Interval extends Expression {}
export class Paren extends Expression {}
export class Tuple extends Expression {}
export class Bracket extends Expression {}
export class Slice extends Expression {}
export class ArrayExpr extends Expression {}
export class Dot extends Expression {}
export class Lambda extends Expression {}
export class In extends Expression {}
export class Between extends Expression {}
export class Unary extends Expression {}
export class Not extends Unary {}
export class Neg extends Unary {}
export class Exists extends Unary {}
export class Binary extends Expression {
  get left(): Expression {
    return this.child('this')!;
  }
  get right(): Expression {
    return this.expression!;
  }
}
export class And extends Binary {}
export class Or extends Binary {}
export class EQ extends Binary {}
export class NEQ extends Binary {}
export class GT extends Binary {}
export class GTE extends Binary {}
export class LT extends Binary {}
export class LTE extends Binary {}
export class Add extends Binary {}
export class Sub extends Binary {}
export class Mul extends Binary {}
export class Div extends Binary {}
export class Mod extends Binary {}
export class Is extends Binary {}
export class Like extends Binary {}
export class ILike extends Binary {}
export class Command extends Expression {}
export class Create extends Expression {}
export class ColumnDef extends Expression {}
export class Drop extends Expression {}
export class Alter extends Expression {}
export class Insert extends Expression {}
export class Update extends Expression {}
export class Delete extends Expression {}
export class Merge extends Expression {}
export class Var extends Expression {}
export class Pivot extends Expression {}
export class Lateral extends Expression {}
export class Sample extends Expression {}

const classes = new Map<string, ExpressionClass>();
const keys = new Map<Function, string>();
for (const [name, ctor] of Object.entries({
  Expression,
  Identifier,
  Literal,
  Star,
  Null,
  Boolean: BooleanLiteral,
  Parameter,
  Placeholder,
  Alias,
  TableAlias,
  Column,
  Table,
  Select,
  Union,
  Except,
  Intersect,
  Values,
  Subquery,
  Block,
  From,
  Join,
  Where,
  Having,
  Qualify,
  Group,
  Order,
  Ordered,
  Limit,
  Offset,
  Fetch,
  With,
  CTE,
  Window,
  WindowSpec,
  Filter,
  WithinGroup,
  Case,
  If,
  Func,
  Anonymous,
  AggFunc,
  Sum,
  Count,
  Avg,
  Min,
  Max,
  Coalesce,
  RowNumber,
  Cast,
  TryCast,
  DataType,
  Interval,
  Paren,
  Tuple,
  Bracket,
  Slice,
  Array: ArrayExpr,
  Dot,
  Lambda,
  In,
  Between,
  Unary,
  Not,
  Neg,
  Exists,
  Binary,
  And,
  Or,
  EQ,
  NEQ,
  GT,
  GTE,
  LT,
  LTE,
  Add,
  Sub,
  Mul,
  Div,
  Mod,
  Is,
  Like,
  ILike,
  Command,
  Create,
  ColumnDef,
  Drop,
  Alter,
  Insert,
  Update,
  Delete,
  Merge,
  Var,
  Pivot,
  Lateral,
  Sample,
})) {
  classes.set(name.toLowerCase(), ctor);
  keys.set(ctor, name.toLowerCase());
}
export { ArrayExpr as Array, BooleanLiteral as Boolean };

export function toIdentifier(name: string, quoted = !/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(name)): Identifier {
  return new Identifier({ this: name, quoted });
}
export function column(name: string, table?: string, db?: string, catalog?: string): Column {
  return new Column({
    this: name === '*' ? new Star() : toIdentifier(name),
    table: table ? toIdentifier(table) : undefined,
    db: db ? toIdentifier(db) : undefined,
    catalog: catalog ? toIdentifier(catalog) : undefined,
  });
}
export function table(name: string, db?: string, catalog?: string): Table {
  return new Table({
    this: toIdentifier(name),
    db: db ? toIdentifier(db) : undefined,
    catalog: catalog ? toIdentifier(catalog) : undefined,
  });
}
export function toTable(name: string): Table {
  return parseOne(name, { into: Table });
}
export function toColumn(name: string): Column {
  return parseOne(name, { into: Column });
}
export function maybeParse(value: Sql): Expression {
  return typeof value === 'string' ? parseOne(value) : value.copy();
}
export function select(...values: Sql[]): Select {
  return new Select({ expressions: values.map(maybeParse) });
}
export function from(value: Sql): Select {
  return select().from(value);
}
export function alias(value: Sql, name: string, quoted?: boolean): Alias {
  return new Alias({ this: maybeParse(value), alias: toIdentifier(name, quoted) });
}
export function and(left: Sql, right: Sql): And {
  return new And({ this: maybeParse(left), expression: maybeParse(right) });
}
export function or(left: Sql, right: Sql): Or {
  return new Or({ this: maybeParse(left), expression: maybeParse(right) });
}
export function not(value: Sql): Not {
  return new Not({ this: maybeParse(value) });
}
const functions = new Map<string, typeof Func>([
  ['COUNT', Count],
  ['AVG', Avg],
  ['MIN', Min],
  ['MAX', Max],
  ['SUM', Sum],
  ['COALESCE', Coalesce],
  ['ROW_NUMBER', RowNumber],
]);
export function func(name: string, ...values: Sql[]): Func {
  const ctor = functions.get(name.toUpperCase()) ?? Anonymous;
  return new ctor({ name: name.toUpperCase(), expressions: values.map(maybeParse) });
}
export function cast(value: Sql, type: string): Cast {
  return new Cast({ this: maybeParse(value), to: parseOne(type, { into: DataType }) });
}
export function convert(value: string | number | bigint | boolean | null): Expression {
  if (value === null) return new Null();
  if (typeof value === 'string') return Literal.string(value);
  if (typeof value === 'boolean') return new BooleanLiteral({ this: value });
  return Literal.number(value);
}
