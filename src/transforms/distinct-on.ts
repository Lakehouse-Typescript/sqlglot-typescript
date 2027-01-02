import { unionKey } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';

/** Rank the projected rows, after grouping and QUALIFY, and paginate only the surviving rows. */
export function eliminateDistinctOn(
  source: e.Select,
  report: (reason: string) => void,
): e.Select | undefined {
  const unsupported = (reason: string) => {
    report('SQLite needs ' + reason + ' for DISTINCT ON');
    return undefined;
  };
  const input = source.copy();
  input.comments = [];
  for (const key of ['with', 'distinct', 'distinctOn', 'order', 'limit', 'offset', 'fetch'])
    input.set(key, undefined);

  const used = new Set(source.findAll(e.Identifier).map((id) => unionKey(id.name)));
  const unique = (prefix: string) => {
    let name = prefix;
    for (let i = 1; used.has(name); i++) name = prefix + '_' + i;
    used.add(name);
    return e.toIdentifier(name);
  };
  const outputs: e.Identifier[] = [];
  const names = new Map<string, e.Identifier>();
  const volatile = (value: e.Expression) =>
    value.findAll(e.Func).some((fn) => /^(RAND|RANDOM|UUID|NEWID)$/i.test(fn.sqlName));
  const expressions = new Map<string, e.Identifier>();
  const aliases = new Set<string>();
  for (const item of source.expressions) {
    if (item.isStar) return unsupported('a schema to expand wildcards');
    const id =
      item instanceof e.Alias ? item.child('alias') : item instanceof e.Column ? item.this : undefined;
    if (!(id instanceof e.Identifier)) return unsupported('an alias for each computed output');
    const name = unionKey(id.name);
    if (names.has(name)) return unsupported('unique output names');
    names.set(name, id);
    outputs.push(id);
    const value = item instanceof e.Alias ? item.child('this')! : item;
    if (volatile(value)) return unsupported('volatile expressions materialized in a separate table');
    if (item instanceof e.Alias) aliases.add(name);
    expressions.set(value.sql({ comments: false }), id);
  }

  const column = (id: e.Identifier) => new e.Column({ this: id.copy() });
  // Window functions treat positions as constants and cannot see aliases in the same SELECT.
  // Resolve both against the projection, carrying unselected keys through as hidden fields.
  const resolve = (value: e.Expression): e.Column | undefined => {
    while (value instanceof e.Paren) value = value.child('this')!;
    if (value instanceof e.Literal && value.isNumber && /^\d+$/.test(value.name)) {
      const id = outputs[Number(value.name) - 1];
      return id ? column(id) : unsupported('a valid projection position');
    }
    if (value instanceof e.Column && !value.table) {
      const id = names.get(unionKey(value.name));
      if (id) return column(id);
    }
    if (value.find(e.Placeholder) || value.find(e.Parameter))
      return unsupported('bound keys projected under an alias');
    if (volatile(value)) return unsupported('a stable ordering expression');
    const signature = value.sql({ comments: false });
    const projected = expressions.get(signature);
    if (projected) return column(projected);
    if (value.findAll(e.Column).some((c) => !c.table && aliases.has(unionKey(c.name))))
      return unsupported('a projected alias for compound keys that reference an output alias');
    if (source.child('group')?.expressions[0] instanceof e.Var)
      return unsupported('explicit grouping columns when using hidden keys');
    const id = unique('_key');
    input.append('expressions', new e.Alias({ this: value.copy(), alias: id.copy() }));
    expressions.set(signature, id);
    return column(id);
  };
  const partitionBy: e.Column[] = [];
  for (const value of source.list('distinctOn')) {
    const key = resolve(value);
    if (!key) return;
    partitionBy.push(key);
  }
  const order = source.child('order')?.copy();
  if (order) {
    const terms: e.Expression[] = [];
    for (const term of order.expressions) {
      if (term.args.all) {
        for (const id of outputs) terms.push(term.copy().set('all', undefined).set('this', column(id)));
      } else {
        const key = resolve(term.child('this')!);
        if (!key) return;
        terms.push(term.copy().set('this', key));
      }
    }
    order.set('expressions', terms);
  }

  const rank = unique('_rank');
  const window = new e.Window({
    this: e.func('ROW_NUMBER'),
    spec: new e.WindowSpec({ partitionBy, order: order?.copy() }),
  });
  const from = (query: e.Select) => new e.From({ this: new e.Subquery({ this: query }) });
  const ranked = new e.Select({
    expressions: [new e.Star(), new e.Alias({ this: window, alias: rank })],
    from: from(input),
  });
  return new e.Select({
    expressions: outputs.map(column),
    from: from(ranked),
    where: new e.Where({ this: column(rank).eq(e.Literal.number(1)) }),
    order,
    limit: source.child('limit'),
    offset: source.child('offset'),
    fetch: source.child('fetch'),
  });
}
