// OpenAI-compatible chat-completions abstraction.
// Conversation manages message history, role switching, tool schema
// declaration, tool_call surfacing, tool_result submission, and both
// streaming and non-streaming completions. The network transport is injected.

// HTTP transport for a /chat/completions endpoint. Returns parsed JSON for
// non-streaming requests, or an async iterable of decoded SSE chunks when
// request.stream is true. Uses a long per-request timeout and retries
// transient connect failures (undici's default 10s connect timeout can trip
// on a slow first handshake to a remote gateway).
export function openaiTransport({ baseUrl, apiKey, maxRetries = 3, timeoutMs = 300_000 }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  return async function transport(request) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 500)}`);
        }
        if (!request.stream) return res.json();
        return parseSSE(res.body);
      } catch (err) {
        lastErr = err;
        const code = err?.cause?.code ?? err?.code;
        const transient =
          code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ECONNRESET' || code === 'ECONNREFUSED';
        if (!transient || attempt === maxRetries) throw err;
      }
    }
    throw lastErr;
  };
}

// Decode an SSE byte stream into JSON delta chunks; terminates on [DONE].
async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        yield JSON.parse(payload);
      } catch {
        // skip keep-alive / partial frames
      }
    }
  }
}

// Map a friendly tool definition to the OpenAI function schema.
function toToolSchema(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  };
}

// Normalize API tool_calls into { id, name, arguments } with parsed arguments.
function normalizeToolCalls(toolCalls) {
  if (!toolCalls?.length) return [];
  return toolCalls.map((tc) => {
    let args = {};
    try {
      args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch {
      args = { _raw: tc.function?.arguments };
    }
    return { id: tc.id, name: tc.function?.name, arguments: args };
  });
}

export class Conversation {
  // opts: { transport, model?, system?, temperature?, tools? }
  constructor({ transport, model, system, temperature, tools } = {}) {
    if (typeof transport !== 'function') {
      throw new Error('Conversation requires a transport function');
    }
    this.transport = transport;
    this.model = model;
    this.temperature = temperature;
    this.tools = tools ?? [];
    this.messages = [];
    if (system) this.messages.push({ role: 'system', content: system });
  }

  system(content) {
    this.messages.push({ role: 'system', content });
    return this;
  }

  user(content) {
    this.messages.push({ role: 'user', content });
    return this;
  }

  assistant(content) {
    this.messages.push({ role: 'assistant', content });
    return this;
  }

  // Append a tool result linked to a prior tool_call id; objects are serialized.
  toolResult(toolCallId, result) {
    const content = typeof result === 'string' ? result : JSON.stringify(result);
    this.messages.push({ role: 'tool', tool_call_id: toolCallId, content });
    return this;
  }

  // messages is snapshotted so the request is immune to later mutation.
  #buildRequest(stream) {
    const req = {
      model: this.model,
      messages: this.messages.slice(),
      stream,
    };
    if (this.temperature != null) req.temperature = this.temperature;
    if (this.tools.length) req.tools = this.tools.map(toToolSchema);
    return req;
  }

  // One completion. Persists the assistant reply; returns { content, toolCalls }.
  async send() {
    const response = await this.transport(this.#buildRequest(false));
    const message = response.choices?.[0]?.message ?? {};
    const toolCalls = normalizeToolCalls(message.tool_calls);

    const persisted = { role: 'assistant', content: message.content ?? null };
    if (message.tool_calls?.length) persisted.tool_calls = message.tool_calls;
    this.messages.push(persisted);

    return { content: message.content ?? '', toolCalls };
  }

  // One streaming completion. Yields:
  //   { type: 'text', delta }
  //   { type: 'tool_calls', toolCalls }
  //   { type: 'done', message: { content, toolCalls } }
  // Persists the assembled assistant reply.
  async *stream() {
    const iterable = await this.transport(this.#buildRequest(true));
    let content = '';
    const toolAcc = new Map(); // index -> { id, name, arguments }

    for await (const chunk of iterable) {
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};

      if (delta.content) {
        content += delta.content;
        yield { type: 'text', delta: delta.content };
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const acc = toolAcc.get(idx) ?? { id: undefined, name: undefined, arguments: '' };
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name = tc.function.name;
          if (tc.function?.arguments) acc.arguments += tc.function.arguments;
          toolAcc.set(idx, acc);
        }
      }
    }

    const rawToolCalls = [...toolAcc.values()].map((a) => ({
      id: a.id,
      type: 'function',
      function: { name: a.name, arguments: a.arguments },
    }));
    const toolCalls = normalizeToolCalls(rawToolCalls);

    const persisted = { role: 'assistant', content: content || null };
    if (rawToolCalls.length) {
      persisted.tool_calls = rawToolCalls;
      yield { type: 'tool_calls', toolCalls };
    }
    this.messages.push(persisted);

    yield { type: 'done', message: { content, toolCalls } };
  }
}
