import { reading, type ParseOptions } from '../dialects.js';
import { OptimizeError } from '../errors.js';
import { Identifier, type Table, type Sql } from '../expression-nodes.js';
import { quotedTable } from '../relations.js';

/** Resolve identifiers one part at a time. A quoted dot belongs to the name. */
export function modelSources(sources: Readonly<Record<string, Sql>> | undefined, options: ParseOptions) {
  if (!sources) {
    return;
  }
  const dialect = reading(options);
  const upper = dialect.is('snowflake', 'oracle');
  const exact = upper || dialect.is('postgres', 'materialize', 'risingwave');
  const fold = (part: string) => (upper ? part.toUpperCase() : part.toLowerCase());
  const id = (table: Table) =>
    JSON.stringify(
      table.parts.map((part) =>
        exact && part instanceof Identifier && part.quoted ? part.name : fold(part.name),
      ),
    );
  const models = new Map<string, { name: string; sql: Sql }>();
  for (const [name, sql] of Object.entries(sources)) {
    const table = quotedTable(name, options);
    const key = table ? id(table) : JSON.stringify(name.split('.').map(fold));
    if (models.has(key)) {
      throw new OptimizeError('Ambiguous SQL source ' + name);
    }
    models.set(key, { name, sql });
  }
  return (table: Table) => models.get(id(table));
}
