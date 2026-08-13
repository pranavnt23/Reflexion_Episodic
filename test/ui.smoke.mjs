// UI smoke test via headless Chrome (puppeteer-core). Loads the app, submits a
// question, waits for the streamed answer, captures screenshots, and asserts
// key UI elements rendered. Deterministic against a mock-mode server
// (config.llm.mock: true); still validates structure against a live-model one.

import puppeteer from 'puppeteer-core';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const URL = 'http://localhost:3000/';
const OUT = '/tmp';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--window-size=1440,1600'],
  defaultViewport: { width: 1440, height: 1600, deviceScaleFactor: 2 },
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(URL, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.welcome h1');
  await page.screenshot({ path: `${OUT}/ui-1-initial.png`, fullPage: true });

  const serverMock = await page.evaluate(async () => (await (await fetch('/api/schema')).json()).mock);

  // Whitefield: in mock mode this replays the scripted fail->reflect->pass
  // run (naive query misses the 'Whitefld' spelling variant, probe confirms
  // the entity exists, reflector fixes, pass). A live model refines similarly.
  await page.type('#q', 'How many properties are in Whitefield?');
  await page.click('#ask-btn');

  await page.waitForSelector('.step', { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const a = document.querySelector('.msg-assistant:last-child .answer .answer-body');
      return a && a.textContent.length > 20 && !document.querySelector('.msg-assistant:last-child .answer .caret');
    },
    { timeout: 60000 }
  );
  await page.screenshot({ path: `${OUT}/ui-2-answer.png`, fullPage: true });

  const summary = await page.evaluate(() => ({
    steps: document.querySelectorAll('.step').length,
    roles: [...document.querySelectorAll('.step')].map((s) => s.dataset.role),
    failedEvals: document.querySelectorAll('.step.fail[data-role="evaluator"]').length,
    passedEvals: document.querySelectorAll('.step.done[data-role="evaluator"]').length,
    reflections: document.querySelectorAll('.step[data-role="reflector"] .reflection').length,
    tables: document.querySelectorAll('.msg-assistant:last-child .answer table').length,
    answer: document.querySelector('.msg-assistant:last-child .answer .answer-body')?.textContent ?? '',
    meta: document.querySelector('.msg-assistant:last-child .turn-meta')?.textContent ?? '',
  }));

  console.log(JSON.stringify({ serverMock, summary, consoleErrors: errors }, null, 2));

  const ok =
    summary.steps >= 3 &&
    summary.passedEvals >= 1 &&
    summary.answer.length > 20 &&
    summary.meta.length > 0 &&
    errors.length === 0 &&
    (serverMock
      ? summary.failedEvals >= 1 && summary.reflections >= 1 // mock replays fail->reflect->pass
      : true);

  if (!ok) { console.error('UI CHECK FAILED'); process.exitCode = 1; }
  else console.log('UI CHECK PASSED');
} finally {
  await browser.close();
}
