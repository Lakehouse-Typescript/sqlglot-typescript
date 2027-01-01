# Features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](docs/usage.md)

| Workflow | Public entry points | Behavior |
| --- | --- | --- |
| Read SQL | `tokenize`, `parse`, `parseOne` | Multi-statement scripts, comments, Unicode positions, quoted identifiers, parameters and structured diagnostics |
| Generate SQL | `transpile`, `format`, `expression.sql` | Identifier quoting, type names, casts, dates, null ordering, array indexes, pagination, windows and aggregate filters |
| Build SQL | `select`, `column`, `table`, `func`, `cast`, `convert` | Fluent projections, joins, CTEs, predicates, grouping, ordering and limits |
| Edit trees | `exp`, `findAll`, `walk`, `transform`, `replace`, `copy`, `dump`, `Expression.load` | Class-based nodes, parent links, copy-on-transform and JSON serialization |
| Inspect dependencies | `findTables`, `buildScope`, `lineage` | CTE visibility, derived tables, aliases, joins, unions, named sources, schema-backed stars and write destinations |
| Use schemas | `MappingSchema`, `qualify`, `annotateTypes` | Nested table names, column lookup, ambiguity diagnostics, star expansion and type-aware indexing |
| Simplify SQL | `simplify`, `optimize`, `diff` | Exact integer folding, boolean identities and structural edit lists |
| Run a query | `sqlglot-typescript/executor` | In-memory SQLite tables, prepared row inserts, bound values, bigint results and isolated calls |
| Automate | `sqlglot-typescript` | SQL, JSON trees, tables, lineage and JSON parse diagnostics |

## Statement families

- Queries include SELECT, VALUES, WITH, subqueries, set operations, joins, grouping sets, window frames, QUALIFY, ORDER BY, LIMIT, OFFSET and FETCH.
- Write statements include INSERT, UPDATE, DELETE and MERGE. Column lineage follows UPDATE and MERGE assignments, INSERT destinations and declared columns in CREATE TABLE and CREATE VIEW queries.
- Schema statements include CREATE TABLE and VIEW, typed column definitions, ALTER, DROP and vendor properties.
- Commands and vendor-specific clauses can preserve text in `exp.Command` and `exp.Var` nodes. Check `args.opaque` to locate text-preserving clauses.
- Dialect extensions include Spark and Trino time travel, BigQuery qualified paths, ClickHouse aggregate parameters and settings, and dbt expression tags as placeholders.

See the [API guide](docs/api.md) and [compatibility results](docs/compatibility.md) for examples and the verification scope.
