import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const migration = readFileSync(new URL('../../migrations/0001_init.sql', import.meta.url), 'utf8');

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.db, this.sql, params);
  }

  async first() {
    return this.db.prepare(this.sql).all(...this.params)[0] ?? null;
  }

  async all() {
    return {
      success: true,
      results: this.db.prepare(this.sql).all(...this.params),
      meta: { changes: 0 },
    };
  }

  async run() {
    if (/^\s*(select|with)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql)) {
      return this.all();
    }
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
    };
  }
}

export class TestD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(migration);
  }

  prepare(sql) {
    return new Statement(this.db, sql);
  }

  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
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

export function makeEnv() {
  const db = new TestD1();
  const emails = [];
  return {
    db,
    emails,
    env: {
      DB: db,
      RP_NAME: 'Renshuchess Test',
      SEND_FROM: 'login@example.test',
      TURNSTILE_SITE_KEY: '',
      TURNSTILE_SECRET: '',
      EMAIL: {
        async send(message) {
          emails.push(message);
          return { messageId: `msg_${emails.length}` };
        },
      },
    },
  };
}
