import * as e from './expression-nodes.js';
import { Dialect, reading, type DialectInput, type ParseOptions } from './dialects.js';
import { ParseError } from './errors.js';
import { tokenize, type Token } from './tokenizer.js';
import { parseTime } from './transforms.js';
import { isJsonArrow, precedence } from './operators.js';

const words = (list: string) => new Set(list.split(' '));
const sparkNumericTypes: Record<string, string> = {
  L: 'BIGINT',
  S: 'SMALLINT',
  Y: 'TINYINT',
  F: 'FLOAT',
  D: 'DOUBLE',
  BD: 'DECIMAL',
};
const integerBoundaries: Record<string, string> = { L: '9223372036854775808', S: '32768', Y: '128' };
const clauses = words(
  'SELECT FROM WHERE GROUP HAVING QUALIFY WINDOW ORDER LIMIT OFFSET FETCH UNION EXCEPT INTERSECT INTO RETURNING DISTRIBUTE SORT CLUSTER FOR SETTINGS PREWHERE',
);
const joinWords = words('LEFT RIGHT INNER FULL NATURAL CROSS OUTER SEMI ANTI ASOF GLOBAL');
const aliasStops = new Set([
  ...clauses,
  ...joinWords,
  ...words(
    'JOIN STRAIGHT_JOIN MATCH_RECOGNIZE CONNECT AGAINST LATERAL ON USING WITH WHEN THEN ELSE END SET VALUES AS IN AND OR BY ASC DESC NULLS PIVOT UNPIVOT TABLESAMPLE SAMPLE MATCHED PARTITION ROWS RANGE GROUPS',
  ),
]);
const units = words(
  'FORTNIGHT FORTNIGHTS YEAR YEARS QUARTER QUARTERS MONTH MONTHS WEEK WEEKS DAY DAYS HOUR HOURS MINUTE MINUTES SECOND SECONDS MILLISECOND MILLISECONDS MICROSECOND MICROSECONDS NANOSECOND NANOSECONDS',
);
const typed = words(
  'DATE TIME TIMESTAMP DATETIME TIMESTAMPTZ TIMESTAMP_NTZ TIMETZ JSON JSONB UUID DECIMAL NUMERIC INT BIGINT BOOLEAN DOUBLE FLOAT REAL',
);
const specials = words(
  'CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP LOCALTIME LOCALTIMESTAMP CURRENT_USER SESSION_USER CURRENT_SCHEMA CURRENT_CATALOG',
);
const commands = words(
  'USE SET RESET SHOW DESCRIBE DESC EXPLAIN TRUNCATE ANALYZE OPTIMIZE PRAGMA CALL COPY GRANT REVOKE BEGIN START ROLLBACK COMMIT TRANSACTION CACHE UNCACHE LOAD KILL COMMENT VACUUM ATTACH DETACH EXECUTE PREPARE DECLARE',
);

export function parse(sql: string, options: ParseOptions | DialectInput = {}): e.Expression[] {
  return new Parser(options).parse(sql);
}
export function parseOne<T extends e.Expression>(
  sql: string,
  options: ParseOptions & { into: e.ExpressionClass<T> },
): T;
export function parseOne(sql: string, options?: ParseOptions | DialectInput): e.Expression;
export function parseOne(
  sql: string,
  options: (ParseOptions & { into?: e.ExpressionClass }) | DialectInput = {},
): e.Expression {
  const into = typeof options === 'object' && 'into' in options ? options.into : undefined;
  const reader = new Reader(sql, options);
  if (into === e.Table || into === e.DataType || into === e.Identifier) return reader.fragmentOf(into);
  const statements = reader.statements();
  if (!statements.length) throw new ParseError('Expected a SQL expression', sql, 0);
  const result = statements.length === 1 ? statements[0]! : new e.Block({ expressions: statements });
  if (into && !(result instanceof into)) throw new ParseError('Expected ' + into.name, sql, 0, sql.length);
  return result;
}
export class Parser {
  constructor(readonly options: ParseOptions | DialectInput = {}) {}
  parse(sql: string): e.Expression[] {
    return new Reader(sql, this.options).statements();
  }
}
class Reader {
  private readonly tokens: Token[];
  private readonly dialect: Dialect;
  private readonly maxDepth: number;
  private index = 0;
  private depth = 0;
  private readonly positional: e.Placeholder[] = [];
  private readonly comments = new Set<Token>();
  constructor(
    private readonly sql: string,
    options: ParseOptions | DialectInput,
  ) {
    this.dialect = reading(options);
    this.tokens = tokenize(sql, options);
    this.maxDepth = typeof options === 'object' && 'maxDepth' in options ? (options.maxDepth ?? 160) : 160;
    if (!Number.isSafeInteger(this.maxDepth) || this.maxDepth < 1)
      throw new RangeError('maxDepth must be a positive integer');
  }

  fragmentOf(into: e.ExpressionClass): e.Expression {
    const node = into === e.Table ? this.source() : into === e.Identifier ? this.id() : this.dataType();
    this.take(';');
    if (this.peek()) this.fail('Unexpected token ' + this.peek()!.value);
    if (!(node instanceof into)) this.fail('Expected ' + into.name);
    return node;
  }

  private peek(n = 0): Token | undefined {
    return this.tokens[this.index + n];
  }
  private key(n = 0): string {
    const t = this.peek(n);
    return t ? t.kw || (t.kind === 'op' ? t.value : '_') : '';
  }
  private is(...keys: string[]): boolean {
    return keys.includes(this.key());
  }
  private at(...keys: string[]): boolean {
    return keys.every((key, i) => this.key(i) === key);
  }
  private take(...keys: string[]): boolean {
    if (!this.at(...keys)) return false;
    this.index += keys.length;
    return true;
  }
  private next(): Token {
    const t = this.peek() ?? this.fail('Unexpected end of input');
    this.index++;
    return t;
  }
  private expect(...keys: string[]): void {
    if (!this.take(...keys)) this.fail('Expected ' + keys.join(' '));
  }
  private fail(message: string, token = this.peek() ?? this.peek(-1)): never {
    throw new ParseError(message, this.sql, token?.start ?? 0, token?.end);
  }
  private nested<T>(fn: () => T): T {
    if (++this.depth > this.maxDepth) this.fail('SQL nesting limit exceeded');
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }
  private mark<T extends e.Expression>(node: T, start: number): T {
    const first = this.tokens[start]!;
    const last = this.peek(-1)!;
    if (
      node instanceof e.Cast &&
      (this.dialect.is('duckdb') || ['DATE', 'TIMESTAMP', 'TIMESTAMPTZ'].includes(node.text('to')))
    )
      node.set('read', this.dialect.name);
    node.meta = { start: first.start, end: last.end, line: first.line, col: first.col };
    for (const t of [first, last]) {
      if (t.comments.length && !this.comments.has(t)) {
        this.comments.add(t);
        node.comments.push(...t.comments);
      }
    }
    return node;
  }
  private csv<T>(fn: () => T): T[] {
    const entries: T[] = [];
    do {
      entries.push(fn());
    } while (this.take(','));
    return entries;
  }
  private parens<T>(fn: () => T): T {
    this.expect('(');
    const result = this.nested(fn);
    this.expect(')');
    return result;
  }
  private ids(): e.Identifier[] {
    return this.parens(() => this.csv(() => this.id()));
  }
  private id(allowString = false): e.Identifier {
    const t = this.peek();
    if (!t || (t.kind !== 'word' && !(allowString && (t.kind === 'string' || t.kind === 'dqString'))))
      this.fail('Expected identifier');
    const start = this.index++;
    return this.mark(e.toIdentifier(t.value, !!t.quote || t.kind !== 'word'), start);
  }
  private aliasable(): boolean {
    return (
      this.peek()?.kind === 'word' &&
      !aliasStops.has(this.key()) &&
      !(this.dialect.is('clickhouse') && this.is('FORMAT', 'FINAL', 'ARRAY')) &&
      !(this.is('VERSION', 'TIMESTAMP') && this.key(1) === 'AS')
    );
  }
  private queryStart(n = 0): boolean {
    while (this.key(n) === '(') n++;
    return (
      ['SELECT', 'WITH', 'FROM'].includes(this.key(n)) ||
      (this.key(n) === 'VALUES' && ['(', '_'].includes(this.key(n + 1))) ||
      (this.key(n) === 'TABLE' && this.peek(n + 1)?.kind === 'word')
    );
  }
  statements(): e.Expression[] {
    const result: e.Expression[] = [];
    while (this.peek()) {
      if (this.take(';')) continue;
      const start = this.index;
      this.positional.length = 0;
      const node = this.statement();
      if (this.peek() && !this.is(';')) this.fail('Unexpected token ' + this.peek()!.value);
      // Join and window rewrites can move parameters and alias expansion can repeat even one.
      // Record source order now so serialized trees keep their original bindings.
      if (
        (this.positional.length > 1 &&
          (node.find(e.Qualify) || node.findAll(e.Join).some((j) => j.isFiltering))) ||
        (this.positional.length && this.dialect.is('duckdb') && node.find(e.Alias))
      ) {
        let slot = 0;
        for (const parameter of this.positional) {
          if (parameter.name === '?') parameter.set('slot', ++slot);
          else slot = Math.max(slot, Number(parameter.name.slice(1)));
        }
      }
      for (let i = start; i < this.index; i++) {
        const t = this.tokens[i]!;
        if (!this.comments.has(t)) node.comments.push(...t.comments);
      }
      result.push(node);
    }
    return result;
  }
  private statement(): e.Expression {
    return this.nested(() => {
      const start = this.index;
      let ctes: e.With | undefined;
      while (this.take('WITH')) {
        const recursive = this.take('RECURSIVE');
        const expressions = this.csv(() => {
          if (
            this.dialect.is('clickhouse') &&
            !(
              this.key(1) === 'AS' &&
              (['MATERIALIZED', 'NOT'].includes(this.key(2)) || (this.key(2) === '(' && this.queryStart(3)))
            )
          ) {
            const value = this.expr();
            this.expect('AS');
            return new e.Alias({ this: value, alias: this.id() });
          }
          const name = this.id();
          const columns = this.is('(') ? this.ids() : undefined;
          const alias = new e.TableAlias({ this: name, columns });
          this.expect('AS');
          const mode = this.take('NOT', 'MATERIALIZED')
            ? 'NOT MATERIALIZED'
            : this.take('MATERIALIZED')
              ? 'MATERIALIZED'
              : undefined;
          return new e.CTE({ alias, this: this.parens(() => this.statement()), mode });
        });
        if (ctes) {
          ctes.set('expressions', [...ctes.expressions, ...expressions]);
          if (recursive) ctes.set('recursive', true);
        } else ctes = this.mark(new e.With({ recursive, expressions }), start);
      }
      const s = this.index;
      let node: e.Expression;
      if (this.queryStart()) node = this.query();
      else if (this.is('INSERT', 'DELETE', 'UPDATE', 'MERGE')) node = this.dml();
      else if (this.is('CREATE', 'DROP', 'ALTER')) node = this.ddl();
      else if (commands.has(this.key()) && this.peek(1) && !this.at('SET', '(')) node = this.command();
      else if (ctes) this.fail('Expected a statement after WITH');
      else node = this.aliased();
      if (ctes) node.set('with', ctes);
      // PostgreSQL permits a prefix of the target columns or output aliases.
      if (this.dialect.is('postgres') && (node instanceof e.Insert || node instanceof e.Create))
        node.set('read', this.dialect.name);
      this.mark(node, s);
      return this.mark(node, start);
    });
  }
  private setExpression(intersectionsOnly = false): e.Expression {
    let left = this.setBody();
    // SQLite and Oracle evaluate compound queries from left to right.
    const intersectBinds = !this.dialect.is('sqlite', 'oracle');
    while (this.is('UNION', 'INTERSECT', 'EXCEPT') && (!intersectionsOnly || this.is('INTERSECT'))) {
      const op = this.next().kw;
      const ctor = op === 'UNION' ? e.Union : op === 'EXCEPT' ? e.Except : e.Intersect;
      const all = this.take('ALL');
      if (!all) this.take('DISTINCT');
      const byName = this.take('BY', 'NAME');
      const right = this.is('WITH')
        ? this.statement()
        : intersectBinds && op !== 'INTERSECT'
          ? this.setExpression(true)
          : this.setBody();
      left = new ctor({ this: left, expression: right, distinct: !all, byName });
      if (all && op !== 'UNION' && this.dialect.is('duckdb')) left.set('read', this.dialect.name);
    }
    return left;
  }
  private query(): e.Expression {
    let left = this.setExpression();
    const orderStart = this.index;
    if (this.take('ORDER', 'BY')) left.set('order', this.mark(this.order(), orderStart));
    if (this.dialect.is('clickhouse') && this.take('INTERPOLATE')) {
      left.set(
        'interpolate',
        this.parens(() =>
          this.csv(() => {
            const name = this.id();
            return new e.Alias({ this: name, alias: this.take('AS') ? this.expr() : undefined });
          }),
        ),
      );
    }
    const parseLimit = (allowOffset: boolean) => {
      const start = this.index;
      let amount =
        this.key(1) !== '.' && this.take('ALL') ? this.mark(new e.Var({ this: 'ALL' }), start) : this.expr();
      if (allowOffset && this.take(',')) {
        left.set('offset', new e.Offset({ expression: amount }));
        amount = this.expr();
      }
      const limit = new e.Limit({ expression: amount });
      if (left.child('offset')?.find(e.Placeholder) && amount.find(e.Placeholder))
        limit.set('offsetFirst', true);
      left.set('limit', limit);
    };
    if (this.take('LIMIT')) parseLimit(true);
    if (this.take('OFFSET')) {
      left.set('offset', new e.Offset({ expression: this.expr() }));
      if (this.is('ROW', 'ROWS')) this.next();
    }
    if (left.args.limit && this.take('WITH', 'TIES')) left.child('limit')!.set('ties', true);
    if (left.args.limit && this.dialect.is('clickhouse') && this.take('BY')) {
      left.set(
        'limitBy',
        left
          .child('limit')!
          .copy()
          .set(
            'by',
            this.csv(() => this.expr()),
          ),
      );
      left.set('limit', undefined);
    }
    if (this.take('LIMIT')) {
      if (left.args.limit) this.fail('Duplicate LIMIT');
      parseLimit(false);
    }
    if (this.take('FETCH')) {
      if (!this.is('FIRST', 'NEXT')) this.fail('Expected FIRST or NEXT');
      const direction = this.next().kw;
      const expression = this.is('ROW', 'ROWS') ? undefined : this.expr();
      const percent = this.take('PERCENT');
      if (!this.take('ROW')) this.expect('ROWS');
      const ties = this.take('WITH', 'TIES');
      if (!ties) this.expect('ONLY');
      left.set('fetch', new e.Fetch({ direction, expression, percent, ties }));
    }
    if (this.dialect.is('clickhouse')) {
      if (this.take('SETTINGS')) left.set('settings', this.assignments());
      if (this.take('FORMAT')) left.set('format', this.id());
      if (!left.args.settings && this.take('SETTINGS')) left.set('settings', this.assignments());
      if (this.take('UNION')) {
        const all = this.take('ALL');
        if (!all) this.take('DISTINCT');
        left = new e.Union({ this: left, distinct: !all, expression: this.statement() });
      }
    }
    if (this.take('FOR')) {
      if (!this.is('SHARE', 'UPDATE', 'NO', 'KEY')) this.fail('Expected lock mode');
      left.set('lock', this.fragment());
    }
    return left;
  }
  private setBody(): e.Expression {
    if (this.is('(')) {
      const sub = new e.Subquery({ this: this.parens(() => this.statement()) });
      if (this.take('AS')) sub.set('alias', this.tableAlias());
      return sub;
    }
    if (this.take('VALUES')) {
      return new e.Values({
        read: this.dialect.name,
        expressions: this.csv(
          () =>
            new e.Tuple({
              expressions: this.is('(') ? this.parens(() => this.csv(() => this.expr())) : [this.expr()],
            }),
        ),
      });
    }
    if (this.take('TABLE'))
      return new e.Select({ expressions: [new e.Star()], from: new e.From({ this: this.tableName() }) });
    const start = this.index;
    const select = new e.Select();
    if (this.take('SELECT')) {
      if (this.take('DISTINCT')) {
        select.set('distinct', true);
        if (this.take('ON'))
          select.set(
            'distinctOn',
            this.parens(() => this.csv(() => this.expr())),
          );
      } else if (this.is('ALL') && this.key(1) !== '.') this.next();
      if (this.dialect.is('tsql', 'fabric', 'teradata') && this.take('TOP')) {
        const expression = this.is('(') ? this.parens(() => this.expr()) : this.expr(12);
        select.set(
          'limit',
          new e.Limit({ expression, percent: this.take('PERCENT'), ties: this.take('WITH', 'TIES') }),
        );
      }
      const projections: e.Expression[] = [];
      if (this.is('FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', ';', '', ')'))
        this.fail('Expected a projection');
      do {
        const projection = this.aliased();
        if (projection instanceof e.Alias) {
          const fn = projection.child('this')?.find(e.Func);
          if (fn?.meta?.start === projection.child('this')?.meta?.start && fn)
            projection.comments.push(...fn.comments.splice(0));
        }
        projections.push(projection);
      } while (this.take(',') && !this.is('FROM', 'WHERE', 'GROUP', 'ORDER', ';', '', ')'));
      select.set('expressions', projections);
      if (this.take('INTO')) select.set('into', this.tableName());
    } else if (this.is('FROM')) select.set('expressions', [new e.Star()]);
    else this.fail('Expected SELECT or VALUES');
    if (this.take('FROM')) {
      if (this.is('WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'JOIN'))
        this.fail('Expected table after FROM');
      this.sources(select);
    }
    if (this.dialect.is('clickhouse') && this.take('PREWHERE')) select.set('prewhere', this.expr());
    if (this.take('WHERE')) select.set('where', new e.Where({ this: this.expr() }));
    const groupStart = this.index;
    if (this.take('GROUP', 'BY')) {
      const distinct = this.take('DISTINCT');
      const expressions = this.csv(() => {
        if (this.is('ALL') && this.key(1) !== '.') {
          this.next();
          return new e.Var({ this: 'ALL' });
        }
        if (this.at('GROUPING', 'SETS') || (this.is('ROLLUP', 'CUBE') && this.key(1) === '(')) {
          const name = this.take('GROUPING', 'SETS') ? 'GROUPING SETS' : this.next().kw;
          return new e.Func({
            name,
            spaced: true,
            expressions: this.parens(() => this.csv(() => this.expr())),
          });
        }
        return this.expr();
      });
      const extra = this.at('GROUPING', 'SETS') ? this.atom() : undefined;
      const modifier =
        this.is('WITH') && ['ROLLUP', 'CUBE', 'TOTALS'].includes(this.key(1))
          ? (this.next(), this.next().kw)
          : undefined;
      select.set(
        'group',
        this.mark(
          new e.Group({
            expressions,
            distinct,
            modifier,
            extra,
            ...(expressions[0] instanceof e.Var && { read: this.dialect.name }),
          }),
          groupStart,
        ),
      );
    }
    const havingStart = this.index;
    if (this.take('HAVING'))
      select.set('having', this.mark(new e.Having({ this: this.expr() }), havingStart));
    if (this.take('SORT', 'BY')) select.set('sort', this.order());
    if (this.take('CONNECT', 'BY')) select.set('connect', this.expr());
    if (this.take('QUALIFY')) select.set('qualify', new e.Qualify({ this: this.expr() }));
    if (this.take('WINDOW'))
      select.set(
        'windows',
        this.csv(() => {
          const name = this.id();
          this.expect('AS');
          return new e.Window({ this: name, spec: this.window(), definition: true });
        }),
      );
    if (select.args.windows && !select.args.qualify && this.take('QUALIFY'))
      select.set('qualify', new e.Qualify({ this: this.expr() }));
    if (this.dialect.is('duckdb')) {
      select.child('qualify')?.set('read', this.dialect.name);
      if (select.expressions.some((item) => item instanceof e.Alias)) select.set('read', this.dialect.name);
    }
    return this.mark(select, start);
  }
  private order(): e.Order {
    return new e.Order({
      expressions: this.csv(() => {
        const value = this.expr();
        const desc = this.take('DESC');
        const asc = !desc && this.take('ASC');
        let nullsFirst = this.dialect.nulls === 'small' ? !desc : this.dialect.nulls === 'large' && desc;
        if (this.take('NULLS')) {
          nullsFirst = this.take('FIRST');
          if (!nullsFirst) this.expect('LAST');
        }
        const ordered = new e.Ordered({ this: value, desc, asc, nullsFirst });
        if (
          this.dialect.is('duckdb') &&
          value instanceof e.Column &&
          !value.table &&
          value.name.toUpperCase() === 'ALL' &&
          !value.child('this')?.args.quoted
        ) {
          // ALL is a projection modifier, so scope and QUALIFY passes can skip it.
          ordered.set('this', new e.Var({ this: value.name })).set('all', true);
        }
        if (this.dialect.is('clickhouse') && this.take('WITH', 'FILL')) {
          const fill = new e.Var({ this: 'WITH FILL' });
          for (const key of ['FROM', 'TO', 'STEP', 'STALENESS'])
            if (this.take(key)) fill.set(key, this.expr());
          ordered.set('fill', fill);
        }
        return ordered;
      }),
    });
  }
  private aliased(implicit = true): e.Expression {
    const value = this.expr();
    if (this.take('AS')) {
      const alias = this.is('(')
        ? new e.Tuple({ expressions: this.ids() })
        : this.peek()?.kind === 'placeholder'
          ? this.atom()
          : this.id(true);
      return new e.Alias({ this: value, alias });
    }
    if (implicit && this.aliasable()) return new e.Alias({ this: value, alias: this.id() });
    return value;
  }
  private isSparkVariable(offset = 0): boolean {
    const token = this.peek(offset);
    return (
      token?.kind === 'placeholder' &&
      token.value.startsWith('$') &&
      this.dialect.is('spark', 'spark2', 'hive', 'databricks')
    );
  }
  private idOrVariable(allowString = false): e.Identifier | e.Placeholder {
    if (!this.isSparkVariable()) return this.id(allowString);
    const start = this.index;
    const value = this.next().value;
    const name = value.startsWith('${') ? '$' + value.slice(2, -1).replace(/\s/g, '') : value;
    return this.mark(new e.Placeholder({ this: name, spark: true }), start);
  }
  private tableAlias(): e.TableAlias {
    const name = this.idOrVariable(true);
    return new e.TableAlias({ this: name, columns: this.is('(') ? this.ids() : undefined });
  }
  private tableName(): e.Table {
    const start = this.index;
    const parts = [this.idOrVariable(true)];
    while (this.take('.')) parts.push(this.idOrVariable(true));
    if (
      parts.length === 1 &&
      this.dialect.is('bigquery') &&
      parts[0] instanceof e.Identifier &&
      parts[0].quoted &&
      parts[0].name.includes('.')
    ) {
      parts.splice(0, 1, ...parts[0]!.name.split('.').map((s) => e.toIdentifier(s, true)));
    }
    const name = parts.pop(),
      db = parts.pop(),
      catalog = parts.pop();
    return this.mark(
      new e.Table({ this: name, db, catalog, prefix: parts.length ? parts : undefined }),
      start,
    );
  }
  private afterParens(): string {
    let depth = 0;
    for (let i = 0; this.peek(i); i++) {
      if (this.key(i) === '(') depth++;
      if (this.key(i) === ')' && --depth === 0) return this.key(i + 1);
    }
    return '';
  }
  private parenthesizedJoin(): boolean {
    if (!this.is('(')) return false;
    const next = this.afterParens();
    return joinWords.has(next) || next === 'JOIN' || next === ',';
  }
  private queryArgument(): boolean {
    return (
      this.queryStart() &&
      (!this.is('(') ||
        ['UNION', 'INTERSECT', 'EXCEPT', 'ORDER', 'LIMIT', 'OFFSET'].includes(this.afterParens()))
    );
  }
  private source(): e.Expression {
    const start = this.index;
    const lateral = this.take('LATERAL');
    let node: e.Expression;
    if (
      (this.is('{') && this.dialect.is('clickhouse')) ||
      (this.peek()?.kind === 'placeholder' && this.peek()!.value.startsWith('{{'))
    )
      node = new e.Table({ this: this.atom() });
    else if (this.is('VALUES') && !this.dialect.is('clickhouse') && this.key(1) === '(') {
      node = this.setBody();
    } else if (this.is('(')) {
      node = new e.Subquery({
        this: this.parens(() => {
          if (this.queryStart() && !this.parenthesizedJoin()) return this.statement();
          const group = new e.From();
          this.sources(group);
          return group;
        }),
      });
    } else {
      const table = this.tableName();
      if (this.is('(')) {
        const fn = this.call(table.name);
        table.set('this', fn);
        if (this.take('WITH', 'ORDINALITY')) table.set('ordinality', true);
      }
      node = table;
    }
    if (lateral) node.set('lateral', true);
    if (
      this.at('FOR', 'VERSION') ||
      this.at('FOR', 'TIMESTAMP') ||
      this.at('FOR', 'SYSTEM_TIME') ||
      this.at('VERSION', 'AS', 'OF') ||
      this.at('TIMESTAMP', 'AS', 'OF')
    ) {
      this.take('FOR');
      node.set('versionKind', this.next().kw);
      this.expect('AS', 'OF');
      node.set('version', this.expr());
    }
    if (this.dialect.is('clickhouse') && this.take('FINAL')) node.set('final', true);
    if (this.take('AS') || this.aliasable()) node.set('alias', this.tableAlias());
    if (this.take('MATCH_RECOGNIZE'))
      node.set(
        'match',
        this.parens(() => this.fragment()),
      );
    if (this.dialect.is('clickhouse') && this.take('SAMPLE')) {
      const amount = this.expr();
      const offset = this.take('OFFSET') ? this.expr() : undefined;
      node.set('sample', new e.Sample({ amount, offset }));
    } else if (this.take('TABLESAMPLE') || this.take('SAMPLE')) {
      const method = this.is('(') ? undefined : this.id();
      const options = this.parens(() => this.fragment());
      node.set('sample', new e.Sample({ method, options }));
    }
    while (this.is('PIVOT', 'UNPIVOT')) {
      const name = this.next().kw;
      const pivot = this.parens(() => {
        const expressions = this.csv(() => this.aliased());
        this.expect('FOR');
        const field = this.expr(8);
        this.expect('IN');
        const values = this.parens(() => this.csv(() => this.aliased()));
        return new e.Pivot({ name, expressions, field, values });
      });
      if (this.take('AS') || this.aliasable()) pivot.set('alias', this.tableAlias());
      node.append('pivots', pivot);
    }
    return this.mark(node, start);
  }
  private sources(node: e.Expression): void {
    const first = this.source();
    node.set('from', new e.From({ this: first }));
    const joins: e.Expression[] = [];
    while (this.peek()) {
      if (this.take(',')) {
        joins.push(new e.Join({ this: this.source(), comma: true }));
        continue;
      }
      if (this.take('LATERAL', 'VIEW')) {
        const outer = this.take('OUTER');
        const value = this.expr();
        const alias = this.aliasable() ? this.id() : undefined;
        joins.push(
          new e.Lateral({
            this: value,
            outer,
            alias,
            columns: this.take('AS') ? this.csv(() => this.id()) : undefined,
          }),
        );
        continue;
      }
      if (this.dialect.is('clickhouse') && (this.is('ARRAY') || this.at('LEFT', 'ARRAY'))) {
        const outer = this.take('LEFT');
        this.expect('ARRAY', 'JOIN');
        joins.push(
          new e.Join({ kind: outer ? 'LEFT ARRAY' : 'ARRAY', expressions: this.csv(() => this.aliased()) }),
        );
        continue;
      }
      if (this.is('ON', 'USING') && joins.length) {
        const target = joins.findLast(
          (j) => j instanceof e.Join && !j.args.on && !j.args.using && !j.args.comma,
        );
        if (target) {
          const key = this.take('ON') ? 'on' : 'using';
          if (key === 'using') this.next();
          if (target !== joins.at(-1)) target.set('nested', joins.splice(joins.indexOf(target) + 1));
          target.set(
            key,
            key === 'on'
              ? this.expr()
              : this.dialect.is('clickhouse') && !this.is('(')
                ? [this.id()]
                : this.ids(),
          );
          continue;
        }
      }
      if (this.take('STRAIGHT_JOIN')) {
        joins.push(new e.Join({ this: this.source(), straight: true }));
        continue;
      }
      if (!joinWords.has(this.key()) && !this.is('JOIN')) break;
      const start = this.index;
      const kind: string[] = [];
      while (joinWords.has(this.key())) kind.push(this.next().kw);
      this.expect('JOIN');
      joins.push(this.mark(new e.Join({ this: this.source(), kind: kind.join(' ') }), start));
    }
    if (joins.length) {
      node.set('joins', joins);
      if (
        this.dialect.is('sqlite', 'duckdb') &&
        joins.some((join) => join.args.using || join.text('kind').includes('NATURAL'))
      )
        node.set('keepUsingOrder', true);
    }
  }
  private expr(min = 0, stopColon = false): e.Expression {
    return this.nested(() => {
      const start = this.index;
      let left = this.mark(this.atom(), start);
      while (this.peek()) {
        if (left instanceof e.Func && this.dialect.is('clickhouse') && this.is('(') && !left.args.params) {
          left.set('params', left.expressions).set(
            'expressions',
            this.parens(() => (this.is(')') ? [] : this.csv(() => this.expr()))),
          );
          continue;
        }
        if (this.peek()?.kind === 'number' && this.peek()!.value.startsWith('.')) {
          left = new e.Dot({ this: left, expression: e.Literal.number(this.next().value.slice(1)) });
          continue;
        }
        if (
          left instanceof e.Column &&
          !left.table &&
          this.at('[', ']') &&
          typed.has(left.name.toUpperCase())
        ) {
          this.index += 2;
          left = new e.DataType({
            this: 'ARRAY',
            expressions: [new e.DataType({ this: left.name.toUpperCase() })],
          });
          continue;
        }
        if (this.dialect.is('clickhouse') && this.take('APPLY')) {
          left.set(
            'apply',
            this.parens(() => this.expr()),
          );
          continue;
        }
        if (this.take('AGAINST')) {
          left = new e.Binary({ this: left, op: 'AGAINST', expression: this.parens(() => this.expr()) });
          continue;
        }
        if (this.take('::')) {
          left = this.mark(new e.Cast({ this: left, to: this.dataType() }), start);
          continue;
        }
        if (this.take('[')) {
          const indexes = this.csv(() => {
            const from = this.is(':') ? undefined : this.expr(0, true);
            if (this.take(':'))
              return new e.Slice({ this: from, expression: this.is(']') ? undefined : this.expr() });
            return from!;
          });
          this.expect(']');
          left = new e.Bracket({
            this: left,
            expressions: indexes,
            offset: this.dialect.offset,
            bigquery: this.dialect.is('bigquery'),
          });
          continue;
        }
        if (this.take('.')) {
          let name: e.Expression = this.take('*')
            ? this.star()
            : this.peek()?.kind === 'number'
              ? this.atom()
              : this.idOrVariable();
          if (this.is('(')) name = this.call(name.name);
          left = new e.Dot({ this: left, expression: name });
          continue;
        }
        if (this.at('FILTER', '(')) {
          this.next();
          left = new e.Filter({
            this: left,
            expression: this.parens(() => {
              this.expect('WHERE');
              return this.expr();
            }),
          });
          continue;
        }
        if (this.take('WITHIN', 'GROUP')) {
          left = new e.WithinGroup({
            this: left,
            expression: this.parens(() => {
              this.expect('ORDER', 'BY');
              return this.order();
            }),
          });
          continue;
        }
        if (this.is('IGNORE', 'RESPECT') && this.key(1) === 'NULLS') {
          left.set('nulls', this.next().kw);
          this.next();
          continue;
        }
        if (this.take('OVER')) {
          left = new e.Window({ this: left, spec: this.window() });
          continue;
        }
        const negated =
          this.is('NOT') &&
          ['IN', 'BETWEEN', 'LIKE', 'ILIKE', 'RLIKE', 'REGEXP', 'SIMILAR', 'GLOB'].includes(this.key(1));
        let op = this.key(negated ? 1 : 0);
        if (op === 'AT' && this.at('AT', 'TIME', 'ZONE')) op = 'AT TIME ZONE';
        if (op === 'SIMILAR') op = 'SIMILAR TO';
        if (op === ':' && (stopColon || !this.dialect.is('snowflake', 'databricks'))) break;
        const power = precedence(op, this.dialect);
        if (!power || power < min) break;
        if (negated) this.next();
        const operatorToken = this.peek()!;
        this.expect(...op.split(' '));
        if (op === 'BETWEEN') {
          const low = this.expr(power + 1);
          this.expect('AND');
          left = new e.Between({ this: left, low, high: this.expr(power + 1) });
        } else if (op === 'IN') {
          if (this.dialect.is('clickhouse') && !this.is('('))
            left = new e.In({ this: left, table: this.tableName() });
          else if (this.take('UNNEST')) left = new e.In({ this: left, unnest: this.call('UNNEST') });
          else {
            const inner = this.parens(() => {
              if (this.queryArgument()) return { query: this.statement() };
              return { expressions: this.is(')') ? [] : this.csv(() => this.expr()) };
            });
            left = new e.In({ this: left, ...inner });
          }
        } else {
          const isNot = op === 'IS' && this.take('NOT');
          const distinct = op === 'IS' && this.take('DISTINCT', 'FROM');
          if (distinct) op = isNot ? 'IS NOT DISTINCT FROM' : 'IS DISTINCT FROM';
          if (op === '==') op = '=';
          if (op === '!=') op = '<>';
          if (op === '||' && this.dialect.is('mysql')) op = 'OR';
          if (['LIKE', 'ILIKE', 'RLIKE'].includes(op) && this.take('ANY')) op += ' ANY';
          let right = this.expr(power + 1, stopColon);
          if (op === '->' && !isJsonArrow(this.dialect))
            left = new e.Lambda({
              this: left,
              expression: right,
              read: this.dialect.name,
            });
          else {
            const types: Record<string, e.ExpressionClass> = {
              '=': e.EQ,
              '<>': e.NEQ,
              '>': e.GT,
              '<': e.LT,
              '>=': e.GTE,
              '<=': e.LTE,
              '+': e.Add,
              '-': e.Sub,
              '*': e.Mul,
              '/': e.Div,
              '%': e.Mod,
              AND: e.And,
              OR: e.Or,
              IS: e.Is,
              LIKE: e.Like,
              ILIKE: e.ILike,
            };
            const ctor = types[op] ?? e.Binary;
            if (op === ':' && right instanceof e.Column && !right.table) right = right.child('this')!.copy();
            left = new ctor({ this: left, expression: right, op });
            if (
              ((op === '/' || op === '//') && !this.dialect.is('generic')) ||
              (['LIKE', '%', '+', '-'].includes(op) && this.dialect.is('duckdb'))
            )
              left.set('read', this.dialect.name);
            this.operatorComments(left, operatorToken);
            if (this.take('ESCAPE')) left.set('escape', this.expr(power + 1));
            if (isNot && !distinct) {
              if (this.dialect.is('postgres') && right instanceof e.Null) left.set('isNot', true);
              else left = new e.Not({ this: left });
            }
          }
        }
        if (negated && left instanceof e.Binary) left.set('negate', true);
        else if (negated) left = new e.Not({ this: left });
      }
      return this.mark(left, start);
    });
  }
  private sparkNumber(raw: string, negative = false): e.Expression {
    const suffix = /BD$/i.test(raw) ? 'BD' : raw.slice(-1).toUpperCase();
    const type = sparkNumericTypes[suffix]!;
    const value = (raw.startsWith('.') ? '0' : '') + raw.slice(0, -suffix.length);
    const preserve = () =>
      new e.Literal({ this: raw, isString: false, read: this.dialect.name, numericSuffix: true });
    const to = new e.DataType({ this: type });
    const boundary = integerBoundaries[suffix];
    if (boundary) {
      const digits = value.replace(/^0+/, '');
      if (
        !/^\d+$/.test(value) ||
        digits.length > boundary.length ||
        (digits.length === boundary.length && digits >= boundary && !negative)
      )
        return preserve();
    } else if (type === 'DECIMAL') {
      // Derive the shape from the written digits. A double would round long coefficients.
      const [mantissa, exponent = '0'] = value.split(/[eE]/);
      const dot = mantissa!.indexOf('.');
      const digits = mantissa!.replace('.', '').replace(/^0+/, '') || '0';
      let precision = digits.length;
      let scale = (dot < 0 ? 0 : mantissa!.length - dot - 1) - Number(exponent);
      if (!Number.isSafeInteger(scale)) return preserve();
      if (this.dialect.is('hive')) {
        if (digits === '0') scale = 0;
        while (scale > 0 && digits[precision - 1] === '0') {
          precision--;
          scale--;
        }
      }
      if (scale < 0) {
        if (this.dialect.is('spark2')) return preserve();
        precision -= scale;
        scale = 0;
      }
      precision = Math.max(precision, scale);
      if (precision > 38) return preserve();
      to.set('expressions', [e.Literal.number(precision), e.Literal.number(scale)]);
    } else if (!Number.isFinite(type === 'FLOAT' ? Math.fround(Number(value)) : Number(value))) {
      return preserve();
    }
    return new e.Cast({
      this: type === 'DECIMAL' ? e.Literal.string(value) : e.Literal.number(negative ? '-' + value : value),
      to,
      permissive: !this.dialect.is('databricks'),
    });
  }
  private atom(): e.Expression {
    const t = this.peek() ?? this.fail('Expected expression');
    if (this.dialect.is('clickhouse') && this.is('AND', 'OR') && this.key(1) === '(')
      return this.call(this.next().value);
    if (this.take('NOT') || this.take('!')) return new e.Not({ this: this.expr(5) });
    if (this.take('-')) {
      const token = this.peek();
      // The positive magnitude of the smallest signed integer overflows its type.
      if (
        token?.kind === 'number' &&
        this.dialect.is('spark', 'spark2', 'hive', 'databricks') &&
        integerBoundaries[token.value.slice(-1).toUpperCase()] === token.value.slice(0, -1).replace(/^0+/, '')
      )
        return this.sparkNumber(this.next().value, true);
      return new e.Neg({ this: this.expr(12) });
    }
    if (this.take('+')) return this.expr(12);
    if (this.take('~')) return new e.Unary({ this: this.expr(12), op: '~' });
    if (this.take('*')) return this.star();
    if (this.take('NULL')) return new e.Null();
    if (this.take('TRUE') || this.take('FALSE')) return new e.BooleanLiteral({ this: t.kw === 'TRUE' });
    if (this.take('DEFAULT')) return new e.Var({ this: 'DEFAULT' });
    if (this.dialect.is('clickhouse') && this.take('{')) {
      const name = this.id();
      this.expect(':');
      const type = this.dataType();
      this.expect('}');
      return new e.Parameter({ this: name, type });
    }
    if (this.take('@') || this.take(':')) return new e.Parameter({ prefix: t.value, this: this.id() });
    if (this.is('(')) {
      return this.parens(() => {
        if (this.queryArgument()) return new e.Subquery({ this: this.statement() });
        if (this.is(')')) return new e.Tuple();
        const items: e.Expression[] = [];
        let trailing = false;
        do {
          if (this.dialect.is('clickhouse') && this.is(')') && items.length) {
            trailing = true;
            break;
          }
          items.push(this.aliased(false));
        } while (this.take(','));
        if (items.length === 1 && this.is('UNION', 'INTERSECT', 'EXCEPT')) {
          const ctor = this.take('UNION')
            ? e.Union
            : this.take('INTERSECT')
              ? e.Intersect
              : (this.next(), e.Except);
          return new e.Subquery({
            this: new ctor({ this: items[0], distinct: !this.take('ALL'), expression: this.setBody() }),
          });
        }
        return items.length === 1 && !trailing
          ? new e.Paren({ this: items[0] })
          : new e.Tuple({ expressions: items, trailing });
      });
    }
    if (this.is('{') || this.at('MAP', '{')) {
      const map = this.take('MAP');
      this.expect('{');
      const expressions = this.is('}')
        ? []
        : this.csv(() => {
            const k = this.expr(0, true);
            this.expect(':');
            return new e.Binary({ this: k, op: ':', expression: this.expr() });
          });
      this.expect('}');
      return new e.ArrayExpr({ dictionary: true, map, expressions });
    }
    if (this.at('ARRAY', '[') || this.at('MAP', '[') || this.is('[')) {
      const map = this.take('MAP');
      this.take('ARRAY');
      this.expect('[');
      const expressions = this.is(']') ? [] : this.csv(() => this.aliased(false));
      this.expect(']');
      return new e.ArrayExpr({ expressions, map });
    }
    if (this.is('CASE') && this.key(1) !== '.') {
      this.next();
      const base = this.is('WHEN') ? undefined : this.expr();
      const branches: e.If[] = [];
      do {
        this.expect('WHEN');
        const test = this.expr();
        this.expect('THEN');
        branches.push(new e.If({ this: test, true: this.expr() }));
      } while (this.is('WHEN'));
      const otherwise = this.take('ELSE') ? this.expr() : undefined;
      this.expect('END');
      return new e.Case({ this: base, ifs: branches, default: otherwise });
    }
    if (
      this.is('INTERVAL') &&
      this.peek(1) &&
      (!['+', '-', '*', '/', '%'].includes(this.key(1)) ||
        (this.peek(2)?.kind === 'number' && units.has(this.key(3)))) &&
      !['IS', 'END', 'FROM', 'AS', ')', ',', '.', ';', '<>', '!=', '=', '<', '>', '>=', '<='].includes(
        this.key(1),
      )
    ) {
      this.next();
      let amount = this.expr(12);
      if (
        (amount instanceof e.Literal && !amount.isString) ||
        (amount instanceof e.Neg && amount.this instanceof e.Literal)
      ) {
        amount = e.Literal.string(amount instanceof e.Neg ? '-' + amount.name : amount.name);
      }
      let unit: string | undefined;
      if (units.has(this.key())) {
        unit = this.next().kw;
        if (this.take('TO')) unit += ' TO ' + this.next().kw;
      } else if (amount instanceof e.Literal && amount.isString) {
        const match = /^([+-]?[\d.]+)\s+(\w+)$/.exec(amount.name);
        if (match && units.has(match[2]!.toUpperCase())) {
          amount = e.Literal.string(match[1]!);
          unit = match[2]!.toUpperCase();
        }
      }
      return new e.Interval({
        this: amount,
        unit,
        unitExpr: !unit && this.at('CAST', '(') ? this.atom() : undefined,
      });
    }
    if (this.is('CAST', 'TRY_CAST', 'SAFE_CAST') && this.key(1) === '(') {
      this.next();
      return this.parens(() => {
        const value = this.expr();
        if (this.dialect.is('clickhouse') && this.take(',')) {
          const spec = this.next();
          if (spec.kind !== 'string') this.fail('Expected a type string', spec);
          if (this.depth >= this.maxDepth) this.fail('SQL nesting limit exceeded', spec);
          const reader = new Reader(spec.value, {
            dialect: this.dialect,
            maxDepth: this.maxDepth - this.depth,
          });
          const to = reader.dataType();
          if (reader.peek()) this.fail('Unexpected data type', spec);
          return new e.Cast({ this: value, to, typeAsString: true });
        }
        this.expect('AS');
        const to = this.dataType();
        const ctor = t.kw === 'CAST' ? e.Cast : e.TryCast;
        return new ctor({
          this: value,
          to,
          permissive: this.dialect.is('spark', 'spark2', 'hive'),
          format: this.take('FORMAT') ? this.expr() : undefined,
        });
      });
    }
    if (
      (typed.has(t.kw) || this.is('TIMESTAMP_NTZ', 'TIMESTAMP_LTZ')) &&
      (this.peek(1)?.kind === 'string' ||
        (['WITH', 'WITHOUT'].includes(this.key(1)) &&
          this.key(2) === 'TIME' &&
          this.key(3) === 'ZONE' &&
          this.peek(4)?.kind === 'string'))
    ) {
      const to = this.dataType();
      const value = this.atom();
      if (this.dialect.is('trino', 'presto', 'athena') && ['TIME', 'TIMESTAMP'].includes(to.name)) {
        const parts = /\d{2}:\d{2}:\d{2}(?:\.(\d+))?(.*)$/.exec(value.name);
        if (parts) {
          to.set('expressions', [e.Literal.number(parts[1]?.length ?? 0)]);
          if (parts[2]?.trim()) to.set('this', to.name + 'TZ');
        }
      }
      return new e.Cast({ this: value, to });
    }
    if (this.take('GROUPING', 'SETS'))
      return new e.Func({
        name: 'GROUPING SETS',
        spaced: true,
        expressions: this.parens(() => this.csv(() => this.expr())),
      });
    if (this.is('ARRAY', 'MAP', 'STRUCT') && this.key(1) === '<') return this.dataType();
    if (this.at('EXISTS', '(') && this.queryStart(2)) {
      this.next();
      return new e.Exists({ this: this.parens(() => this.statement()) });
    }
    if (t.kind === 'number') {
      this.next();
      if (this.dialect.is('spark', 'spark2', 'hive', 'databricks') && /[LSYFD]$/i.test(t.value))
        return this.sparkNumber(t.value);
      return new e.Literal({ this: t.value.startsWith('.') ? '0' + t.value : t.value, isString: false });
    }
    if (t.kind === 'placeholder') {
      if (this.isSparkVariable()) return this.idOrVariable();
      this.next();
      const parameter = new e.Placeholder({ this: t.value });
      if (t.value.startsWith('?') || (this.dialect.is('duckdb') && /^\$\d+$/.test(t.value)))
        this.positional.push(parameter);
      return parameter;
    }
    if (t.kind !== 'word' && t.kind !== 'op') {
      this.next();
      const prefix = ({ national: 'N', hex: 'X', bytes: 'B', raw: 'R' } as Record<string, string>)[t.kind];
      return new e.Literal({ this: t.value, isString: true, prefix });
    }
    if (
      t.kind !== 'word' ||
      this.is('FROM', 'WHERE', 'THEN', 'ELSE', 'WHEN', 'AS', 'SELECT', 'AND', 'OR', 'BY', 'JOIN', 'UNION')
    )
      this.fail('Expected expression');
    const parts: (e.Identifier | e.Placeholder)[] = [this.id()];
    while (this.is('.') && (this.peek(1)?.kind === 'word' || this.isSparkVariable(1))) {
      this.next();
      parts.push(this.idOrVariable());
    }
    if (this.is('(')) {
      const name = parts.pop()!;
      const call = this.call(name.name, !!parts.length);
      if (parts.length) call.set('prefix', parts);
      if (name instanceof e.Identifier && name.quoted) call.set('quotedName', name);
      if (name.comments.length) call.comments.push(...name.comments);
      return call;
    }
    if (parts.length === 1 && specials.has(t.kw)) return new e.Func({ name: t.kw, bare: true });
    const name = this.take('.', '*') ? this.star() : parts.pop()!;
    const table = parts.pop(),
      db = parts.pop(),
      catalog = parts.pop();
    const column = new e.Column({ this: name, table, db, catalog, prefix: parts.length ? parts : undefined });
    if (table) column.comments.push(...column.parts[0]!.comments.splice(0));
    return column;
  }
  private star(): e.Star {
    const star = new e.Star();
    if (this.is('EXCEPT', 'EXCLUDE') && this.key(1) === '(' && !this.queryStart(2)) {
      this.next();
      star.set(
        'except',
        this.parens(() => this.csv(() => this.expr())),
      );
    } else if (this.is('EXCEPT', 'EXCLUDE') && !this.queryStart(1) && this.peek(1)?.kind === 'word') {
      this.next();
      star.set('except', [this.expr()]);
    }
    if (this.take('APPLY'))
      star.set(
        'apply',
        this.parens(() => this.expr()),
      );
    if (this.take('REPLACE'))
      star.set(
        'replace',
        this.parens(() => this.csv(() => this.aliased())),
      );
    if (this.take('RENAME'))
      star.set(
        'rename',
        this.parens(() => this.csv(() => this.aliased())),
      );
    return star;
  }
  private operatorComments(node: e.Expression, token: Token) {
    if (!token.comments.length) return;
    this.comments.add(token);
    node.set(
      'operatorComments',
      token.comments.map((c) => new e.Var({ this: c })),
    );
  }
  private argument(): e.Expression {
    // A named argument binds a label to the entire value, including JSON arrows.
    if (this.peek()?.kind !== 'word' || ![':=', '=>'].includes(this.key(1))) return this.aliased(false);
    const start = this.index;
    const label = this.id();
    const op = this.next();
    const arg = new e.Binary({ this: label, expression: this.expr(), op: op.value });
    this.operatorComments(arg, op);
    return this.mark(arg, start);
  }
  private call(raw: string, qualified = false): e.Expression {
    const name = raw.toUpperCase();
    return this.parens(() => {
      if (name === 'POSITION' && !qualified) {
        const needle = this.expr(8);
        if (this.take('IN'))
          return new e.Func({ name, expressions: [needle, this.expr()], separator: ' IN ' });
        this.expect(',');
        return new e.Func({ name, expressions: [needle, ...this.csv(() => this.expr())] });
      }
      if (name === 'TRIM' && this.is('LEADING', 'TRAILING', 'BOTH')) {
        const side = this.next().kw;
        const first = this.is('FROM') ? undefined : this.expr();
        const value = this.take('FROM') ? this.expr() : undefined;
        return new e.Func({ name, side, trim: first, from: value });
      }
      if (name === 'EXTRACT' && !qualified) {
        const parsed = this.expr();
        const field = parsed instanceof e.Column && !parsed.table ? new e.Var({ this: parsed.name }) : parsed;
        if (!this.take(',')) this.expect('FROM');
        return new e.Func({
          name,
          expressions: [field, this.expr()],
          separator: ' FROM ',
          read: this.dialect.name,
        });
      }
      const distinct = this.take('DISTINCT');
      const expressions: e.Expression[] = [];
      let separator: string | undefined;
      if (this.queryArgument()) expressions.push(this.statement());
      else if (!this.is(')')) {
        do {
          let arg = this.argument();
          if (name === 'JSON_OBJECT' && this.take(':'))
            arg = new e.Binary({ this: arg, op: ':', expression: this.expr() });
          expressions.push(arg);
        } while (this.take(',') && !(this.dialect.is('clickhouse') && this.is(')')));
        if (['SUBSTRING', 'SUBSTR', 'TRIM', 'LTRIM', 'RTRIM'].includes(name) && this.take('FROM')) {
          expressions.push(this.expr());
          if (this.take('FOR')) expressions.push(this.expr());
          if (name.includes('TRIM')) separator = ' FROM ';
        }
      }
      const order = this.take('ORDER', 'BY') ? this.order() : undefined;
      const limit = this.take('LIMIT') ? new e.Limit({ expression: this.expr() }) : undefined;
      const suffix = name === 'JSON_OBJECT' && !this.is(')') ? this.fragment() : undefined;
      if (name === 'ARRAY' && !qualified && !(expressions[0] instanceof e.Query))
        return new e.ArrayExpr({ expressions, order, limit });
      if (
        name === 'MOD' &&
        !qualified &&
        expressions.length === 2 &&
        this.dialect.is('trino', 'presto', 'athena')
      ) {
        return new e.Mod({ this: expressions[0], expression: expressions[1] });
      }
      // SQLite accepts an implicit time value and any number of trailing date modifiers.
      const nativeTime = name === 'STRFTIME' && this.dialect.is('sqlite') && expressions.length !== 2;
      const canonical = nativeTime ? name : this.functionName(name);
      const fn = e.func(canonical);
      fn.set('expressions', expressions)
        .set('distinct', distinct)
        .set('order', order)
        .set('limit', limit)
        .set('suffix', suffix);
      if (separator) fn.set('separator', separator);
      if (
        !qualified &&
        (nativeTime ||
          (this.dialect.is('duckdb') &&
            [
              'DATE_DIFF',
              'DATEDIFF',
              'SPLIT_PART',
              'GREATEST',
              'LEAST',
              'STARTS_WITH',
              'PREFIX',
              'ENDS_WITH',
              'SUFFIX',
              'CONTAINS',
              'MOD',
              'DATE_ADD',
              'REGEXP_MATCHES',
              'REGEXP_EXTRACT',
              'REGEXP_REPLACE',
              'LIST_AGGREGATE',
              'UNNEST',
              'STRPTIME',
              'TRY_STRPTIME',
              'TIME_BUCKET',
              'DATE_SUB',
              'EPOCH',
              'ARG_MIN',
              'ARG_MAX',
            ].includes(name)) ||
          ['CONCAT', 'DATE_TRUNC', 'DATE_PART', 'COUNT_IF', 'COUNTIF', 'SAFE_DIVIDE'].includes(name))
      )
        fn.set('read', this.dialect.name);
      if (['CUBE', 'ROLLUP'].includes(name)) fn.set('spaced', true);
      if (this.dialect.is('clickhouse')) fn.set('original', raw);
      if (this.dialect.is('bigquery') && name === 'IFNULL') fn.set('isNull', true);
      if (name === 'COUNT' && this.dialect.is('tsql', 'fabric')) fn.set('smallCount', true);
      if (canonical === 'TIME_TO_STR') {
        fn.set('timeSource', this.dialect.name);
        if ((name === 'STRFTIME' && this.dialect.is('sqlite')) || this.dialect.is('bigquery'))
          fn.set('expressions', expressions.reverse());
        const pattern = fn.expressions[1];
        if (
          pattern instanceof e.Literal &&
          pattern.isString &&
          (name === 'TO_CHAR' || this.dialect.is('spark', 'spark2', 'databricks', 'hive', 'bigquery'))
        ) {
          fn.set('sourcePattern', pattern.name);
          pattern.set('this', parseTime(pattern.name, this.dialect));
        }
      }
      if (['IFNULL', 'NVL', 'ISNULL'].includes(name) && expressions.length !== 2 && canonical === 'COALESCE')
        this.fail('Expected two arguments');
      if (name === 'IF' && expressions.length < 2) this.fail('Expected condition and result');
      if (
        ['SUM', 'AVG', 'MIN', 'MAX', 'LOWER', 'UPPER', 'COALESCE'].includes(canonical) &&
        !expressions.length
      )
        this.fail('Expected a function argument');
      return fn;
    });
  }
  private functionName(name: string): string {
    if (['IFNULL', 'NVL'].includes(name) || (name === 'ISNULL' && this.dialect.is('tsql', 'fabric')))
      return 'COALESCE';
    if (name === 'LEN' && this.dialect.is('tsql', 'fabric', 'redshift')) return 'LENGTH';
    if (
      (name === 'IIF' && this.dialect.is('tsql', 'sqlite')) ||
      (name === 'IFF' && this.dialect.is('snowflake'))
    )
      return 'IF';
    if (
      (name === 'GETDATE' && this.dialect.is('tsql', 'redshift')) ||
      (name === 'NOW' && this.dialect.is('postgres', 'trino', 'presto', 'athena', 'duckdb'))
    )
      return 'CURRENT_TIMESTAMP';
    if (
      (name === 'STRFTIME' && this.dialect.is('sqlite', 'duckdb')) ||
      (name === 'DATE_FORMAT' &&
        this.dialect.is('mysql', 'presto', 'trino', 'spark', 'spark2', 'databricks', 'hive')) ||
      (name === 'TO_CHAR' && this.dialect.is('postgres', 'redshift', 'snowflake', 'oracle')) ||
      (['FORMAT_DATE', 'FORMAT_TIMESTAMP', 'FORMAT_DATETIME'].includes(name) && this.dialect.is('bigquery'))
    )
      return 'TIME_TO_STR';

    if (name === 'APPROX_COUNT_DISTINCT') return 'APPROX_DISTINCT';
    return name;
  }
  private window(): e.Expression {
    if (!this.is('(')) return this.id();
    return this.parens(() => {
      const alias = !this.is('PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS', ')') ? this.id() : undefined;
      const partition = this.take('PARTITION', 'BY');
      const excluding = partition && this.take('EXCLUDING');
      const partitionBy = partition ? this.csv(() => this.expr()) : undefined;
      const order = this.take('ORDER', 'BY') ? this.order() : undefined;
      const spec = new e.WindowSpec({ alias, excluding, partitionBy, order });
      if (this.is('ROWS', 'RANGE', 'GROUPS')) {
        spec.set('kind', this.next().kw);
        const between = this.take('BETWEEN');
        const bound = () => {
          if (this.take('CURRENT', 'ROW')) return new e.Var({ this: 'CURRENT ROW' });
          const value = this.take('UNBOUNDED') ? new e.Var({ this: 'UNBOUNDED' }) : this.expr(5);
          if (this.is('PRECEDING', 'FOLLOWING')) value.set('direction', this.next().kw);
          return value;
        };
        spec.set('start', bound());
        if (between) {
          this.expect('AND');
          spec.set('end', bound());
        } else spec.set('end', new e.Var({ this: 'CURRENT ROW' }));
        if (this.take('EXCLUDE')) spec.set('exclude', this.fragment());
      }
      return spec;
    });
  }
  private dataType(): e.DataType {
    return this.nested(() => {
      const id = this.id();
      let name = id.quoted ? id.name : id.name.toUpperCase();
      if (name === 'DOUBLE') this.take('PRECISION');
      if (name === 'CHARACTER' && this.take('VARYING')) name = 'VARCHAR';
      if (name === 'INTERVAL' && units.has(this.key())) name += ' ' + this.next().kw;
      const normalized = new Map(
        Object.entries({
          INTEGER: 'INT',
          INT4: 'INT',
          INT2: 'SMALLINT',
          INT8: 'BIGINT',
          BOOL: 'BOOLEAN',
          REAL: 'FLOAT',
          FLOAT8: 'DOUBLE',
          NUMERIC: 'DECIMAL',
          STRING: 'TEXT',
          SIGNED: this.dialect.is('duckdb') ? 'INT' : 'BIGINT',
        }),
      );
      if (this.dialect.is('duckdb')) {
        normalized.set('INT16', 'SMALLINT');
        normalized.set('INT32', 'INT');
        normalized.set('INT64', 'BIGINT');
      }
      if (this.dialect.is('bigquery')) {
        normalized.set('INT64', 'BIGINT');
        normalized.set('FLOAT64', 'DOUBLE');
        normalized.set('BYTES', 'BINARY');
      }
      if (this.dialect.is('clickhouse')) {
        const ch = new Map(
          Object.entries({
            INT8: 'TINYINT',
            INT16: 'SMALLINT',
            INT32: 'INT',
            INT64: 'BIGINT',
            DECIMAL: 'DECIMAL',
            FLOAT64: 'DOUBLE',
            FLOAT32: 'FLOAT',
            BOOL: 'BOOLEAN',
            STRING: 'TEXT',
          }),
        );
        name =
          ch.get(name) ??
          (['ARRAY', 'MAP', 'TUPLE', 'NULLABLE', 'LOWCARDINALITY', 'VARIANT'].includes(name)
            ? name
            : id.name);
      } else if (!id.quoted) name = normalized.get(name) ?? name;
      const values: e.Expression[] = [];
      const angle = this.take('<');
      if (this.dialect.is('clickhouse') && this.take('(', ')'))
        return new e.DataType({ this: name, expressions: [], emptyArgs: true, clickhouse: true });
      if (angle || this.take('(')) {
        const composite =
          ['ARRAY', 'STRUCT', 'MAP', 'ROW', 'TUPLE', 'NULLABLE', 'LOWCARDINALITY', 'VARIANT'].includes(
            name,
          ) ||
          (name === 'JSON' && this.dialect.is('clickhouse'));
        do {
          if (this.dialect.is('clickhouse') && name === 'JSON') {
            const path = [this.id()];
            while (this.take('.')) path.push(this.id());
            const field = new e.Column({
              this: path.pop(),
              table: path.pop(),
              db: path.pop(),
              catalog: path.pop(),
              prefix: path,
            });
            if (this.take('=')) values.push(new e.EQ({ this: field, expression: this.expr() }));
            else values.push(new e.ColumnDef({ this: field, kind: this.dataType() }));
          } else if (
            composite &&
            ['STRUCT', 'ROW', 'TUPLE'].includes(name) &&
            this.peek(1)?.kind === 'word'
          ) {
            values.push(new e.ColumnDef({ this: this.id(), kind: this.dataType() }));
          } else if (composite) values.push(this.dataType());
          else values.push(this.expr());
        } while (this.take(','));
        if (angle && this.is('>>')) {
          const t = this.peek()!;
          this.tokens[this.index] = { ...t, value: '>', start: t.start + 1 };
        } else this.expect(angle ? '>' : ')');
      }
      if (this.take('WITH', 'TIME', 'ZONE')) name += 'TZ';
      else this.take('WITHOUT', 'TIME', 'ZONE');
      let type = new e.DataType({ this: name, expressions: values, quoted: id.quoted });
      if (this.dialect.is('clickhouse')) type.set('clickhouse', true);
      while (this.take('[', ']')) type = new e.DataType({ this: 'ARRAY', expressions: [type] });
      return type;
    });
  }
  /** Vendor-specific clauses retain their exact spelling and balanced delimiters. */
  private fragment(stops: string[] = []): e.Var {
    const first = this.peek() ?? this.fail('Expected SQL clause');
    let end = first.start;
    const stack: string[] = [];
    while (this.peek() && !this.is(';')) {
      if (!stack.length && this.is(')', ...stops)) break;
      if (this.is('(', '[', '{')) stack.push(this.is('(') ? ')' : this.is('[') ? ']' : '}');
      else if (this.is(')', ']', '}') && stack.pop() !== this.key()) this.fail('Mismatched delimiter');
      const t = this.next();
      if (t !== first) this.comments.add(this.tokens[this.index - 2]!);
      end = t.end;
    }
    if (stack.length) this.fail('Expected ' + stack.at(-1));
    if (end === first.start) this.fail('Expected SQL clause');
    return new e.Var({ this: this.sql.slice(first.start, end), opaque: true, read: this.dialect.name });
  }
  private command(): e.Command {
    const name = this.next().kw;
    if (name === 'EXPLAIN' && this.queryStart()) return new e.Command({ name, this: this.statement() });
    if (name === 'SET' && this.key(1) === 'TO') {
      const key = this.id();
      this.next();
      return new e.Command({ name, this: new e.EQ({ this: key, expression: this.expr() }) });
    }
    return new e.Command({ name, this: this.is(';', '', ')') ? undefined : this.fragment() });
  }
  private ddl(): e.Expression {
    const command = this.next().kw;
    const flags: string[] = [];
    if (this.take('OR', 'REPLACE')) flags.push('OR REPLACE');
    while (this.is('TEMPORARY', 'TEMP', 'EXTERNAL', 'TRANSIENT', 'UNIQUE', 'MATERIALIZED', 'SECURE'))
      flags.push(this.next().kw);
    if (
      !this.is(
        'TABLE',
        'VIEW',
        'SCHEMA',
        'DATABASE',
        'INDEX',
        'FUNCTION',
        'PROCEDURE',
        'CATALOG',
        'TYPE',
        'SEQUENCE',
      )
    ) {
      if (this.is(';', '', ')')) this.fail('Expected object type');
      return new e.Command({ name: command, this: this.fragment() });
    }
    const kind = this.next().kw;
    const exists = command === 'CREATE' ? this.take('IF', 'NOT', 'EXISTS') : this.take('IF', 'EXISTS');
    const name = this.tableName();
    const ctor = command === 'CREATE' ? e.Create : command === 'ALTER' ? e.Alter : e.Drop;
    const node = new ctor({ this: name, kind, flags: flags.join(' '), exists });
    if (command === 'DROP') {
      if (this.take(','))
        node.set(
          'others',
          this.csv(() => this.tableName()),
        );
      if (!this.is(';', '', ')')) node.set('suffix', this.fragment());
      return node;
    }
    if (command === 'CREATE' && this.is('(') && ['TABLE', 'VIEW'].includes(kind)) {
      node.set(
        'columns',
        this.parens(() =>
          this.csv(() => {
            if (this.is('PRIMARY', 'FOREIGN', 'UNIQUE', 'CONSTRAINT') || this.at('CHECK', '('))
              return this.fragment([',']);
            const column = this.id();
            const dataType = kind === 'TABLE' && !this.is(',', ')') ? this.dataType() : undefined;
            const constraints = this.is(',', ')') ? undefined : this.fragment([',']);
            return new e.ColumnDef({ this: column, kind: dataType, constraints });
          }),
        ),
      );
    }
    if (
      command === 'ALTER' &&
      this.at('ADD', 'CONSTRAINT') &&
      this.key(3) === 'FOREIGN' &&
      this.key(4) === 'KEY'
    ) {
      this.index += 2;
      const constraint = this.id();
      this.expect('FOREIGN', 'KEY');
      const columns = this.ids();
      this.expect('REFERENCES');
      const target = this.tableName();
      const references = this.is('(') ? this.ids() : undefined;
      node.set('foreignKey', new e.ColumnDef({ this: constraint, columns, target, references }));
    }
    if (!this.is(';', '', ')', 'AS'))
      node.set('properties', this.fragment(kind === 'TABLE' && command === 'ALTER' ? [] : ['AS']));
    if (this.take('AS')) {
      if (this.is(';', '', ')')) this.fail('Expected expression after AS');
      if (this.queryStart()) node.set('expression', this.statement());
      else if (this.peek()?.quote) node.set('expression', this.id());
      else node.set('expression', this.fragment());
    }
    if (command === 'CREATE' && kind === 'TABLE') {
      // A name-only list in CREATE TABLE AS takes its types from the query.
      const columns = node.list('columns');
      const aliases = columns.filter((c) => c instanceof e.ColumnDef && !c.args.kind);
      if (aliases.length && (aliases.length !== columns.length || !(node.expression instanceof e.Query)))
        this.fail('Expected column types or a list of names followed by AS and a query');
    }
    if (!this.is(';', '', ')')) node.set('suffix', this.fragment());
    if (command === 'ALTER' && !node.args.foreignKey && !node.args.expression && !node.args.properties)
      this.fail('Expected an ALTER action');
    return node;
  }
  private assignments(): e.Expression[] {
    return this.csv(() => {
      const target = this.expr(7);
      this.expect('=');
      return new e.EQ({ this: target, expression: this.expr() });
    });
  }
  private dml(): e.Expression {
    const command = this.next().kw;
    let node: e.Expression;
    if (command === 'INSERT') {
      if (this.is('FIRST', 'ALL')) {
        node = new e.Insert({ multi: this.next().kw });
        do {
          this.expect('WHEN');
          const condition = this.expr();
          this.expect('THEN', 'INTO');
          node.append('branches', new e.If({ this: condition, true: this.tableName() }));
        } while (this.is('WHEN'));
        return node.set('expression', this.statement());
      }
      const overwrite = this.take('OVERWRITE');
      if (!overwrite) this.expect('INTO');
      if (overwrite && this.is('LOCAL', 'DIRECTORY')) {
        const destination = this.fragment(['SELECT', 'WITH', 'VALUES']);
        node = new e.Insert({ this: destination, overwrite, directory: true });
      } else {
        this.take('TABLE');
        node = new e.Insert({ this: this.tableName(), overwrite });
        if (this.take('PARTITION'))
          node.set(
            'partition',
            this.parens(() => this.csv(() => this.expr())),
          );
        if (this.take('IF', 'EXISTS')) node.set('exists', true);
        if (this.is('(') && !this.queryStart()) node.set('columns', this.ids());
      }
      if (this.take('REPLACE', 'WHERE')) node.set('replace', this.expr());
      if (this.take('DEFAULT', 'VALUES')) node.set('default', true);
      else if (this.queryStart()) node.set('expression', this.statement());
      else this.fail('Expected query or VALUES');
    } else if (command === 'MERGE') {
      this.take('INTO');
      node = new e.Merge({ this: this.source() });
      this.expect('USING');
      node.set('using', this.source());
      this.expect('ON');
      node.set('on', this.expr());
      do {
        this.expect('WHEN');
        const not = this.take('NOT');
        this.expect('MATCHED');
        let by: string | undefined;
        if (this.take('BY')) {
          if (!this.is('SOURCE', 'TARGET')) this.fail('Expected SOURCE or TARGET');
          by = this.next().kw;
        }
        const condition = this.take('AND') ? this.expr() : undefined;
        this.expect('THEN');
        let action: e.Expression;
        if (this.take('UPDATE', 'SET')) action = new e.Update({ expressions: this.assignments() });
        else if (this.take('DELETE')) action = new e.Delete();
        else {
          this.expect('INSERT');
          const columns = this.is('(') ? this.ids() : undefined;
          this.expect('VALUES');
          action = new e.Insert({
            columns,
            expression: new e.Tuple({ expressions: this.parens(() => this.csv(() => this.expr())) }),
          });
        }
        node.append('whens', new e.If({ not, by, this: condition, true: action }));
      } while (this.is('WHEN'));
    } else {
      if (command === 'UPDATE') {
        node = new e.Update();
        this.sources(node);
        node.set('this', node.child('from')!.child('this')).set('from', undefined);
        this.expect('SET');
        node.set('expressions', this.assignments());
        if (this.take('FROM')) {
          const from = new e.From();
          this.sources(from);
          node.set('from', from);
        }
      } else {
        this.expect('FROM');
        node = new e.Delete({ this: this.source() });
        if (this.take('USING'))
          node.set(
            'using',
            this.csv(() => this.source()),
          );
      }
      if (this.take('WHERE')) node.set('where', new e.Where({ this: this.expr() }));
    }
    if (this.take('RETURNING'))
      node.set(
        'returning',
        this.csv(() => this.aliased()),
      );
    return node;
  }
}
