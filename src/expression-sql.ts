import type { generate } from './generator.js';
import type { parseOne } from './parser.js';

interface ExpressionSql {
  readonly parseOne: typeof parseOne;
  readonly generate: typeof generate;
}

// Each installed copy owns its parser and generator. Only the public expressions entry
// point connects the fluent API, after the node classes and both stages are available.
let sql: ExpressionSql | undefined;

export function bindExpressionSql(implementation: ExpressionSql): void {
  if (sql) throw new Error('The expression SQL implementation is already bound');
  sql = implementation;
}

export function expressionSql(): ExpressionSql {
  if (!sql) throw new Error('Import the expressions entry point to parse or render SQL');
  return sql;
}
