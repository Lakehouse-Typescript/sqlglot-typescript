export enum ErrorLevel {
  IGNORE = 'ignore',
  WARN = 'warn',
  RAISE = 'raise',
  IMMEDIATE = 'immediate',
}

export interface Diagnostic {
  description: string;
  line: number;
  col: number;
  start: number;
  end: number;
  startContext: string;
  highlight: string;
  endContext: string;
}

export class SqlglotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ParseError extends SqlglotError {
  readonly errors: Diagnostic[];
  constructor(description: string, sql: string, start: number, end = start + 1) {
    end = Math.min(end, sql.length);
    const prefix = sql.slice(0, start);
    const line = prefix.split('\n').length;
    const col = Array.from(prefix.slice(prefix.lastIndexOf('\n') + 1)).length + 1;
    const startContext = prefix.slice(-100);
    const highlight = sql.slice(start, end);
    const endContext = sql.slice(end, end + 100);
    super(`${description}. Line ${line}, Col: ${col}.\n  ${startContext}${highlight}${endContext}`);
    this.errors = [{ description, line, col, start, end, startContext, highlight, endContext }];
  }
}
export class TokenError extends ParseError {}
export class UnsupportedError extends SqlglotError {}
export class DialectError extends SqlglotError {}
export class OptimizeError extends SqlglotError {}
export class SchemaError extends SqlglotError {}
