import type { Dialect } from './dialects.js';

// Larger values bind more tightly. The same table drives parsing and printing.
const groups = [
  ['->', '=>', ':='],
  ['OR'],
  ['XOR'],
  ['AND'],
  ['NOT'],
  ['IS', 'IS DISTINCT FROM', 'IS NOT DISTINCT FROM', '=', '==', '<>', '!=', '<=>'],
  [
    '<',
    '>',
    '<=',
    '>=',
    'BETWEEN',
    'IN',
    'LIKE',
    'ILIKE',
    'RLIKE',
    'REGEXP',
    'SIMILAR TO',
    'GLOB',
    'OVERLAPS',
    '~',
    '~*',
    '!~',
    '!~*',
    '@>',
    '<@',
    '&&',
    '-|-',
  ],
  ['|', '&', '^', '<<', '>>', '||', '#'],
  ['+', '-'],
  ['*', '/', '%', 'DIV', '//'],
  ['AT TIME ZONE', 'COLLATE'],
  ['->>', '#>', '#>>', ':'],
];
const powers = new Map(groups.flatMap((ops, i) => ops.map((op) => [op, i + 1] as const)));
export function isJsonArrow(dialect: Dialect): boolean {
  return dialect.is('postgres', 'mysql', 'sqlite', 'redshift', 'materialize', 'risingwave');
}
export function precedence(op: string, dialect: Dialect): number | undefined {
  if (op === '||') {
    if (dialect.is('mysql')) return powers.get('OR');
    if (dialect.is('sqlite')) return 11;
  }
  if (op === '->' && isJsonArrow(dialect)) return 12;
  return powers.get(op);
}
export const binaryNames: Record<string, string> = {
  and: 'AND',
  or: 'OR',
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  add: '+',
  sub: '-',
  mul: '*',
  div: '/',
  mod: '%',
  is: 'IS',
  like: 'LIKE',
  ilike: 'ILIKE',
};
