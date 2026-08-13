// Tests for the LLM abstraction (src/agent/llm.js): conversation state, role
// switching, tool schema declaration, tool_call surfacing, tool_result
// handling, and streaming vs non-streaming completions against a fake
// transport.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Conversation } from '../src/agent/llm.js';

// Records requests and returns scripted responses (object or async iterable).
function fakeTransport(scripted) {
  const calls = [];
  const transport = async (request) => {
    calls.push(request);
    const next = scripted.shift();
    if (typeof next === 'function') return next(request);
    return next;
  };
  transport.calls = calls;
  return transport;
}

// Async iterable of pre-decoded streaming chunks.
function streamOf(deltas) {
  return (async function* () {
    for (const d of deltas) yield d;
  })();
}

test('starts with a system message when a system prompt is provided', () => {
  const convo = new Conversation({ transport: fakeTransport([]), system: 'You are terse.' });
  const msgs = convo.messages;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[0].content, 'You are terse.');
});

test('user() and assistant() append messages with correct roles', () => {
  const convo = new Conversation({ transport: fakeTransport([]) });
  convo.user('hello');
  convo.assistant('hi there');
  convo.user('bye');
  assert.deepEqual(
    convo.messages.map((m) => m.role),
    ['user', 'assistant', 'user']
  );
  assert.equal(convo.messages[2].content, 'bye');
});

test('send() posts the conversation and appends the assistant reply', async () => {
  const transport = fakeTransport([
    { choices: [{ message: { role: 'assistant', content: 'the answer is 42' } }] },
  ]);
  const convo = new Conversation({ transport, model: 'test-model', system: 'sys' });
  convo.user('what is the answer?');

  const reply = await convo.send();

  assert.equal(reply.content, 'the answer is 42');
  assert.equal(convo.messages.at(-1).role, 'assistant');
  assert.equal(convo.messages.at(-1).content, 'the answer is 42');
  const req = transport.calls[0];
  assert.equal(req.model, 'test-model');
  assert.equal(req.stream, false);
  assert.deepEqual(req.messages.map((m) => m.role), ['system', 'user']);
});

test('stream() yields incremental text deltas and accumulates final content', async () => {
  const transport = fakeTransport([
    streamOf([
      { choices: [{ delta: { role: 'assistant', content: 'Hel' } }] },
      { choices: [{ delta: { content: 'lo ' } }] },
      { choices: [{ delta: { content: 'world' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]),
  ]);
  const convo = new Conversation({ transport });
  convo.user('greet');

  const seen = [];
  let final;
  for await (const ev of convo.stream()) {
    if (ev.type === 'text') seen.push(ev.delta);
    if (ev.type === 'done') final = ev.message;
  }

  assert.deepEqual(seen, ['Hel', 'lo ', 'world']);
  assert.equal(final.content, 'Hello world');
  assert.equal(convo.messages.at(-1).content, 'Hello world');
  assert.equal(transport.calls[0].stream, true);
});

test('tools are advertised in the request as OpenAI function schema', async () => {
  const transport = fakeTransport([
    { choices: [{ message: { role: 'assistant', content: 'ok' } }] },
  ]);
  const convo = new Conversation({
    transport,
    tools: [
      {
        name: 'run_sql',
        description: 'Run a read-only SQL query',
        parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
      },
    ],
  });
  convo.user('go');
  await convo.send();

  const req = transport.calls[0];
  assert.equal(req.tools.length, 1);
  assert.equal(req.tools[0].type, 'function');
  assert.equal(req.tools[0].function.name, 'run_sql');
  assert.equal(req.tools[0].function.description, 'Run a read-only SQL query');
  assert.deepEqual(req.tools[0].function.parameters.required, ['sql']);
});

test('send() surfaces tool calls with parsed arguments and persists the turn', async () => {
  const transport = fakeTransport([
    {
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'run_sql', arguments: '{"sql":"SELECT 1"}' },
              },
            ],
          },
        },
      ],
    },
  ]);
  const convo = new Conversation({ transport });
  convo.user('count rows');

  const reply = await convo.send();

  assert.equal(reply.toolCalls.length, 1);
  assert.equal(reply.toolCalls[0].name, 'run_sql');
  assert.deepEqual(reply.toolCalls[0].arguments, { sql: 'SELECT 1' });
  assert.equal(convo.messages.at(-1).role, 'assistant');
  assert.ok(convo.messages.at(-1).tool_calls);
});

test('toolResult() appends a tool message linked by tool_call_id', () => {
  const convo = new Conversation({ transport: fakeTransport([]) });
  convo.toolResult('call_1', { row_count: 5 });
  const msg = convo.messages.at(-1);
  assert.equal(msg.role, 'tool');
  assert.equal(msg.tool_call_id, 'call_1');
  assert.equal(typeof msg.content, 'string');
  assert.deepEqual(JSON.parse(msg.content), { row_count: 5 });
});

test('a full tool round-trip carries the tool result into the second completion', async () => {
  const transport = fakeTransport([
    {
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'run_sql', arguments: '{}' } },
            ],
          },
        },
      ],
    },
    { choices: [{ message: { role: 'assistant', content: 'there are 5 rows' } }] },
  ]);
  const convo = new Conversation({ transport });
  convo.user('how many rows?');

  const first = await convo.send();
  assert.equal(first.toolCalls[0].name, 'run_sql');
  convo.toolResult('c1', { row_count: 5 });
  const second = await convo.send();

  assert.equal(second.content, 'there are 5 rows');
  const req2 = transport.calls[1];
  assert.ok(req2.messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'));
});
