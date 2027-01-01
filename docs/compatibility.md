# Compatibility and verification

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Verification results](#verification-results) · [Sibling repository snapshot](#sibling-repository-snapshot) · [Repeat the checks locally](#repeat-the-checks-locally) · [Compare DuckDB and SQLite results](#compare-duckdb-and-sqlite-results)

The reference for these checks is [SQLGlot at d6aef3e](https://github.com/tobymao/sqlglot/tree/d6aef3ee92b5dd4faf7e6f68ab02812c483a284b). The TypeScript implementation uses camelCase names, ES modules and its own class hierarchy. The default profile is generic SQL. A dialect profile selects quoting, lexical conventions and generation rules. Each check below measures a particular part of that behavior.

## Verification results

`npm test` builds the library and runs the tests in Node. The fixture files in `test/fixtures` come from SQLGlot's `tests/fixtures` at the reference commit. The [MIT license](../LICENSE-SQLGLOT) applies to both files.

| Check | Result | What it verifies |
| --- | ---: | --- |
| Identity SQL | 980 / 980 | Exact regeneration, expression serialization and parent links |
| Pretty SQL | 30 / 30 | Exact formatting and reparsing |
| Cross-dialect matrix | 1,000 / 1,000 | Ten queries × ten input profiles × ten output profiles, compared with the Python reference |
| Embedded engines | 36 / 36 | Six queries × three sibling engines × original and optimized trees, compared with SQLite rows |

Of the 980 identity examples, 202 include a text-preserving clause. These clauses retain SQL such as command arguments, storage properties and vendor options. The checks measure printed SQL. Use `exp.Var` nodes with `args.opaque` to locate these sections and `unsupportedLevel: 'raise'` for reported cross-dialect constraints.

The matrix uses PostgreSQL, MySQL, DuckDB, Spark, Trino, BigQuery, Snowflake, SQLite, T-SQL and ClickHouse profiles. It covers an aggregate, a CTE join, CASE, a window, casts, a union, scalar functions, a subquery, sorting and string literals. The [matrix script](../scripts/parity.mjs) lists the exact inputs. Vendor extensions, functions and optimizer rules have individual coverage.

## Sibling repository snapshot

On December 28, 2026, the local check collected unique SELECT and WITH string literals under 2,000 characters from each test tree. It retained inputs the reference parsed as one query. This includes SQL fragments used to construct larger statements and negative parser examples.

“Stable” counts inputs whose generated SQL produces the same text after another parse and render. “Exact” counts inputs matching the reference generator byte for byte. The engines check exercises result rows separately.

| Repository | Inputs | Stable | Exact |
| --- | ---: | ---: | ---: |
| Spark SQL | 930 | 912 | 843 |
| Trino TypeScript | 88 | 88 | 86 |
| Iceberg SQL | 903 | 885 | 857 |
| DataFusion TypeScript | 434 | 434 | 419 |
| dbt TypeScript | 523 | 521 | 445 |
| PostgreSQL database | 73 | 73 | 72 |
| MySQL database | 44 | 44 | 40 |
| ClickHouse TypeScript | 4,675 | 4,659 | 4,320 |
| Snowflake Analytics | 1 | 1 | 1 |
| **Total** | **7,671** | **7,617** | **7,083** |

The parser reports diagnostics for 54 examples, including partial SQL fragments. Among the stable queries, 534 use alternative spellings or rewrites, including ClickHouse function names, window frames and dbt template expressions. Use the engine check to compare results for shared workloads.

## Repeat the checks locally

The packaged library and `npm test` use Node.js. Run these commands from the source checkout. The optional differential checks also use Python 3 with the reference SQLGlot checkout on `PYTHONPATH`. Set `PYTHON` to select another interpreter.

```sh
npm ci
npm test
npm run test:package
PYTHONPATH=/path/to/sqlglot npm run test:parity
PYTHONPATH=/path/to/sqlglot npm run test:repos -- /path/to/repositories
npm run test:engines -- /path/to/repositories
```

Pass a file path after `npm run test:parity --` to save mismatches as JSON. Set `VERBOSE=1` to include individual parse diagnostics in the repository check. The repository root defaults to the parent directory. The engine comparison imports the local builds of `iceberg-sql`, `spark-sql` and `datafusion-typescript`, registers four in-memory events and compares the ordered results.

The package check builds a tarball, installs it offline into a fresh directory, compiles a strict TypeScript consumer and runs the CLI, AST, lineage and execution examples.

## Compare DuckDB and SQLite results

Run `npm run test:duckdb-sqlite` with an available `@duckdb/node-api` package.
Set `DUCKDB_REFERENCE` to its absolute package directory to use an existing installation.
The script compares 306 DuckDB-to-SQLite translations and six SQLite-to-DuckDB translations
over identical in-memory tables in both engines.
It compares ordered values across integer and fractional division, grouping, filtering, dates,
nullable values, wildcard projections, pattern matching, integer casts, split fields and calendar boundaries.

For DuckDB to SQLite, the following cases use built-in SQLite operations.

- `SEMI JOIN` and `ANTI JOIN` use correlated `EXISTS` and `NOT EXISTS`. Each matching or unmatched left row appears once, even when the lookup table contains duplicate keys. Use `USING (region, account)` for matching keys or qualify both sides of an `ON` predicate. Supply a schema to resolve bare column names. For a later `RIGHT` or `FULL JOIN`, put the filtering join in a CTE first.
- `DISTINCT ON` selects one row per key with `ROW_NUMBER()` and applies the final ordering and pagination to those rows. Include a unique tie-breaker in `ORDER BY` for repeatable results. Give computed outputs unique aliases and supply a schema for table wildcards. A CTE with named outputs can also provide the column names.
- Date arithmetic supports integer day offsets, date subtraction and whole intervals from years through seconds applied to dates. Calendar shifts keep the day where possible and use the last valid day in shorter months. Pass a schema for date columns. Date results use ISO text.
- Boolean casts recognize DuckDB truth and falsehood literals, predicates, and typed numeric and boolean inputs. Strict mode reports ambiguous text casts.
- Remainders retain integer precision and fold fixed-point literals with exact decimal arithmetic. A typed integer column and a fixed-point literal use scaled integers when the column range fits. Floating-point expressions use SQLite's math extension.
- `GREATEST` and `LEAST` skip nulls. `STARTS_WITH`, `ENDS_WITH`, `PREFIX`, `SUFFIX` and `CONTAINS` compare text case-sensitively. Project aggregate and window values before passing them to extrema or suffix functions.
- `LIKE` and `NOT LIKE` preserve case with `GLOB`. A literal pattern accepts a one-byte escape or `ESCAPE ''`. Bound patterns use the default wildcard rules.
- Signed integer casts round plain decimal literals exactly, including 64-bit boundaries. Predicates retain true, false and null as 1, 0 and null. Provide a schema for integer and boolean columns. Strict mode reports potential narrowing, range errors and floating-point inputs with different rounding rules.
- `SPLIT_PART` accepts a one-based integer index. Negative indexes count from the end. Empty separators use Unicode code points. Use a projected column for a window result.
- `DATE_DIFF` and `DATEDIFF` accept literal year, quarter, month, week, day, hour, minute and second units. Supply ISO calendar dates or local timestamps in years 0001 through 9999. Week differences use whole seven-day periods between the two dates.

When translating from DuckDB, `/` uses a real numerator on SQLite. Use `NULLIF(divisor, 0)` for a
portable null result at zero. SQLite evaluates `//` translations using the stored operand types.
Supply an integer schema for columns stored as integers. For the reverse translation, a schema
helps identify integer division. SQLite zero divisors keep their null results in DuckDB. Set `unsupportedLevel: 'raise'` to catch ambiguous operand types,
calendar units that need conversion and wildcard modifiers that need column names.

```ts
const [sql] = transpile('SELECT region, SUM(cents) / SUM(qty) AS mean FROM orders GROUP BY ALL ORDER BY ALL', {
  read: 'duckdb', write: 'sqlite', unsupportedLevel: 'raise',
});
```

Use ISO calendar values for SQLite date handling. The supported truncation units run
from year through second, with day precision for BigQuery DATE values. Pass a schema
to expand `* EXCLUDE` and `* REPLACE` for SQLite.
