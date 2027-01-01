// Run `npm run demo` from the repository root.

import { lineage, parseOne, transpile, exp } from 'sqlglot-typescript';

const sql = `WITH lines AS (
  SELECT customer_id, unit_price * quantity AS subtotal
  FROM sales.orders
)
SELECT customer_id, SUM(subtotal) AS revenue
FROM lines
GROUP BY customer_id
ORDER BY revenue DESC
LIMIT 10`;

const query = parseOne(sql, { read: 'postgres' });
const archived = query.transform((node) => {
  if (node instanceof exp.Table && node.db === 'sales') return exp.table(node.name, 'archive');
  return node;
});
console.log(archived.sql({ dialect: 'spark', pretty: true }));
console.log(lineage('revenue', query).leaves);
console.log(transpile('SELECT TOP 5 [name] FROM [customers]', { read: 'tsql', write: 'postgres' })[0]);
