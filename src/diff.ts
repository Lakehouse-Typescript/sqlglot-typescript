import { Expression, type Sql } from './expression-nodes.js';
import { expressionOf } from './analysis/scope.js';
import type { ParseOptions } from './dialects.js';

export interface Edit {
  action: 'insert' | 'remove' | 'update' | 'move' | 'keep';
  path: string;
  source?: Expression;
  target?: Expression;
}

/** Compare tree fields and match unchanged list entries before pairing replacements. */
export function diff(
  before: Sql,
  after: Sql,
  options: ParseOptions & { includeUnchanged?: boolean } = {},
): Edit[] {
  const changes: Edit[] = [];
  const fingerprint = new WeakMap<Expression, number>();
  const intern = new Map<string, number>();
  const signature = (node: Expression): number => {
    let value = fingerprint.get(node);
    if (!value) {
      const shape = JSON.stringify([
        node.key,
        Object.keys(node.args)
          .sort()
          .map((k) => {
            const v = node.args[k];
            return [
              k,
              v instanceof Expression
                ? ['node', signature(v)]
                : Array.isArray(v)
                  ? ['list', ...v.map(signature)]
                  : v,
            ];
          }),
      ]);
      value = intern.get(shape) ?? intern.size + 1;
      intern.set(shape, value);
      fingerprint.set(node, value);
    }
    return value;
  };
  function compare(source: Expression | undefined, target: Expression | undefined, path: string): void {
    if (!source || !target) {
      changes.push({ action: source ? 'remove' : 'insert', path, source, target });
      return;
    }
    if (signature(source) === signature(target)) {
      if (options.includeUnchanged) changes.push({ action: 'keep', path, source, target });
      return;
    }
    if (source.key !== target.key) {
      changes.push({ action: 'update', path, source, target });
      return;
    }
    let update = false;
    for (const k of new Set([...Object.keys(source.args), ...Object.keys(target.args)])) {
      const prev = source.args[k],
        next = target.args[k];
      const here = path + '.' + k;
      if (Array.isArray(prev) || Array.isArray(next)) {
        const a = source.list(k),
          b = target.list(k);
        // Match equal expressions first, preserving source order for duplicates.
        const positions = new Map<number, number[]>();
        for (let i = a.length - 1; i >= 0; i--) {
          const id = signature(a[i]!);
          const indices = positions.get(id);
          if (indices) indices.push(i);
          else positions.set(id, [i]);
        }
        const matched = new Uint8Array(a.length);
        const pairs = b.map((node) => {
          const index = positions.get(signature(node))?.pop();
          if (index !== undefined) matched[index] = 1;
          return index;
        });
        let cursor = 0;
        function nextUnmatched() {
          while (cursor < a.length && matched[cursor]) cursor++;
          return cursor < a.length ? cursor++ : undefined;
        }
        for (const [j, i] of pairs.entries()) {
          const pos = here + '[' + j + ']';
          if (i !== undefined && i !== j)
            changes.push({ action: 'move', path: pos, source: a[i], target: b[j] });
          else {
            const match = i ?? nextUnmatched();
            compare(match === undefined ? undefined : a[match], b[j], pos);
          }
        }
        for (let i = nextUnmatched(); i !== undefined; i = nextUnmatched())
          compare(a[i], undefined, here + '[' + i + ']');
      } else if (prev instanceof Expression || next instanceof Expression)
        compare(source.child(k), target.child(k), here);
      else if (prev !== next) update = true;
    }
    if (update) changes.push({ action: 'update', path, source, target });
  }
  compare(expressionOf(before, options), expressionOf(after, options), '$');
  return changes;
}
