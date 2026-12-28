# SQLGlot TypeScript — SQL parser, transpiler and column lineage

Translate SQL between dialects, edit syntax trees and trace output columns to their source tables. This independent TypeScript implementation of [SQLGlot](https://github.com/tobymao/sqlglot) ships as ES modules with zero runtime dependencies.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/sqlglot-typescript/blob/main/FEATURES.md) · [Query transformations and CLI](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

From the checkout, build the package and run the [orders example](examples/orders.mjs).

```sh
npm ci
npm run build
node examples/orders.mjs
```

Save this as `demo.mjs` and run `node demo.mjs`. The first query translates SQL Server’s `TOP 5` to PostgreSQL’s `LIMIT 5`. The second traces revenue through a common table expression to two input columns.

```js
import { transpile, lineage } from 'sqlglot-typescript';

const [sql] = transpile('SELECT TOP 5 [name] FROM [customers]', {
  read: 'tsql',
  write: 'postgres',
});
console.log(sql);
// SELECT "name" FROM "customers" LIMIT 5

const query = `
  WITH lines AS (
    SELECT quantity * unit_price AS subtotal FROM sales.orders
  )
  SELECT SUM(subtotal) AS revenue FROM lines
`;
console.log(lineage('revenue', query).leaves);
// [ 'sales.orders.quantity', 'sales.orders.unit_price' ]
```

Run `npm pack` to build an archive for another project. Use `node dist/cli.js --dialects` to list the available dialects.

[Edit a query](docs/usage.md#edit-a-query) · [CLI](docs/usage.md#command-line) · [API reference](docs/api.md) · [Compatibility](docs/compatibility.md) · [SQLGlot license](LICENSE-SQLGLOT)
