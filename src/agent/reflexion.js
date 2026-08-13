// Reflexion orchestrator: Actor -> Executor -> (sanity + Evaluator) ->
// Reflector -> Memory, retried up to maxTrials. Yields step events for the
// progress stream and streams the final answer on success.

import { Conversation } from './llm.js';
import {
  routerPrompt,
  chatSystemPrompt,
  chatUserPrompt,
  actorSystemPrompt,
  actorUserPrompt,
  evaluatorPrompt,
  reflectorPrompt,
  formatterSystemPrompt,
  formatterUserPrompt,
  emptyProbePrompt,
  emptyVerdictPrompt,
  emptyAnswerSystemPrompt,
  emptyAnswerUserPrompt,
  sanityCheck,
  extractSql,
  extractJson,
} from './prompts.js';

export class ReflexionAgent {
  // deps: { transport, executor, config }
  constructor({ transport, executor, config }) {
    this.transport = transport;
    this.executor = executor;
    this.config = config;
  }

  #convo(system) {
    const { model, temperature } = this.config.llm;
    return new Conversation({ transport: this.transport, model, temperature, system });
  }

  // Classify the message as an answerable data question or conversational, and
  // resolve follow-ups into a standalone question using history. Defaults to
  // 'sql' with the raw question if the classifier output is unparseable.
  async #route(question, history) {
    const convo = this.#convo(null);
    convo.user(routerPrompt({ question, schemaSummary: this.config.schema.summary, history }));
    const reply = await convo.send();
    const json = extractJson(reply.content);
    const intent = json?.intent === 'chat' ? 'chat' : 'sql';
    const resolved = (json?.resolved_question || '').trim() || question;
    return { intent, resolved, reason: json?.reason ?? '' };
  }

  // Generate SQL (non-streaming; Actor output is internal).
  async #actSql(question, memory, lastAttempt) {
    const convo = this.#convo(actorSystemPrompt(this.config.schema.summary));
    convo.user(actorUserPrompt(question, memory, lastAttempt));
    const reply = await convo.send();
    return extractSql(reply.content);
  }

  async #evaluate(question, sql, execution, sanity) {
    const convo = this.#convo(null);
    convo.user(evaluatorPrompt({ question, schemaSummary: this.config.schema.summary, sql, execution, sanity }));
    const reply = await convo.send();
    const json = extractJson(reply.content) ?? {
      pass: false, score: 0, failure_type: 'unparseable_evaluation',
      reason: 'Evaluator did not return valid JSON.', suggested_fix: null,
    };
    return json;
  }

  async #reflect(question, sql, failure, memory) {
    const convo = this.#convo(null);
    convo.user(reflectorPrompt({ question, sql, failure, memory }));
    const reply = await convo.send();
    return reply.content.trim();
  }

  // When a query returns zero rows, probe whether the filtered entity exists at
  // all. Returns { cause: 'absent'|'query_error', explanation, candidates,
  //   probeSql, probeRows }. A correct-but-empty result ('absent') means the SQL
  // was fine and the domain data simply is not present.
  async #diagnoseEmpty(question, sql) {
    const probeConvo = this.#convo(null);
    probeConvo.user(emptyProbePrompt({ question, schemaSummary: this.config.schema.summary, sql }));
    const probeSql = extractSql((await probeConvo.send()).content);
    const probe = this.executor.run(probeSql);
    const probeRows = probe.executed ? probe.rowsPreview : [];

    const verdictConvo = this.#convo(null);
    verdictConvo.user(emptyVerdictPrompt({ question, sql, probeSql, probeRows }));
    const json = extractJson((await verdictConvo.send()).content) ?? { cause: 'query_error', explanation: '', candidates: [] };
    return {
      cause: json.cause === 'absent' ? 'absent' : 'query_error',
      explanation: json.explanation ?? '',
      candidates: Array.isArray(json.candidates) ? json.candidates : [],
      probeSql,
      probeRows,
      probeExecuted: probe.executed,
    };
  }

  // Drive the loop. Yields progress events; on success also streams the answer.
  // Event shapes: { type, trial?, ... }.
  // Drive the loop. `history` is prior turns [{role, content}] for context.
  // Yields progress events; on success also streams the answer.
  async *run(question, history = []) {
    const { maxTrials, memorySize } = this.config.reflexion;
    const memory = [];
    let lastAttempt = null;

    yield { type: 'start', question, maxTrials };

    // Route greetings / off-topic / meta messages to a conversational reply
    // instead of forcing them through the SQL loop. Also resolves follow-ups.
    yield { type: 'router_start' };
    const route = await this.#route(question, history);
    yield { type: 'router', intent: route.intent, resolved: route.resolved, reason: route.reason };

    if (route.intent === 'chat') {
      yield { type: 'answer_start', mode: 'chat' };
      const convo = this.#convo(chatSystemPrompt(this.config.schema.summary));
      convo.user(chatUserPrompt(question, history));
      let answer = '';
      for await (const ev of convo.stream()) {
        if (ev.type === 'text') { answer += ev.delta; yield { type: 'answer_delta', delta: ev.delta }; }
        if (ev.type === 'done') yield { type: 'answer_done', answer: ev.message.content };
      }
      yield { type: 'done', success: true, mode: 'chat', trials: 0, answer };
      return;
    }

    // From here the SQL loop uses the standalone (reference-resolved) question.
    const sqlQuestion = route.resolved;

    for (let trial = 1; trial <= maxTrials; trial++) {
      yield { type: 'trial_start', trial };

      yield { type: 'actor_start', trial };
      const sql = await this.#actSql(sqlQuestion, memory.slice(-memorySize), lastAttempt);
      yield { type: 'actor_sql', trial, sql };

      yield { type: 'executor_start', trial };
      const execution = this.executor.run(sql);
      yield {
        type: 'executor_result',
        trial,
        executed: execution.executed,
        safe: execution.safe,
        error: execution.error,
        columns: execution.columns,
        rowCount: execution.rowCount,
        rowsPreview: execution.rowsPreview,
        rows: execution.rows,
        displayTruncated: execution.displayTruncated,
        ms: execution.ms ?? null,
      };

      if (!execution.executed) {
        const failure = {
          source: 'executor',
          type: execution.safe ? 'execution_error' : 'unsafe_query',
          reason: execution.error,
          suggested_fix: null,
        };
        yield { type: 'reflector_start', trial };
        const lesson = await this.#reflect(sqlQuestion, sql, failure, memory.slice(-memorySize));
        memory.push(lesson);
        lastAttempt = { sql, reason: execution.error };
        yield { type: 'reflection', trial, lesson, failure };
        if (trial === maxTrials) break;
        yield { type: 'retry', trial: trial + 1 };
        continue;
      }

      const sanity = sanityCheck(sqlQuestion, sql, execution);
      yield { type: 'sanity', trial, flags: sanity.flags, notes: sanity.notes };

      // Zero rows can be a correct answer (the entity is absent) rather than a
      // query defect. The evaluator probes existence before the loop spends
      // trials chasing a filter that can never match.
      if (execution.rowCount === 0) {
        yield { type: 'evaluator_start', trial, phase: 'probe' };
        const diag = await this.#diagnoseEmpty(sqlQuestion, sql);

        if (diag.cause === 'absent') {
          // Correct SQL, no such data: the evaluator accepts an empty result and
          // the loop stops. Report the absence honestly.
          yield {
            type: 'evaluation', trial, pass: true, score: 1, failure_type: null,
            reason: diag.explanation || 'No matching records exist in the data; the query is correct but the requested entity is absent.',
            suggested_fix: null, empty: true, candidates: diag.candidates, probeSql: diag.probeSql,
          };
          yield { type: 'passed', trial, sql, execution, empty: true };
          yield { type: 'answer_start', trial, mode: 'empty' };
          const convo = this.#convo(emptyAnswerSystemPrompt());
          convo.user(emptyAnswerUserPrompt({ question: sqlQuestion, explanation: diag.explanation, candidates: diag.candidates }));
          let answer = '';
          for await (const ev of convo.stream()) {
            if (ev.type === 'text') { answer += ev.delta; yield { type: 'answer_delta', delta: ev.delta }; }
            if (ev.type === 'done') yield { type: 'answer_done', answer: ev.message.content };
          }
          yield {
            type: 'done', success: true, empty: true, trials: trial, sql,
            columns: execution.columns, rowCount: 0, rows: [], rowsPreview: [], displayTruncated: false,
            candidates: diag.candidates,
          };
          return;
        }

        // cause === 'query_error': the entity exists, so the empty result is a
        // real defect. Emit an evaluator failure and let the reflector fix it.
        yield {
          type: 'evaluation', trial, pass: false, score: 0.1,
          failure_type: 'empty_result', reason: diag.explanation || 'The query returned no rows even though the referenced data exists, so the filter or join is wrong.',
          suggested_fix: 'Check the filter/join against the actual stored values; the entity exists but was not matched.',
        };
        const failure = {
          source: 'evaluator', type: 'empty_result',
          reason: diag.explanation || 'Query returned no rows though the entity exists.',
          suggested_fix: 'Fix the filter/join to match the stored values.',
        };
        yield { type: 'reflector_start', trial };
        const lesson = await this.#reflect(sqlQuestion, sql, failure, memory.slice(-memorySize));
        memory.push(lesson);
        lastAttempt = { sql, reason: failure.reason };
        yield { type: 'reflection', trial, lesson, failure };
        if (trial === maxTrials) break;
        yield { type: 'retry', trial: trial + 1 };
        continue;
      }

      yield { type: 'evaluator_start', trial };
      const evalResult = await this.#evaluate(sqlQuestion, sql, execution, sanity);
      yield {
        type: 'evaluation',
        trial,
        pass: !!evalResult.pass,
        score: evalResult.score ?? null,
        failure_type: evalResult.failure_type ?? null,
        reason: evalResult.reason ?? '',
        suggested_fix: evalResult.suggested_fix ?? null,
      };

      if (evalResult.pass) {
        yield { type: 'passed', trial, sql, execution };
        yield { type: 'answer_start', trial };
        const convo = this.#convo(formatterSystemPrompt());
        convo.user(formatterUserPrompt({ question: sqlQuestion, sql, execution, history }));
        for await (const ev of convo.stream()) {
          if (ev.type === 'text') yield { type: 'answer_delta', delta: ev.delta };
          if (ev.type === 'done') yield { type: 'answer_done', answer: ev.message.content };
        }
        yield {
          type: 'done',
          success: true,
          trials: trial,
          sql,
          columns: execution.columns,
          rowCount: execution.rowCount,
          rows: execution.rows,
          rowsPreview: execution.rowsPreview,
          displayTruncated: execution.displayTruncated,
        };
        return;
      }

      const failure = {
        source: 'evaluator',
        type: evalResult.failure_type,
        reason: evalResult.reason,
        suggested_fix: evalResult.suggested_fix,
      };
      yield { type: 'reflector_start', trial };
      const lesson = await this.#reflect(sqlQuestion, sql, failure, memory.slice(-memorySize));
      memory.push(lesson);
      lastAttempt = { sql, reason: evalResult.reason };
      yield { type: 'reflection', trial, lesson, failure };
      if (trial === maxTrials) break;
      yield { type: 'retry', trial: trial + 1 };
    }

    yield {
      type: 'done',
      success: false,
      trials: maxTrials,
      lastSql: lastAttempt?.sql ?? null,
      lastReason: lastAttempt?.reason ?? 'exhausted retries',
      memory,
    };
  }
}
