// Chat client for the Reflexion agent. Each question appends a user message and
// an assistant turn; the SSE stream drives collapsible step accordions
// (Actor / Executor / Evaluator / Reflector) and the streamed final answer.

const $ = (s, r = document) => r.querySelector(s);

const app = $('.app');
const thread = $('#thread');
const form = $('#ask-form');
const qInput = $('#q');
const askBtn = $('#ask-btn');
const welcome = $('#welcome');

const userTpl = $('#msg-user-tpl');
const asstTpl = $('#msg-assistant-tpl');
const stepTpl = $('#step-tpl');

const SQL_KW = /\b(SELECT|FROM|WHERE|GROUP BY|ORDER BY|LIMIT|HAVING|AND|OR|IN|NOT|IS|NULL|AS|WITH|CASE|WHEN|THEN|ELSE|END|COUNT|AVG|SUM|MIN|MAX|ROUND|DISTINCT|DESC|ASC|ON|JOIN|LEFT|INNER|OUTER|UNION)\b/gi;

function esc(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
function highlightSql(sql) {
  return esc(sql)
    .replace(/('[^']*')/g, '<span class="sql-str">$1</span>')
    .replace(SQL_KW, (m) => `<span class="sql-kw">${m}</span>`);
}
// Inline markdown: escape HTML, then code / link / bold / italic / strike.
function renderInlineMd(text) {
  let s = esc(text);
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });
  s = s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => `<code>${codes[+i]}</code>`);
  return s;
}

// Block markdown: headings, fenced code, un/ordered lists, blockquotes, hr,
// paragraphs. Tolerant of incomplete input during streaming.
function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  const flushList = (items, ordered) => {
    const tag = ordered ? 'ol' : 'ul';
    out.push(`<${tag}>${items.map((it) => `<li>${renderInlineMd(it)}</li>`).join('')}</${tag}>`);
  };

  while (i < lines.length) {
    let line = lines[i];

    const fence = line.match(/^\s*```(\w*)\s*$/);
    if (fence) {
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push(`<pre class="md-code"><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }

    if (/^\s*$/.test(line)) { i++; continue; }

    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) { out.push('<hr />'); i++; continue; }

    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) { out.push(`<h${h[1].length}>${renderInlineMd(h[2].trim())}</h${h[1].length}>`); i++; continue; }

    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*+]\s+/, '')); i++; }
      flushList(items, false);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '')); i++; }
      flushList(items, true);
      continue;
    }

    // GFM table: a header row of cells followed by a |---|---| delimiter row.
    const splitCells = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1])) {
      const headCells = splitCells(line);
      const aligns = splitCells(lines[i + 1]).map((c) => {
        const l = c.startsWith(':'), r = c.endsWith(':');
        return r && l ? 'center' : r ? 'right' : l ? 'left' : '';
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && /\|/.test(lines[i]) && !/^\s*$/.test(lines[i])) { bodyRows.push(splitCells(lines[i])); i++; }
      const th = headCells.map((c, k) => `<th${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${renderInlineMd(c)}</th>`).join('');
      const tb = bodyRows.map((cells) =>
        `<tr>${cells.map((c, k) => `<td${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${renderInlineMd(c)}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="md-table"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }

    const para = [];
    while (
      i < lines.length && !/^\s*$/.test(lines[i]) &&
      !/^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```)/.test(lines[i]) &&
      !/^\s*(?:---|\*\*\*|___)\s*$/.test(lines[i]) &&
      !(/\|/.test(lines[i]) && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1]))
    ) { para.push(lines[i]); i++; }
    out.push(`<p>${renderInlineMd(para.join('\n')).replace(/\n/g, '<br />')}</p>`);
  }
  return out.join('');
}
function codeBlock(sql) {
  return `<pre class="code-block"><code>${highlightSql(sql)}</code></pre>`;
}
function resultTable(columns, rows, { limit = 8 } = {}) {
  if (!columns?.length || !rows?.length) return '<p class="line">No rows returned.</p>';
  const shown = limit ? rows.slice(0, limit) : rows;
  const head = columns.map((c) => `<th>${esc(c)}</th>`).join('');
  const body = shown.map((r) =>
    `<tr>${columns.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('');
  return `<div class="rtable"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function scrollDown() {
  requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
}

// A live assistant turn: owns its step accordions and answer node.
class Turn {
  constructor() {
    if (welcome) welcome.remove();
    this.node = asstTpl.content.firstElementChild.cloneNode(true);
    this.stepsEl = $('.steps', this.node);
    this.answerEl = $('.answer', this.node);
    this.metaEl = $('.turn-meta', this.node);
    thread.appendChild(this.node);
    this.answerBuf = '';
    this.steps = new Map(); // `${trial}:${role}` -> details element
    scrollDown();
  }

  // Fetch or create a step accordion for (trial, role).
  step(trial, role) {
    const key = `${trial}:${role}`;
    let el = this.steps.get(key);
    if (!el) {
      el = stepTpl.content.firstElementChild.cloneNode(true);
      el.dataset.role = role;
      $('.step-role', el).textContent = role;
      // Collapse previously-open steps in this turn for a tidy trail.
      for (const prev of this.steps.values()) prev.open = false;
      el.open = true;
      this.stepsEl.appendChild(el);
      this.steps.set(key, el);
      scrollDown();
    }
    return el;
  }

  setStep(trial, role, { state, summary, body }) {
    const el = this.step(trial, role);
    if (state) { el.classList.remove('pending', 'done', 'fail'); el.classList.add(state); }
    if (summary != null) $('.step-summary', el).innerHTML = summary;
    if (body != null) $('.step-body', el).innerHTML = body;
    return el;
  }

  collapseAll() { for (const el of this.steps.values()) el.open = false; }

  // Transient status shown while the router classifies the message.
  setRouting(text) {
    if (!this.routingEl) {
      this.routingEl = document.createElement('p');
      this.routingEl.className = 'turn-status';
      this.routingEl.innerHTML = `<span class="pulse-dot"></span><span></span>`;
      this.stepsEl.appendChild(this.routingEl);
    }
    $('span:last-child', this.routingEl).textContent = text;
    scrollDown();
  }
  clearRouting() {
    if (this.routingEl) { this.routingEl.remove(); this.routingEl = null; }
  }

  startAnswer() {
    this.collapseAll();
    this.answerEl.hidden = false;
    this.answerEl.classList.add('md');
    this.answerEl.innerHTML = '<div class="answer-body"></div><span class="caret">▍</span>';
    scrollDown();
  }
  deltaAnswer(delta) {
    this.answerBuf += delta;
    const b = $('.answer-body', this.answerEl);
    if (b) b.innerHTML = renderMarkdown(this.answerBuf);
    scrollDown();
  }
  endAnswer() {
    const c = $('.caret', this.answerEl);
    if (c) c.remove();
  }

  meta(html) {
    this.metaEl.hidden = false;
    this.metaEl.innerHTML = html;
    scrollDown();
  }

  fail(html) {
    this.answerEl.hidden = false;
    this.answerEl.classList.add('is-fail');
    this.answerEl.innerHTML = html;
    scrollDown();
  }
}

// ---- SSE event handlers -------------------------------------------------

function handlers(turn) {
  return {
    start() {},
    trial_start() {},

    router_start() {
      turn.setRouting('reading your message…');
    },
    router(e) {
      turn.clearRouting();
    },

    actor_start(e) {
      turn.setStep(e.trial, 'actor', { state: 'pending', summary: `Trial ${e.trial} · drafting SQL…` });
    },
    actor_sql(e) {
      turn.setStep(e.trial, 'actor', {
        state: 'done',
        summary: `Trial ${e.trial} · drafted a query`,
        body: codeBlock(e.sql),
      });
    },

    executor_start(e) {
      turn.setStep(e.trial, 'executor', { state: 'pending', summary: 'running read-only…' });
    },
    executor_result(e) {
      if (e.executed) {
        const rows = e.rows ?? e.rowsPreview ?? [];
        const total = e.rowCount ?? rows.length;
        const shownNote = e.displayTruncated
          ? `showing first ${rows.length} of ${total} rows`
          : `${total} row${total === 1 ? '' : 's'}`;
        turn.setStep(e.trial, 'executor', {
          state: 'done',
          summary: `ran · ${e.rowCount} row(s)${e.ms != null ? ` · ${e.ms}ms` : ''}`,
          body: `<div class="result-head">Results · ${shownNote}</div>`
            + resultTable(e.columns, rows, { limit: 0 }),
        });
      } else {
        const kind = e.safe ? 'execution error' : 'rejected as unsafe';
        turn.setStep(e.trial, 'executor', {
          state: 'fail',
          summary: kind,
          body: `<p class="line fail"><strong>${kind}:</strong> ${esc(e.error)}</p>`,
        });
      }
    },

    sanity(e) {
      // The zero-rows note is handled by the Checker step; skip it here to avoid
      // an orphaned evaluator stub when the loop stops on a domain-empty result.
      const notes = (e.notes ?? []).filter((n) => !/zero rows/i.test(n));
      if (!notes.length) return;
      const el = turn.step(e.trial, 'evaluator');
      if (!$('.step-summary', el).textContent) $('.step-summary', el).textContent = 'sanity checks';
      $('.step-body', el).innerHTML = `<p class="line"><span class="tag">sanity</span> ${esc(notes.join('; '))}</p>`;
    },

    evaluator_start(e) {
      turn.setStep(e.trial, 'evaluator', {
        state: 'pending',
        summary: e.phase === 'probe' ? 'no rows — checking if the data exists…' : 'judging the result…',
      });
    },
    evaluation(e) {
      const score = e.score != null ? ` · score ${Number(e.score).toFixed(2)}` : '';
      if (e.pass && e.empty) {
        // Zero rows judged correct: the requested data simply does not exist.
        turn.setStep(e.trial, 'evaluator', {
          state: 'done',
          summary: 'no matching data in the register',
          body: `<p class="line ok"><strong>No matching data.</strong> ${esc(e.reason)}</p>`
            + (e.candidates?.length ? `<p class="line"><span class="tag">closest</span> ${esc(e.candidates.join(', '))}</p>` : ''),
        });
      } else if (e.pass) {
        turn.setStep(e.trial, 'evaluator', {
          state: 'done',
          summary: `passed${score}`,
          body: `<p class="line ok"><strong>Pass</strong>${score}</p><p class="line">${esc(e.reason)}</p>`,
        });
      } else {
        turn.setStep(e.trial, 'evaluator', {
          state: 'fail',
          summary: `failed · ${esc(e.failure_type ?? 'issue')}${score}`,
          body: `<p class="line fail"><strong>Fail</strong> · ${esc(e.failure_type ?? 'issue')}${score}</p>`
            + `<p class="line">${esc(e.reason)}</p>`
            + (e.suggested_fix ? `<p class="line"><span class="tag">fix</span> ${esc(e.suggested_fix)}</p>` : ''),
        });
      }
    },

    reflector_start(e) {
      turn.setStep(e.trial, 'reflector', { state: 'pending', summary: 'writing a lesson…' });
    },
    reflection(e) {
      turn.setStep(e.trial, 'reflector', {
        state: 'done',
        summary: 'reflected — lesson learned',
        body: `<div class="reflection"><span class="lbl">Lesson learned</span>${esc(e.lesson)}</div>`,
      });
    },

    retry() {},
    passed() {},

    answer_start() { turn.startAnswer(); },
    answer_delta(e) { turn.deltaAnswer(e.delta); },
    answer_done(e) { turn.endAnswer(); turn.onFinalAnswer?.(e.answer ?? turn.answerBuf); },

    done(e) {
      turn.endAnswer();
      if (e.mode === 'chat') {
        // Conversational reply — no SQL, no trial ledger, no meta.
      } else if (e.empty) {
        // Correct query, but the requested data does not exist. Keep the SQL
        // for reference; the streamed answer already explains the absence.
        turn.meta(
          `<details class="final"><summary>Query ran · 0 rows · ${e.trials} trial(s)</summary>`
          + codeBlock(e.sql ?? '')
          + `</details>`);
      } else if (e.success) {
        // The full result set is shown inside the Executor step; the final
        // answer keeps only the validated SQL for reference.
        turn.meta(
          `<details class="final"><summary>Validated SQL · solved in ${e.trials} trial(s)</summary>`
          + codeBlock(e.sql ?? '')
          + `</details>`);
      } else if (!turn.answerEl.querySelector('.answer-body')?.textContent) {
        turn.fail(
          `<p><strong>Unsolved.</strong> The agent exhausted ${e.trials} trials without a passing query.</p>`
          + (e.lastReason ? `<p class="line">Last issue: ${esc(e.lastReason)}</p>` : '')
          + (e.lastSql ? codeBlock(e.lastSql) : ''));
      }
      finish();
    },

    error(e) {
      turn.fail(`<p><strong>Stream error.</strong> ${esc(e.message)}</p>`);
      finish();
    },
  };
}

// ---- Stream lifecycle ---------------------------------------------------

let es = null;
let busy = false;
const history = []; // running transcript [{role, content}] sent for context

function finish() {
  busy = false;
  askBtn.disabled = false;
  if (es) { es.close(); es = null; }
}

function ask(question) {
  if (busy) return;
  busy = true;
  askBtn.disabled = true;

  const u = userTpl.content.firstElementChild.cloneNode(true);
  $('.bubble', u).textContent = question;
  if (welcome && welcome.isConnected) welcome.remove();
  thread.appendChild(u);

  // Snapshot history BEFORE this turn, then record the user message.
  const historySnapshot = history.slice();
  history.push({ role: 'user', content: question });

  const turn = new Turn();
  turn.onFinalAnswer = (text) => { if (text) history.push({ role: 'assistant', content: text }); };
  const h = handlers(turn);

  const params = new URLSearchParams({ q: question });
  if (historySnapshot.length) params.set('history', JSON.stringify(historySnapshot));
  es = new EventSource(`/api/ask?${params.toString()}`);
  es.onmessage = (msg) => {
    let ev;
    try { ev = JSON.parse(msg.data); } catch { return; }
    h[ev.type]?.(ev);
  };
  es.onerror = () => {
    if (es && es.readyState === EventSource.CLOSED) {
      if (busy) turn.fail('<p><strong>Connection closed.</strong> The stream ended unexpectedly.</p>');
      finish();
    }
  };
}

// ---- Composer behaviour -------------------------------------------------

function autoGrow() {
  qInput.style.height = 'auto';
  qInput.style.height = Math.min(qInput.scrollHeight, 200) + 'px';
}
qInput.addEventListener('input', autoGrow);
qInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = qInput.value.trim();
  if (!q || busy) return;
  qInput.value = '';
  autoGrow();
  ask(q);
});

$('#new-chat').addEventListener('click', () => {
  if (busy && es) es.close();
  busy = false; askBtn.disabled = false;
  history.length = 0;
  location.reload();
});

// ---- Sidebar toggle ----------------------------------------------------
// Desktop (>860px): collapse to width 0, state persisted in localStorage.
// Mobile (<=860px): the same control opens/closes an overlay drawer.
const mobileMq = window.matchMedia('(max-width: 860px)');
const collapseBtn = $('#collapse-btn');
const menuBtn = $('#menu-btn');

function isCollapsed() { return app.classList.contains('nav-collapsed'); }
function isDrawerOpen() { return app.classList.contains('nav-open'); }

function syncSidebarA11y() {
  const mobile = mobileMq.matches;
  const shown = mobile ? isDrawerOpen() : !isCollapsed();
  collapseBtn.setAttribute('aria-expanded', String(shown));
  menuBtn.setAttribute('aria-expanded', String(shown));
  collapseBtn.setAttribute('aria-label', shown ? 'Collapse sidebar' : 'Show sidebar');
  menuBtn.setAttribute('aria-label', shown ? 'Hide sidebar' : 'Show sidebar');
}

function toggleSidebar() {
  if (mobileMq.matches) {
    app.classList.toggle('nav-open');
  } else {
    const collapsed = app.classList.toggle('nav-collapsed');
    try { localStorage.setItem('sidebar-collapsed', collapsed ? '1' : '0'); } catch {}
  }
  syncSidebarA11y();
}

// Restore persisted desktop state before first paint of interactions.
try {
  if (!mobileMq.matches && localStorage.getItem('sidebar-collapsed') === '1') {
    app.classList.add('nav-collapsed');
  }
} catch {}

collapseBtn.addEventListener('click', toggleSidebar);
menuBtn.addEventListener('click', toggleSidebar);
// Dismiss the mobile drawer when the conversation area (or its scrim) is tapped.
function dismissDrawer() {
  if (isDrawerOpen()) { app.classList.remove('nav-open'); syncSidebarA11y(); }
}
thread.addEventListener('click', dismissDrawer);
$('.chat').addEventListener('click', (e) => {
  // On mobile the scrim covers .chat; a tap outside the composer closes it.
  if (mobileMq.matches && e.target.closest('.composer-wrap, #menu-btn') === null) dismissDrawer();
});
// Close the mobile drawer on Escape.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isDrawerOpen()) { dismissDrawer(); }
  // Cmd/Ctrl+B toggles the sidebar (VS Code / ChatGPT convention).
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
    e.preventDefault(); toggleSidebar();
  }
});
// Keep drawer/collapse states from leaking across breakpoints.
mobileMq.addEventListener('change', () => {
  app.classList.remove('nav-open');
  syncSidebarA11y();
});
syncSidebarA11y();

// ---- Bootstrap: samples + schema ---------------------------------------

const SAMPLES = [
  'Which city has the highest average sale price?',
  'How many properties are listed in Whitefield, Bengaluru?',
  'Who are the top 5 agents by total sales value?',
  'What is the average price per sq ft for 3 BHK apartments in Bengaluru?',
  'How many active listings are there in each city?',
  'What is the average rent for 2 BHK flats in Mumbai?',
];

function fillQuestion(q) {
  qInput.value = q;
  autoGrow();
  qInput.focus();
  app.classList.remove('nav-open');
}

(function boot() {
  const list = $('#samples');
  const chips = $('#welcome-chips');
  for (const q of SAMPLES) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = q;
    b.addEventListener('click', () => fillQuestion(q));
    const li = document.createElement('li');
    li.appendChild(b);
    list.appendChild(li);

    if (chips) {
      const c = document.createElement('button');
      c.type = 'button'; c.textContent = q;
      c.addEventListener('click', () => fillQuestion(q));
      chips.appendChild(c);
    }
  }

  fetch('/api/schema')
    .then((r) => r.json())
    .then((data) => {
      $('#schema-pre').querySelector('code').textContent = data.summary ?? '';
      $('#model-chip').textContent = data.model ?? 'ready';
    })
    .catch(() => {
      $('#model-chip').textContent = 'offline';
      $('.side-foot').classList.add('offline');
    });
})();
