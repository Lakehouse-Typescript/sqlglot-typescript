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

interface TreeNode<T> {
  iterExpressions(): Iterable<T>;
}

export function* walkTree<T extends TreeNode<T>>(
  root: T,
  bfs: boolean,
  prune?: (node: T) => boolean,
): IterableIterator<T> {
  const pending: T[] = [root];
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
