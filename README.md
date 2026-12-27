# SQLGlot TypeScript — SQL parsing, translation and lineage

Parse SQL into editable expression trees, translate queries between dialects, and trace output columns back to source tables. The TypeScript core ships as ES modules with declarations and zero runtime dependencies.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](FEATURES.md) · [Edit a query](#edit-a-query) · [CLI](#command-line) · [Development](#development) · [License](#license)

## Quick start

From a source checkout, install the development tools and build the package.

```sh
npm ci
npm run build
node examples/orders.mjs
```

The [orders example](examples/orders.mjs) rewrites the source table to `archive.orders`, traces revenue to two input columns and translates `TOP 5` to `LIMIT 5`.

In the package directory, save this as `demo.mjs` and run `node demo.mjs`.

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

To install this checkout into another project, run `npm pack` and install the resulting tarball with `npm install /path/to/sqlglot-typescript-0.1.0.tgz`.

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
node dist/cli.js --ast 'SELECT a + 1 AS b'
```

Use `--strict` to turn reported translation warnings into errors. `--dialects` lists the registered profiles.

## Guides

[API guide](docs/api.md) · [Compatibility](docs/compatibility.md)

## Development

```sh
npm run typecheck
npm test
npm run format:check
npm run test:package
```

The [compatibility guide](docs/compatibility.md) describes the optional Python reference check, repo corpus and in-memory engine comparison.

## License

This independent TypeScript implementation follows [SQLGlot](https://github.com/tobymao/sqlglot). Its tokenizer adapts the lexer from [DataFusion TypeScript](https://github.com/Lakehouse-Typescript/datafusion-typescript) and Apache DataFusion sqlparser-rs. SQLGlot's identity and formatting fixtures are bundled for local verification.

[Apache License 2.0](LICENSE) · [SQLGlot MIT license](LICENSE-SQLGLOT) · [Notices](NOTICE)
