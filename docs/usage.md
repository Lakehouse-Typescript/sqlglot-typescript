# SQLGlot TypeScript — Query transformations and CLI

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

## Edit a query

```js
import { exp, parseOne, select, convert } from 'sqlglot-typescript';

const original = parseOne('SELECT id FROM orders WHERE active = TRUE');
const archived = original.transform(node =>
  node instanceof exp.Table && node.name === 'orders'
    ? exp.table('orders', 'archive')
    : node,
);
console.log(archived.sql());
// SELECT id FROM archive.orders WHERE active = TRUE

const q = select('id', 'region')
  .from('orders')
  .where(exp.column('region').eq(convert("O'Brien")))
  .orderBy('id')
  .limit(10);
console.log(q.sql());
// SELECT id, region FROM orders WHERE region = 'O''Brien' ORDER BY id LIMIT 10
```

Transforms and fluent builders return fresh trees by default. Use `convert` for literal values and `column` for identifiers. String arguments to SQL builders represent SQL expressions.

### Review a change

Use `diff` to see which projections moved. Each path gives the position in the edited tree for a move, and `source.index` gives the original position. Both start at zero.

```js
import { diff } from 'sqlglot-typescript';

const edits = diff('SELECT id, region FROM orders', 'SELECT region, id FROM orders');
console.log(edits.map(edit => [edit.action, edit.source.index, edit.path]));
// [['move', 1, '$.expressions[0]'], ['move', 0, '$.expressions[1]']]
```

## Command line

The executable accepts a SQL argument, a file or standard input. Run `node dist/cli.js --help` from the checkout or use `sqlglot-typescript` from an installed package.

```sh
node dist/cli.js --read postgres --write spark --pretty 'SELECT id::text FROM orders'
node dist/cli.js --tables 'WITH t AS (SELECT * FROM sales.orders) SELECT * FROM t'
node dist/cli.js --lineage revenue 'SELECT SUM(price * qty) AS revenue FROM orders'
node dist/cli.js --read postgres --lineage net 'CREATE TABLE sales (net) AS SELECT price * qty FROM orders'
node dist/cli.js --ast 'SELECT a + 1 AS b'
```

Use `--strict` to turn reported translation warnings into errors. `--dialects` lists the registered profiles.

## Reuse a DuckDB calculation

With `read: 'duckdb'`, a later expression in the same `SELECT` can use an earlier alias.
Here `total` includes both the calculated subtotal and the tax. The same query runs
against local rows and traces back to all three inputs.

```js
import { lineage, transpile } from 'sqlglot-typescript';
import { execute } from 'sqlglot-typescript/executor';

const sql = `SELECT price * qty AS subtotal, subtotal + tax AS total
             FROM orders WHERE total >= ?`;
const options = { read: 'duckdb', schema: { orders: ['price', 'qty', 'tax'] } };

console.log(lineage('total', sql, options).leaves);
// [ 'orders.price', 'orders.qty', 'orders.tax' ]

const tables = { orders: [{ price: 100, qty: 2, tax: 10 }] };
console.log(execute(sql, { ...options, tables, parameters: [200] }));
// [ { subtotal: 200, total: 210 } ]

const [sqlite] = transpile(sql, { ...options, write: 'sqlite', unsupportedLevel: 'raise' });
console.log(sqlite);
```

Known input columns take priority over aliases. Supply a schema when a table might
already contain a field named `subtotal` or `total`. The executor also reads field
names from the rows. SQLite translation expands arithmetic and common built-in
functions, keeping each parameter in its original slot. For volatile functions,
custom functions and scalar subqueries, calculate the value in a separate query
and reuse the resulting column.

## Trace a named model

Pass each model's SQL through `sources`. A declared column list on a view or table
gives the next query its field names. The example traces `net` through `daily.amount`
to the two columns used in the calculation.

```js
import { lineage } from 'sqlglot-typescript';

const sources = { daily: 'CREATE VIEW daily (amount) AS SELECT price * qty FROM orders' };
const sql = 'INSERT INTO sales (net) SELECT amount FROM daily';
console.log(lineage('net', sql, { sources }).leaves);
// [ 'orders.price', 'orders.qty' ]
```

## Guides

[API guide](api.md) · [Compatibility](compatibility.md)

## Development

```sh
npm run typecheck
npm test
npm run format:check
npm run test:package
```

The [compatibility guide](compatibility.md) describes the optional Python reference check, repo corpus and in-memory engine comparison.

## License

This independent TypeScript implementation follows [SQLGlot](https://github.com/tobymao/sqlglot). Its tokenizer adapts the lexer from [DataFusion TypeScript](https://github.com/Lakehouse-Typescript/datafusion-typescript) and Apache DataFusion sqlparser-rs. SQLGlot's identity and formatting fixtures are bundled for local verification.

[Apache License 2.0](../LICENSE) · [SQLGlot MIT license](../LICENSE-SQLGLOT) · [Notices](../NOTICE)
