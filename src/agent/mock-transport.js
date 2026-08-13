// Deterministic mock transport for offline/UI testing. Replays a scripted
// Reflexion run (fail -> reflect -> pass) so the SSE stream and UI can be
// exercised without a live LLM. Selected when config.llm.mock is true.
//
// Heuristic: distinguishes Actor/Evaluator/Reflector/Formatter turns by
// prompt content, and returns first a naive query then a corrected one.

const NAIVE = "SELECT COUNT(*) FROM properties p JOIN localities l ON p.locality_id=l.locality_id WHERE l.locality_name = 'Whitefield'";
const FIXED = "SELECT COUNT(*) FROM properties p JOIN localities l ON p.locality_id=l.locality_id WHERE l.locality_name IN ('Whitefield','White Field','Whitefld')";

function lastUserText(messages) {
  const u = [...messages].reverse().find((m) => m.role === 'user');
  return u?.content ?? '';
}
function systemText(messages) {
  return messages.find((m) => m.role === 'system')?.content ?? '';
}

function decide(messages) {
  const sys = systemText(messages);
  const user = lastUserText(messages);

  // Empty-result probe (no system prompt): return a broad existence probe.
  if (/returned ZERO rows/i.test(user)) {
    return { kind: 'probe', content: "SELECT DISTINCT locality_name FROM localities WHERE locality_name LIKE '%White%'" };
  }
  // Empty-result verdict: the entity exists (stored as 'Whitefld'), so the
  // zero rows are a filter defect -> the reflector must fix the query.
  if (/A user query returned zero rows\. A probe was run/i.test(user)) {
    return { kind: 'verdict', content: JSON.stringify({ cause: 'query_error', explanation: "The locality 'Whitefield' exists in the data (stored as 'Whitefld'), so the zero-row result is a filter defect, not an absent entity.", candidates: ['Whitefld'] }) };
  }

  if (/front-door router/i.test(user)) {
    // Route greetings / small talk to chat; everything else to the SQL loop.
    const msg = (user.match(/Latest user message:\s*("[\s\S]*"|.*)$/m)?.[1] ?? '').toLowerCase();
    const isChat = /\b(hi|hey|hello|thanks|thank you|who are you|what can you do|help)\b/.test(msg)
      || /capital of|weather|joke/.test(msg);
    const resolved = msg.replace(/^"|"$/g, '');
    return { kind: 'router', content: JSON.stringify({ intent: isChat ? 'chat' : 'sql', resolved_question: resolved, reason: 'mock router' }) };
  }
  if (/\bReflexion\b/.test(sys) && /reply conversationally/i.test(sys)) {
    return { kind: 'chat', content: 'Hi! I answer questions about the Indian property data — ask me about cities, localities, sale prices, agents, or listings.' };
  }

  if (/expert SQLite analyst/i.test(sys)) {
    // Actor: naive on first attempt (no memory), fixed once a lesson exists.
    const hasMemory = /Lessons from previous/i.test(user);
    return { kind: 'actor', content: '```sql\n' + (hasMemory ? FIXED : NAIVE) + '\n```' };
  }
  if (/pragmatic SQL evaluator/i.test(user)) {
    const genSql = (user.match(/Generated SQL:\n([\s\S]*?)\n\nExecution/i)?.[1] ?? '').trim();
    const usesAllVariants = /White Field/i.test(genSql) && /Whitefld/i.test(genSql);
    if (usesAllVariants) {
      return { kind: 'eval', content: JSON.stringify({ pass: true, score: 0.97, failure_type: null, reason: 'All spelling variants of Whitefield are counted.', suggested_fix: null }) };
    }
    return { kind: 'eval', content: JSON.stringify({ pass: false, score: 0.55, failure_type: 'missing_filter', reason: "Only 'Whitefield' is matched; the variants 'White Field'/'Whitefld' are excluded, undercounting the result.", suggested_fix: "Use locality_name IN (...) with all spelling variants." }) };
  }
  if (/self-reflection/i.test(user)) {
    return { kind: 'reflect', content: "I only matched locality_name = 'Whitefield' and missed the variants. Next time use locality_name IN ('Whitefield','White Field','Whitefld') to include all spellings." };
  }
  if (/final answer/i.test(user) || /data analyst/i.test(sys)) {
    return { kind: 'answer', content: 'There are 77 properties in Whitefield once all spelling variants (Whitefield, White Field, Whitefld) are counted together.' };
  }
  return { kind: 'unknown', content: 'ok' };
}

async function* streamString(text) {
  const words = text.match(/\S+\s*/g) ?? [text];
  for (const w of words) {
    await new Promise((r) => setTimeout(r, 18));
    yield { choices: [{ delta: { content: w } }] };
  }
  yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
}

export function mockTransport() {
  return async function transport(request) {
    const { content } = decide(request.messages);
    if (request.stream) return streamString(content);
    await new Promise((r) => setTimeout(r, 120));
    return { choices: [{ message: { role: 'assistant', content } }] };
  };
}
