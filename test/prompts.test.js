// Tests for prompt helpers: JSON/SQL extraction and rule-based sanity checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, extractSql, sanityCheck } from '../src/agent/prompts.js';

test('extractSql unwraps fenced sql blocks', () => {
  assert.equal(extractSql('```sql\nSELECT 1\n```'), 'SELECT 1');
});

test('extractSql drops leading prose before the statement', () => {
  assert.equal(extractSql('Here is the query: SELECT a FROM t'), 'SELECT a FROM t');
});

test('extractJson parses fenced or bare JSON objects', () => {
  assert.deepEqual(extractJson('```json\n{"pass":true}\n```'), { pass: true });
  assert.deepEqual(extractJson('noise {"pass":false,"score":0.5} trailing'), { pass: false, score: 0.5 });
});

test('extractJson returns null on invalid input', () => {
  assert.equal(extractJson('not json at all'), null);
});

test('sanityCheck flags a missing LIMIT/ORDER BY on a top-k question', () => {
  const { flags, notes } = sanityCheck(
    'top 5 most expensive properties in Anna Nagar',
    'SELECT PRT_ID FROM properties WHERE AREA = "Anna Nagar"',
    { executed: true, rowCount: 3, rowsPreview: [] }
  );
  assert.equal(flags.has_order_by, false);
  assert.ok(notes.some((n) => /ORDER BY/i.test(n)));
});

test('sanityCheck flags a missing aggregate on an average question', () => {
  const { flags, notes } = sanityCheck(
    'what is the average sales price in Adyar',
    'SELECT SALES_PRICE FROM properties WHERE AREA = "Adyar"',
    { executed: true, rowCount: 10, rowsPreview: [] }
  );
  assert.equal(flags.looks_like_aggregate, false);
  assert.ok(notes.some((n) => /aggregate/i.test(n)));
});

test('sanityCheck passes a well-formed aggregate query', () => {
  const { flags } = sanityCheck(
    'how many properties in Chrompet',
    'SELECT COUNT(*) FROM properties WHERE AREA IN ("Chrompet","Chrompt")',
    { executed: true, rowCount: 1, rowsPreview: [{ n: 1690 }] }
  );
  assert.equal(flags.looks_like_aggregate, true);
});

test('sanityCheck marks zero-row results as suspicious', () => {
  const { flags, notes } = sanityCheck(
    'count properties',
    'SELECT COUNT(*) FROM properties WHERE AREA = "Nowhere"',
    { executed: true, rowCount: 0, rowsPreview: [] }
  );
  assert.equal(flags.row_count_ok, false);
  assert.ok(notes.some((n) => /zero rows/i.test(n)));
});
