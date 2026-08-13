# Reflexion SQL Agent

Text-to-SQL agent with a Reflexion outer loop over a multi-table Indian
real-estate database (`india_realestate.db`: cities, localities, agents,
properties, listings, sales). The agent drafts SQL, runs it read-only, judges
its own result, reflects on failures, and retries with memory — streaming every
step to the browser.

## Run

```bash
npm install
npm run db       # build india_realestate.db (deterministic synthetic data)
npm start        # http://localhost:3000
```

Node runtime only. The UI is plain HTML/CSS/JS in `public/` with a custom
light "analyst worksheet" theme in `public/app.css`; the final answer renders
full markdown.

## Configuration

All settings live in a single file: `config.json`.

- `server.port` — HTTP port.
- `database.*` — SQLite path, query timeout, preview row cap.
- `llm.*` — any OpenAI-compatible endpoint (`baseUrl`, `apiKey`, `model`,
  `temperature`). Works with OpenAI, Ollama, vLLM, LM Studio, etc. Configured
  here to use the `mega-hub` provider / `gpt-5.4-mini` from `~/.pi/agent/models.json`.
  The transport retries transient connect timeouts.
- `llm.mock` — set `true` to replay a scripted fail→reflect→pass run with no
  live model (used for offline UI testing).
- `reflexion.maxTrials`, `reflexion.memorySize` — retry policy and reflection
  memory window.
- `schema.summary` — schema + documented data-quality quirks passed to the
  Actor and Evaluator.

## Streaming

`GET /api/ask?q=...` returns Server-Sent Events. Two channels over one stream:

- **Progress steps**: `router_start`, `router`, `trial_start`, `actor_sql`,
  `executor_result`, `sanity`, `evaluation` (incl. the zero-row existence
  probe), `reflection`, `retry`, `passed`.
- **Final answer**: `answer_start` / `answer_delta` (token stream) /
  `answer_done`, then a terminal `done`.

## Architecture

| Layer | File | Responsibility |
|-------|------|----------------|
| LLM abstraction | `src/agent/llm.js` | OpenAI-compatible conversation: roles, tools, tool_results, streaming + non-streaming |
| Executor | `src/agent/executor.js` | SQL safety validation + read-only SQLite |
| Prompts / sanity | `src/agent/prompts.js` | prompt builders, rule-based sanity checks, JSON/SQL extraction |
| Orchestrator | `src/agent/reflexion.js` | Actor→Executor→Evaluator→Reflector loop, emits step events |
| Server | `src/server/index.js` | Express static + SSE endpoint |
| UI | `public/` | custom analyst-worksheet theme; renders the trial ledger |

## Tests

```bash
npm test        # unit tests for the agent abstraction (llm, executor, prompts)
npm run test:ui # headless-Chrome UI smoke test (requires a running server)
```

The UI smoke test replays the scripted fail→reflect→pass run deterministically
when the server is started with `llm.mock: true`; against a live model it still
validates the rendered stream structurally.

The agent abstraction was written test-first; `test/llm.test.js` fully
specifies the conversation/tool/streaming contract.
