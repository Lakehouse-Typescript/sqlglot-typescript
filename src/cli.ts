#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { dialects, findTables, lineage, parse, ParseError, transpile } from './index.js';

const help = `Usage: sqlglot-typescript [options] [SQL]

Read SQL from an argument, --file or stdin.
  -r, --read NAME      Input dialect
  -w, --write NAME     Output dialect
  -p, --pretty         Format the result
  -i, --identify       Quote identifiers
      --strict         Fail on unsupported translations
      --ast            Print expression trees as JSON
      --tables         Print referenced tables as JSON
      --lineage NAME   Print physical source columns for one projection
      --dialects       List dialect names
  -f, --file PATH      Read a UTF-8 SQL file
  -h, --help           Show this help
      --version        Print the installed version

Example:
  sqlglot-typescript --tables 'SELECT id FROM orders'`;

function main(): void {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      read: { type: 'string', short: 'r' },
      write: { type: 'string', short: 'w' },
      pretty: { type: 'boolean', short: 'p' },
      identify: { type: 'boolean', short: 'i' },
      file: { type: 'string', short: 'f' },
      help: { type: 'boolean', short: 'h' },
      strict: { type: 'boolean' },
      ast: { type: 'boolean' },
      tables: { type: 'boolean' },
      dialects: { type: 'boolean' },
      lineage: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (values.dialects) {
    console.log(dialects.join('\n'));
    return;
  }
  if (values.file && positionals.length) throw new Error('Choose one SQL input');
  if ([values.ast, values.tables, values.lineage].filter(Boolean).length > 1)
    throw new Error('Choose one output format');
  if (!values.file && !positionals.length && process.stdin.isTTY) {
    console.log(help);
    return;
  }
  const sql = positionals.length ? positionals.join(' ') : readFileSync(values.file ?? 0, 'utf8');
  const options = {
    read: values.read,
    write: values.write,
    pretty: values.pretty,
    identify: values.identify,
  };
  if (values.ast) console.log(JSON.stringify(parse(sql, options), null, 2));
  else if (values.tables) console.log(JSON.stringify([...findTables(sql, options)]));
  else if (values.lineage) console.log(JSON.stringify(lineage(values.lineage, sql, options).leaves));
  else
    console.log(
      transpile(sql, { ...options, unsupportedLevel: values.strict ? 'raise' : 'warn' }).join(';\n'),
    );
}

try {
  main();
} catch (err) {
  if (err instanceof ParseError) console.error(JSON.stringify(err.errors));
  else if (err instanceof TypeError && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS_'))
    console.error(
      `${err.message.split('. To specify a positional argument')[0]}\nRun sqlglot-typescript --help for usage.`,
    );
  else console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
