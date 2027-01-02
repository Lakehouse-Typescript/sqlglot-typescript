import { key } from '../analysis/identifiers.js';
import * as e from '../expression-nodes.js';
import { localNodes } from '../analysis/scope.js';

/** Evaluate window expressions before filtering. DISTINCT, sorting and pagination stay outside. */
export function eliminateQualify(source: e.Select, warn: (reason: string) => void): e.Select {
  const inner = source.copy();
  const predicate = inner.child('qualify')!.child('this')!;
  const outer = new e.Select();
  // Reserve input names before introducing helpers, including references later in ORDER BY.
  const used = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of inner.expressions) {
    const name = key(item.outputName);
    if (used.has(name)) duplicates.add(name);
    used.add(name);
  }
  for (const node of localNodes(inner)) if (node instanceof e.Column) used.add(key(node.name));
  inner.set('qualify', undefined);
  const outputs = new Map<string, e.Identifier>();
  const aliases = new Map<string, e.Identifier>();
  const anonymous = (node: e.Expression) => node.findAll(e.Placeholder).filter((p) => p.name === '?');
  let checkBindings = anonymous(source).length > 1;
  const unique = (base: string) => {
    let name = base;
    for (let i = 1; used.has(name.toLowerCase()); i++) name = base + '_' + i;
    used.add(name.toLowerCase());
    return e.toIdentifier(name);
  };
  const projectsStar = inner.expressions.some((p) => p.isStar);
  // One outer star already contains every explicit output and every inner wildcard, in order.
  const result: e.Expression[] = projectsStar ? [new e.Star()] : [];
  const projections = inner.expressions.map((p, i) => {
    if (p.isStar) return p;
    const expr = p instanceof e.Alias ? p.child('this')! : p;
    const alias =
      p instanceof e.Alias ? p.child('alias') : p instanceof e.Column ? p.child('this') : undefined;
    const rename = !(alias instanceof e.Identifier) || duplicates.has(key(alias.name));
    const id = rename ? unique('_col_' + i) : alias.copy();
    if (alias) outputs.set(key(alias.name), id);
    aliases.set(expr.sql(), id);
    if (!projectsStar) {
      const column = new e.Column({ this: id.copy() });
      result.push(rename && alias ? new e.Alias({ this: column, alias: alias.copy() }) : column);
    } else if (rename && alias) {
      warn('Expand the wildcard with a schema to preserve repeated output names in QUALIFY');
    }
    return rename ? new e.Alias({ this: expr.copy(), alias: id.copy() }) : p;
  });
  const rewrite = (node: e.Expression): e.Expression => {
    if (node instanceof e.Query) return node.copy();
    if (!(node instanceof e.Window || node instanceof e.Column || node instanceof e.AggFunc)) return node;
    if (node instanceof e.Column && !node.table) {
      const output = outputs.get(key(node.name));
      if (output) return new e.Column({ this: output.copy() });
    }
    if (projectsStar && node instanceof e.Column) return new e.Column({ this: node.child('this')!.copy() });
    if (checkBindings && anonymous(node).length) {
      warn('Use explicit parameter positions to preserve bindings when moving windows out of QUALIFY');
      checkBindings = false;
    }
    const signature = node.sql();
    let name = aliases.get(signature);
    if (!name) {
      if (projectsStar) warn('Expand the wildcard with a schema to hide columns introduced by QUALIFY');
      if (node instanceof e.Column && !outputs.has(key(node.name))) {
        name = node.child('this') as e.Identifier;
        outputs.set(key(name.name), name);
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
