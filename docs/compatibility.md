# Compatibility and verification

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

On December 27, 2026, the local check collected unique SELECT and WITH string literals under 2,000 characters from each test tree. It retained inputs the reference parsed as one query. This includes SQL fragments used to construct larger statements and negative parser examples.

“Stable” counts inputs whose generated SQL produces the same text after another parse and render. “Exact” counts inputs matching the reference generator byte for byte. The engines check exercises result rows separately.

| Repository | Inputs | Stable | Exact |
| --- | ---: | ---: | ---: |
| Spark SQL | 930 | 912 | 729 |
| Trino TypeScript | 88 | 88 | 86 |
| Iceberg SQL | 903 | 885 | 837 |
| DataFusion TypeScript | 433 | 433 | 417 |
| dbt TypeScript | 523 | 521 | 445 |
| PostgreSQL database | 70 | 70 | 69 |
| MySQL database | 42 | 42 | 38 |
| ClickHouse TypeScript | 4,674 | 4,658 | 4,291 |
| Snowflake Analytics | 1 | 1 | 1 |
| **Total** | **7,664** | **7,610** | **6,913** |

The parser reports diagnostics for 54 incomplete or malformed examples. Among the stable queries, 697 have different output spellings or rewrites. Examples include Spark parameter syntax, VALUES formatting and ClickHouse function spellings. Use the engine check to compare results for shared workloads.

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
