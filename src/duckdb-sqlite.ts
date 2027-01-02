import * as e from './expression-nodes.js';
import { isPredicate } from './types.js';

type Report = (message: string) => void;

function unparen(value: e.Expression): e.Expression {
  while (value instanceof e.Paren) value = value.child('this')!;
  return value;
}

// GLOB is case-sensitive without a connection-wide PRAGMA. Quote its own
// metacharacters before introducing the two SQL wildcard equivalents.
export function duckLike(n: e.Binary, right: string, quote: (s: string) => string, report: Report) {
  const pattern = unparen(n.right);
  const escape = n.child('escape');
  if (n.findAll(e.Binary).some((item) => item.text('op') === 'COLLATE')) {
    report('DuckDB LIKE with an explicit collation requires a matching SQLite collation');
    return;
  }
  if (escape && (!(escape instanceof e.Literal) || !escape.isString || !/^[\x01-\x7f]?$/.test(escape.name))) {
    report('DuckDB LIKE requires a literal single-byte ESCAPE or an empty string in SQLite');
    return;
  }
  if (pattern instanceof e.Null) return right;
  if (!(pattern instanceof e.Literal && pattern.isString)) {
    if (escape?.name) {
      report('Supply a literal DuckDB LIKE pattern when using ESCAPE in SQLite');
      return;
    }
    return (
      'REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(' +
      right +
      ", '[', '[[]'), '*', '[*]'), '?', '[?]'), '%', '*'), '_', '?')"
    );
  }
  let glob = '';
  let escaped = false;
  for (const ch of pattern.name) {
    if (!escaped && ch === escape?.name) {
      escaped = true;
      continue;
    }
    if (!escaped && ch === '%') glob += '*';
    else if (!escaped && ch === '_') glob += '?';
    else glob += '[*?'.includes(ch) ? '[' + ch + ']' : ch;
    escaped = false;
  }
  if (escaped) {
    report('DuckDB LIKE pattern ends with its escape character');
    return;
  }
  return quote(glob);
}

const widths = new Map([
  ['TINYINT', 8],
  ['SMALLINT', 16],
  ['INT', 32],
  ['INTEGER', 32],
  ['BIGINT', 64],
]);

// DECIMAL rounds halves away from zero. Working with the digits preserves
// ties on both sides of 2^53 and values just below a half.
function roundedInteger(literal: e.Literal): bigint | undefined {
  const raw = literal.isString ? literal.name.trim() : literal.name;
  const digits = /^([+-]?)([0-9]*)(?:\.([0-9]*))?$/.exec(raw);
  if (!digits || !(digits[2] || digits[3])) return;
  const whole = digits[2]!.replace(/^0+/, '');
  const fraction = digits[3] ?? '';
  if (whole.length > 19 || (!literal.isString && whole.length + fraction.length > 38)) return;
  const magnitude = BigInt(whole) + ((fraction[0] ?? '0') >= '5' ? 1n : 0n);
  return digits[1] === '-' ? -magnitude : magnitude;
}

export function duckIntegerCast(n: e.Cast, report: Report) {
  const target = n.text('to');
  const bits = widths.get(target);
  if (!bits) return;
  let value = unparen(n.child('this')!);
  let sign = 1n;
  while (value instanceof e.Neg) {
    sign *= -1n;
    value = unparen(value.child('this')!);
  }
  if (value instanceof e.Null || isPredicate(value)) return;
  if (value instanceof e.Literal) {
    const rounded = roundedInteger(value);
    if (rounded !== undefined) {
      const result = rounded * sign;
      const limit = 1n << BigInt(bits - 1);
      if (result >= -limit && result < limit) return 'CAST(' + result + ' AS INTEGER)';
      report('DuckDB integer cast is outside the range of ' + target);
      return;
    }
  } else {
    const source = value instanceof e.Cast ? value.text('to') : value.type?.toUpperCase();
    if (source === 'BOOLEAN' || source === 'BOOL') return;
    if (source && (widths.get(source) ?? Infinity) <= bits) return;
  }
  report(
    'DuckDB integer casts in SQLite require a decimal literal, a boolean or a compatible integer input type',
  );
}

// Bind arguments once, in source order, so correlated columns, volatile
// expressions and positional parameters retain their original meaning.
export function duckSplitPart(n: e.Func, args: string[], report: Report) {
  if (args.length !== 3) {
    report('SPLIT_PART requires text, a delimiter and an integer index');
    return;
  }
  if (n.find(e.Window)) {
    report('Project window results before applying SPLIT_PART in SQLite');
    return;
  }
  const index = unparen(n.expressions[2]!);
  const magnitude = index instanceof e.Neg ? unparen(index.child('this')!) : index;
  if (magnitude instanceof e.Literal && (!magnitude.isNumber || !/^\d+$/.test(magnitude.name))) {
    report('Supply an integer SPLIT_PART index for SQLite');
    return;
  }
  // Positive indexes stop early. Negative indexes count from the end.
  return (
    '(WITH RECURSIVE _split(s, d, n) AS MATERIALIZED (VALUES (' +
    args.join(', ') +
    ')), ' +
    '_parts(i, rest, pos) AS (' +
    "SELECT 1, s, INSTR(s, d) FROM _split WHERE d <> '' AND n <> 0 " +
    'UNION ALL SELECT i + 1, SUBSTR(rest, pos + LENGTH(d)), ' +
    'INSTR(SUBSTR(rest, pos + LENGTH(d)), d) FROM _parts, _split ' +
    'WHERE pos > 0 AND (n < 0 OR i < n)) ' +
    'SELECT CASE WHEN s IS NULL OR d IS NULL OR n IS NULL THEN NULL ' +
    "WHEN n = 0 THEN '' WHEN d = '' THEN SUBSTR(s, n, 1) " +
    'ELSE COALESCE((SELECT CASE WHEN pos = 0 THEN rest ELSE SUBSTR(rest, 1, pos - 1) END ' +
    'FROM _parts WHERE i = CASE WHEN n < 0 THEN (SELECT MAX(i) FROM _parts) + 1 + n ELSE n END), ' +
    "'') END FROM _split)"
  );
}

const timeUnits = new Map<string, [string, number]>([
  ['day', ['%Y-%m-%d', 86400]],
  ['week', ['%Y-%m-%d', 86400]],
  ['hour', ['%Y-%m-%d %H:00:00', 3600]],
  ['minute', ['%Y-%m-%d %H:%M:00', 60]],
  ['second', ['%Y-%m-%d %H:%M:%S', 1]],
]);

export function duckDateDiff(n: e.Func, args: string[], report: Report) {
  const part = n.expressions[0];
  const unit = part instanceof e.Literal && part.isString ? part.name.toLowerCase() : '';
  const time = timeUnits.get(unit);
  if (args.length !== 3 || (!time && !['year', 'month', 'quarter'].includes(unit))) {
    report(n.sqlName + ' requires a supported literal date part, start and end in SQLite');
    return;
  }
  // Count calendar boundaries, including before 1970. Strip fractions before
  // SQLite can round a timestamp ending in .999999 into the next second.
  function ordinal(value: string): string {
    if (time) {
      const [format, seconds] = time;
      return "UNIXEPOCH(STRFTIME('" + format + "', SUBSTR(" + value + ', 1, 19))) / ' + seconds;
    }
    const year = 'CAST(SUBSTR(' + value + ', 1, 4) AS INTEGER)';
    if (unit === 'year') return year;
    const month = 'CAST(SUBSTR(' + value + ', 6, 2) AS INTEGER)';
    return unit === 'quarter' ? year + ' * 4 + (' + month + ' - 1) / 3' : year + ' * 12 + ' + month;
  }
  if (time || unit === 'year') {
    // Generate the start argument first to preserve the order of anonymous parameters.
    const diff = '(-(' + ordinal(args[1]!) + ') + (' + ordinal(args[2]!) + '))';
    return unit === 'week' ? '(' + diff + ' / 7)' : diff;
  }
  if (n.find(e.Window)) {
    report('Project window results before month or quarter differences in SQLite');
    return;
  }
  return (
    '(WITH _dates(a, b) AS MATERIALIZED (VALUES (' +
    args[1] +
    ', ' +
    args[2] +
    ')) SELECT ((' +
    ordinal('b') +
    ') - (' +
    ordinal('a') +
    '))' +
    ' FROM _dates)'
  );
}

export function duckBooleanCast(n: e.Cast, sql: string, report: Report) {
  const value = unparen(n.child('this')!);
  if (value instanceof e.Literal && value.isString) {
    const word = value.name.toLowerCase();
    if (['true', 't', '1', 'yes', 'y'].includes(word)) return '(1 = 1)';
    if (['false', 'f', '0', 'no', 'n'].includes(word)) return '(1 = 0)';
    report('Invalid DuckDB boolean literal');
  } else {
    const type = value instanceof e.Cast ? value.text('to') : value.type;
    if (value instanceof e.Null || isPredicate(value)) return '(' + sql + ')';
    if (
      value instanceof e.Literal ||
      (value instanceof e.Neg && unparen(value.child('this')!) instanceof e.Literal) ||
      /^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT(?:EGER)?|DOUBLE|REAL|FLOAT|BOOL(?:EAN)?|DECIMAL|NUMERIC)\b/i.test(
        type ?? '',
      )
    )
      return '((' + sql + ') <> 0)';
    report(
      'DuckDB boolean casts require a recognized string literal or a typed numeric or boolean expression',
    );
  }
  return 'CAST(' + sql + ' AS INTEGER)';
}

// Scale the two fixed-point literals together. SQLite MOD works on doubles,
// where 14.5 % 0.3 differs from the DECIMAL remainder in DuckDB.
function decimalOperand(node: e.Expression): { integer: bigint; scale: number } | undefined {
  let sign = 1n;
  node = unparen(node);
  while (node instanceof e.Neg) {
    sign = -sign;
    node = unparen(node.child('this')!);
  }
  if (node instanceof e.Add || node instanceof e.Sub || node instanceof e.Mul) {
    const a = decimalOperand(node.left),
      b = decimalOperand(node.right);
    if (!a || !b) return;
    const scale = node instanceof e.Mul ? a.scale + b.scale : Math.max(a.scale, b.scale);
    if (scale > 38) return;
    const integer =
      node instanceof e.Mul
        ? a.integer * b.integer
        : a.integer * 10n ** BigInt(scale - a.scale) +
          (node instanceof e.Sub ? -1n : 1n) * b.integer * 10n ** BigInt(scale - b.scale);
    if (integer <= -(10n ** 38n) || integer >= 10n ** 38n) return;
    return { integer: integer * sign, scale };
  }
  if (!(node instanceof e.Literal && node.isNumber)) return;
  const match = /^(\d*)(?:\.(\d*))?$/.exec(node.name);
  if (!match) return;
  const fraction = match[2] ?? '';
  const digits = match[1]! + fraction;
  if (digits.length > 38) return;
  return { integer: BigInt(digits) * sign, scale: fraction.length };
}

export function decimalRemainder(a: e.Expression, b: e.Expression, x: string, y: string, report: Report) {
  const left = decimalOperand(a),
    right = decimalOperand(b);
  if (right?.integer === 0n) {
    report('DuckDB remainder by zero requires an explicit NULLIF guard in SQLite');
    return 'NULL';
  }
  if (!left || !right) {
    const literal = left ?? right;
    if (!literal?.scale) return;
    const other = unparen(left ? b : a);
    const type = other instanceof e.Cast ? other.text('to') : other.type?.toUpperCase();
    const bits = widths.get(type ?? '');
    if (!bits) return;
    // A scaled column stays exact only while its full domain fits in an
    // SQLite signed integer. Larger products silently promote to doubles.
    const factor = 10n ** BigInt(literal.scale);
    const limit = 1n << 63n;
    if ((1n << BigInt(bits - 1)) * factor > limit || literal.integer < -limit || literal.integer >= limit) {
      report('The scaled DuckDB remainder may exceed the SQLite integer range');
      return 'MOD(' + x + ', ' + y + ')';
    }
    const scaled = '((' + (left ? y : x) + ') * ' + factor + ')';
    const operand = String(literal.integer);
    const mod = left ? operand + ' % ' + scaled : scaled + ' % ' + operand;
    return '((' + mod + ') / ' + factor + '.0)';
  }
  const scale = Math.max(left.scale, right.scale);
  if (!scale) return;
  const result =
    (left.integer * 10n ** BigInt(scale - left.scale)) % (right.integer * 10n ** BigInt(scale - right.scale));
  const digits = (result < 0n ? -result : result).toString().padStart(scale + 1, '0');
  return (result < 0n ? '-' : '') + digits.slice(0, -scale) + '.' + digits.slice(-scale);
}

export function duckScalar(n: e.Func, args: string[], report: Report) {
  const name = n.sqlName;
  if (name === 'GREATEST' || name === 'LEAST') {
    if (!args.length || n.find(e.Window) || n.find(e.AggFunc)) {
      report('Project window or aggregate results before applying ' + name + ' in SQLite');
      return;
    }
    // The scalar MAX and MIN return NULL on any NULL input. Their aggregate
    // forms ignore NULLs, and VALUES evaluates each argument exactly once.
    const aggregate = name === 'GREATEST' ? 'MAX' : 'MIN';
    return (
      '(WITH _args(v) AS MATERIALIZED (VALUES (' +
      args.join('), (') +
      ')) SELECT ' +
      aggregate +
      '(v) FROM _args)'
    );
  }
  if (['STARTS_WITH', 'PREFIX', 'CONTAINS', 'ENDS_WITH', 'SUFFIX'].includes(name)) {
    if (args.length !== 2) {
      report(name + ' needs two text operands');
      return;
    }
    const [x, y] = args;
    if (name === 'ENDS_WITH' || name === 'SUFFIX') {
      if (n.find(e.Window) || n.find(e.AggFunc)) {
        report('Project window or aggregate results before applying ' + name + ' in SQLite');
        return;
      }
      return (
        '(WITH _args(s, suffix) AS MATERIALIZED (VALUES (' +
        x +
        ', ' +
        y +
        ')) SELECT SUBSTR(s, LENGTH(s) - LENGTH(suffix) + 1, LENGTH(suffix)) = suffix COLLATE BINARY FROM _args)'
      );
    }
    return '(INSTR(' + x + ', ' + y + ') ' + (name === 'CONTAINS' ? '> 0' : '= 1') + ')';
  }
  report(name + ' requires a DuckDB-specific implementation in SQLite');
}
