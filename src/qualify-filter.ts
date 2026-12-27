import * as e from './expressions.js';

/** Evaluate window expressions before filtering. DISTINCT, sorting and pagination stay outside. */
export function eliminateQualify(source: e.Select, warn: (reason: string) => void): e.Select {
  const inner = source.copy();
  const predicate = inner.child('qualify')!.child('this')!;
  inner.set('qualify', undefined);
  const outer = new e.Select();
  const used = new Set(inner.expressions.map((p) => p.outputName.toLowerCase()).filter(Boolean));
  const aliases = new Map<string, e.Identifier>();
  const unique = (base: string) => {
    let name = base;
    for (let i = 1; used.has(name.toLowerCase()); i++) name = base + '_' + i;
    used.add(name.toLowerCase());
    return e.toIdentifier(name);
  };
  const projectsStar = inner.expressions.some((p) => p.isStar);
  const result: e.Expression[] = [];
  const projections = inner.expressions.map((p, i) => {
    if (p.isStar) {
      result.push(new e.Star());
      return p;
    }
    const expr = p instanceof e.Alias ? p.child('this')! : p;
    const alias =
      p instanceof e.Alias ? p.child('alias') : p instanceof e.Column ? p.child('this') : undefined;
    const id = alias instanceof e.Identifier ? alias.copy() : unique('_col_' + i);
    aliases.set(expr.sql(), id);
    result.push(new e.Column({ this: id.copy() }));
    return alias ? p : new e.Alias({ this: p.copy(), alias: id.copy() });
  });
  const rewrite = (node: e.Expression): e.Expression => {
    if (node instanceof e.Query) return node.copy();
    if (!(node instanceof e.Window || node instanceof e.Column || node instanceof e.AggFunc)) return node;
    if (node instanceof e.Column && !node.table && used.has(node.name.toLowerCase())) return node.copy();
    if (projectsStar && node instanceof e.Column) return new e.Column({ this: node.child('this')!.copy() });
    const signature = node.sql();
    let name = aliases.get(signature);
    if (!name) {
      if (projectsStar) warn('Expand the wildcard with a schema to hide columns introduced by QUALIFY');
      if (node instanceof e.Column && !used.has(node.name.toLowerCase())) {
        name = node.child('this') as e.Identifier;
        used.add(name.name.toLowerCase());
        projections.push(node.copy());
      } else {
        name = unique(node instanceof e.Window ? '_w' : '_c');
        projections.push(new e.Alias({ this: node.copy(), alias: name.copy() }));
      }
      aliases.set(signature, name);
    }
    return new e.Column({ this: name.copy() });
  };
  outer.set('expressions', result);
  outer.set('where', new e.Where({ this: predicate.transform(rewrite) }));
  for (const field of ['order', 'limit', 'offset', 'fetch', 'distinct', 'distinctOn']) {
    const value = inner.args[field];
    if (value instanceof e.Expression) outer.set(field, value.transform(rewrite));
    else outer.set(field, value);
    inner.set(field, undefined);
  }
  inner.set('expressions', projections);
  inner.set('with', undefined);
  inner.comments = [];
  outer.set(
    'from',
    new e.From({
      this: new e.Subquery({ this: inner, alias: new e.TableAlias({ this: e.toIdentifier('_t') }) }),
    }),
  );
  return outer;
}
