# SQLGlot TypeScript

Translate a SQL Server query to PostgreSQL, change which tables it reads or trace a calculated column back to its inputs. You can edit the parsed syntax tree and turn it back into SQL.

This independent TypeScript implementation of [SQLGlot](https://github.com/tobymao/sqlglot) ships as ES modules with zero runtime dependencies.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/sqlglot-typescript/blob/main/FEATURES.md) · [Query transformations and CLI](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

Build the package and run the [orders example](examples/orders.mjs) from the repository root.

```sh
npm ci
npm run build
node examples/orders.mjs
```

The printed Spark SQL reads from `archive.orders`. The lineage check uses the original query, so it traces `revenue` back to `sales.orders.unit_price` and `sales.orders.quantity`.

## Translate SQL and trace a column

Save this as `demo.mjs` in the repository root and run `node demo.mjs`. Notice how `TOP 5` moves to the end of the first query as `LIMIT 5`. In the second query, `lineage` follows `revenue` through `subtotal` to the two columns multiplied together.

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

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `sqlglot-typescript`.

Run `node dist/cli.js --tables 'SELECT id FROM orders'` to print `["orders"]`. Use `--lineage id` when you need the input column behind the projection.

[Edit a query](docs/usage.md#edit-a-query) · [CLI](docs/usage.md#command-line) · [API reference](docs/api.md) · [Compatibility](docs/compatibility.md) · [SQLGlot license](LICENSE-SQLGLOT)

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `sqlglot-typescript` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/sqlglot-typescript" --version
```
