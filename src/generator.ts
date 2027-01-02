import * as e from './expression-nodes.js';
import { Dialect, type DialectInput, type GenerateOptions } from './dialects.js';
import { UnsupportedError } from './errors.js';
import { precedence, binaryNames } from './operators.js';
import { annotateTypes } from './types.js';
import { qualify } from './optimizer.js';
import { eliminateQualify } from './transforms/qualify-filter.js';
import { eliminateDistinctOn } from './transforms/distinct-on.js';
import { lowerFilteringJoins } from './transforms/filtering-joins.js';
import { lowerSelectAliases } from './transforms/select-aliases.js';
import { alignByName } from './transforms/by-name.js';
import { isMultiset, lowerMultisets } from './transforms/multiset.js';
import { duckBooleanCast, duckIntegerCast, duckLike } from './duckdb-sqlite.js';
import { division, groupAll, sqliteFunction, duckArithmetic } from './portable.js';
import { formatTime, typeName } from './transforms.js';

function orderPosition(order: e.Expression): number | undefined {
  let item = order.child('this');
  while (item instanceof e.Paren) item = item.child('this');
  if (item instanceof e.Literal && item.isNumber && /^\d+$/.test(item.name)) return Number(item.name);
}

export function generate(expression: e.Expression, options: GenerateOptions | DialectInput = {}): string {
  const generator = new Generator(options);
  const schema = generator.options.schema;
  if (
    (schema || !generator.dialect.supportsQualify) &&
    (expression instanceof e.Query || expression instanceof e.Create || expression instanceof e.Insert)
  ) {
    const selects = expression.findAll(e.Select);
    const orderedSet =
      generator.dialect.is('sqlite') &&
      expression
        .findAll(e.Query)
        .some(
          (query) =>
            (query instanceof e.Union || query instanceof e.Intersect || query instanceof e.Except) &&
            query.child('order')?.expressions[0]?.args.all &&
            query.selects.some((item) => item.isStar),
        );
    const expandStars =
      orderedSet ||
      selects.some(
        (select) =>
          select.expressions.some((item) => item.isStar) &&
          ((schema && !generator.dialect.supportsQualify && select.args.qualify) ||
            // Derived tables and CTEs can supply the column names for an ordinal without a schema.
            (generator.dialect.is('mysql', 'tsql', 'fabric') &&
              select
                .child('order')
                ?.expressions.some(
                  (term) => term.args.nullsFirst === !!term.args.desc && orderPosition(term) !== undefined,
                )) ||
            (generator.dialect.is('sqlite') && select.args.distinctOn) ||
            (schema &&
              generator.dialect.is('sqlite') &&
              (select.child('group')?.expressions[0] instanceof e.Var ||
                select.child('order')?.expressions[0]?.args.all ||
                select.expressions.some(
                  (p) => p.isStar && Object.keys((p instanceof e.Star ? p : p.child('this')!).args).length,
                )))),
      );
    const resolveAliases =
      !generator.dialect.supportsQualify &&
      selects.some((select) => {
        const filter = select.child('qualify');
        if (filter?.text('read') !== 'duckdb') return false;
        const aliases = new Set(select.expressions.map((p) => p.alias.toLowerCase()).filter(Boolean));
        return filter.findAll(e.Column).some((col) => !col.table && aliases.has(col.name.toLowerCase()));
      });
    if (expandStars || resolveAliases)
      expression = qualify(expression, { schema, validate: false, expandStars });
  }
  return generator.generate(schema ? annotateTypes(expression, { schema }) : expression);
}
function spaced(...parts: (string | undefined | false)[]): string {
  return parts.filter(Boolean).join(' ');
}
function comment(value: string): string {
  if (value.includes('\n')) return '/*' + value + '*/';
  if (value.startsWith('+')) return '/*' + value.trimEnd() + ' */';
  return '/* ' + value.trim().replaceAll('*/', '* /') + ' */';
}

export class Generator {
  readonly dialect: Dialect;
  readonly options: GenerateOptions;
  private readonly nl: string;
  private readonly indent: string;
  constructor(options: GenerateOptions | DialectInput = {}) {
    this.options = typeof options === 'string' || options instanceof Dialect ? { dialect: options } : options;
    this.dialect = Dialect.get(this.options.write ?? this.options.dialect);
    this.nl = this.options.pretty ? '\n' : ' ';
    const width = this.options.indent ?? 2;
    if (!Number.isInteger(width) || width < 0 || width > 128)
      throw new RangeError('indent must be an integer between 0 and 128');
    this.indent = ' '.repeat(width);
  }
  private unsupported(message: string): void {
    const level = this.options.unsupportedLevel ?? 'warn';
    if (level === 'raise' || level === 'immediate') throw new UnsupportedError(message);
    if (level === 'warn') (this.options.onWarning ?? console.warn)(message);
  }
  private pad(sql: string): string {
    // Indent SQL layout while keeping embedded newlines in values and comments intact.
    return (
      this.indent +
      sql.replace(/\/\*[\s\S]*?\*\/|'(?:''|\\.|[^'\\])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\n/g, (part) =>
        part === '\n' ? '\n' + this.indent : part,
      )
    );
  }
  private arguments(args: string[], force = false): string {
    const flat = args.join(', ');
    return this.options.pretty && (force || flat.length > 80 || flat.includes('\n'))
      ? this.block(args.join(',\n'))
      : '(' + flat + ')';
  }
  private block(sql: string): string {
    return this.options.pretty ? '(\n' + this.pad(sql) + '\n)' : '(' + sql + ')';
  }
  private clause(name: string, sql: string): string {
    return name + (this.options.pretty ? '\n' + this.pad(sql) : ' ' + sql);
  }
  private join(nodes: e.Expression[], sep = ', '): string {
    return nodes.map((node) => this.generate(node)).join(sep);
  }
  private string(value: string): string {
    let s = this.dialect.backslash
      ? value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r')
      : value;
    if (this.dialect.is('clickhouse')) s = s.replaceAll('\t', '\\t').replaceAll('\0', '\\0');
    const escaped = this.dialect.is('spark', 'spark2', 'hive', 'databricks', 'bigquery') ? "\\'" : "''";
    return "'" + s.replaceAll("'", escaped) + "'";
  }
  private quoted(value: string): string {
    const { quote, close } = this.dialect;
    return quote + value.replaceAll(close, close + close) + close;
  }
  generate(node: e.Expression): string {
    if (
      !node.parent &&
      this.dialect.is('sqlite') &&
      (node instanceof e.Query ||
        ((node instanceof e.Insert || node instanceof e.Create) && node.expression instanceof e.Query))
    ) {
      const report = (reason: string) => this.unsupported(reason);
      // Moving a window into SELECT or a join predicate into WHERE can reorder
      // anonymous arguments. Preserve the original positions across the statement.
      const filtering = node.findAll(e.Join).some((join) => join.isFiltering);
      if ((filtering || node.find(e.Qualify)) && node.find(e.Placeholder)) {
        node = node.transform((part) => {
          if (part instanceof e.Placeholder) {
            if (part.name === '?' && part.args.slot) part.set('this', '?' + part.args.slot);
            if (filtering && /^\$\d+$/.test(part.name)) part.set('this', '?' + part.name.slice(1));
          }
          return part;
        });
      }
      const queries = node.findAll(e.Query);
      if (queries.some((query) => query instanceof e.Select && query.args.read === 'duckdb'))
        node = lowerSelectAliases(node, this.options.schema, report);
      if (queries.some((query) => query instanceof e.Union && query.args.byName))
        node = alignByName(node, this.options.schema, report);
      if (queries.some(isMultiset)) node = lowerMultisets(node, this.options.schema, report);
      if (filtering) node = lowerFilteringJoins(node, this.options.schema);
    }
    let sql = this.render(node);
    if (node.args.apply && !(node instanceof e.Star))
      sql += ' APPLY(' + this.generate(node.child('apply')!) + ')';
    if (node.args.nulls) sql += ' ' + node.text('nulls') + ' NULLS';
    if (node.args.direction && !(node instanceof e.Fetch)) sql += ' ' + node.text('direction');
    if (node.args.with) sql = this.generate(node.child('with')!) + this.nl + sql;
    if (node.list('returning').length) sql += this.nl + 'RETURNING ' + this.join(node.list('returning'));
    if (this.options.comments !== false && node.comments.length) {
      const hints = node.comments.filter((c) => c.startsWith('+'));
      if (node instanceof e.Select && hints.length)
        sql = sql.replace(/^SELECT/, () => 'SELECT ' + hints.map(comment).join(' '));
      const comments = node.comments
        .filter((c) => !(node instanceof e.Select && c.startsWith('+')))
        .map(comment)
        .join(' ');
      if (comments)
        sql =
          node instanceof e.Order ||
          node instanceof e.Join ||
          node instanceof e.Group ||
          node instanceof e.Having ||
          node instanceof e.With ||
          node instanceof e.Select ||
          node instanceof e.Insert ||
          node instanceof e.Update ||
          node instanceof e.Delete ||
          node instanceof e.Create ||
          node instanceof e.Command
            ? comments + this.nl + sql
            : sql + ' ' + comments;
    }
    return sql;
  }
  private render(n: e.Expression): string {
    const d = this.dialect;
    const a = n.args;
    const get = (k: string) => (n.child(k) ? this.generate(n.child(k)!) : '');
    const list = (k = 'expressions', sep?: string) => this.join(n.list(k), sep);
    const body = () => get('this');
    if (n instanceof e.Identifier) {
      const name = this.options.normalize && !n.quoted ? n.name.toLowerCase() : n.name;
      return n.quoted || this.options.identify ? this.quoted(name) : name;
    }
    if (n instanceof e.Literal && a.numericSuffix && !d.is('generic') && a.read !== d.name)
      this.unsupported('Preserving a dialect-specific numeric literal for ' + d.name);
    if (n instanceof e.Literal && a.prefix === 'R') return this.string(n.name);
    if (n instanceof e.Literal) return n.isString ? n.text('prefix') + this.string(n.name) : n.name;
    if (n instanceof e.Var) {
      if (a.opaque && a.read !== d.name && !d.is('generic'))
        this.unsupported('Preserving vendor-specific SQL clause for ' + d.name);
      return n.name;
    }
    if (n instanceof e.Placeholder) {
      if (!a.spark) return n.name;
      const key = n.name.slice(1);
      const spark = d.is('spark', 'spark2', 'hive', 'databricks');
      if (!spark && !/[:.]/.test(key)) return n.name;
      if (!spark && !d.is('generic')) this.unsupported('Preserving a qualified Hive variable for ' + d.name);
      return '${' + key + '}';
    }
    if (n instanceof e.Parameter)
      return a.type ? '{' + body() + ': ' + get('type') + '}' : n.text('prefix') + body();
    if (n instanceof e.Null) return 'NULL';
    if (n instanceof e.BooleanLiteral) return a.this ? 'TRUE' : 'FALSE';
    if (n instanceof e.Star) {
      if (d.is('sqlite') && (a.apply || a.except || a.replace || a.rename))
        this.unsupported('SQLite needs a schema to expand wildcard modifiers');
      if (n.args.apply) return '* APPLY(' + get('apply') + ')';
      const except = d.is('duckdb', 'snowflake') ? 'EXCLUDE' : 'EXCEPT';
      return (
        '*' +
        ['except', 'replace', 'rename']
          .map((k) =>
            a[k] ? this.nl + (k === 'except' ? except : k.toUpperCase()) + ' (' + list(k) + ')' : '',
          )
          .join('')
      );
    }
    if (n instanceof e.Column) return this.join(n.parts, '.');
    const relation = n.parent instanceof e.From || n.parent instanceof e.Join;
    if (n instanceof e.Table || n instanceof e.Subquery || (n instanceof e.Values && (relation || a.alias))) {
      let alias = n.child('alias');
      let path: string;
      if (n instanceof e.Table) {
        path =
          d.is('bigquery') && n.parts.every((p) => p instanceof e.Identifier && p.quoted)
            ? this.quoted(n.parts.map((p) => p.name).join('.'))
            : this.join(n.parts, '.');
      } else {
        const rows =
          n instanceof e.Values ? this.clause('VALUES', this.join(n.expressions, ',' + this.nl)) : body();
        const values =
          n instanceof e.Values ? n : relation && n.this instanceof e.Values ? n.this : undefined;
        if (values && !values.args.order && !values.args.limit && !values.args.offset && !values.args.fetch) {
          path = this.valuesSource(values, rows, alias?.list('columns'));
          if (d.is('sqlite')) alias = alias?.child('this');
        } else path = this.block(rows);
      }
      let version = '';
      if (a.version) {
        const prefix = d.is('spark', 'spark2', 'databricks') && a.versionKind !== 'SYSTEM_TIME' ? '' : 'FOR ';
        version = prefix + n.text('versionKind') + ' AS OF ' + get('version');
      }
      let sql = spaced(
        !!a.lateral && 'LATERAL',
        path,
        version,
        !!a.final && 'FINAL',
        !!a.ordinality && 'WITH ORDINALITY',
        !!alias && (d.is('oracle') ? '' : 'AS ') + this.generate(alias),
        get('sample'),
        list('pivots', ' '),
        !!a.match && 'MATCH_RECOGNIZE (' + get('match') + ')',
      );
      if (n instanceof e.Query) sql = this.modifiers(n, sql);
      return sql;
    }
    if (n instanceof e.TableAlias) return body() + (a.columns ? '(' + list('columns') + ')' : '');
    if (n instanceof e.Alias) return body() + (a.alias ? ' AS ' + get('alias') : '');
    if (n instanceof e.Query) return this.query(n);
    if (n instanceof e.From) return a.from ? this.sources(n) : body();
    if (n instanceof e.Join) {
      let kind = n.text('kind');
      if (d.is('sqlite') && n.isFiltering) {
        this.unsupported(
          'SQLite needs a left SEMI or ANTI JOIN with a stable, qualified ON condition or resolvable USING keys. Supply a schema or isolate complex joins in a subquery.',
        );
        // Even in warning mode, prevent SQLite from reading SEMI or ANTI
        // as the preceding table's alias and silently running an inner join.
        if (kind === 'SEMI' || kind === 'ANTI') kind = 'LEFT ' + kind;
      }
      const join = a.this ? spaced(kind, a.straight ? 'STRAIGHT_JOIN' : 'JOIN', body()) : '';
      if (a.expressions) return n.text('kind') + ' JOIN ' + list();
      let sql = join;
      if (a.nested) {
        const nested = list('nested', this.nl);
        sql += this.nl + (this.options.pretty ? this.pad(nested) : nested);
      }
      if (a.on) sql += this.options.pretty ? '\n' + this.pad('ON ' + get('on')) : ' ON ' + get('on');
      if (a.using) sql += (this.options.pretty ? '\n' + this.indent : ' ') + 'USING (' + list('using') + ')';
      return sql;
    }
    if (n instanceof e.Lateral)
      return (
        spaced('LATERAL VIEW', !!a.outer && 'OUTER') +
        this.nl +
        spaced(body(), get('alias'), !!a.columns && 'AS ' + list('columns'))
      );
    if (n instanceof e.Pivot) {
      if (d.is('sqlite')) this.unsupported('SQLite does not support ' + n.text('name'));
      return spaced(
        n.text('name') + '(' + list() + ' FOR ' + get('field') + ' IN (' + list('values') + '))',
        !!a.alias && 'AS ' + get('alias'),
      );
    }
    if (n instanceof e.Sample && a.amount) {
      const sample = d.is('clickhouse') ? 'SAMPLE ' + get('amount') : 'TABLESAMPLE (' + get('amount') + ')';
      return spaced(sample, !!a.offset && 'OFFSET ' + get('offset'));
    }
    if (n instanceof e.Sample) return spaced('TABLESAMPLE', get('method'), '(' + get('options') + ')');
    if (n instanceof e.With) return spaced('WITH', !!a.recursive && 'RECURSIVE', list());
    if (n instanceof e.CTE) return spaced(get('alias'), 'AS', n.text('mode'), this.block(body()));
    if (n instanceof e.Where || n instanceof e.Having || n instanceof e.Qualify)
      return this.clause(n.key.toUpperCase(), body());
    if (n instanceof e.Group || n instanceof e.Order) {
      if (
        n instanceof e.Order &&
        n.parent instanceof e.Query &&
        n.expressions.length === 1 &&
        n.expressions[0]?.args.all &&
        d.is('sqlite', 'postgres', 'mysql')
      ) {
        const order = n.expressions[0];
        if (!n.parent.selects.length || n.parent.selects.some((item) => item.isStar))
          this.unsupported('Expand the wildcard with a schema before translating ORDER BY ALL');
        else
          return (
            'ORDER BY ' +
            n.parent.selects
              .map((item, i) => {
                // MySQL emulates NULL ordering with CASE, where ordinals are constants.
                let value: e.Expression = e.Literal.number(i + 1);
                if (d.is('mysql') && order.args.nullsFirst === !!order.args.desc) {
                  if (item instanceof e.Alias) value = new e.Column({ this: item.child('alias')!.copy() });
                  else if (item instanceof e.Column) value = item.copy();
                  else this.unsupported('Use an output alias for MySQL NULL ordering in ORDER BY ALL');
                }
                return this.generate(order.copy().set('this', value));
              })
              .join(', ')
          );
      }
      const key =
        (n.argKey === 'sort' ? 'SORT' : n.key.toUpperCase()) + ' BY' + (a.distinct ? ' DISTINCT' : '');
      if (n instanceof e.Group && n.expressions.length === 1 && n.expressions[0] instanceof e.Var)
        return key + ' ' + list();
      if (n.parent instanceof e.WindowSpec || n.parent instanceof e.WithinGroup || n.parent instanceof e.Func)
        return key + ' ' + list();
      const extra = a.extra
        ? (this.dialect.is('spark', 'spark2', 'hive', 'databricks') ? ' ' : ', ') + get('extra')
        : '';
      return (
        this.clause(key, list('expressions', ',' + this.nl)) +
        extra +
        (a.modifier ? ' WITH ' + n.text('modifier') : '')
      );
    }
    if (n instanceof e.Ordered && a.fill) {
      const plain = n.copy().set('fill', undefined);
      let value = this.generate(plain) + ' WITH FILL';
      const fill = n.child('fill')!;
      for (const key of ['FROM', 'TO', 'STEP', 'STALENESS'])
        if (fill.child(key)) value += ' ' + key + ' ' + this.generate(fill.child(key)!);
      return value;
    }
    if (n instanceof e.Ordered) {
      const desc = !!a.desc;
      const sql = body();
      const ordered = sql + (desc ? ' DESC' : a.asc ? ' ASC' : '');
      const first = d.nulls === 'small' ? !desc : d.nulls === 'large' && desc;
      if (a.nullsFirst === undefined || first === a.nullsFirst) return ordered;
      if (d.is('mysql', 'tsql', 'fabric')) {
        let item = sql;
        const query = n.parent?.parent;
        const position =
          query instanceof e.Query && n.parent?.argKey === 'order' ? orderPosition(n) : undefined;
        if (position !== undefined && query instanceof e.Query) {
          // Inside CASE an ordinal is just a constant. Test the projected value, then sort by position.
          if (!(query instanceof e.Select)) {
            this.unsupported(
              'Project compound results in a SELECT before emulating positional NULL ordering',
            );
            return ordered;
          }
          if (query.selects.slice(0, position).some((p) => p.isStar)) {
            this.unsupported('Expand the wildcard with a schema to resolve ORDER BY position ' + position);
            return ordered;
          }
          const projection = query.selects[position - 1];
          if (!projection) {
            this.unsupported('Unknown ORDER BY position ' + position);
            return ordered;
          }
          const value = projection instanceof e.Alias ? projection.child('this')! : projection;
          if (value.find(e.Placeholder)) {
            this.unsupported(
              'Project bound values in a subquery to preserve positional parameters in ORDER BY',
            );
            return ordered;
          }
          if (value.findAll(e.Func).some((fn) => /^(RAND|RANDOM|UUID|NEWID)$/i.test(fn.sqlName))) {
            this.unsupported('Project volatile expressions in a subquery before emulating NULL ordering');
            return ordered;
          }
          item = this.operand(value, 7);
        } else if (n.this instanceof e.Column && !n.this.table && n.parent?.parent instanceof e.Select) {
          const match = n.parent.parent.expressions.find(
            (v) => v.alias && v.alias.toLowerCase() === n.name.toLowerCase(),
          );
          if (match?.this instanceof e.Expression) item = this.generate(match.this);
        }
        return (
          'CASE WHEN ' +
          item +
          ' IS NULL THEN 1 ELSE 0 END' +
          (desc ? ' DESC' : '') +
          ', ' +
          (position === undefined ? item : sql) +
          (desc ? ' DESC' : a.asc ? ' ASC' : '')
        );
      }
      return ordered + (a.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST');
    }
    if (n instanceof e.Limit || n instanceof e.Offset)
      return spaced(
        n.key.toUpperCase(),
        get('expression'),
        !!a.ties && 'WITH TIES',
        !!a.by && 'BY ' + list('by'),
      );
    if (n instanceof e.Fetch)
      return spaced(
        'FETCH',
        n.text('direction'),
        get('expression'),
        !!a.percent && 'PERCENT',
        'ROWS',
        a.ties ? 'WITH TIES' : 'ONLY',
      );
    if (n instanceof e.Block) return list('expressions', '; ');
    if (n instanceof e.Tuple && a.trailing) return '(' + list() + ',)';
    if (n instanceof e.Tuple) return this.arguments(n.expressions.map((v) => this.generate(v)));
    if (n instanceof e.Paren)
      return n.this instanceof e.And || n.this instanceof e.Or ? this.block(body()) : '(' + body() + ')';
    if (n instanceof e.Dot) return body() + '.' + get('expression');
    if (n instanceof e.Lambda) return body() + ' -> ' + get('expression');
    if (n instanceof e.Slice) return body() + ':' + get('expression');
    if (n instanceof e.Bracket) return this.bracket(n);
    if (n instanceof e.ArrayExpr && a.dictionary) return (a.map ? 'MAP ' : '') + '{' + list() + '}';
    if (n instanceof e.ArrayExpr) {
      const items = spaced(list(), get('order'), get('limit'));
      if (a.map) return 'MAP[' + items + ']';
      if (d.is('bigquery', 'duckdb', 'snowflake', 'clickhouse')) return '[' + items + ']';
      if (d.is('postgres', 'trino', 'presto', 'athena')) return 'ARRAY[' + items + ']';
      if (d.is('mysql', 'sqlite', 'tsql'))
        this.unsupported('Array literals require a translation for ' + d.name);
      return 'ARRAY' + this.arguments(n.expressions.map((v) => this.generate(v)));
    }
    if (n instanceof e.Binary) return this.binary(n);
    if (n instanceof e.Between)
      return (
        this.operand(n.child('this')!, 7) +
        ' BETWEEN ' +
        this.operand(n.child('low')!, 8) +
        ' AND ' +
        this.operand(n.child('high')!, 8)
      );
    if (n instanceof e.In)
      return (
        this.operand(n.child('this')!, 7) +
        ' IN ' +
        (a.query
          ? this.block(get('query'))
          : a.unnest
            ? get('unnest')
            : a.table
              ? get('table')
              : '(' + list() + ')')
      );
    if (n instanceof e.Not)
      return d.is('clickhouse') && n.this instanceof e.Binary
        ? 'NOT (' + body() + ')'
        : 'NOT ' + this.operand(n.child('this')!, 5);
    if (n instanceof e.Neg) {
      const value = this.operand(n.child('this')!, 12);
      return (value.startsWith('-') ? '- ' : '-') + value;
    }
    if (n instanceof e.Exists) return 'EXISTS' + this.block(body());
    if (n instanceof e.Unary) return n.text('op') + this.operand(n.child('this')!, 12);
    if (n instanceof e.Case) {
      const lines = [
        spaced('CASE', body()),
        ...n
          .list('ifs')
          .map((b) => 'WHEN ' + this.generate(b.child('this')!) + ' THEN ' + this.generate(b.child('true')!)),
      ];
      if (a.default) lines.push('ELSE ' + get('default'));
      lines.push('END');
      if (this.options.pretty && lines.join(' ').length > 80) {
        const bodyLines = n
          .list('ifs')
          .flatMap((b) => [
            'WHEN ' + this.generate(b.child('this')!),
            'THEN ' + this.generate(b.child('true')!),
          ]);
        if (a.default) bodyLines.push('ELSE ' + get('default'));
        return lines[0] + '\n' + this.pad(bodyLines.join('\n')) + '\nEND';
      }
      return lines.join(' ');
    }
    if (n instanceof e.Window) return body() + (a.definition ? ' AS ' : ' OVER ') + get('spec');
    if (n instanceof e.WindowSpec)
      return (
        '(' +
        spaced(
          get('alias'),
          !!a.partitionBy && spaced('PARTITION BY', !!a.excluding && 'EXCLUDING', list('partitionBy')),
          get('order'),
          n.text('kind'),
          !!a.end && 'BETWEEN',
          get('start'),
          !!a.end && 'AND ' + get('end'),
          !!a.exclude && 'EXCLUDE ' + get('exclude'),
        ) +
        ')'
      );
    if (n instanceof e.WithinGroup) return body() + ' WITHIN GROUP (' + get('expression') + ')';
    if (n instanceof e.Filter) {
      if (
        d.is('bigquery', 'mysql', 'tsql', 'fabric', 'snowflake') &&
        n.this instanceof e.AggFunc &&
        n.this.expressions.length === 1
      ) {
        const arg = n.this.expressions[0]!;
        const condition = get('expression');
        if (n.this instanceof e.Count && arg.isStar && d.is('bigquery', 'snowflake'))
          return (d.is('bigquery') ? 'COUNTIF(' : 'COUNT_IF(') + condition + ')';
        const value = arg.isStar ? '1' : this.generate(arg);
        const wrapped = d.is('bigquery', 'mysql')
          ? 'IF(' + condition + ', ' + value + ', NULL)'
          : 'CASE WHEN ' + condition + ' THEN ' + value + ' END';
        const name = n.this instanceof e.Count && d.is('tsql', 'fabric') ? 'COUNT_BIG' : n.this.sqlName;
        return name + '(' + (n.this.args.distinct ? 'DISTINCT ' : '') + wrapped + ')';
      }
      return body() + ' FILTER(WHERE ' + get('expression') + ')';
    }
    if (n instanceof e.Cast) {
      if (a.typeAsString && d.is('clickhouse')) return 'CAST(' + body() + ', ' + this.string(get('to')) + ')';
      let name = 'CAST';
      if (d.is('sqlite') && n.args.read && n.args.read !== 'sqlite' && !(n instanceof e.TryCast)) {
        const type = n.text('to');
        if (n.args.read === 'duckdb') {
          if (type === 'BOOLEAN') return duckBooleanCast(n, body(), (message) => this.unsupported(message));
          const integer = duckIntegerCast(n, (message) => this.unsupported(message));
          if (integer) return integer;
        }
        if (type === 'DATE') return 'DATE(' + body() + ')';
        if (type === 'TIMESTAMP') {
          if (
            n.this instanceof e.Literal &&
            /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(n.this.name)
          )
            return body();
          this.unsupported('Use an ISO timestamp literal for lossless timestamp conversion in SQLite');
          return 'DATETIME(' + body() + ')';
        }
        if (type === 'TIMESTAMPTZ')
          this.unsupported('Time zone aware casts require an explicit SQLite storage convention');
      }
      if (
        n instanceof e.TryCast ||
        (n.args.permissive &&
          d.is('duckdb', 'tsql', 'fabric', 'trino', 'presto', 'athena', 'bigquery', 'databricks'))
      ) {
        if (d.is('bigquery')) name = 'SAFE_CAST';
        else if (d.is('postgres', 'mysql', 'sqlite', 'oracle'))
          this.unsupported('TRY_CAST may raise a conversion error in ' + d.name);
        else name = 'TRY_CAST';
      }
      return name + '(' + body() + ' AS ' + get('to') + (a.format ? ' FORMAT ' + get('format') : '') + ')';
    }
    if (n instanceof e.DataType) return this.dataType(n);
    if (n instanceof e.Interval) {
      const unit = n.text('unit');
      if (d.is('postgres', 'redshift') && n.this instanceof e.Literal && unit)
        return 'INTERVAL ' + this.string(n.name + ' ' + unit);
      return spaced('INTERVAL', body(), unit, get('unitExpr'));
    }
    if (n instanceof e.Func) return this.call(n);
    if (n instanceof e.ColumnDef) return spaced(body(), get('kind'), get('constraints'));
    if (n instanceof e.Command) return spaced(n.text('name'), body());
    return this.write(n);
  }
  private sources(n: e.Expression): string {
    let sql = n.child('from') ? this.generate(n.child('from')!) : '';
    for (const join of n.list('joins')) {
      if (join.args.comma) sql += ', ' + this.generate(join.child('this')!);
      else sql += this.nl + this.generate(join);
    }
    return sql;
  }
  private valuesSource(values: e.Values, rows: string, columns: e.Expression[] = []): string {
    if (this.dialect.is('sqlite') && (columns.length || values.columnName(0) !== 'column1')) {
      const width = values.expressions[0]?.expressions.length ?? 0;
      if (columns.length > width) this.unsupported('More column aliases than VALUES fields');
      // SQLite names the fields column1, column2, ... and accepts aliases on a SELECT list.
      const fields = Array.from({ length: width }, (_, i) => {
        const name = columns[i] ? this.generate(columns[i]!) : values.columnName(i);
        return 'column' + (i + 1) + ' AS ' + name;
      });
      const select = this.clause('SELECT', fields.join(',' + this.nl)) + this.nl + 'FROM ' + this.block(rows);
      return this.block(select);
    }
    return this.dialect.is('spark', 'spark2', 'databricks') ? rows : this.block(rows);
  }
  private query(n: e.Query): string {
    const a = n.args;
    let sql: string;
    if (n instanceof e.Select) {
      if (a.distinctOn && this.dialect.is('sqlite')) {
        const ranked = eliminateDistinctOn(n, (reason) => this.unsupported(reason));
        if (ranked) return this.query(ranked);
      }
      if (a.qualify && !this.dialect.supportsQualify) {
        return this.query(eliminateQualify(n, (reason) => this.unsupported(reason)));
      }
      const limit = n.child('limit');
      const top =
        limit && this.dialect.is('tsql', 'fabric') && !a.offset
          ? spaced(
              'TOP',
              this.generate(limit.expression!),
              !!limit.args.percent && 'PERCENT',
              !!limit.args.ties && 'WITH TIES',
            )
          : '';
      if (limit && !top && (limit.args.percent || limit.args.ties))
        this.unsupported('TOP PERCENT or WITH TIES requires a compatible output dialect');
      const head = spaced(
        'SELECT',
        !!a.distinct && 'DISTINCT',
        !!a.distinctOn && 'ON (' + this.join(n.list('distinctOn')) + ')',
        top,
      );
      const nameOutputs =
        this.dialect.is('tsql', 'fabric') && (n.parent instanceof e.CTE || n.parent instanceof e.Subquery);
      const items = n.expressions.map((item, i) => {
        const value = this.generate(item);
        if (!nameOutputs || item.alias || item.isStar) return value;
        const name =
          item instanceof e.Column && item.this instanceof e.Identifier
            ? item.this
            : e.toIdentifier('_col_' + i);
        return value + ' AS ' + this.generate(name);
      });
      sql = this.clause(head, items.join(',' + this.nl));
      if (a.into) sql += this.nl + 'INTO ' + this.generate(n.child('into')!);
      if (a.from) sql += this.nl + 'FROM ' + this.sources(n);
      if (n.child('prewhere')) sql += this.nl + 'PREWHERE ' + this.generate(n.child('prewhere')!);
      const windowFirst = this.dialect.is('duckdb') && a.windows && a.qualify;
      for (const key of ['where', 'group', 'having', 'qualify', 'sort']) {
        if (windowFirst && key === 'qualify') sql += this.nl + 'WINDOW ' + this.join(n.list('windows'));
        const clause = n.child(key);
        if (!clause) continue;
        if (
          key === 'group' &&
          clause.text('read') === 'duckdb' &&
          clause.expressions.length === 1 &&
          clause.expressions[0] instanceof e.Var &&
          clause.expressions[0].name === 'ALL' &&
          this.dialect.is('sqlite', 'postgres', 'mysql', 'trino', 'bigquery')
        ) {
          const group = groupAll(n, (message) => this.unsupported(message));
          if (group !== undefined) {
            if (group) sql += this.nl + group;
            continue;
          }
        }
        sql += this.nl + this.generate(clause);
      }
      if (n.child('connect')) sql += this.nl + 'CONNECT BY ' + this.generate(n.child('connect')!);
      if (a.windows && !windowFirst) sql += this.nl + 'WINDOW ' + this.join(n.list('windows'));
    } else if (n instanceof e.Values) {
      sql = this.clause('VALUES', this.join(n.expressions, ',' + this.nl));
      if (
        (n.parent instanceof e.CTE ||
          n.parent instanceof e.Union ||
          n.parent instanceof e.Except ||
          n.parent instanceof e.Intersect) &&
        this.dialect.is(
          'generic',
          'spark',
          'spark2',
          'databricks',
          'sqlite',
          'duckdb',
          'postgres',
          'trino',
          'presto',
          'tsql',
          'fabric',
        )
      ) {
        sql = 'SELECT * FROM ' + this.valuesSource(n, sql) + ' AS _values';
      } else if (this.dialect.is('sqlite') && (a.order || a.limit || a.offset || a.fetch))
        sql = 'SELECT * FROM ' + this.block(sql);
    } else {
      const op = spaced(n.key.toUpperCase(), a.distinct === false && 'ALL', !!a.byName && 'BY NAME');
      const equalPrecedence = this.dialect.is('sqlite', 'oracle');
      const sqlite = this.dialect.is('sqlite');
      const operand = (node: e.Expression, right: boolean) => {
        const compound = node instanceof e.Union || node instanceof e.Intersect || node instanceof e.Except;
        // A bare ORDER BY or LIMIT applies to the whole compound query.
        const group =
          (node.args.with && !(right && this.dialect.is('clickhouse'))) ||
          node.args.order ||
          node.args.limit ||
          node.args.offset ||
          node.args.fetch ||
          (compound &&
            (right || (!equalPrecedence && n instanceof e.Intersect && !(node instanceof e.Intersect))));
        const rendered = this.generate(node);
        if (!group) return rendered;
        return (sqlite ? 'SELECT * FROM ' : '') + this.block(rendered);
      };
      sql = operand(n.child('this')!, false) + this.nl + op + this.nl + operand(n.expression!, true);
    }
    return this.modifiers(n, sql);
  }
  private modifiers(n: e.Query, sql: string): string {
    const order = n.child('order'),
      limit = n.child('limit'),
      offset = n.child('offset'),
      fetch = n.child('fetch');
    const tsql = this.dialect.is('tsql', 'fabric');
    const sqlite = this.dialect.is('sqlite');
    if (
      sqlite &&
      n instanceof e.Subquery &&
      (!n.parent ||
        n.parent instanceof e.Union ||
        n.parent instanceof e.Intersect ||
        n.parent instanceof e.Except)
    )
      sql = 'SELECT * FROM ' + sql;
    if (order) sql += this.nl + this.generate(order);
    if (n.args.interpolate) sql += ' INTERPOLATE (' + this.join(n.list('interpolate')) + ')';
    if (n.child('limitBy')) sql += this.nl + this.generate(n.child('limitBy')!);
    if (sqlite) {
      if (fetch && (fetch.args.percent || fetch.args.ties))
        this.unsupported('SQLite cannot preserve FETCH PERCENT or WITH TIES using LIMIT');
      const amount = fetch?.expression ?? limit?.expression;
      const all =
        (amount instanceof e.Var ||
          (amount instanceof e.Column && !amount.table && !amount.child('this')?.args.quoted)) &&
        amount.name.toUpperCase() === 'ALL';
      // The comma form retains the order of anonymous parameter bindings.
      if (
        offset &&
        amount &&
        (limit?.args.offsetFirst || (fetch?.find(e.Placeholder) && offset.find(e.Placeholder)))
      ) {
        sql += this.nl + 'LIMIT ' + this.generate(offset.expression!) + ', ' + this.generate(amount);
      } else {
        if (fetch) sql += this.nl + 'LIMIT ' + (fetch.expression ? this.generate(fetch.expression) : '1');
        else if (limit && !all) sql += this.nl + this.generate(limit);
        else if (offset) sql += this.nl + 'LIMIT -1';
        if (offset) sql += this.nl + this.generate(offset);
      }
    } else if (tsql && (offset || (limit && !(n instanceof e.Select)))) {
      if (!order) sql += this.nl + 'ORDER BY (SELECT NULL)';
      sql += this.nl + (offset ? this.generate(offset) : 'OFFSET 0') + ' ROWS';
      if (limit) sql += this.nl + 'FETCH NEXT ' + this.generate(limit.expression!) + ' ROWS ONLY';
    } else if (this.dialect.is('oracle')) {
      if (offset) sql += this.nl + this.generate(offset) + ' ROWS';
      if (limit) sql += this.nl + 'FETCH FIRST ' + this.generate(limit.expression!) + ' ROWS ONLY';
    } else {
      const items = this.dialect.is('presto', 'trino', 'athena')
        ? [offset, limit]
        : [tsql ? undefined : limit, offset];
      for (const item of items) if (item) sql += this.nl + this.generate(item);
    }
    if (fetch && !sqlite) sql += this.nl + this.generate(fetch);
    if (n.args.settings) sql += this.nl + 'SETTINGS ' + this.join(n.list('settings'));
    if (n.child('format')) sql += this.nl + 'FORMAT ' + this.generate(n.child('format')!);
    if (n.child('lock')) sql += this.nl + 'FOR ' + this.generate(n.child('lock')!);
    return sql;
  }
  private operand(n: e.Expression, min: number, sql = this.generate(n)): string {
    const power =
      n instanceof e.Binary
        ? precedence(n.text('op') || binaryNames[n.key]!, this.dialect)
        : n instanceof e.Not
          ? 5
          : n instanceof e.Between || n instanceof e.In
            ? 7
            : undefined;
    return power && power < min ? '(' + sql + ')' : sql;
  }
  private binary(n: e.Binary): string {
    const op = n.text('op') || binaryNames[n.key]!;
    const power = precedence(op, this.dialect) ?? 0;
    const left = this.operand(n.left, power);
    const right = this.operand(n.right, power + (['AND', 'OR'].includes(op) ? 0 : 1));
    const d = this.dialect;
    if (op === '/' || op === '//') {
      const translated = division(n, d, left, right, (message) => this.unsupported(message));
      if (translated) return translated;
    }
    if (d.is('sqlite') && n.args.read === 'duckdb' && ['%', '+', '-'].includes(op)) {
      const translated = duckArithmetic(n.left, n.right, op, left, right, (message) =>
        this.unsupported(message),
      );
      if (translated) return translated;
    }
    if (d.is('sqlite') && n.args.read === 'duckdb' && op === 'LIKE') {
      const glob = duckLike(
        n,
        right,
        (pattern) => this.string(pattern),
        (message) => this.unsupported(message),
      );
      if (glob) return spaced(left, !!n.args.negate && 'NOT', 'GLOB', glob);
    }
    let sql: string;
    if (n.args.isNot) sql = left + ' IS NOT ' + right;
    else if (
      op === 'ILIKE' &&
      d.is('mysql', 'bigquery', 'trino', 'presto', 'athena', 'hive', 'sqlite', 'tsql', 'oracle')
    )
      sql = 'LOWER(' + left + ') ' + (n.args.negate ? 'NOT ' : '') + 'LIKE LOWER(' + right + ')';
    else if (op === '||' && d.is('mysql', 'tsql', 'fabric')) sql = 'CONCAT(' + left + ', ' + right + ')';
    else if (op === ':' && (n.parent instanceof e.Func || n.parent instanceof e.ArrayExpr))
      sql = left + ': ' + right;
    else if (op === ':' || op === '->' || op === '->>') sql = left + op + right;
    else if (op === '<=>' && !d.is('mysql', 'spark', 'databricks', 'hive'))
      sql = left + ' IS NOT DISTINCT FROM ' + right;
    else if (op === 'IS NOT DISTINCT FROM' && d.is('mysql', 'spark', 'databricks', 'hive'))
      sql = left + ' <=> ' + right;
    else if (op === 'AGAINST') sql = left + ' AGAINST(' + right + ')';
    else {
      const comments =
        this.options.comments === false
          ? ''
          : n
              .list('operatorComments')
              .map((c) => comment(c.name))
              .join(' ');
      sql = spaced(left, !!n.args.negate && 'NOT', op, comments, right);
    }
    if (n.child('escape')) sql += ' ESCAPE ' + this.generate(n.child('escape')!);
    return sql;
  }
  private bracket(n: e.Bracket): string {
    const d = this.dialect;
    const base = this.generate(n.child('this')!);
    const indexes = n.expressions.map((index) => {
      let idx = index;
      let offset = Number(n.args.offset);
      const explicit =
        index instanceof e.Func &&
        ['OFFSET', 'ORDINAL', 'SAFE_OFFSET', 'SAFE_ORDINAL'].includes(index.sqlName);
      if (explicit && d.is('bigquery', 'generic') && !n.args.bigquery) return this.generate(index);
      if (explicit) {
        if (d.is('bigquery')) return this.generate(index);
        offset = index.sqlName.includes('ORDINAL') ? 1 : 0;
        idx = index.expressions[0]!;
        if (index.sqlName.includes('SAFE'))
          this.unsupported('Safe array access requires bounds checking for ' + d.name);
      }
      const shift = d.offset - offset;
      const type = n.child('this')?.type ?? '';
      const typedArray = /^ARRAY(?:[<(]|$)|\[\]$/i.test(type);
      if (shift && (explicit || typedArray || n.this instanceof e.ArrayExpr) && !(idx instanceof e.Slice)) {
        if (idx instanceof e.Literal && idx.isNumber && /^\d+$/.test(idx.name))
          return String(BigInt(idx.name) + BigInt(shift));
        if (!(idx instanceof e.Literal)) return this.operand(idx, 9) + (shift > 0 ? ' + 1' : ' - 1');
      }
      return this.generate(idx);
    });
    return base + '[' + indexes.join(', ') + ']';
  }
  private dataType(n: e.DataType): string {
    const d = this.dialect;
    const values = this.join(n.expressions);
    if (n.args.quoted) return this.quoted(n.name);
    if (
      n.args.clickhouse &&
      !d.is('clickhouse', 'generic') &&
      (n.name === 'NULLABLE' || n.name === 'LOWCARDINALITY') &&
      n.expressions.length === 1 &&
      n.findAncestor(e.Cast)
    )
      return values;
    if (
      d.is('clickhouse') &&
      n.parent instanceof e.Cast &&
      !n.args.clickhouse &&
      !['ARRAY', 'MAP', 'TUPLE', 'NULLABLE'].includes(n.name)
    ) {
      const type = n.copy().set('clickhouse', true);
      return 'Nullable(' + this.dataType(type) + ')';
    }
    const name = typeName(n.name, d, n.parent instanceof e.Cast);
    if (n.name === 'ARRAY' && values && d.is('duckdb', 'postgres')) return values + '[]';
    if (d.is('trino', 'presto', 'athena') && ['TIMESTAMPTZ', 'TIMETZ'].includes(n.name)) {
      return n.name.slice(0, -2) + (values ? '(' + values + ')' : '') + ' WITH TIME ZONE';
    }
    if (n.args.emptyArgs) return name + '()';
    if (!values || (d.is('bigquery') && n.name === 'DECIMAL' && n.parent instanceof e.Cast)) return name;
    if (
      ['ARRAY', 'MAP', 'ROW', 'STRUCT'].includes(n.name) &&
      !d.is('presto', 'trino', 'athena', 'duckdb', 'clickhouse')
    )
      return name + '<' + values + '>';
    return name + '(' + values + ')';
  }
  private call(n: e.Func): string {
    const d = this.dialect;
    let name = n.sqlName;
    const args = n.expressions.map((arg) => this.generate(arg));
    const [x, y, z] = args;
    const spark = d.is('spark', 'spark2', 'hive', 'databricks');
    const presto = d.is('presto', 'trino', 'athena', 'dune');
    if (d.is('sqlite') && !n.args.prefix && !n.args.quotedName) {
      const translated = sqliteFunction(n, args, (message) => this.unsupported(message));
      if (translated) return translated;
    }
    if (n.args.side)
      return (
        'TRIM(' +
        spaced(
          n.text('side'),
          n.child('trim') && this.generate(n.child('trim')!),
          n.child('from') && 'FROM ' + this.generate(n.child('from')!),
        ) +
        ')'
      );
    if (n.args.prefix || n.args.quotedName) {
      const fn = n.child('quotedName') ? this.generate(n.child('quotedName')!) : name;
      name = (n.args.prefix ? this.join(n.list('prefix'), '.') + '.' : '') + fn;
    } else if (name === 'IF' && args.length >= 2 && !n.expressions.some((v) => v instanceof e.Alias)) {
      if (d.is('snowflake')) name = 'IFF';
      else if (d.is('tsql', 'fabric', 'sqlite')) name = 'IIF';
      else if (!spark && !presto && !d.is('bigquery', 'mysql', 'doris', 'starrocks'))
        return spaced('CASE WHEN', x, 'THEN', y, z !== undefined && 'ELSE ' + z, 'END');
    } else if (name === 'LENGTH') {
      if (d.is('mysql')) name = 'CHAR_LENGTH';
      if (d.is('tsql', 'fabric')) name = 'LEN';
    } else if (name === 'SUBSTRING' || name === 'SUBSTR') {
      if (d.is('postgres') && y) return 'SUBSTRING(' + x + ' FROM ' + y + (z ? ' FOR ' + z : '') + ')';
      name = presto || d.is('oracle') ? 'SUBSTR' : 'SUBSTRING';
    } else if (name === 'TIME_TO_STR' && y) {
      if (d.is('generic')) return 'TIME_TO_STR(' + x + ', ' + y + ')';
      const fmt = n.expressions[1]!;
      const source = n.text('timeSource');
      const java = ['spark', 'spark2', 'databricks', 'hive'].includes(source);
      const raw = n.text('sourcePattern');
      const converted =
        source === d.name && raw ? raw : java && d.is('bigquery') ? fmt.name : formatTime(fmt.name, d);
      const pattern = fmt instanceof e.Literal ? this.string(converted) : y;
      if (d.is('sqlite')) return 'STRFTIME(' + pattern + ', ' + x + ')';
      if (source === 'mysql' && d.is('bigquery')) return 'FORMAT_TIMESTAMP(' + pattern + ', ' + x + ')';
      if ((java && !spark) || (source === 'mysql' && !d.is('mysql')))
        args[0] = 'CAST(' + x + ' AS ' + typeName('TIMESTAMP', d, true) + ')';
      if (d.is('bigquery')) return 'FORMAT_DATE(' + pattern + ', ' + args[0] + ')';
      name = d.is('postgres', 'snowflake', 'oracle', 'redshift')
        ? 'TO_CHAR'
        : d.is('duckdb')
          ? 'STRFTIME'
          : 'DATE_FORMAT';
      args[1] = pattern;
    } else if (name === 'EPOCH_MS' && x && !d.is('duckdb')) {
      if (spark) return 'FROM_UNIXTIME(' + x + ' / POW(10, 3))';
      if (d.is('bigquery')) return 'TIMESTAMP_MILLIS(' + x + ')';
      if (d.is('postgres', 'snowflake')) return 'TO_TIMESTAMP(' + x + ' / 1000.0)';
    } else if (name === 'APPROX_DISTINCT' && (spark || d.is('bigquery', 'snowflake', 'duckdb'))) {
      name = 'APPROX_COUNT_DISTINCT';
      if (y && !d.is('spark', 'databricks')) {
        this.unsupported('Approximate distinct accuracy is unsupported in ' + d.name);
        args.splice(1);
      }
    } else if (name === 'CURRENT_TIMESTAMP' && !x) {
      if (d.is('postgres', 'duckdb', 'tsql', 'fabric', 'sqlite', 'oracle', 'redshift') || presto) return name;
      return name + '()';
    } else if ((name === 'DATE_ADD' || name === 'DATE_SUB') && n.expressions[1] instanceof e.Interval) {
      const interval = n.expressions[1];
      const unit = interval.text('unit');
      const sign = name === 'DATE_ADD' ? '+' : '-';
      if (d.is('postgres', 'duckdb', 'snowflake', 'sqlite')) return x + ' ' + sign + ' ' + y;
      if (presto)
        return (
          'DATE_ADD(' +
          this.string(unit) +
          ', ' +
          (sign === '-' ? '-' : '') +
          'CAST(' +
          this.generate(interval.child('this')!) +
          ' AS BIGINT), ' +
          x +
          ')'
        );
      if (spark && unit === 'DAY') args[1] = interval.name;
    } else if (name === 'STRFTIME' && n.text('read') === 'sqlite' && !d.is('sqlite', 'generic')) {
      this.unsupported('SQLite STRFTIME with an implicit date or modifiers requires an explicit translation');
    } else if (
      name === 'CONCAT' &&
      args.length &&
      d.is('sqlite') &&
      !['sqlite', 'postgres', 'duckdb', 'tsql', 'fabric'].includes(n.text('read'))
    ) {
      // Native CONCAT skips NULLs. The concatenation operator propagates them.
      if (args.length === 1) return 'CAST(' + x + ' AS TEXT)';
      const power = precedence('||', d)!;
      return '(' + args.map((arg, i) => this.operand(n.expressions[i]!, power, arg)).join(' || ') + ')';
    } else if (name === 'RAND' && d.is('postgres', 'duckdb', 'sqlite')) name = 'RANDOM';
    else if (name === 'RANDOM' && (spark || d.is('mysql', 'bigquery'))) name = 'RAND';
    if (n.args.bare) return name;
    if (n.args.isNull && d.is('bigquery')) name = 'IFNULL';
    if (name === 'COUNT' && d.is('tsql', 'fabric') && !n.args.smallCount) name = 'COUNT_BIG';
    if (n.args.original && !n.args.quotedName && !n.args.prefix && d.is('clickhouse')) {
      if (name === 'CURRENTDATABASE') name = 'CURRENT_DATABASE';
      else if (!['HEX', 'UNHEX', 'CONCAT', 'LOWER', 'UPPER', 'LENGTH'].includes(name))
        name = n.text('original');
    }
    if (n.args.params) name += '(' + this.join(n.list('params')) + ')';
    const suffix = ['order', 'limit', 'suffix'].map((k) => (n.child(k) ? this.generate(n.child(k)!) : ''));
    const gap =
      n.args.spaced || (['ANY', 'ALL', 'SOME'].includes(name) && n.expressions[0] instanceof e.Query)
        ? ' '
        : '';
    if (!n.args.distinct && !n.args.separator && !suffix.some(Boolean))
      return name + gap + this.arguments(args, !!n.args.spaced && args.length > 1);
    return (
      name +
      gap +
      '(' +
      spaced(!!n.args.distinct && 'DISTINCT', args.join(n.text('separator') || ', '), ...suffix) +
      ')'
    );
  }
  private write(n: e.Expression): string {
    const a = n.args;
    const get = (k: string) => (n.child(k) ? this.generate(n.child(k)!) : '');
    const list = (k: string) => this.join(n.list(k));
    const columns = a.columns
      ? n instanceof e.Create
        ? this.block(this.join(n.list('columns'), ',' + this.nl))
        : '(' + list('columns') + ')'
      : '';
    if (n instanceof e.Create || n instanceof e.Drop || n instanceof e.Alter) {
      const name = get('this') + (a.others ? ', ' + list('others') : '');
      const head = spaced(
        n.key.toUpperCase(),
        n.text('flags'),
        n.text('kind'),
        !!a.exists && (n instanceof e.Create ? 'IF NOT EXISTS' : 'IF EXISTS'),
        name,
      );
      const properties = get('properties');
      const foreign = n.child('foreignKey');
      if (foreign) {
        const action = spaced(
          'ADD CONSTRAINT',
          this.generate(foreign.child('this')!),
          'FOREIGN KEY (' + this.join(foreign.list('columns')) + ')',
          'REFERENCES',
          this.generate(foreign.child('target')!),
          !!foreign.args.references && this.block(this.join(foreign.list('references'), ',' + this.nl)),
          properties,
        );
        return this.clause(head, action);
      }
      const tight =
        n instanceof e.Create &&
        properties.startsWith('(') &&
        ['FUNCTION', 'PROCEDURE'].includes(n.text('kind'));
      return spaced(
        head + (tight ? properties : ''),
        columns,
        !tight && properties,
        !!a.expression && 'AS',
        get('expression'),
        get('suffix'),
      );
    }
    if (n instanceof e.Insert) {
      if (a.multi) {
        const branches = n
          .list('branches')
          .map(
            (b) =>
              'WHEN ' + this.generate(b.child('this')!) + ' THEN INTO ' + this.generate(b.child('true')!),
          )
          .join(this.nl);
        return this.clause('INSERT ' + n.text('multi'), branches) + this.nl + get('expression');
      }
      if (!a.this) return spaced('INSERT', columns, 'VALUES', get('expression'));
      return (
        spaced(
          'INSERT',
          a.overwrite ? (a.directory ? 'OVERWRITE' : 'OVERWRITE TABLE') : 'INTO',
          get('this'),
          !!a.partition && 'PARTITION(' + list('partition') + ')',
          !!a.exists && 'IF EXISTS',
          columns,
        ) +
        (a.replace ? this.nl + 'REPLACE WHERE ' + get('replace') : '') +
        this.nl +
        (a.default ? 'DEFAULT VALUES' : get('expression'))
      );
    }
    if (n instanceof e.Delete)
      return spaced(
        'DELETE',
        !!a.this && 'FROM ' + get('this'),
        !!a.using && 'USING ' + list('using'),
        get('where'),
      );
    if (n instanceof e.Update) {
      const joins = n
        .list('joins')
        .map((j) => (j.args.comma ? ', ' + this.generate(j.child('this')!) : ' ' + this.generate(j)))
        .join('');
      return spaced(
        'UPDATE',
        get('this') + joins,
        this.clause('SET', this.join(n.expressions, ',' + this.nl)),
        !!a.from && 'FROM ' + get('from'),
        get('where'),
      );
    }
    if (n instanceof e.Merge)
      return [
        'MERGE INTO ' + get('this'),
        'USING ' + get('using'),
        'ON ' + get('on'),
        this.join(n.list('whens'), this.nl),
      ].join(this.nl);
    if (n instanceof e.If)
      return spaced(
        'WHEN',
        !!a.not && 'NOT',
        'MATCHED',
        !!a.by && 'BY ' + n.text('by'),
        !!a.this && 'AND ' + get('this'),
        'THEN',
        get('true'),
      );
    throw new UnsupportedError('Unknown expression ' + n.key);
  }
}
