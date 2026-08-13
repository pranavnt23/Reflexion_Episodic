// Express server: static UI + SSE endpoint that streams Reflexion progress
// events and the final answer.

import express from 'express';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Executor } from '../agent/executor.js';
import { openaiTransport } from '../agent/llm.js';
import { mockTransport } from '../agent/mock-transport.js';
import { ReflexionAgent } from '../agent/reflexion.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');
const config = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'));

const dbPath = path.resolve(root, config.database.path);
const executor = new Executor({
  path: dbPath,
  queryTimeoutMs: config.database.queryTimeoutMs,
  maxPreviewRows: config.database.maxPreviewRows,
  maxDisplayRows: config.database.maxDisplayRows,
});
const transport = config.llm.mock ? mockTransport() : openaiTransport(config.llm);
const agent = new ReflexionAgent({ transport, executor, config });

const app = express();
app.use(express.json());
app.use(express.static(path.join(root, 'public')));

app.get('/api/schema', (_req, res) => {
  res.json({ summary: config.schema.summary, model: config.llm.model, mock: !!config.llm.mock });
});

// SSE stream of the Reflexion loop. Each event: `data: <json>\n\n`.
// `q` is the latest user message; `history` is an optional JSON-encoded array
// of prior turns [{role, content}] for follow-up resolution and context.
app.get('/api/ask', async (req, res) => {
  const question = String(req.query.q ?? '').trim();
  if (!question) {
    res.status(400).json({ error: 'missing question' });
    return;
  }

  let history = [];
  if (req.query.history) {
    try {
      const parsed = JSON.parse(String(req.query.history));
      if (Array.isArray(parsed)) {
        history = parsed
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }))
          .slice(-12);
      }
    } catch {
      /* ignore malformed history */
    }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);

  const closed = { aborted: false };
  req.on('close', () => { closed.aborted = true; });

  try {
    for await (const event of agent.run(question, history)) {
      if (closed.aborted) break;
      send(event);
    }
  } catch (err) {
    send({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

const port = config.server.port;
app.listen(port, () => {
  console.log(`Reflexion SQL agent on http://localhost:${port}  (model: ${config.llm.model})`);
});
