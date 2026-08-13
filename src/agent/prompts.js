// Prompt builders, rule-based sanity checks, and JSON extraction helpers for
// the Reflexion components (Actor, Evaluator, Reflector, Formatter).

// Extract the first JSON object from model text (tolerates code fences/prose).
export function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Strip code fences / stray prose from a model-produced SQL string.
export function extractSql(text) {
  if (!text) return '';
  const fenced = text.match(/```(?:sql)?\s*([\s\S]*?)```/i);
  let sql = (fenced ? fenced[1] : text).trim();
  const m = sql.match(/\b(WITH|SELECT)\b[\s\S]*/i);
  return (m ? m[0] : sql).trim();
}

// Deterministic shape checks driven by question keywords vs SQL structure.
export function sanityCheck(question, sql, execution) {
  const q = question.toLowerCase();
  const s = sql.toUpperCase();
  const flags = {
    has_order_by: /\bORDER\s+BY\b/.test(s),
    has_limit: /\bLIMIT\b/.test(s),
    has_group_by: /\bGROUP\s+BY\b/.test(s),
    looks_like_aggregate: /\b(AVG|SUM|COUNT|MIN|MAX)\s*\(/.test(s),
    row_count_ok: true,
    shape_ok: true,
  };

  const wantsTopK = /\b(top\s*\d+|highest|lowest|most expensive|cheapest|largest|smallest)\b/.test(q);
  const wantsAggregate = /\b(average|avg|mean|total|sum|count|how many)\b/.test(q);
  const wantsGroup = /\b(per|by|each|grouped by)\b/.test(q);

  const notes = [];
  if (wantsTopK && !flags.has_order_by) notes.push('top-k/superlative question but no ORDER BY');
  if (wantsTopK && !flags.has_limit && !/\bhighest\b|\blowest\b|\bmost\b/.test(q)) notes.push('top-k question but no LIMIT');
  if (wantsAggregate && !flags.looks_like_aggregate) notes.push('aggregate question but no aggregate function');
  if (wantsGroup && !flags.has_group_by && /\b(per|grouped by)\b/.test(q)) notes.push('grouping question but no GROUP BY');
  if (execution.executed && execution.rowCount === 0) { flags.row_count_ok = false; notes.push('query returned zero rows'); }

  return { flags, notes };
}

// Render prior conversation turns as a compact transcript for prompt context.
// history: [{ role: 'user' | 'assistant', content }]. Returns '' when empty.
export function formatHistory(history, max = 8) {
  if (!history?.length) return '';
  const recent = history.slice(-max);
  const lines = recent.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`);
  return ['Conversation so far:', ...lines].join('\n');
}

// Classify a message before the Reflexion loop runs. Decides whether the
// message is an answerable data question ("sql") or should get a conversational
// reply ("chat"): greetings, thanks, meta/help, or requests unrelated to or not
// answerable from the property database. Also resolves follow-ups ("yes",
// "that area") into a standalone question using the conversation history.
export function routerPrompt({ question, schemaSummary, history }) {
  const hist = formatHistory(history);
  return [
    'You are the front-door router for a text-to-SQL assistant that answers questions',
    'about a single Indian real-estate database. Classify the LATEST user message,',
    'using the conversation history to resolve references.',
    '',
    hist || '(no prior conversation)',
    '',
    `Latest user message: ${JSON.stringify(question)}`,
    '',
    'Steps:',
    '1. Resolve the latest message into a STANDALONE question by substituting any',
    '   references to earlier turns (e.g. "yes", "that area", "those", "the same but...").',
    '   If the user confirms a suggestion the assistant made, adopt that suggestion.',
    '2. Decide intent: "sql" ONLY if the resolved question is a concrete question',
    '   answerable by querying the properties data in the schema below; otherwise "chat"',
    '   (greetings, small talk, thanks, capability/help questions, or unanswerable/unrelated).',
    '',
    'Schema (the ONLY data available):',
    schemaSummary,
    '',
    'Return ONLY JSON:',
    '{"intent": "sql" | "chat", "resolved_question": string, "reason": string}',
  ].join('\n');
}

// System prompt for the conversational (non-SQL) reply path.
export function chatSystemPrompt(schemaSummary) {
  return [
    'You are Reflexion, a friendly assistant that answers questions about an Indian',
    'real-estate database by writing and self-checking SQL. The user has NOT asked an',
    'answerable data question, so reply conversationally in 1-3 short sentences.',
    'Use the conversation history for context (resolve follow-ups like "yes").',
    '',
    'Guidance:',
    '- Greet back briefly for greetings; acknowledge thanks succinctly.',
    '- If asked what you can do, say you answer questions about the Indian property data',
    '  (areas, sale prices, build types, commission, square footage, etc.) and invite a',
    '  specific question.',
    '- If the request is unrelated or not answerable from this database, say so politely',
    '  and steer the user toward what the data can answer.',
    '- If the user is missing information you asked for, remind them briefly what you need.',
    '- Never fabricate figures. Do not output SQL. Keep it warm and concise.',
    '',
    'Available data (for your awareness only):',
    schemaSummary,
  ].join('\n');
}

export function chatUserPrompt(question, history) {
  const hist = formatHistory(history);
  return [hist, hist ? '' : null, `Latest user message: ${question}`].filter((x) => x !== null).join('\n');
}

export function actorSystemPrompt(schemaSummary) {
  return [
    'You are an expert SQLite analyst. Convert the user question into ONE read-only SQL query.',
    'Rules:',
    '- Output SQL only. No prose, no markdown, no explanation.',
    '- Use only a single SELECT (or WITH ... SELECT) statement.',
    '- Respect EVERY constraint in the question (filters, joins, grouping, ordering, limits).',
    '- Account for the data-quality quirks described in the schema (spelling variants, typos).',
    '',
    'Database schema:',
    schemaSummary,
  ].join('\n');
}

export function actorUserPrompt(question, memory, lastAttempt) {
  const parts = [`Question: ${question}`];
  if (memory?.length) {
    parts.push('', 'Lessons from previous failed attempts (do not repeat these mistakes):');
    memory.forEach((m, i) => parts.push(`${i + 1}. ${m}`));
  }
  if (lastAttempt) {
    parts.push('', 'Your last attempt (which failed):', lastAttempt.sql, `Why it failed: ${lastAttempt.reason}`);
  }
  parts.push('', 'Return only the corrected SQL query.');
  return parts.join('\n');
}

export function evaluatorPrompt({ question, schemaSummary, sql, execution, sanity }) {
  return [
    'You are a pragmatic SQL evaluator. Judge whether the query is a REASONABLE and correct',
    'answer to the user question against this schema — as a competent analyst would accept.',
    '',
    'PASS the query if it returns the right kind of result and makes sensible choices.',
    'Only FAIL for genuine defects:',
    '- it queries the wrong table/column, or the result clearly does not match the question;',
    '- it ignores a data-quality quirk that is DOCUMENTED in the schema and relevant to the',
    '  question (e.g. filtering a locality that has documented spelling variants without',
    '  including them, or excluding a documented status/type variant it should include);',
    '- it contradicts an explicit constraint the user gave.',
    '',
    'Do NOT fail for under-specification. Many questions are casual and leave choices open.',
    'When the question is vague, accept any reasonable interpretation:',
    '- "top / best / most expensive properties" -> ranking by price (ask_price for sale,',
    '  monthly_rent for rentals, or a COALESCE of them) DESC with a LIMIT is acceptable.',
    '- Do not require the user to have specified the exact metric, tie-breaks, dedup, or',
    '  status filters unless the question stated them. Reasonable defaults are fine.',
    '- If a locality/value is NOT in the documented-variants list, treat its exact name as',
    '  correct — do NOT invent missing variants or penalize their absence.',
    '- A non-empty, on-topic result for such a question should normally PASS.',
    '',
    `User question: ${question}`,
    '',
    'Schema:',
    schemaSummary,
    '',
    'Generated SQL:',
    sql,
    '',
    'Execution result:',
    JSON.stringify({ columns: execution.columns, rowCount: execution.rowCount, rowsPreview: execution.rowsPreview.slice(0, 8) }),
    '',
    'Rule-based sanity flags:',
    JSON.stringify(sanity.flags),
    sanity.notes.length ? `Sanity notes: ${sanity.notes.join('; ')}` : '',
    '',
    'Return ONLY JSON:',
    '{"pass": boolean, "score": number (0..1), "failure_type": string|null, "reason": string, "suggested_fix": string|null}',
  ].join('\n');
}

// When a query returns zero rows, decide whether that is a genuine empty
// result (the requested entity is absent from the data) or a query defect.
// The model proposes ONE read-only probe SELECT that removes the most specific
// value filters to test whether the referenced entities exist at all.
export function emptyProbePrompt({ question, schemaSummary, sql }) {
  return [
    'A SQL query for the user question below executed successfully but returned ZERO rows.',
    'Your job: write ONE read-only SQL probe that checks whether the specific entities the',
    'user filtered on (e.g. a locality, city, agent, build type) actually EXIST in the data,',
    'independent of the other conditions.',
    '',
    'Guidance:',
    '- Remove narrow value filters and instead look up the key entity broadly.',
    '- Prefer returning candidate values so a human can see near-matches, e.g.',
    "  SELECT DISTINCT locality_name FROM localities WHERE locality_name LIKE '%malle%'.",
    '- If several entities were filtered, probe the most specific / most likely-missing one.',
    '- Output SQL only: a single SELECT/WITH statement, no prose, no markdown.',
    '',
    `User question: ${question}`,
    '',
    'Schema:',
    schemaSummary,
    '',
    'The query that returned zero rows:',
    sql,
  ].join('\n');
}

// Given the empty result and the probe outcome, classify the zero-row result.
// Returns JSON deciding whether the data is genuinely absent (stop and report)
// or the query was wrong (keep iterating).
export function emptyVerdictPrompt({ question, sql, probeSql, probeRows }) {
  return [
    'A user query returned zero rows. A probe was run to check whether the filtered',
    'entities exist in the database. Decide the cause.',
    '',
    `User question: ${question}`,
    'Original query (returned 0 rows):',
    sql,
    'Probe query:',
    probeSql,
    'Probe result rows (JSON):',
    JSON.stringify((probeRows ?? []).slice(0, 20)),
    '',
    'Decide:',
    '- "absent": the probe shows the requested entity/value does NOT exist in the data',
    '  (no matching rows, or only unrelated values). The original SQL is correct; there is',
    '  simply no such data. Include any close candidate values from the probe.',
    '- "query_error": the entity DOES exist in the probe, so the original query has a',
    '  filter/join/spelling defect that must be fixed.',
    '',
    'Return ONLY JSON:',
    '{"cause": "absent" | "query_error", "explanation": string, "candidates": string[]}',
  ].join('\n');
}

// System prompt for reporting a genuine domain-empty result to the user.
export function emptyAnswerSystemPrompt() {
  return [
    'You are a helpful data analyst. The user asked about data that does not exist in the',
    'property register. Tell them plainly and briefly that no matching records were found,',
    'name what was missing, and, if provided, suggest the closest available alternatives.',
    'Do not apologize repeatedly, do not mention SQL, spelling variants, or internal steps.',
    'Keep it to 1-2 sentences.',
  ].join('\n');
}

export function emptyAnswerUserPrompt({ question, explanation, candidates }) {
  return [
    `User question: ${question}`,
    `Finding: ${explanation}`,
    candidates?.length ? `Closest available values in the data: ${candidates.join(', ')}` : 'No close matches were found in the data.',
    '',
    'Write the brief reply for the user.',
  ].join('\n');
}

export function reflectorPrompt({ question, sql, failure, memory }) {
  return [
    'You are writing a short self-reflection for a text-to-SQL agent so its next attempt succeeds.',
    'Be concrete: name the exact missing filter, join, grouping, ordering, limit, or spelling variant.',
    'Do not repeat the whole question. Keep it under 60 words. Output the lesson text only.',
    '',
    `Question: ${question}`,
    `Failed SQL: ${sql}`,
    `Failure source: ${failure.source}`,
    `Failure type: ${failure.type ?? 'n/a'}`,
    `Reason: ${failure.reason}`,
    failure.suggested_fix ? `Suggested fix: ${failure.suggested_fix}` : '',
    memory?.length ? `Earlier lessons: ${memory.join(' | ')}` : '',
  ].join('\n');
}

export function formatterSystemPrompt() {
  return [
    'You are a data analyst presenting a final answer to a user.',
    'You are given the user request, the validated SQL, and its ACTUAL result rows.',
    'Answer using ONLY those rows. Never invent, estimate, or mention values that are',
    'not present in the provided rows.',
    '',
    'The same rows are also shown in a table in the collapsible "Executor" step, but you',
    'must still answer the request directly in prose.',
    '',
    'Length — follow the user request:',
    '- If the user asks to "list", "show all", "give the breakdown", "every", or names',
    '  specific columns, reproduce EVERY provided row (use a markdown list or table).',
    '  Do not summarize or omit rows in that case.',
    '- If the result is a single value or a few rows, state the concrete values.',
    '- Otherwise, give a short summary: the total and a genuine highlight (e.g. the true',
    '  max/min taken from the provided rows).',
    '',
    'If you were given only a subset of a larger result, say how many rows exist and that',
    'the rest are in the Executor table; never claim to list all rows when you cannot.',
    'Format numbers readably (e.g. crores/lakhs for large INR values when helpful).',
    'Do not mention SQL internals unless asked.',
  ].join('\n');
}

export function formatterUserPrompt({ question, sql, execution, history }) {
  const total = execution.rowCount;
  const rows = execution.rows ?? execution.rowsPreview ?? [];
  const provided = rows.length;
  const gaveAll = provided >= total;
  const hist = formatHistory(history, 6);
  return [
    hist || null,
    hist ? '' : null,
    `User request (this is what your answer must satisfy): ${question}`,
    `Validated SQL: ${sql}`,
    `Total rows in the result: ${total}`,
    gaveAll
      ? `All ${total} result rows are provided below — you may reproduce every one.`
      : `Only the first ${provided} of ${total} rows are provided; the full set is in the Executor table.`,
    'Columns:',
    JSON.stringify(execution.columns),
    'Result rows (JSON):',
    JSON.stringify(rows),
    '',
    'Write the final answer, honoring the length rules and the user request.',
  ].filter((x) => x !== null).join('\n');
}
