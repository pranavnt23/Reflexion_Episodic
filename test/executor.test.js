// Tests for SQL safety validation and read-only execution.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateSql, Executor } from '../src/agent/executor.js';

const dbPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../india_realestate.db'
);

test('validateSql accepts a plain SELECT and strips trailing semicolon', () => {
  const r = validateSql('SELECT COUNT(*) FROM properties;');
  assert.equal(r.safe, true);
  assert.equal(r.sql.endsWith(';'), false);
});

test('validateSql accepts a WITH ... SELECT CTE', () => {
  assert.equal(validateSql('WITH x AS (SELECT 1 AS n) SELECT n FROM x').safe, true);
});

test('validateSql rejects mutating statements', () => {
  for (const q of ['DELETE FROM properties', 'DROP TABLE properties', 'UPDATE properties SET bhk=1']) {
    assert.equal(validateSql(q).safe, false, q);
  }
});

test('validateSql rejects multiple statements', () => {
  assert.equal(validateSql('SELECT 1; SELECT 2').safe, false);
});

test('validateSql rejects non-SELECT leading keyword', () => {
  assert.equal(validateSql('PRAGMA table_info(properties)').safe, false);
});

test('Executor runs a valid query and returns metadata', () => {
  const ex = new Executor({ path: dbPath });
  const res = ex.run('SELECT COUNT(*) AS n FROM properties');
  assert.equal(res.executed, true);
  assert.equal(res.rowCount, 1);
  assert.ok(res.columns.includes('n'));
  assert.ok(res.rowsPreview[0].n > 0);
  ex.close();
});

test('Executor reports a runtime error for a bad column without throwing', () => {
  const ex = new Executor({ path: dbPath });
  const res = ex.run('SELECT no_such_column FROM properties');
  assert.equal(res.executed, false);
  assert.equal(res.safe, true);
  assert.match(res.error, /no_such_column|no such column/i);
  ex.close();
});

test('Executor refuses an unsafe query before touching the database', () => {
  const ex = new Executor({ path: dbPath });
  const res = ex.run('DELETE FROM properties');
  assert.equal(res.executed, false);
  assert.equal(res.safe, false);
  ex.close();
});

test('Executor caps preview rows to maxPreviewRows', () => {
  const ex = new Executor({ path: dbPath, maxPreviewRows: 5 });
  const res = ex.run('SELECT property_id FROM properties');
  assert.equal(res.executed, true);
  assert.ok(res.rowCount > 5);
  assert.equal(res.rowsPreview.length, 5);
  ex.close();
});

test('Executor returns a larger display slice capped at maxDisplayRows and flags truncation', () => {
  const ex = new Executor({ path: dbPath, maxPreviewRows: 5, maxDisplayRows: 20 });
  const res = ex.run('SELECT property_id FROM properties');
  assert.equal(res.executed, true);
  assert.ok(res.rowCount > 20);
  assert.equal(res.rows.length, 20);
  assert.equal(res.rowsPreview.length, 5);
  assert.equal(res.displayTruncated, true);
  ex.close();
});

test('Executor does not flag truncation when all rows fit the display cap', () => {
  const ex = new Executor({ path: dbPath, maxDisplayRows: 100000 });
  const res = ex.run("SELECT city_id FROM cities");
  assert.equal(res.executed, true);
  assert.equal(res.rows.length, res.rowCount);
  assert.equal(res.displayTruncated, false);
  ex.close();
});
