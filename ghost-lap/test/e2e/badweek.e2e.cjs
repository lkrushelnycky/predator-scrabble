// The bad-week test.
//
// The app must still feel safe to open after a bad stretch. This drives the
// built page through several bad histories and reads every word on the
// screens a person would see first: home, the result card for a slow task
// and a short focus run, and the default view of each tab. It fails if any
// of them counts the days away, renders a zero count, reports a last place,
// or uses a word that reads as a verdict.
//
// Run: npm run build && node test/e2e/badweek.e2e.cjs
// Needs Playwright (require('playwright')) and a Chromium it can launch.

const { chromium } = require('playwright');
const path = require('path');

const URL = 'file://' + path.resolve(__dirname, '../../dist/index.html');

const BANNED = [
  [/\bmissed\b/i, 'the word "missed"'],
  [/\bslower\b/i, 'the word "slower"'],
  [/\bslowest\b/i, 'a last place ("slowest")'],
  [/\bshortest\b/i, 'a last place ("shortest")'],
  [/\bworst\b/i, 'the word "worst"'],
  [/\bbehind\b/i, 'the word "behind"'],
  [/\bfailed?\b/i, 'the word "fail"'],
  [/\boverdue\b/i, 'the word "overdue"'],
  [/\bstreak\b/i, 'the word "streak"'],
  [/\b0 of (last )?\d/i, 'a zero count ("0 of N")'],
  [/\b0 (active )?days?\b/i, 'a zero count of days'],
  [/\b\d+ days? (away|ago|off|missed|without)\b/i, 'a count of days away'],
  [/\bdays away\b/i, 'a count of days away'],
  [/\bover the target\b/i, 'a deficit ("over the target")'],
  [/\b(longer|more) than usual\b/i, 'a deficit against the usual'],
  [/-\d+ ?%|\bdown \d+/i, 'a percentage or amount down'],
];
// Words allowed on a card only when the run really was a record.
const RECORD = /\ball[- ]time\b|\bon record\b/i;

const DAY = 86_400_000;
const MIN = 60_000;

async function open(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(URL);
  await page.waitForFunction(() => window.ghostLap);
  return { ctx, page, errors };
}

// Move every record back in time, as if the person had been away since.
const shiftBack = (page, days) =>
  page.evaluate((shift) => {
    const st = window.ghostLap.store.state;
    // The stored day of a record or a tick is dropped, so that it is read
    // from the shifted time.
    for (const [id, r] of st.log) if (!r.del) st.log.set(id, { ...r, start: r.start - shift, end: r.end - shift, day: undefined });
    for (const [id, c] of st.checks) st.checks.set(id, { ...c, u: c.u - shift, at: (c.at || c.u) - shift, on: undefined });
    st.rev++;
    window.ghostLap.store.commit([]);
  }, days * DAY);

const age = (page, slot, minutes) =>
  page.evaluate(
    ([slot, ms]) => {
      const { store } = window.ghostLap;
      const a = store.state.active;
      store.state.active = { ...a, [slot]: { ...a[slot], start: a[slot].start - ms }, [slot + 'U']: Date.now() };
      store.state.rev++;
      store.commit(['active']);
    },
    [slot, minutes * MIN],
  );

const text = async (page, sel) => (await page.locator(sel).innerText()).replace(/\s+/g, ' ').trim();

async function readTabs(page, read) {
  for (const tab of ['Boards', 'Habits', 'Progress', 'Run']) {
    await page.getByRole('button', { name: tab, exact: true }).click();
    await page.waitForTimeout(150);
    await read(`${tab} tab`, await text(page, 'main'));
  }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  let screens = 0;
  const check = (scenario, allowRecord = false) => async (where, body) => {
    screens++;
    for (const [re, what] of BANNED) {
      const m = body.match(re);
      if (m) problems.push(`[${scenario}] ${where}: ${what} in "…${body.slice(Math.max(0, m.index - 50), m.index + 60)}…"`);
    }
    if (!allowRecord && where !== 'Boards tab' && where !== 'Progress tab') {
      const m = body.match(RECORD);
      if (m) problems.push(`[${scenario}] ${where}: an all-time mark in "…${body.slice(Math.max(0, m.index - 50), m.index + 60)}…"`);
    }
  };

  // A. Six good weeks, then five days with nothing.
  {
    const { ctx, page, errors } = await open(browser);
    const read = check('five days away');
    await page.evaluate(() => window.ghostLap.actions.loadDemo());
    await shiftBack(page, 5);
    await page.waitForTimeout(200);
    await read('home', await text(page, 'main'));
    const target = await text(page, '#focus-start');
    if (!/target (5|[1-4]) min/i.test(target)) problems.push(`[five days away] the first focus target back should be 5 minutes or less, got "${target}"`);
    await readTabs(page, read);

    // A short focus run on the day back.
    await page.click('#focus-start');
    await age(page, 'focus', 3);
    await page.click('#focus-stop');
    await page.waitForTimeout(1900);
    await read('result card, 3 minute focus run', await text(page, '#result'));
    await page.click('#result-done');

    // A task that takes more than twice its usual time.
    await page.fill('#task-desc', 'Econ reading ch 9');
    await page.click('#task-start');
    await age(page, 'task', 85);
    await page.click('#task-finish');
    await page.waitForTimeout(1900);
    await read('result card, slow task', await text(page, '#result'));
    await page.click('#result-more');
    await read('result card details, slow task', await text(page, '#result'));
    await page.keyboard.press('Escape');

    // A protocol with steps that takes three times as long as it used to,
    // and is stopped before the last steps.
    await page.fill('#task-desc', 'PCR setup');
    await page.click('#task-start');
    await age(page, 'task', 40);
    await read('running protocol, a step far past its usual time', await text(page, 'main'));
    await page.click('#step-next');
    await age(page, 'task', 35);
    await page.waitForTimeout(800);
    await page.click('#step-next');
    await page.click('#task-finish-early');
    await page.waitForTimeout(1900);
    await read('result card, slow protocol stopped early', await text(page, '#result'));
    if (/under the target|fastest/i.test(await text(page, '#result'))) problems.push('[five days away] a task with steps must not be raced or ranked by speed');
    await page.keyboard.press('Escape');
    await read('home after a bad day', await text(page, 'main'));
    await readTabs(page, read);
    if (errors.length) problems.push(`[five days away] console errors: ${errors.join(' | ')}`);
    await ctx.close();
  }

  // B. Three weeks away.
  {
    const { ctx, page, errors } = await open(browser);
    const read = check('three weeks away');
    await page.evaluate(() => window.ghostLap.actions.loadDemo());
    await shiftBack(page, 22);
    await page.waitForTimeout(200);
    await read('home', await text(page, 'main'));
    await readTabs(page, read);
    await page.click('#focus-start');
    await age(page, 'focus', 4);
    await page.click('#focus-stop');
    await page.waitForTimeout(1900);
    await read('result card, first run back', await text(page, '#result'));
    await page.click('#result-done');
    await read('home after the first run back', await text(page, 'main'));
    await readTabs(page, read);
    if (errors.length) problems.push(`[three weeks away] console errors: ${errors.join(' | ')}`);
    await ctx.close();
  }

  // C. A week of short runs and unchecked habits while still using the app.
  {
    const { ctx, page, errors } = await open(browser);
    const read = check('a thin week');
    await page.evaluate(() => {
      const { store, actions } = window.ghostLap;
      actions.loadDemo();
      const st = store.state;
      const now = Date.now();
      // Halve every focus run of the last 7 days and clear its habit checks.
      for (const [id, r] of st.log) {
        if (!r.del && r.kind === 'focus' && now - r.end < 7 * 86_400_000) st.log.set(id, { ...r, ms: Math.round(r.ms / 2), end: r.start + Math.round(r.ms / 2) });
      }
      for (const [id, c] of st.checks) if (now - (c.at || c.u) < 7 * 86_400_000) st.checks.set(id, { ...c, v: 0 });
      st.rev++;
      store.commit([]);
    });
    await page.waitForTimeout(200);
    await read('home', await text(page, 'main'));
    await readTabs(page, read);
    if (errors.length) problems.push(`[a thin week] console errors: ${errors.join(' | ')}`);
    await ctx.close();
  }

  // D. A brand-new user whose only entry is a two-minute run.
  {
    const { ctx, page, errors } = await open(browser);
    const read = check('new user');
    await read('home, nothing logged', await text(page, 'main'));
    await page.click('#focus-start');
    await age(page, 'focus', 2.2);
    await page.click('#focus-stop');
    await page.waitForTimeout(1900);
    await read('result card, first ever run', await text(page, '#result'));
    await page.click('#result-done');
    await read('home after one run', await text(page, 'main'));
    await readTabs(page, read);
    if (errors.length) problems.push(`[new user] console errors: ${errors.join(' | ')}`);
    await ctx.close();
  }

  // E. Two weeks of timers every day and not one habit box ticked.
  {
    const { ctx, page, errors } = await open(browser);
    const read = check('timers but no ticks');
    await page.evaluate(() => {
      const { store, actions } = window.ghostLap;
      const now = Date.now();
      const day = 86_400_000;
      actions.saveHabit({ name: 'Gym', days: [true, true, true, true, true, true, true] }, now - 14 * day);
      actions.saveHabit({ name: 'Stats lecture', days: [false, true, false, true, false, true, false] }, now - 14 * day);
      const st = store.state;
      for (let d = 14; d >= 1; d--) {
        const end = now - d * day;
        st.log.set(`fz${d}`, { id: `fz${d}`, kind: 'focus', start: end - 12 * 60_000, end, ms: 12 * 60_000, note: '', why: '', target: null, u: end });
      }
      st.rev++;
      store.commit([]);
    });
    await page.waitForTimeout(200);
    await read('home', await text(page, 'main'));
    await page.getByRole('button', { name: 'Habits', exact: true }).click();
    await page.waitForTimeout(150);
    await read('Habits tab, nothing ticked', await text(page, 'main'));
    await page.click('#habits-earlier');
    await page.waitForTimeout(150);
    await read('Habits tab, earlier weeks, nothing ticked', await text(page, 'main'));
    // The first tick after all that: the toast must not score it.
    await page.locator('.habit .cell.today').first().click();
    await page.waitForTimeout(300);
    await read('toast after the first tick', await text(page, '.toasts'));
    await read('Habits tab after the first tick', await text(page, 'main'));
    await readTabs(page, read);
    if (errors.length) problems.push(`[timers but no ticks] console errors: ${errors.join(' | ')}`);
    await ctx.close();
  }

  await browser.close();
  if (problems.length) {
    console.log(`FAIL bad-week test: ${problems.length} problem(s) across ${screens} screens`);
    for (const p of problems) console.log(' - ' + p);
    process.exit(1);
  }
  console.log(`PASS bad-week test: ${screens} screens read, nothing that counts absence, shows a zero, reports a last place or reads as a verdict`);
})().catch((e) => {
  console.error('FAIL bad-week test crashed:', e);
  process.exit(1);
});
