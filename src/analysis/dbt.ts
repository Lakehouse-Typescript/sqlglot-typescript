import { OptimizeError } from '../errors.js';

export interface DbtNode {
  readonly resource_type?: string;
  readonly language?: string;
  readonly compiled_code?: string | null;
  readonly relation_name?: string | null;
  readonly depends_on?: { readonly nodes?: readonly string[] };
}

/** The fields consumed from a compiled dbt manifest. */
export interface DbtManifestInput {
  readonly metadata?: { readonly adapter_type?: string | null };
  readonly nodes: Readonly<Record<string, DbtNode>>;
  readonly parent_map?: Readonly<Record<string, readonly string[]>>;
}

function compiledSql(node: DbtNode | undefined): string | undefined {
  if (node?.resource_type !== 'model' || (node.language && node.language !== 'sql')) {
    return;
  }
  if (typeof node.compiled_code === 'string' && node.compiled_code.trim()) {
    return node.compiled_code;
  }
}

/** Select a compiled model and the named SQL definitions reachable through its refs. */
export function dbtQuery(
  manifest: DbtManifestInput,
  uniqueId: string,
): { sql: string; sources: Record<string, string>; read?: string } {
  const { nodes, parent_map: parents } = manifest;
  const sql = compiledSql(nodes[uniqueId]);
  if (!sql) {
    throw new OptimizeError('Expected a compiled SQL model for ' + uniqueId);
  }
  const upstream = (id: string) => nodes[id]?.depends_on?.nodes ?? parents?.[id] ?? [];
  const pending = [...upstream(uniqueId)];
  const visited = new Set([uniqueId]);
  const sources = new Map<string, string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) {
      continue;
    }
    visited.add(id);
    const node = nodes[id];
    if (node?.resource_type !== 'model') {
      continue;
    }
    // An ephemeral ref is already a CTE in the caller. Its parents still supply named relations.
    if (node.relation_name) {
      const code = compiledSql(node);
      if (!code) {
        continue;
      }
      if (sources.has(node.relation_name)) {
        throw new OptimizeError('Ambiguous SQL source ' + node.relation_name);
      }
      sources.set(node.relation_name, code);
    }
    pending.push(...upstream(id));
  }
  const read = manifest.metadata?.adapter_type;
  return { sql, sources: Object.fromEntries(sources), ...(read ? { read } : {}) };
}
