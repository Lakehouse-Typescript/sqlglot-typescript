export function key(name: string): string {
  return name.toLowerCase();
}

// DuckDB and SQLite fold ASCII letters in identifiers, including quoted ones.
export function unionKey(name: string): string {
  return name.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}
