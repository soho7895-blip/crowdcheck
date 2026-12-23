// A small D1-compatible wrapper around sql.js, so the same Worker code runs on Netlify.
// Only the parts of the D1 API that src/worker.ts uses are implemented.
import type { Database, SqlValue } from "sql.js";

type Param = string | number | boolean | null | undefined;

function toSql(v: Param): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

export class SqlJsStatement {
  constructor(
    private db: SqlJsD1,
    readonly sql: string,
    readonly params: SqlValue[] = [],
  ) {}

  bind(...values: Param[]): SqlJsStatement {
    return new SqlJsStatement(this.db, this.sql, values.map(toSql));
  }

  private rows(): Record<string, SqlValue>[] {
    const stmt = this.db.raw.prepare(this.sql);
    try {
      stmt.bind(this.params);
      const out: Record<string, SqlValue>[] = [];
      while (stmt.step()) out.push(stmt.getAsObject());
      return out;
    } finally {
      stmt.free();
    }
  }

  private exec() {
    const total = () => Number(this.db.raw.exec("SELECT total_changes()")[0].values[0][0]);
    const before = total();
    const results = this.rows();
    const changes = total() - before;
    if (changes > 0) this.db.dirty = true;
    const last = this.db.raw.exec("SELECT last_insert_rowid()")[0].values[0][0];
    return { results, changes, last_row_id: Number(last ?? 0) };
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const r = this.exec().results[0];
    if (!r) return null;
    return (column ? r[column] : r) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    const r = this.exec();
    return { results: r.results as T[], success: true, meta: { changes: r.changes } };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const r = this.exec();
    return { success: true, meta: { changes: r.changes, last_row_id: r.last_row_id } };
  }
}

export class SqlJsD1 {
  dirty = false;
  constructor(readonly raw: Database) {}

  prepare(sql: string): SqlJsStatement {
    return new SqlJsStatement(this, sql);
  }

  async batch(statements: SqlJsStatement[]) {
    this.raw.exec("BEGIN");
    try {
      const out = [];
      for (const s of statements) out.push(await s.all());
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }
}
