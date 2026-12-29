// Minimal Cloudflare D1 stand-in backed by node:sqlite, for local development and tests.
import { DatabaseSync } from 'node:sqlite';

const plain = (row) => (row ? { ...row } : null);

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, params);
  }
  execute() {
    const statement = this.db.prepare(this.sql);
    const results = statement.columns().length ? statement.all(...this.params).map(plain) : (statement.run(...this.params), []);
    const { changes } = this.db.prepare('SELECT changes() AS changes').get();
    return { success: true, results, meta: { changes } };
  }
  async first() {
    return this.execute().results[0] ?? null;
  }
  async all() {
    return this.execute();
  }
  async run() {
    return this.execute();
  }
}

export class LocalD1 {
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
  }
  prepare(sql) {
    return new Statement(this.db, sql);
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      const results = statements.map((statement) => statement.execute());
      this.db.exec('COMMIT');
      return results;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
