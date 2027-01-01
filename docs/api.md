# API guide

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Parsing and rendering](#parsing-and-rendering) · [Traversal and changes](#traversal-and-changes) · [Schema and lineage](#schema-and-lineage) · [Execution](#execution)

Import core functions and types from `sqlglot-typescript`. Class constructors are available under `exp` and through `sqlglot-typescript/expressions`.

## Parsing and rendering

```ts
import { exp, parseOne, parse, tokenize } from 'sqlglot-typescript';

const sql = 'SELECT t.id, t.price AS cost FROM shop.orders AS t';
const tree = parseOne(sql, { read: 'postgres', into: exp.Select });
const limited = tree.limit(20);
const columns = tree.findAll(exp.Column).map(c => [c.table, c.name]);
const spark = tree.sql({ dialect: 'spark', identify: true, pretty: true });
const restored = exp.Expression.load(tree.dump());
const statements = parse('SELECT 1; SELECT 2');
const tokens = tokenize(sql, 'postgres');
```

`into` checks the root class at runtime and narrows the TypeScript return type. It also supports standalone table, identifier and data type fragments.

`parse` returns one expression per nonempty statement. `parseOne` returns one expression or an `exp.Block` for a script. `transpile` returns a string array. It writes the input dialect by default. Set `identity: false` for generic output. `format` returns one string and enables pretty printing by default.

| Option | Meaning |
| --- | --- |
| `read`, `dialect` | Source dialect, with `read` taking precedence during parsing |
| `write`, `dialect` | Target dialect for generation |
| `pretty`, `indent` | Multiline output and spaces per level, default 2 |
| `identify`, `normalize`, `comments` | Quote identifiers, lowercase unquoted names, include comments |
| `maxDepth`, `maxTokens` | Parser nesting budget and optional token budget |
| `schema` | Schema for type-aware translation and analysis |
| `unsupportedLevel`, `onWarning` | Choose `warn`, `raise`, `immediate` or `ignore` and receive warning messages |

Token and node offsets use zero-based UTF-16 ranges with an exclusive end. Lines and Unicode character columns start at one. `ParseError.errors` includes offsets, highlighted text, context, line and column. `TokenError` extends `ParseError`. `UnsupportedError` represents a reported generation constraint in strict mode.

Spark, Spark 2, Databricks and Hive accept both `$region` and `${region}` as editable `exp.Placeholder` nodes. Their generators emit the braced spelling. Qualified Hive variables such as `${hiveconf:region}` keep the full configuration key. Use `unsupportedLevel: 'raise'` to flag them when translating to a different dialect family.

Spark-family numeric suffixes become typed expressions. For example, `1L` becomes `CAST(1 AS BIGINT)` and `1.20BD` retains its decimal scale. The parser keeps the original spelling for values outside the supported range. Strict translation flags these values when the target dialect changes.

ClickHouse accepts a type string in `CAST(x, 'Nullable(Int8)')`. The `to` child remains an editable `exp.DataType`. The ClickHouse generator renders the updated type as a string, and PostgreSQL renders this example as `CAST(x AS SMALLINT)`.

## Traversal and changes

The default walk is breadth-first. Pass `false` for depth-first traversal. Each child records its `parent`, `argKey` and list `index`. Read a single child through `child(key)` and a list through `list(key)`. Use `set`, `append`, `replace` and `pop` to maintain parent pointers.

`transform` visits nodes in preorder. Return the same node to descend, a new expression to replace its subtree, or `null` to remove a child. Pass `{ copy: false }` for in-place visits. `diff` compares structural arguments and reports insert, remove, update and move edits with paths. Add `includeUnchanged: true` for keep records.

## Schema and lineage

```ts
import { annotateTypes, lineage, optimize, transpile } from 'sqlglot-typescript';

const schema = { sales: { events: { id: 'INT', tags: 'TEXT[]', payload: 'JSON' } } };
const q = 'SELECT tags[1], payload[1] FROM sales.events';
const [out] = transpile(q, { schema, read: 'duckdb', write: 'bigquery' });
// SELECT tags[0], payload[1] FROM sales.events
const tree = annotateTypes(q, { schema });
const result = optimize('SELECT * FROM sales.events WHERE 1 = 1', { schema });
const sources = lineage(null, 'SELECT * FROM sales.events', { schema });
console.log(sources.get('id')?.leaves);
// [ 'sales.events.id' ]
```

A schema accepts column-type mappings, column-name arrays or nested catalog and schema objects. `MappingSchema` also resolves unique suffixes. `annotateTypes` records inferred types on a copy. A missing type leaves the written index intact.

`lineage(name, sql)` returns a graph with `downstream` dependencies and a deduplicated list of physical `leaves`. A zero-based number selects a projection by position. Pass `null` for a map of output names. Supply `sources` to trace a named SQL model through its definition. Lineage tracks values used by the projection. Use `findTables` for statement-wide table dependencies including write targets.

In a recursive CTE, a value can move between columns on successive rows.
Here `node` starts with the employee ID and receives the manager ID on the next row.
Use `walk()` to visit each graph node once, including when dependencies form a cycle.

```ts
const paths = `WITH RECURSIVE paths(node, parent) AS (
  SELECT id, manager_id FROM employees
  UNION ALL
  SELECT parent, NULL FROM paths WHERE parent IS NOT NULL
) SELECT node FROM paths`;
console.log(lineage('node', paths).leaves);
// [ 'employees.id', 'employees.manager_id' ]
```

Named arguments keep their labels as identifiers. For example, in
`SELECT struct_pack(customer := name) AS details FROM orders`, qualification
produces `customer := orders.name` and lineage traces `details` to `orders.name`.
The same rule applies to calls that use `=>`.

In a higher-order function, lambda parameters belong to the function body.
Lineage follows the input array and any table columns captured by the lambda.

```ts
const adjusted = 'SELECT transform(prices, x -> x * rate) AS totals FROM orders';
console.log(lineage('totals', adjusted, { read: 'spark' }).leaves);
// [ 'orders.prices', 'orders.rate' ]
```

For [Trino `UNNEST`](https://trino.io/docs/current/sql/select.html#unnest), give each output a column alias.
Each array supplies its own values. The ordinality column follows every input
collection because the longest one determines the number of positions.

```ts
const items = `SELECT u.* FROM orders o
  CROSS JOIN UNNEST(o.products, o.quantities) WITH ORDINALITY AS u(sku, qty, pos)`;
const fields = lineage(null, items, { read: 'trino' });
console.log(fields.get('qty')?.leaves); // ['orders.quantities']
console.log(fields.get('pos')?.leaves); // ['orders.products', 'orders.quantities']
```

An array of rows or a map can supply multiple fields. For mixed inputs, a
schema with a `MAP(key, value)` type identifies both map slots. When several
fields could come from different inputs, lineage lists the possible sources.

Named windows contribute the same inputs as inline windows. A running total
depends on the amount, the column that groups rows and the column that orders them.

```ts
const running = `SELECT SUM(cents) OVER w AS total FROM orders
  WINDOW w AS (PARTITION BY channel ORDER BY id)`;
console.log(lineage('total', running).leaves);
// [ 'orders.cents', 'orders.channel', 'orders.id' ]
```

Each query resolves its own window names, including inherited definitions.
The default validation reports unknown, ambiguous and cyclic references.
Use `validate: false` to trace the available inputs in a partial query.

For `INSERT`, `CREATE VIEW AS` and `CREATE TABLE AS`, declared destination columns
match query results by position. Here the first expression is labeled `amount`
and feeds the destination column `net`.

```ts
const insert = 'INSERT INTO sales (net, tax) SELECT gross - tax AS amount, tax FROM orders';
console.log(lineage('net', insert).leaves);
// [ 'orders.gross', 'orders.tax' ]
```

Supply the target schema to infer the order for `INSERT INTO sales SELECT ...`.
Supply source schemas to expand `*` into individual positions. Each row of
`VALUES` contributes to the same destination columns. When the query supplies
the output names, use its projection labels. With `read: 'postgres'`, a shorter
query fills the leading columns of an implicit `INSERT`. A partial list of names
in `CREATE VIEW` or `CREATE TABLE AS` keeps the remaining query labels.

For `UPDATE ... FROM` and `MERGE`, select a destination column. Each assignment
contributes its value dependencies. Match conditions and row filters control which
rows change. Multiple branches contribute to the same output in statement order,
and `lineage(null, sql)` lists columns in first-assignment order. Supply a target
schema for a positional `MERGE INSERT VALUES` clause.

```ts
const merge = `MERGE INTO customers AS d USING profiles AS p ON d.id = p.id
  WHEN MATCHED THEN UPDATE SET email = p.email
  WHEN NOT MATCHED THEN INSERT (id, email) VALUES (p.id, p.backup_email)`;
console.log(lineage('email', merge).leaves);
// [ 'profiles.email', 'profiles.backup_email' ]
```

Use `dbtQuery` with a model's unique ID and a compiled manifest from dbt Core or
`dbt-typescript`. It returns the SQL, the adapter's dialect when present, and the
upstream SQL models reachable through the model's refs.

```ts
import { readFile } from 'node:fs/promises';
import { dbtQuery, lineage } from 'sqlglot-typescript';

const manifest = JSON.parse(await readFile('target/manifest.json', 'utf8'));
const { sql, ...options } = dbtQuery(manifest, 'model.trade.report');
console.log(lineage('total', sql, options).leaves);
```

Ephemeral models appear inline as CTEs. Seeds, snapshots, sources, and models
whose SQL is absent stay visible as physical inputs. Supply `read` for a custom
adapter and `schema` to expand wildcards. Relation keys accept SQL quoting, so
`raw."orders.main"` and `raw.orders.main` identify distinct inputs. Each
analysis shares the definition of a model across repeated refs.

The [dbt and OpenLineage example](../examples/dbt-openlineage.mjs) compiles a
two-model project and traces a customer `MERGE` through a quoted alias back to
`raw.profiles`. The OpenLineage SDK validates a job event with a `columnLineage`
facet. Both branches use `email`, so it appears once alongside `backup_email`
in the output field's inputs.

With built checkouts of `dbt-typescript`, `openlineage-typescript` and
`sqlglot-typescript` under one parent directory, run the example locally from
the SQLGlot checkout. The optional argument points to another directory
containing the first two checkouts.

```sh
node examples/dbt-openlineage.mjs
```

With a schema, `buildScope` and `lineage` count individual columns in a wildcard. Ordinary unions align columns by position. `UNION BY NAME` matches each output to the branches that supply its name. A numeric position also distinguishes columns with repeated labels.

```ts
const sql = 'SELECT * FROM current_orders UNION ALL SELECT * FROM archived_orders';
const schema = { current_orders: ['id', 'total'], archived_orders: ['order_id', 'amount'] };
console.log(lineage(1, sql, { schema }).leaves);
// [ 'current_orders.total', 'archived_orders.amount' ]
```

`qualify` resolves columns against source aliases. `optimize` applies qualification when a schema is given, then simplifies arithmetic and predicates. Set `expandStars: false` to keep wildcard projections. `validate: false` allows unresolved references during exploratory analysis.

For `INSERT ... SELECT` and `CREATE ... AS SELECT`, qualification and optimization return the whole statement. A CTE's declared column names take precedence over the names inside its query.

When translating `QUALIFY` to SQLite, a query like
`SELECT t.*, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM t QUALIFY rn = 1`
returns each input column and the rank once, in projection order. Supply a
schema to hide a window expression used only in the filter. The executor can
also infer the names from the input rows.

For MySQL, T-SQL and Fabric, `ORDER BY 2 NULLS LAST` checks the second output
expression for nulls and keeps the sort position. Supply a schema when a
wildcard determines that position. Project parameters and volatile functions
in a subquery so the outer query can sort a stable value. Set
`unsupportedLevel: 'raise'` to flag cases that need an explicit projection.

## Execution

```ts
import { execute } from 'sqlglot-typescript/executor';

const rows = execute('SELECT id FROM events WHERE id >= ? ORDER BY id', {
  tables: { events: [{ id: 1 }, { id: 2 }] },
  parameters: [2],
});
// [{ id: 2 }]
```

Use the full table path as the input key for both `execute` and `executeRows`.
This lets one query compare tables with the same name in different schemas.
Catalog paths such as `warehouse.sales.orders` work the same way.

```ts
const changes = execute(
  'SELECT s.id, s.amount - a.amount AS delta FROM sales.orders s JOIN archive.orders a ON s.id = a.id',
  { tables: { 'sales.orders': [{ id: 2, amount: 25 }], 'archive.orders': [{ id: 2, amount: 7 }] } },
);
// [{ id: 2, delta: 18 }]
```

Use unique aliases for object rows. For example, `SELECT o.id AS order_id, r.id AS receipt_id` keeps both keys in a left join. `execute` raises `UnsupportedError` when two values would share an object key. Node.js 22.15 checks the first result row and returns `[]` for empty results. Runtimes with SQLite column metadata check the projection before execution.

For reports with repeated column names, `executeRows` keeps each value in projection order. Use a Node.js runtime with SQLite array results, such as Node.js 22.16+ or 24+.

```ts
import { executeRows } from 'sqlglot-typescript/executor';

const result = executeRows('SELECT o.id, r.id FROM orders o LEFT JOIN receipts r ON r.id = o.id ORDER BY o.id', {
  tables: { orders: [{ id: 1 }, { id: 2 }], receipts: [{ id: 2 }] },
});
// { columns: ['id', 'id'], rows: [[1, null], [2, 2]] }
```

SQLite translations of DuckDB `UNION BY NAME` align the columns in their first-seen order and fill missing fields with `NULL`. Give computed expressions unique aliases and supply a schema for table wildcards. The executor can also infer those column names from input rows.

Use `EXCEPT ALL` to find missing copies of a row and `INTERSECT ALL` to count shared copies.
For example, three matching rows on the left and two on the right yield one difference and
two matches. SQLite 3.35+ translations materialize each input, number equal rows and compare
those numbers along with the original values. Columns match by position, including `NULL`s.
Give computed outputs on the left an alias and supply a schema for table wildcards.
DuckDB input with known integer and text columns uses text for comparison. Supply types in
the schema for table columns. For other mixed types, cast both sides to the same type and
use matching collations.

For inline data, a `VALUES` alias list assigns names by position. SQLite translations preserve those names and the order of bound values.

```ts
const items = execute('SELECT sku FROM (VALUES (?, 2), (?, 1)) AS v(sku, qty) ORDER BY qty', {
  read: 'duckdb',
  parameters: ['apple', 'pear'],
});
// [{ sku: 'pear' }, { sku: 'apple' }]
```

The optional Node entry point uses a fresh SQLite database for each call. It accepts a single query. Supply a schema for empty tables and `readBigInts: true` for exact integer results. SQLite defines execution semantics, available SQL functions and data conversions. Use trusted SQL and bind values through `parameters`.
