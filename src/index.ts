import { parse } from './parser.js';
import { generate } from './generator.js';
import type { TranspileOptions } from './dialects.js';
export * as exp from './expressions.js';
export * from './expressions.js';
export * from './dialects.js';
export * from './errors.js';
export * from './tokenizer.js';
export * from './parser.js';
export * from './generator.js';

export function transpile(sql: string, options: TranspileOptions = {}): string[] {
  const write = options.write ?? (options.identity === false ? 'generic' : (options.read ?? options.dialect));
  return parse(sql, options).map((ast) => generate(ast, { ...options, write }));
}
export function format(sql: string, options: TranspileOptions = {}): string {
  return transpile(sql, { pretty: true, ...options }).join(';\n');
}
export * from './schema.js';
export * from './analysis/scope.js';
export * from './analysis/lineage.js';
export * from './analysis/dbt.js';
export * from './diff.js';
export * from './optimizer.js';
export * from './types.js';
