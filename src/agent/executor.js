// SQL safety validation + read-only SQLite execution.

import Database from 'better-sqlite3';

const BLOCKED = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|GRANT)\b/i;

// Strip trailing semicolon and reject non-SELECT / multi-statement / mutating SQL.
export function validateSql(raw) {
  const sql = (raw ?? '').trim().replace(/;+\s*$/, '');
  if (!sql) return { safe: false, reason: 'empty query', sql };
  if (sql.includes(';')) return { safe: false, reason: 'multiple statements are not allowed', sql };
  if (!/^(SELECT|WITH)\b/i.test(sql)) return { safe: false, reason: 'only SELECT/WITH queries are allowed', sql };
  if (BLOCKED.test(sql)) return { safe: false, reason: 'mutating or unsafe keyword detected', sql };
  return { safe: true, reason: null, sql };
}

export class Executor {
  constructor({ path, queryTimeoutMs = 4000, maxPreviewRows = 50, maxDisplayRows = 500 }) {
    this.db = new Database(path, { readonly: true });
    this.db.pragma('query_only = ON');
    this.queryTimeoutMs = queryTimeoutMs;
    this.maxPreviewRows = maxPreviewRows;
    this.maxDisplayRows = maxDisplayRows;
  }

  // Returns { executed, safe, error, columns, rowCount, rowsPreview, rows,
  //   displayTruncated, sql, ms }.
  // - rowsPreview: small slice used inside prompts (evaluator/formatter).
  // - rows: larger slice for full display in the UI (capped at maxDisplayRows).
  run(rawSql) {
    const { safe, reason, sql } = validateSql(rawSql);
    if (!safe) {
      return { executed: false, safe: false, error: reason, columns: [], rowCount: 0, rowsPreview: [], rows: [], displayTruncated: false, sql };
    }

    const started = Date.now();
    try {
      const stmt = this.db.prepare(sql);
      this.db.setTimeout?.(this.queryTimeoutMs);
      const rows = stmt.all();
      const columns = rows.length ? Object.keys(rows[0]) : (stmt.columns?.().map((c) => c.name) ?? []);
      return {
        executed: true,
        safe: true,
        error: null,
        columns,
        rowCount: rows.length,
        rowsPreview: rows.slice(0, this.maxPreviewRows),
        rows: rows.slice(0, this.maxDisplayRows),
        displayTruncated: rows.length > this.maxDisplayRows,
        sql,
        ms: Date.now() - started,
      };
    } catch (err) {
      return {
        executed: false,
        safe: true,
        error: err.message,
        columns: [],
        rowCount: 0,
        rowsPreview: [],
        rows: [],
        displayTruncated: false,
        sql,
        ms: Date.now() - started,
      };
    }
  }

  close() {
    this.db.close();
  }
}
