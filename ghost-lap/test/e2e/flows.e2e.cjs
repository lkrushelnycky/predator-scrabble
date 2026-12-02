// The screens test.
//
// Drives the built page in Chromium the way a person would: the first run,
// the task timer, the focus timer, both at once, a timer left running, the
// boards, the habit grid, the progress page, the keyboard, and the layout at
// phone (390x844), small phone (320x568) and laptop (1280x860) sizes in the
// light and dark colour schemes.
//
// Run: npm run build && node test/e2e/flows.e2e.cjs
// Needs Playwright (require('playwright')) and a Chromium it can launch.
//
// TIME. Every page runs on Playwright's page clock, set to Wednesday
// 18 November 2026, 14:00 in America/New_York, so the weekday (Class is due
// Mon/Wed/Fri), the 04:00 day rollover and the dates on screen do not depend
// on when or where the test runs. Time passes in two ways: clock.fastForward
// (the page really sees the minutes go by), and age() below, which moves a
// running timer's start earlier through window.ghostLap, as the app's own
// console hook allows.
//
// OUTPUT. One line per check:
//   PASS   the behaviour is right
//   FAIL   a required behaviour is wrong (the script exits 1)
//   BUG    a known defect in the code, reproduced here. These do not fail
//          the script; each line says what is wrong. When one starts passing
//          it prints FIXED and should be promoted to a required check. A
//          probe whose set-up could not be reached prints SKIP.
//
// Screenshots go to test/e2e/shots/ (ignored by git). Those named bug-*.png
// show the known defects.
//
// The scenarios run four at a time, each in its own browser context, and
// print in a fixed order. FLOWS_JOBS=1 runs them one after another.

const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = 'file://' + path.resolve(__dirname, '../../dist/index.html');
const SHOTS = path.resolve(__dirname, 'shots');
const TZ = 'America/New_York';
const NOW = '2026-11-18T14:00:00-05:00'; // a Wednesday
const MIN = 60_000;
const HOUR = 60 * MIN;

const ENV = {
  phoneLight: { name: 'phone light', file: 'phone-light', vp: { width: 390, height: 844 }, scheme: 'light' },
  phoneDark: { name: 'phone dark', file: 'phone-dark', vp: { width: 390, height: 844 }, scheme: 'dark' },
  laptopLight: { name: 'laptop light', file: 'laptop-light', vp: { width: 1280, height: 860 }, scheme: 'light' },
  laptopDark: { name: 'laptop dark', file: 'laptop-dark', vp: { width: 1280, height: 860 }, scheme: 'dark' },
  smallLight: { name: '320px light', file: 'w320-light', vp: { width: 320, height: 568 }, scheme: 'light' },
};

// ---------------------------------------------------------------- reporting

const tally = { pass: 0, fail: 0, bug: 0, fixed: 0, skip: 0 };

// Scenarios run a few at a time; each one's lines are held back and printed
// together, in the order the scenarios are listed at the bottom of the file.
const sink = new AsyncLocalStorage();
const say = (line) => {
  const lines = sink.getStore();
  if (lines) lines.push(line);
  else console.log(line);
};
const short = (e) => {
  let text = String((e && e.message) || e).split('\n').slice(0, 3).join(' ');
  // node:assert prints its own diff over several lines; say it in one.
  if (e && e.code === 'ERR_ASSERTION' && e.generatedMessage && 'actual' in e) text = `got ${JSON.stringify(e.actual)}, wanted ${e.operator} ${e.expected instanceof RegExp ? e.expected : JSON.stringify(e.expected)}`;
  return text.replace(/\s+/g, ' ').slice(0, 420);
};

class Skip extends Error {}

/** A required behaviour. */
async function check(name, fn) {
  try {
    await fn();
    tally.pass++;
    say(`PASS   ${name}`);
    return true;
  } catch (e) {
    tally.fail++;
    say(`FAIL   ${name}\n         ${short(e)}`);
    return false;
  }
}

/** A known defect: `fn` asserts the RIGHT behaviour, so it throws today. */
async function known(name, bug, fn) {
  try {
    await fn();
    tally.fixed++;
    say(`FIXED  ${name}\n         was: ${bug}. Promote this to a required check.`);
  } catch (e) {
    if (e instanceof Skip) {
      tally.skip++;
      say(`SKIP   ${name}\n         ${short(e)}`);
      return;
    }
    tally.bug++;
    say(`BUG    ${name}\n         ${bug}\n         seen: ${short(e)}`);
  }
}

// ---------------------------------------------------------------- page helpers

async function open(browser, env, opts = {}) {
  const ctx = await browser.newContext({
    viewport: env.vp,
    colorScheme: env.scheme,
    timezoneId: TZ,
    locale: 'en-US',
    acceptDownloads: true,
    reducedMotion: opts.reducedMotion || 'no-preference',
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const where = (m.location() && m.location().url) || '';
    // The web fonts come from the network; a blocked font is not an app error.
    if (/fonts\.(googleapis|gstatic)\.com/.test(where + m.text())) return;
    errors.push(`console.error: ${m.text()}`);
  });
  await page.clock.install({ time: new Date(opts.time || NOW) });
  await page.goto(URL + (opts.hash || ''));
  await ready(page);
  return { ctx, page, errors };
}

async function ready(page) {
  await page.waitForFunction(() => window.ghostLap && !document.getElementById('loading'));
  await page.waitForTimeout(150);
}

async function reload(page) {
  await page.reload();
  await ready(page);
}

/** Close the app, let `duration` pass, open it again. */
async function leaveFor(page, duration) {
  await page.goto('about:blank');
  await page.clock.fastForward(duration);
  await page.goto(URL);
  await ready(page);
}

/** Visible text of the first match of a selector (or of a locator), on one line. */
const txt = async (page, sel = 'main') => (await (typeof sel === 'string' ? page.locator(sel) : sel).first().innerText()).replace(/\s+/g, ' ').trim();
const count = (page, sel) => page.locator(sel).count();
const toasts = async (page) => (await page.locator('.toast').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
const shot = (page, name, fullPage = false) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage });

async function tab(page, name) {
  await page.locator('.tab', { hasText: name }).click();
  await page.waitForTimeout(150);
}

/** Seconds on a stopwatch, from its aria-label ("Task time: 1:02:33"). */
async function timerSecs(page, label) {
  const loc = page.locator(`[role="timer"][aria-label^="${label}"]`);
  const text = (await loc.getAttribute('aria-label')).split(': ')[1];
  return clockSecs(text);
}
const clockSecs = (text) => String(text).trim().split(':').map(Number).reduce((a, b) => a * 60 + b, 0);
const asClock = (secs) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
const near = (got, want, slack = 4) => got >= want && got <= want + slack;

/** Wait for a result card to finish filling in. */
async function card(page) {
  await page.waitForSelector('#result .result-rest.in', { timeout: 8000 });
  await page.waitForTimeout(450);
}
const cardSecs = async (page) => clockSecs(await page.locator('#result .result-clock').getAttribute('aria-label'));

/** Close whatever sheet is open, if one is. */
async function closeSheet(page) {
  if (!(await count(page, '.scrim'))) return;
  await page.keyboard.press('Escape');
  await page.waitForSelector('.scrim', { state: 'detached' });
}

/** The toast button with this label inside the toast that mentions `text`. */
const toastAction = (page, text, label) => page.locator('.toast', { hasText: text }).getByRole('button', { name: label });

/** Move a running timer's start earlier (the hook the page offers for this). */
const age = async (page, slot, minutes) => {
  await page.evaluate(
    ([slot, ms]) => {
      const { store } = window.ghostLap;
      const a = store.state.active;
      store.state.active = { ...a, [slot]: { ...a[slot], start: a[slot].start - ms }, [slot + 'U']: Date.now() };
      store.state.rev++;
      store.commit(['active']);
    },
    [slot, minutes * MIN],
  );
  await page.waitForTimeout(400);
};

/** A plain copy of what is stored, for checking that the screen and the data agree. */
const snap = (page) =>
  page.evaluate(() => {
    const s = window.ghostLap.store.state;
    return {
      log: [...s.log.values()].filter((r) => !r.del).map((r) => ({ ...r })),
      habits: [...s.habits.values()].filter((h) => !h.del).map((h) => ({ ...h })),
      checks: [...s.checks.values()].filter((c) => c.v).map((c) => ({ ...c })),
      active: JSON.parse(JSON.stringify(s.active)),
      settings: { ...s.settings },
    };
  });

const loadDemo = async (page) => {
  await page.evaluate(() => window.ghostLap.actions.loadDemo());
  await page.waitForTimeout(300);
};

const focused = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    if (!e || e === document.body) return 'BODY';
    const label = (e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 32);
    return `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}[${label}]`;
  });

/** Wait (briefly) for keyboard focus to land on the control described by `want`. */
async function expectFocus(page, want, why = '') {
  const ok = (got) => (want instanceof RegExp ? want.test(got) : got === want);
  let got = '';
  for (let i = 0; i < 30; i++) {
    got = await focused(page);
    if (ok(got)) return;
    await page.waitForTimeout(100);
  }
  assert.fail(`focus is on ${got}, expected ${want}${why ? ` (${why})` : ''}`);
}

// ---------------------------------------------------------------- layout audits (run in the page)

/* eslint-disable no-undef */

// Looks at the open sheet if there is one, else at the whole app. Returns
// lists of problems: horizontal scroll, boxes past the viewport edge, text
// under 4.5:1 contrast (3:1 for large text), controls that overlap.
function AUDIT() {
  const vw = document.documentElement.clientWidth;
  const out = { scroll: [], offscreen: [], contrast: [], overlap: [] };
  const de = document.documentElement;
  if (de.scrollWidth > de.clientWidth + 1) out.scroll.push(`the page is ${de.scrollWidth}px wide in a ${de.clientWidth}px viewport`);
  const sheet = document.querySelector('.sheet');
  if (sheet && sheet.scrollWidth > sheet.clientWidth + 1) out.scroll.push(`the sheet is ${sheet.scrollWidth}px wide inside ${sheet.clientWidth}px`);
  const root = document.querySelector('.scrim') || document.querySelector('.app');
  const say = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().replace(/\s+/g, '.') : '';
    const words = (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 36);
    return `<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}> "${words}"`;
  };
  const inScroller = (el) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth && !p.classList.contains('sheet')) return true;
    }
    return false;
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const all = [...root.querySelectorAll('*')].filter((el) => !el.closest('.toasts') && !el.closest('.sr') && !el.closest('svg') && shown(el));

  for (const el of all) {
    const r = el.getBoundingClientRect();
    if ((r.right > vw + 1 || r.left < -1) && !inScroller(el)) out.offscreen.push(`${say(el)} spans ${Math.round(r.left)}..${Math.round(r.right)}px of ${vw}px`);
  }

  const parse = (s) => {
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[, /]+/).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
  const backdrop = (el) => {
    const stack = [];
    for (let p = el; p; p = p.parentElement) {
      const c = parse(getComputedStyle(p).backgroundColor);
      if (c && c.a > 0) {
        stack.push(c);
        if (c.a === 1) break;
      }
    }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  };
  const seen = new Set();
  for (const el of all) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (el.closest('[disabled]')) continue;
    let opacity = 1;
    for (let p = el; p; p = p.parentElement) opacity *= parseFloat(getComputedStyle(p).opacity);
    if (opacity < 0.05) continue;
    const cs = getComputedStyle(el);
    const ink = parse(cs.color);
    if (!ink) continue;
    const bg = backdrop(el);
    const fg = over({ ...ink, a: ink.a * opacity }, bg);
    const a = lum(fg);
    const b = lum(bg);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && parseInt(cs.fontWeight, 10) >= 700);
    if (ratio < (large ? 3 : 4.5)) {
      const key = `${cs.color}|${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)}|${el.className}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.contrast.push(`${ratio.toFixed(2)}:1 for ${say(el)}`);
    }
  }

  // The header and the tab bar are left out: the page scrolls under them.
  const controls = all.filter((el) => /^(BUTTON|INPUT|TEXTAREA|SELECT|A)$/.test(el.tagName) && el.type !== 'file' && !el.closest('header'));
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const p = controls[i];
      const q = controls[j];
      if (p.contains(q) || q.contains(p)) continue;
      if (p.closest('label') && p.closest('label') === q.closest('label')) continue;
      const a = p.getBoundingClientRect();
      const b = q.getBoundingClientRect();
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w > 2 && h > 2) out.overlap.push(`${say(p)} overlaps ${say(q)} by ${Math.round(w)}x${Math.round(h)}px`);
    }
  }
  return out;
}

// Scrolls to the bottom and reports whether the lowest control in <main>
// clears the fixed tab bar.
function BOTTOM() {
  window.scrollTo(0, document.documentElement.scrollHeight);
  const tabs = document.querySelector('.tabs');
  const fixed = getComputedStyle(tabs).position === 'fixed';
  const limit = fixed ? tabs.getBoundingClientRect().top : window.innerHeight;
  const ctrls = [...document.querySelectorAll('main button, main input, main a, main textarea')].filter((e) => e.getBoundingClientRect().height > 0 && e.type !== 'file');
  if (!ctrls.length) return { ok: true };
  const last = ctrls.sort((a, b) => a.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom).pop();
  const r = last.getBoundingClientRect();
  return { ok: r.bottom <= limit + 0.5, what: (last.innerText || last.id || '').replace(/\s+/g, ' ').slice(0, 40), bottom: Math.round(r.bottom), limit: Math.round(limit) };
}

// For each tab button and the brand: what a tap at its centre would land on.
function HITS() {
  const out = {};
  const probe = (el) => {
    const b = el.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return at && (el === at || el.contains(at)) ? 'ok' : at ? `<${at.tagName.toLowerCase()}.${String(at.className).trim().replace(/\s+/g, '.')}>` : 'nothing';
  };
  for (const t of document.querySelectorAll('.tab')) out[t.innerText.trim()] = probe(t);
  out.brand = probe(document.querySelector('.brand'));
  return out;
}

// The tooltip on screen: how far inside its chart each side is (negative is
// outside), and whether the page or the sheet is now wider than its box.
function TIPBOX() {
  const tip = document.querySelector('.tip');
  if (!tip) return null;
  const t = tip.getBoundingClientRect();
  const c = tip.closest('.chart').getBoundingClientRect();
  const de = document.documentElement;
  const sheet = document.querySelector('.sheet');
  return {
    text: tip.innerText.replace(/\s+/g, ' ').trim(),
    left: t.left,
    right: t.right,
    roomLeft: t.left - c.left,
    roomRight: c.right - t.right,
    vw: de.clientWidth,
    pageWidth: de.scrollWidth,
    sheetWider: sheet ? sheet.scrollWidth - sheet.clientWidth : 0,
  };
}

// Every control a Tab press should be able to reach.
function CONTROLS() {
  return [...document.querySelectorAll('.app button, .app input, .app textarea, .app select, .app a[href], .app [tabindex]')]
    .filter((e) => !e.disabled && e.tabIndex >= 0 && e.getBoundingClientRect().width > 0 && e.type !== 'file')
    .map((e) => {
      const label = (e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 32);
      return `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}[${label}]`;
    });
}

/* eslint-enable no-undef */

/** Assert that the current screen has no layout problem of the given kinds. */
async function assertClean(page, kinds = ['scroll', 'offscreen', 'contrast', 'overlap']) {
  // A sheet fades and slides in; measure it once it has arrived.
  await page.waitForFunction(() => {
    const still = (el) => !el || (getComputedStyle(el).opacity === '1' && el.getAnimations().every((a) => a.playState !== 'running'));
    return still(document.querySelector('.scrim')) && still(document.querySelector('.sheet'));
  });
  const a = await page.evaluate(AUDIT);
  const probs = kinds.flatMap((k) => a[k].map((p) => `${k}: ${p}`));
  assert.equal(probs.length, 0, probs.slice(0, 4).join(' | '));
}

/** Assert that the lowest control on the page clears the tab bar. */
async function assertBottomClear(page) {
  const b = await page.evaluate(BOTTOM);
  await page.evaluate(() => window.scrollTo(0, 0));
  assert.ok(b.ok, `"${b.what}" ends at ${b.bottom}px, the tab bar starts at ${b.limit}px`);
}

/** Press Tab until focus comes back round; the stops along the way. */
async function tabStops(page, max = 220) {
  const seq = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const d = await focused(page);
    if (seq.length > 2 && d === seq[0]) break;
    seq.push(d);
  }
  return seq;
}

// ---------------------------------------------------------------- scenarios

// 1. First run: what is on screen, one tap to a timer, adding habits.
async function firstRun(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `first run (${env.name})`;

  await check(`${tag}: one line of text, the task box, the focus button, the week and the habit starter are on screen`, async () => {
    assert.match(await txt(page, '#status-line'), /Nothing logged yet/);
    assert.equal(await page.getAttribute('#task-desc', 'placeholder'), 'What are you starting?');
    assert.ok(await page.isDisabled('#task-start'), 'Start is disabled while the box is empty');
    assert.match(await txt(page, '#focus-start'), /start focus/i);
    assert.match(await txt(page, '#focus-start'), /target 5 min/i);
    assert.equal(await count(page, '.dot-day'), 7);
    for (const name of ['Class', 'Gym', 'Something else']) assert.equal(await page.locator('.empty .chip', { hasText: name }).count(), 1, `${name} chip`);
    assert.equal(await count(page, '.scrim'), 0, 'nothing stands in front of the start controls');
  });
  await shot(page, `first-run-${env.file}`);
  await check(`${tag}: no horizontal scroll, nothing past the edge, text readable, tab bar clear`, async () => {
    await assertClean(page);
    await assertBottomClear(page);
  });

  await check(`${tag}: one tap starts a focus run`, async () => {
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    assert.ok(near(await timerSecs(page, 'Focus time'), 0, 2));
    await page.waitForFunction(() => /^0:0\d · Ghost Lap$/.test(document.title), null, { timeout: 3000 });
    assert.ok((await snap(page)).active.focus, 'a focus run is stored as running');
    await page.click('#focus-stop'); // under 2 minutes: not saved
    await page.waitForSelector('#focus-start');
    assert.equal((await snap(page)).log.length, 0);
    await page.waitForFunction(() => document.title === 'Ghost Lap', null, { timeout: 3000 });
  });

  await check(`${tag}: typing enables Start, and one tap starts the task`, async () => {
    await page.fill('#task-desc', 'Read chapter 4');
    assert.ok(!(await page.isDisabled('#task-start')));
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    assert.equal(await txt(page, '.race-title'), 'Read chapter 4');
    await page.locator('button', { hasText: 'Discard this timer' }).click();
    await page.waitForSelector('#task-desc');
    assert.equal((await snap(page)).active.task, null);
  });

  await check(`${tag}: the Class starter opens a filled-in sheet, and adding it puts a box under Today`, async () => {
    await page.locator('.empty .chip', { hasText: 'Class' }).click();
    await page.waitForSelector('#habit');
    assert.equal(await page.inputValue('#habit-name'), 'Class');
    const pressed = await page.locator('#habit .chip.day[aria-pressed="true"]').allInnerTexts();
    assert.deepEqual(pressed.map((s) => s.trim()), ['Mon', 'Wed', 'Fri']);
    await page.locator('#habit button', { hasText: 'Add habit' }).click();
    await page.waitForSelector('.box');
    assert.ok((await toasts(page)).some((t) => /Class added/.test(t)), 'a toast confirms it');
    assert.equal(await txt(page, '.box'), 'Class');
    assert.equal(await page.getAttribute('.box', 'aria-checked'), 'false');
  });

  if (env === ENV.phoneLight) {
    await check(
      `${tag}: after Class is added from the starter, Gym is still one tap away on Run`,
      async () => {
        assert.ok((await page.locator('main .chip', { hasText: 'Gym' }).count()) >= 1, `Run now reads: "${(await txt(page)).slice(-150)}"`);
      },
    );
  }

  await check(`${tag}: Gym is added from Habits and gets its own box under Today`, async () => {
    await page.locator('button', { hasText: 'All habits' }).click();
    await page.click('#habit-add');
    await page.fill('#habit-name', 'Gym');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await count(page, '.habit'), 2);
    await tab(page, 'Run');
    assert.deepEqual((await page.locator('.box').allInnerTexts()).map((s) => s.trim()), ['Class', 'Gym']);
  });

  await check(`${tag}: a Today box ticks and unticks`, async () => {
    const box = page.locator('.box', { hasText: 'Class' });
    await box.click();
    assert.equal(await box.getAttribute('aria-checked'), 'true');
    assert.match(await box.getAttribute('class'), /done/);
    assert.ok((await toasts(page)).some((t) => /Class checked/.test(t)));
    assert.equal((await snap(page)).checks.length, 1);
    await box.click();
    assert.equal(await box.getAttribute('aria-checked'), 'false');
    assert.ok((await toasts(page)).some((t) => /Class: cleared/.test(t)));
    assert.equal((await snap(page)).checks.length, 0);
  });
  await shot(page, `first-run-habits-${env.file}`);

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 2. The task timer from typing to the corrections on the result card.
async function taskFlow(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `task (${env.name})`;
  const DESC = 'Write lab report intro';

  await check(`${tag}: typing a description shows where its target will come from`, async () => {
    await page.fill('#task-desc', DESC);
    await page.waitForSelector('#task-target');
    assert.match(await txt(page, '#task-target'), /No similar task yet\. This one sets the first time to beat\./);
  });

  await check(`${tag}: Start shows a running stopwatch with the description`, async () => {
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    assert.equal(await txt(page, '.race-title'), DESC);
    assert.ok(near(await timerSecs(page, 'Task time'), 0, 2));
    await page.waitForTimeout(1300);
    assert.ok((await timerSecs(page, 'Task time')) >= 1, 'the stopwatch moves');
    assert.match(await page.title(), /^0:0\d · Ghost Lap$/, 'the tab title carries the time');
  });
  await shot(page, `task-running-${env.file}`);

  await check(`${tag}: Pause freezes the stopwatch and Resume carries on from there`, async () => {
    await page.clock.fastForward('04:00');
    await page.waitForTimeout(400);
    await page.click('#task-pause');
    await page.waitForSelector('#task-resume');
    assert.match(await txt(page, '#task-mark'), /^Paused at 14:04\.$/);
    const before = await timerSecs(page, 'Task time');
    await page.clock.fastForward('05:00');
    await page.waitForTimeout(600);
    assert.equal(await timerSecs(page, 'Task time'), before, 'no time passes on the stopwatch while paused');
    await page.click('#task-resume');
    await page.waitForSelector('#task-pause');
    await page.waitForTimeout(1300);
    const after = await timerSecs(page, 'Task time');
    assert.ok(after > before && after <= before + 4, `resumed at ${after}s from ${before}s`);
  });

  await check(`${tag}: the description can be changed while the timer runs`, async () => {
    const before = await timerSecs(page, 'Task time');
    await page.click('.race-title');
    await page.waitForSelector('#task-rename');
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'task-rename', null, { timeout: 3000 }); // the box takes the cursor
    assert.equal(await page.inputValue('#task-rename'), DESC);
    await page.fill('#task-rename', 'Write lab report introduction');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.race-title');
    assert.equal(await txt(page, '.race-title'), 'Write lab report introduction');
    assert.equal((await snap(page)).active.task.desc, 'Write lab report introduction');
    assert.ok((await timerSecs(page, 'Task time')) >= before, 'renaming does not reset the stopwatch');
  });

  await check(`${tag}: Finish shows the result card: time, comparison, a find, what is next`, async () => {
    await page.clock.fastForward('08:00');
    await page.waitForTimeout(400);
    await page.click('#task-finish');
    await card(page);
    assert.match(await txt(page, '#result-title'), /^write lab report introduction$/i);
    assert.ok(near(await cardSecs(page), 12 * 60, 6), `card shows ${await cardSecs(page)}s`);
    assert.equal(await txt(page, '#result-compare'), 'Nothing similar logged before.');
    assert.match(await txt(page, '#result-find'), /First task finished\./);
    assert.match(await txt(page, '#result-next'), /Next target for this kind: \d+:\d\d\./);
    for (const id of ['#result-start-focus', '#result-new-task', '#result-done', '#queue-next', '#result-more']) assert.equal(await count(page, id), 1, id);
    const s = await snap(page);
    assert.equal(s.log.length, 1);
    assert.equal(s.active.task, null);
    assert.ok(near(Math.floor(s.log[0].ms / 1000), 12 * 60, 6));
    assert.ok(Math.abs(s.log[0].pausedMs - 5 * MIN) < 3000, 'the five paused minutes are recorded as paused');
  });
  await shot(page, `task-result-first-${env.file}`);

  await check(`${tag}: Details lists start, end and the pause`, async () => {
    await page.click('#result-more');
    await page.waitForSelector('.details');
    const facts = await txt(page, '.facts');
    assert.match(facts, /Started today, 14:00/);
    assert.match(facts, /Ended 14:17/);
    assert.match(facts, /Paused for 5 min/);
    await page.click('#result-done');
    await page.waitForSelector('.scrim', { state: 'detached' });
  });

  await check(`${tag}: the same task typed again gets a target with its source, and a one-tap chip`, async () => {
    assert.equal(await page.locator('.chips.scroll .chip', { hasText: 'Write lab report introduction' }).count(), 1);
    await page.fill('#task-desc', 'Write lab report introduction');
    await page.waitForSelector('#task-target strong');
    const line = await txt(page, '#task-target');
    assert.match(line, /Target \d+:\d\d · .*Write lab report introduction.*today/);
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    assert.match(await txt(page, '#task-mark'), /^Target \d+:\d\d\. /);
  });

  await check(`${tag}: the second result is compared with the first, with a chart of both`, async () => {
    await page.clock.fastForward('10:00');
    await page.waitForTimeout(400);
    await page.click('#task-finish');
    await card(page);
    assert.match(await txt(page, '#result-compare'), /^\d+:\d\d under the target \(\d+:\d\d\)/);
    assert.equal(await count(page, '#result .chart circle[tabindex]'), 2, 'one dot per similar task');
    assert.match(await txt(page, '#result'), /1 similar task since 18 Nov/);
  });
  await shot(page, `task-result-second-${env.file}`);

  await check(
    `${tag}: the numbers on the comparison line add up`,
    async () => {
      const line = await txt(page, '#result-compare');
      const m = line.match(/^(\d+:\d\d) under the target \((\d+:\d\d)\)/);
      if (!m) throw new Skip(`set-up: the line reads "${line}"`);
      const shown = await cardSecs(page);
      assert.equal(asClock(clockSecs(m[2]) - shown), m[1], `the card shows ${asClock(shown)} and "${line}"`);
    },
  );

  const id2 = (await snap(page)).log.find((r) => near(Math.floor(r.ms / 1000), 600, 6)).id;
  const rec = async () => (await snap(page)).log.find((r) => r.id === id2);

  await check(`${tag}: Details > Rename changes the entry and the card title`, async () => {
    await page.click('#result-more');
    await page.waitForSelector('#edit-desc');
    assert.equal(await count(page, '#similar-list .row'), 1, 'the earlier run is listed');
    await page.fill('#edit-desc', 'Write lab report methods');
    await page.locator('.details button', { hasText: 'Rename' }).click();
    await page.waitForTimeout(250);
    assert.ok((await toasts(page)).includes('Description changed.'));
    assert.match(await txt(page, '#result-title'), /^write lab report methods$/i);
    assert.equal((await rec()).desc, 'Write lab report methods');
  });

  await check(`${tag}: Details > Shorten moves the end earlier and tags the entry as edited`, async () => {
    const before = await rec();
    await page.fill('#edit-cut', '4');
    await page.locator('.details button', { hasText: 'Shorten' }).click();
    await page.waitForTimeout(300);
    const after = await rec();
    assert.equal(after.ms, before.ms - 4 * MIN);
    assert.equal(after.end, before.end - 4 * MIN);
    assert.equal(after.start, before.start);
    assert.equal(after.edited, 1);
    assert.ok(near(await cardSecs(page), 6 * 60, 6));
    assert.match(await txt(page, '#result .result-time'), /edited/i);
    assert.ok((await toasts(page)).some((t) => /End time moved earlier/.test(t)));
  });

  await check(`${tag}: Details > Shorten will not take off more minutes than the entry has`, async () => {
    const before = await rec();
    assert.equal(await page.getAttribute('#edit-cut', 'max'), '5');
    await page.fill('#edit-cut', '99');
    await page.locator('.details button', { hasText: 'Shorten' }).click();
    await page.waitForTimeout(250);
    assert.equal((await rec()).ms, before.ms);
    await page.fill('#edit-cut', '');
  });
  await page.locator('#edit-delete').scrollIntoViewIfNeeded();
  await shot(page, `task-details-${env.file}`);

  await check(`${tag}: Details > Delete asks twice, closes the card, and Undo brings the entry back`, async () => {
    const before = await rec();
    await page.click('#edit-delete');
    assert.equal(await txt(page, '#edit-delete'), 'Tap again to delete');
    assert.ok(await rec(), 'one tap does not delete');
    await page.click('#edit-delete');
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await rec(), undefined);
    assert.equal((await snap(page)).log.length, 1);
    await toastAction(page, 'Entry deleted.', 'Undo').click();
    await page.waitForTimeout(300);
    const back = await rec();
    assert.ok(back, 'the entry is back');
    assert.equal(back.desc, before.desc);
    assert.equal(back.ms, before.ms);
    assert.equal(back.edited, 1);
    assert.equal(await page.locator('.chips.scroll .chip', { hasText: 'Write lab report methods' }).count(), 1, 'and it is offered as a chip again');
  });

  await check(`${tag}: a task under 20 seconds is not saved, and says so`, async () => {
    await page.fill('#task-desc', 'Quick thing');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await page.clock.fastForward('00:05');
    await page.waitForTimeout(300);
    await page.click('#task-finish');
    await page.waitForSelector('#task-desc');
    assert.ok((await toasts(page)).some((t) => /^Under 20 seconds, so it was not saved\./.test(t)));
    const s = await snap(page);
    assert.equal(s.log.length, 2);
    assert.equal(s.active.task, null);
    assert.equal(await count(page, '.scrim'), 0, 'no result card for an unsaved timer');
  });

  await check(`${tag}: "Save anyway" saves the short task and opens its card`, async () => {
    await toastAction(page, 'Under 20 seconds', 'Save anyway').click();
    await card(page);
    assert.match(await txt(page, '#result-title'), /^quick thing$/i);
    assert.ok(near(await cardSecs(page), 5, 3));
    const s = await snap(page);
    assert.equal(s.log.length, 3);
    assert.ok(s.log.some((r) => r.desc === 'Quick thing' && r.ms < 20_000));
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 3. The focus timer.
async function focusFlow(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `focus (${env.name})`;

  await check(`${tag}: Start shows the running stopwatch, when it began and the next mark`, async () => {
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    assert.match(await txt(page, '.race.focus .race-head'), /since 14:00/);
    assert.match(await txt(page, '#focus-mark'), /^Next mark: \d+:\d\d, /);
    assert.equal(await count(page, '#focus-start'), 0, 'the start button is replaced by the running timer');
  });
  await shot(page, `focus-running-${env.file}`);

  await check(`${tag}: stopping under 2 minutes does not save, and says so`, async () => {
    await page.clock.fastForward('01:00');
    await page.waitForTimeout(400);
    await page.click('#focus-stop');
    await page.waitForSelector('#focus-start');
    assert.ok((await toasts(page)).some((t) => /^Under 2 minutes, so it was not saved\./.test(t)));
    const s = await snap(page);
    assert.equal(s.log.length, 0);
    assert.equal(s.active.focus, null);
    assert.equal(await count(page, '.scrim'), 0);
  });

  await check(`${tag}: "Save anyway" saves the short run and opens its card`, async () => {
    await toastAction(page, 'Under 2 minutes', 'Save anyway').click();
    await card(page);
    assert.ok(near(await cardSecs(page), 60, 4));
    assert.match(await txt(page, '#result-compare'), /^Logged\./);
    assert.equal(await count(page, '#result .why'), 0, 'a run this short is not asked what ended it');
    const s = await snap(page);
    assert.equal(s.log.length, 1);
    assert.equal(s.log[0].kind, 'focus');
    await page.click('#result-done');
    await page.waitForSelector('.scrim', { state: 'detached' });
  });

  await check(`${tag}: a run stopped after 27 minutes gets a card with the target line and its place`, async () => {
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 27);
    assert.ok(near(await timerSecs(page, 'Focus time'), 27 * 60, 4));
    assert.match(await txt(page, '#focus-mark'), /Next mark: 30:00, 30 minutes\./);
    await page.click('#focus-stop');
    await card(page);
    assert.match(await txt(page, '#result-title'), /^stopped$/i);
    assert.ok(near(await cardSecs(page), 27 * 60, 4));
    assert.match(await txt(page, '#result-compare'), /^Target \d+:\d\d passed by \d+:\d\d\.$/);
    assert.match(await txt(page, '#result-placing'), /^Longest of 2 /);
    assert.match(await txt(page, '#result-next'), /Next target: \d+ min\./);
    const s = await snap(page);
    assert.equal(s.log.length, 2);
    assert.ok(s.log.some((r) => near(Math.floor(r.ms / 1000), 27 * 60, 4)));
  });
  await shot(page, `focus-result-${env.file}`);

  await check(`${tag}: "What ended it?" offers five reasons; one tap stores it, a second tap clears it`, async () => {
    const chips = page.locator('#result .why .chip');
    assert.deepEqual((await chips.allInnerTexts()).map((s) => s.trim()), ['Phone', 'Someone interrupted', 'Hungry or tired', 'Got stuck', 'The work was done']);
    const why = async () => (await snap(page)).log.find((r) => r.ms > 20 * MIN).why;
    await chips.nth(0).click();
    assert.equal(await chips.nth(0).getAttribute('aria-pressed'), 'true');
    assert.equal(await why(), 'phone');
    await chips.nth(0).click();
    assert.equal(await chips.nth(0).getAttribute('aria-pressed'), 'false');
    assert.equal(await why(), '');
    await chips.nth(3).click();
    assert.equal(await why(), 'stuck');
    assert.equal(await page.locator('#result .why .chip[aria-pressed="true"]').count(), 1);
  });

  await check(`${tag}: "Start another" closes the card and starts a new run at the target it named`, async () => {
    const label = await txt(page, '#result-start-focus');
    const m = label.match(/^Start another · (\d+) min$/);
    assert.ok(m, `button reads "${label}"`);
    await page.click('#result-start-focus');
    await page.waitForSelector('#focus-stop');
    assert.equal(await count(page, '.scrim'), 0);
    const s = await snap(page);
    assert.ok(s.active.focus, 'a new run is going');
    assert.equal(Math.round(s.active.focus.target.ms / MIN), Number(m[1]));
    assert.ok(near(await timerSecs(page, 'Focus time'), 0, 2));
    assert.equal(s.log.length, 2, 'nothing else was logged');
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 4. Both timers at once, across a reload.
async function bothTimers(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `both timers (${env.name})`;

  await check(`${tag}: a focus run starts while a task runs, and both stopwatches show`, async () => {
    await page.fill('#task-desc', 'Essay outline');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await page.clock.fastForward('03:00');
    assert.match(await txt(page, '#focus-h'), /on ‘Essay outline’/i);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.waitForTimeout(400);
    assert.equal(await count(page, '[role="timer"]'), 2);
    assert.ok(near(await timerSecs(page, 'Task time'), 180, 3));
    assert.ok(near(await timerSecs(page, 'Focus time'), 0, 3));
  });
  await shot(page, `both-running-${env.file}`);
  await check(`${tag}: with both running nothing overlaps or leaves the screen`, async () => {
    await assertClean(page);
    await assertBottomClear(page);
  });

  await check(`${tag}: a reload keeps both running with the right elapsed time`, async () => {
    await page.clock.fastForward('10:00');
    await page.waitForTimeout(400);
    await reload(page);
    await page.waitForTimeout(400);
    assert.ok(near(await timerSecs(page, 'Task time'), 13 * 60, 5), `task at ${await timerSecs(page, 'Task time')}s`);
    assert.ok(near(await timerSecs(page, 'Focus time'), 10 * 60, 5), `focus at ${await timerSecs(page, 'Focus time')}s`);
    const before = await timerSecs(page, 'Focus time');
    await page.waitForTimeout(1300);
    assert.ok((await timerSecs(page, 'Focus time')) > before, 'and they keep counting');
    assert.match(await page.title(), /^10:0\d · Ghost Lap$/, 'the tab title carries the focus run');
  });

  await check(`${tag}: a reload keeps a paused task paused at the same time`, async () => {
    await page.click('#task-pause');
    await page.waitForSelector('#task-resume');
    const before = await timerSecs(page, 'Task time');
    await page.clock.fastForward('20:00');
    await reload(page);
    assert.equal(await count(page, '#task-resume'), 1);
    assert.equal(await timerSecs(page, 'Task time'), before);
    await page.click('#task-resume');
    await page.waitForSelector('#task-pause');
  });

  await check(`${tag}: stopping the focus run leaves the task running and notes what it was on`, async () => {
    await page.click('#focus-stop');
    await card(page);
    assert.ok(near(await cardSecs(page), 30 * 60, 8));
    assert.equal(await count(page, '#result-new-task'), 0, 'no "New task" while a task is running');
    await page.click('#result-more');
    assert.match(await txt(page, '.facts'), /While on Essay outline/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await count(page, '#task-finish'), 1);
    assert.ok((await snap(page)).active.task);
  });

  await check(`${tag}: finishing the task while a focus run is going offers no second focus run`, async () => {
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.click('#task-finish');
    await card(page);
    assert.equal(await count(page, '#result-start-focus'), 0);
    await page.click('#result-done');
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await count(page, '#focus-stop'), 1, 'the focus run is still going');
  });

  await check(`${tag}: "Discard this timer" logs nothing and Undo puts the timer back`, async () => {
    await page.fill('#task-desc', 'To discard');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await page.clock.fastForward('02:00');
    const n = (await snap(page)).log.length;
    await page.locator('button', { hasText: 'Discard this timer' }).click();
    await page.waitForSelector('#task-desc');
    assert.equal((await snap(page)).log.length, n);
    await toastAction(page, 'Timer discarded', 'Undo').click();
    await page.waitForSelector('#task-finish');
    assert.ok(near(await timerSecs(page, 'Task time'), 120, 4));
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 5. A timer left running.
async function staleTimers(browser, env, full) {
  const tag = `left running (${env.name})`;
  const allErrors = [];
  const fresh = async (slot) => {
    const o = await open(browser, env);
    allErrors.push(o.errors);
    if (slot === 'task') {
      await o.page.fill('#task-desc', 'Essay outline');
      await o.page.click('#task-start');
      await o.page.waitForSelector('#task-finish');
    } else {
      await o.page.click('#focus-start');
      await o.page.waitForSelector('#focus-stop');
    }
    return o;
  };

  {
    const { ctx, page } = await fresh('task');
    await check(`${tag}: a task aged 9 hours becomes a "when did it end?" row under the start controls`, async () => {
      await age(page, 'task', 9 * 60);
      await page.waitForSelector('#stale-task');
      const row = await txt(page, '#stale-task');
      assert.match(row, /‘Essay outline’ has been running since 05:00\. When did it end\?/);
      for (const label of ['Pick a time', 'Still going', 'Discard']) assert.equal(await page.locator('#stale-task .chip', { hasText: label }).count(), 1, label);
      assert.equal(await count(page, '#task-finish'), 0, 'it is no longer shown as the running timer');
      assert.ok(await page.isVisible('#task-desc'));
      assert.ok(await page.isVisible('#focus-start'));
    });
    await shot(page, `stale-row-${env.file}`);
    await check(`${tag}: the row does not block starting another task; with no end time to go by, the old one is dropped and the app says so`, async () => {
      await page.fill('#task-desc', 'New thing');
      await page.click('#task-start');
      await page.waitForSelector('#task-finish');
      const s = await snap(page);
      assert.equal(s.active.task.desc, 'New thing');
      assert.equal(s.log.length, 0, 'a guessed length is not logged');
      assert.match((await toasts(page)).join(' | '), /had no end time to go by, so it was not logged/);
      assert.equal(await count(page, '#stale-task'), 0);
    });
    await ctx.close();
  }

  {
    const { ctx, page } = await fresh('focus');
    await check(`${tag}: a focus run aged 9 hours becomes a row too, and a new run can start over it`, async () => {
      await age(page, 'focus', 9 * 60);
      await page.waitForSelector('#stale-focus');
      assert.match(await txt(page, '#stale-focus'), /A focus run has been running since 05:00\. When did it end\?/);
      await page.click('#focus-start');
      await page.waitForSelector('#focus-stop');
      const s = await snap(page);
      assert.ok(near(await timerSecs(page, 'Focus time'), 0, 3));
      assert.equal(s.log.length, 0, 'a guessed length is not logged');
      assert.match((await toasts(page)).join(' | '), /had no end time to go by, so it was not logged/);
    });
    await ctx.close();
  }

  if (!full) return allErrors;

  {
    const { ctx, page } = await fresh('task');
    await check(`${tag}: "Still going" puts the timer back on screen with its full time, and it stays so after a reload`, async () => {
      await age(page, 'task', 9 * 60);
      await page.locator('#stale-task .chip', { hasText: 'Still going' }).click();
      await page.waitForSelector('#task-finish');
      assert.equal(await count(page, '#stale-task'), 0);
      assert.ok(near(await timerSecs(page, 'Task time'), 9 * 3600, 6));
      await reload(page);
      assert.equal(await count(page, '#stale-task'), 0);
      assert.equal(await count(page, '#task-finish'), 1);
    });
    await shot(page, `stale-still-going-${env.file}`);
    await check(`${tag}: a nine-hour stopwatch fits the screen`, async () => assertClean(page, ['scroll', 'offscreen', 'overlap']));
    await ctx.close();
  }

  {
    const { ctx, page } = await fresh('task');
    await check(`${tag}: "Discard" drops the timer and logs nothing`, async () => {
      await age(page, 'task', 9 * 60);
      await page.locator('#stale-task .chip', { hasText: 'Discard' }).click();
      await page.waitForSelector('#stale-task', { state: 'detached' });
      const s = await snap(page);
      assert.equal(s.log.length, 0);
      assert.equal(s.active.task, null);
    });
    await ctx.close();
  }

  {
    const { ctx, page } = await fresh('task');
    await age(page, 'task', 9 * 60);
    await check(`${tag}: "Pick a time" refuses a time before the start`, async () => {
      await page.locator('#stale-task .chip', { hasText: 'Pick a time' }).click();
      await page.waitForSelector('#stale-end-task');
      assert.equal(await page.getAttribute('#stale-end-task', 'min'), '2026-11-18T05:00');
      assert.equal(await page.getAttribute('#stale-end-task', 'max'), '2026-11-18T14:00');
      await page.fill('#stale-end-task', '2026-11-18T04:30');
      await page.locator('#stale-task button', { hasText: 'Set' }).click();
      await page.waitForTimeout(250);
      assert.equal((await snap(page)).log.length, 0);
      assert.equal(await count(page, '#stale-task'), 1);
    });
    await shot(page, `stale-pick-${env.file}`);
    await check(`${tag}: "Pick a time" logs the task as ending then, tagged as edited`, async () => {
      await page.fill('#stale-end-task', '2026-11-18T06:30');
      await page.locator('#stale-task button', { hasText: 'Set' }).click();
      await page.waitForSelector('#stale-task', { state: 'detached' });
      const s = await snap(page);
      assert.equal(s.log.length, 1);
      assert.equal(s.active.task, null);
      assert.equal(new Date(s.log[0].end).toISOString(), '2026-11-18T11:30:00.000Z');
      assert.ok(Math.abs(s.log[0].ms - 90 * MIN) < MIN);
      assert.equal(s.log[0].edited, 1);
    });
    await ctx.close();
  }

  {
    const { ctx, page } = await fresh('task');
    await check(`${tag}: after the app was closed for 9 hours the row offers the time it was last on screen, and that option logs it`, async () => {
      await page.clock.fastForward('13:00');
      await page.waitForTimeout(300);
      await leaveFor(page, '09:00:00');
      await page.waitForSelector('#stale-task');
      const chip = page.locator('#stale-task .chip', { hasText: 'when this was last on screen' });
      assert.match(await chip.innerText(), /^14:13, when this was last on screen$/);
      await chip.click();
      await page.waitForSelector('#stale-task', { state: 'detached' });
      const s = await snap(page);
      assert.equal(s.log.length, 1);
      assert.ok(Math.abs(s.log[0].ms - 13 * MIN) < 5000, `logged ${Math.round(s.log[0].ms / 1000)}s`);
      assert.equal(s.log[0].edited, 1);
    });
    await ctx.close();
  }

  {
    const { ctx, page } = await fresh('focus');
    await check(
      `${tag}: a stale focus run seen on two visits is not logged as a nine-hour run when the next run starts`,
      async () => {
        await page.clock.fastForward('13:00');
        await page.waitForTimeout(300);
        await leaveFor(page, '09:00:00'); // 23:13: the row is shown; the person does nothing
        await page.waitForSelector('#stale-focus');
        await leaveFor(page, '09:00:00'); // 08:13 next day
        await page.waitForSelector('#stale-focus');
        const row = await txt(page, '#stale-focus');
        await page.click('#focus-start');
        await page.waitForSelector('#focus-stop');
        const s = await snap(page);
        assert.equal(s.log.length, 1);
        assert.match(row, /14:13, when this was last on screen/, 'the second visit still offers the time the run was first left');
        await tab(page, 'Boards');
        await page.locator('.seg button', { hasText: 'All time' }).click();
        await shot(page, `stale-second-visit-board-${env.file}`);
        assert.ok(Math.abs(s.log[0].ms - 13 * MIN) < 5000, `the old run was logged as ${(s.log[0].ms / MIN).toFixed(1)} min and the all-time board reads "${await txt(page, '#board')}"; the row had read "${row}"`);
        assert.equal(s.log[0].edited, 1);
        // The app answered the question for the person, so it says what it logged.
        assert.match((await toasts(page)).join(' | '), /Logged as 13:0\d, ending Wed 18 Nov, 14:13\. It is tagged as edited\./);
      },
    );
    await ctx.close();
  }
  return allErrors;
}

// 6. Boards.
async function boardsFlow(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `boards (${env.name})`;
  await tab(page, 'Boards');
  const seg = (label) => page.locator('.seg button', { hasText: label });
  const rowSecs = async () => (await page.locator('#board .board-time').allInnerTexts()).map(clockSecs);

  await check(`${tag}: with no data each window and both board modes say what will fill them`, async () => {
    assert.equal(await seg('This week').getAttribute('aria-pressed'), 'true', 'opens on This week');
    assert.equal(await seg('Single runs').getAttribute('aria-pressed'), 'true');
    assert.match(await txt(page, 'section[aria-labelledby="board-h"] .empty'), /^This week’s board is open\. The next focus run takes the top spot\.$/);
    await seg('30 days').click();
    assert.match(await txt(page, 'section[aria-labelledby="board-h"] .empty'), /^The 30-day board is open\./);
    await seg('All time').click();
    assert.match(await txt(page, 'section[aria-labelledby="board-h"] .empty'), /^Start a focus run from Run/);
    await seg('Whole days').click();
    assert.equal(await count(page, 'section[aria-labelledby="board-h"] .empty'), 1);
    assert.match(await txt(page, 'section[aria-labelledby="kinds-h"] .empty'), /^No tasks yet\./);
    await seg('Single runs').click();
    await seg('This week').click();
  });
  await shot(page, `boards-empty-${env.file}`);

  await check(`${tag}: "Load example data" fills the boards`, async () => {
    await page.locator('main button', { hasText: 'Load example data' }).click();
    await page.waitForSelector('#board');
    assert.ok((await count(page, '#board li')) >= 1);
    assert.ok((await count(page, 'section[aria-labelledby="kinds-h"] button.row')) >= 5);
  });

  let week = 0;
  await check(`${tag}: This week is ranked longest first, numbered from 1`, async () => {
    const secs = await rowSecs();
    week = secs.length;
    assert.ok(week >= 1 && week <= 5);
    assert.deepEqual(secs, [...secs].sort((a, b) => b - a));
    assert.deepEqual((await page.locator('#board .rank').allInnerTexts()).map(Number), secs.map((_, i) => i + 1));
  });
  await shot(page, `boards-week-${env.file}`);

  await check(`${tag}: 30 days and All time widen the window and stay ranked`, async () => {
    await seg('30 days').click();
    const d30 = await rowSecs();
    await seg('All time').click();
    const all = await rowSecs();
    assert.equal(all.length, 5);
    assert.deepEqual(d30, [...d30].sort((a, b) => b - a));
    assert.deepEqual(all, [...all].sort((a, b) => b - a));
    assert.ok(all[0] >= d30[0], 'the all-time best is at least the 30-day best');
    const longest = Math.max(...(await snap(page)).log.filter((r) => r.kind === 'focus').map((r) => Math.floor(r.ms / 1000)));
    assert.equal(all[0], longest, 'the top row is the longest run in the log');
  });

  await check(`${tag}: "Show the top 10" lists ten`, async () => {
    await page.locator('main button', { hasText: 'Show the top 10' }).click();
    assert.equal(await count(page, '#board li'), 10);
    await page.locator('main button', { hasText: 'Show the top 5' }).click();
    assert.equal(await count(page, '#board li'), 5);
  });

  await check(`${tag}: Whole days ranks days by total focus, with run counts`, async () => {
    await seg('Whole days').click();
    assert.equal(await seg('Whole days').getAttribute('aria-pressed'), 'true');
    const subs = await page.locator('#board .sub').allInnerTexts();
    assert.equal(subs.length, 5);
    for (const s of subs) assert.match(s, / · \d+ runs?$/);
    assert.match((await page.locator('#board .board-time').allInnerTexts())[0], /^\d+ h( \d+ min)?$|^\d+ min$/);
    assert.equal(await count(page, '#board button.board-row'), 0, 'day rows are not entries to open');
  });
  await shot(page, `boards-days-${env.file}`);

  await check(`${tag}: opening a focus entry shows its card; Escape closes it and focus returns to the row`, async () => {
    await seg('Single runs').click();
    const first = page.locator('#board button.board-row').first();
    const secs = (await rowSecs())[0];
    await first.click();
    await card(page);
    assert.equal(await cardSecs(page), secs);
    assert.match(await txt(page, '#result'), /What ended it\?/);
    assert.equal(await count(page, '#result-next'), 0, 'an old entry offers no "next" block');
    await shot(page, `boards-entry-${env.file}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await expectFocus(page, /^button\[1 /);
  });
  await closeSheet(page);

  await check(`${tag}: opening a task kind shows its latest run against the similar ones`, async () => {
    await page.locator('section[aria-labelledby="kinds-h"] button.row', { hasText: 'Chem lab report' }).first().click();
    await card(page);
    assert.match(await txt(page, '#result-title'), /^chem lab report$/i);
    assert.ok((await count(page, '#result .chart circle[tabindex]')) >= 5);
    assert.match(await txt(page, '#result'), /\d+ similar tasks since/);
    await page.click('#result-more');
    assert.ok((await count(page, '#similar-list .row')) >= 5);
    await shot(page, `boards-kind-${env.file}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
  });
  await closeSheet(page);

  await check(`${tag}: the log lists every entry, tasks and focus runs, newest first, and any of them opens its card`, async () => {
    const all = (await snap(page)).log.sort((a, b) => b.end - a.end);
    assert.equal(await count(page, '#log button.row'), 8, 'eight rows to begin with');
    assert.match(await txt(page, '#log-more'), new RegExp(`^Show 30 more of ${all.length}$`));
    for (let i = 0; i < 20 && (await count(page, '#log-more')); i++) await page.click('#log-more');
    assert.equal(await count(page, '#log button.row'), all.length, 'every entry is listed');
    const oldest = all[all.length - 1];
    await page.locator('#log button.row').last().click();
    await page.waitForSelector('#result');
    await page.click('#result-more');
    assert.ok(await page.isVisible('#edit-delete'), 'and can be corrected or deleted from its card');
    const text = await txt(page, '#result');
    await closeSheet(page);
    if (oldest.kind === 'task') assert.ok(text.toLowerCase().includes(oldest.desc.toLowerCase()), `the card is for "${oldest.desc}": ${text.slice(0, 80)}`);
  });

  await check(`${tag}: deleting an entry from its card takes it off the board, and Undo puts it back`, async () => {
    await seg('All time').click();
    const before = await rowSecs();
    await page.locator('#board button.board-row').first().click();
    await card(page);
    await page.click('#result-more');
    await page.click('#edit-delete');
    await page.click('#edit-delete');
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.deepEqual((await rowSecs()).slice(0, 4), before.slice(1, 5));
    await toastAction(page, 'Entry deleted.', 'Undo').click();
    await page.waitForTimeout(300);
    assert.deepEqual(await rowSecs(), before);
  });

  await check(
    `${tag}: Tasks by kind shows no "fastest" time for a task done in steps`,
    async () => {
      const row = await txt(page, page.locator('section[aria-labelledby="kinds-h"] button.row', { hasText: 'PCR setup' }).first());
      assert.match(row, /in \d+ steps/, 'set-up: the example data has a stepped task');
      assert.doesNotMatch(row, /fastest/, `the row reads "${row}"`);
    },
  );

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 7. Habits.
async function habitsFlow(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `habits (${env.name})`;
  await tab(page, 'Habits');
  const cell = (habit, i) => page.locator('.habit', { hasText: habit }).locator('.grid-row .cell').nth(i); // 0 = Monday
  const label = async (habit, i) => cell(habit, i).getAttribute('aria-label');

  await check(`${tag}: with no habits the page explains them and offers Class and Gym`, async () => {
    assert.match(await txt(page, '.empty'), /^No habits yet\./);
    assert.equal(await page.locator('.empty .chip').count(), 2);
    assert.equal(await count(page, '#habits-earlier'), 0);
  });

  await check(`${tag}: adding Class gives a row of seven boxes, with today (Wed) open and Friday still to come`, async () => {
    await page.locator('.empty .chip', { hasText: 'Class' }).click();
    await page.waitForSelector('#habit');
    await page.locator('#habit button', { hasText: 'Add habit' }).click();
    await page.waitForSelector('.habit');
    assert.equal(await page.locator('.habit .grid-row .cell').count(), 7);
    assert.equal(await label('Class', 2), 'Class, today: due today, open');
    assert.equal(await label('Class', 1), 'Class, Tue 17 Nov: not due');
    assert.equal(await label('Class', 4), 'Class, Fri 20 Nov: coming up');
    assert.ok(await cell('Class', 4).isDisabled(), 'a day that has not come cannot be ticked');
    assert.match(await txt(page, '.habit-week'), /^Today and Fri are open this week\.$/);
    assert.equal(await txt(page, '.col-h.today'), 'We');
  });

  await check(`${tag}: a box cycles done > did not apply > open, with a toast at each step`, async () => {
    await cell('Class', 2).click();
    assert.equal(await label('Class', 2), 'Class, today: done');
    assert.ok((await toasts(page)).some((t) => /^Class checked\./.test(t)));
    await cell('Class', 2).click();
    assert.equal(await label('Class', 2), 'Class, today: did not apply');
    assert.ok((await toasts(page)).some((t) => /^Class: marked as not applying that day\. It is left out of your count\.$/.test(t)));
    assert.equal((await snap(page)).checks.find((c) => c.day === '2026-11-18').v, 2);
    await cell('Class', 2).click();
    assert.equal(await label('Class', 2), 'Class, today: due today, open');
    assert.ok((await toasts(page)).some((t) => /^Class: cleared\.$/.test(t)));
    assert.equal((await snap(page)).checks.length, 0);
  });

  await check(`${tag}: ticking today and Monday shows a rolling count and what is still open`, async () => {
    await cell('Class', 2).click();
    await cell('Class', 0).click();
    assert.equal(await label('Class', 0), 'Class, Mon 16 Nov: done');
    assert.equal(await txt(page, '.habit-count'), '2 of last 2');
    assert.match(await txt(page, '.habit-week'), /^2 this week\. Fri is open\.$/);
    await tab(page, 'Run');
    assert.equal(await page.getAttribute('.box', 'aria-checked'), 'true', 'the tick shows on Run too');
    await tab(page, 'Habits');
  });
  await shot(page, `habits-week-${env.file}`);

  await check(`${tag}: Earlier weeks opens eight weeks, oldest first, and an earlier day can be ticked there`, async () => {
    await page.click('#habits-earlier');
    assert.equal(await page.getAttribute('#habits-earlier', 'aria-expanded'), 'true');
    const labels = (await page.locator('.heat-label').allInnerTexts()).map((s) => s.trim());
    assert.deepEqual(labels, ['21 Sep', '28 Sep', '5 Oct', '12 Oct', '19 Oct', '26 Oct', '2 Nov', '9 Nov']);
    const lastFri = page.locator('.heat-row').nth(7).locator('.cell').nth(4);
    assert.match(await lastFri.getAttribute('aria-label'), /^Class, Fri 13 Nov: /);
    await lastFri.click();
    assert.equal(await lastFri.getAttribute('aria-label'), 'Class, Fri 13 Nov: done');
    assert.equal((await snap(page)).checks.length, 3);
    await shot(page, `habits-earlier-${env.file}`);
    await page.click('#habits-earlier');
    assert.equal(await count(page, '.heat'), 0);
  });

  await check(`${tag}: a second habit is added with "Add habit"; the form will not save without a name or a day`, async () => {
    await page.click('#habit-add');
    await page.waitForSelector('#habit');
    const add = page.locator('#habit button', { hasText: 'Add habit' });
    assert.ok(await add.isDisabled(), 'no name yet');
    await page.fill('#habit-name', 'Gym');
    assert.ok(!(await add.isDisabled()));
    for (const d of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) await page.locator('#habit .chip.day', { hasText: d }).click();
    assert.ok(await add.isDisabled(), 'no day chosen');
    for (const d of ['Tue', 'Thu', 'Sat']) await page.locator('#habit .chip.day', { hasText: d }).click();
    await add.click();
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await count(page, '.habit'), 2);
    assert.equal(await label('Gym', 1), 'Gym, Tue 17 Nov: not due', 'the day before it was added does not count as due');
    assert.equal(await label('Gym', 3), 'Gym, Thu 19 Nov: coming up');
  });

  await check(`${tag}: editing renames a habit and changes its days from today on`, async () => {
    await page.locator('.habit-name', { hasText: 'Gym' }).click();
    await page.waitForSelector('#habit');
    assert.match(await txt(page, '#habit-title'), /^edit habit$/i);
    assert.equal(await page.inputValue('#habit-name'), 'Gym');
    await page.fill('#habit-name', 'Climbing');
    await page.locator('#habit .chip.day', { hasText: 'Wed' }).click();
    await page.locator('#habit button', { hasText: /^Save$/ }).click();
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.ok((await toasts(page)).includes('Habit saved.'));
    assert.equal(await page.locator('.habit-name', { hasText: 'Climbing' }).count(), 1);
    assert.equal(await label('Climbing', 2), 'Climbing, today: due today, open');
    assert.equal((await snap(page)).checks.length, 3, 'the other habit keeps its ticks');
  });

  await check(`${tag}: pausing moves a habit to Paused and takes its box off Run; resuming brings both back`, async () => {
    await page.locator('.habit-name', { hasText: 'Climbing' }).click();
    await page.locator('#habit button', { hasText: 'Pause this habit' }).click();
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.ok((await toasts(page)).some((t) => /^Climbing paused\. Its history is kept\.$/.test(t)));
    assert.equal(await count(page, '.habit'), 1);
    assert.match(await txt(page, 'section[aria-labelledby="paused-h"]'), /Climbing/);
    await tab(page, 'Run');
    assert.deepEqual((await page.locator('.box').allInnerTexts()).map((s) => s.trim()), ['Class']);
    await tab(page, 'Habits');
    await page.locator('section[aria-labelledby="paused-h"] button.row').click();
    await page.locator('#habit button', { hasText: 'Resume this habit' }).click();
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.equal(await count(page, '.habit'), 2);
    assert.equal(await count(page, 'section[aria-labelledby="paused-h"]'), 0);
    await tab(page, 'Run');
    assert.deepEqual((await page.locator('.box').allInnerTexts()).map((s) => s.trim()), ['Class', 'Climbing']);
    await tab(page, 'Habits');
  });

  await check(`${tag}: deleting a habit asks twice and removes it and its box`, async () => {
    await page.locator('.habit-name', { hasText: 'Climbing' }).click();
    const del = page.locator('#habit button', { hasText: 'Delete habit and its history' });
    await del.click();
    assert.equal(await count(page, '.habit'), 2, 'one tap does not delete');
    await page.locator('#habit button', { hasText: 'Tap again to delete' }).click();
    await page.waitForSelector('.scrim', { state: 'detached' });
    assert.ok((await toasts(page)).includes('Habit deleted.'));
    assert.equal(await count(page, '.habit'), 1);
    assert.equal((await snap(page)).habits.length, 1);
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 8. Progress.
async function progressFlow(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `progress (${env.name})`;
  const tile = (name) => txt(page, `.tile:has(.tile-label:text-is("${name}")) .tile-value`);

  await tab(page, 'Progress');
  await check(`${tag}: with no data no total is printed as a zero, and the chart says when it will appear`, async () => {
    assert.equal(await count(page, '.tile'), 1);
    assert.equal(await tile('Focus time'), 'None yet');
    assert.doesNotMatch(await txt(page, 'section[aria-labelledby="totals-h"]'), /\b0\b/);
    assert.match(await txt(page, 'section[aria-labelledby="days-h"] .empty'), /once you have stopped your first focus run/);
    assert.match(await txt(page, '#save-status'), /Saved in this browser on this device only/);
  });
  await shot(page, `progress-empty-${env.file}`);

  // One 27-minute focus run, one 6-minute task, one habit tick.
  await tab(page, 'Run');
  await page.click('#focus-start');
  await page.waitForSelector('#focus-stop');
  await age(page, 'focus', 27);
  await page.click('#focus-stop');
  await card(page);
  await page.click('#result-done');
  await page.fill('#task-desc', 'Reply to emails');
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await age(page, 'task', 6);
  await page.click('#task-finish');
  await card(page);
  await page.click('#result-done');
  await page.evaluate(() => window.ghostLap.actions.saveHabit({ name: 'Gym', days: [true, true, true, true, true, true, true] }));
  await page.waitForSelector('.box');
  await page.click('.box');
  await tab(page, 'Progress');

  await check(`${tag}: the tiles count the run, the task, the tick and the day`, async () => {
    assert.equal(await tile('Focus time'), '27 min');
    assert.equal(await tile('Focus runs'), '1');
    assert.equal(await tile('Tasks finished'), '1');
    assert.equal(await tile('Habit checks'), '1');
    assert.equal(await tile('Active days'), '1');
    assert.equal(await count(page, '.tile:has(.tile-label:text-is("Weeks made"))'), 0, 'no week made yet, so no tile for it');
    assert.match(await txt(page, '.total-chip'), /^27 min focus$/);
  });

  await check(`${tag}: the chart draws 14 days with today's column, and "Show as a table" gives the same numbers`, async () => {
    assert.equal(await count(page, '.chart rect[tabindex]'), 14);
    assert.equal(await count(page, '.chart path'), 1, 'one column: today');
    assert.equal(await page.locator('.chart rect[tabindex]').nth(13).getAttribute('aria-label'), 'Wed 18 Nov: 27 min');
    assert.match(await txt(page, 'section[aria-labelledby="days-h"]'), /This week so far: 27 min of focus, 1 task\./);
    await page.locator('main button', { hasText: 'Show as a table' }).click();
    assert.equal(await count(page, '#days-table tbody tr'), 14);
    assert.equal(await txt(page, page.locator('#days-table tbody tr').first()), 'Today 27 min 1 1');
    assert.equal(await txt(page, page.locator('#days-table tbody tr').nth(1)), 'Tue 17 Nov – – –');
    await page.locator('main button', { hasText: 'Hide the table' }).click();
    assert.equal(await count(page, '#days-table'), 0);
  });
  await shot(page, `progress-own-${env.file}`);

  await check(`${tag}: "How targets are chosen" opens and closes`, async () => {
    const btn = page.locator('section[aria-labelledby="how-h"] button');
    await btn.click();
    assert.match(await txt(page, '.prose'), /about seven times in ten/);
    await btn.click();
    assert.equal(await count(page, '.prose'), 0);
  });

  await check(`${tag}: the three feedback switches change the setting and keep it across a reload`, async () => {
    assert.deepEqual((await snap(page)).settings, { sound: true, haptics: true, motion: true });
    await page.click('label[for="set-sound"]');
    await page.click('label[for="set-motion"]');
    assert.deepEqual((await snap(page)).settings, { sound: false, haptics: true, motion: false });
    await page.waitForTimeout(400);
    await reload(page);
    assert.match(await txt(page, '.tab[aria-current="page"]'), /Progress/, 'the reload stays on Progress');
    assert.deepEqual((await snap(page)).settings, { sound: false, haptics: true, motion: false });
    assert.equal(await page.isChecked('#set-sound'), false);
    assert.equal(await page.isChecked('#set-haptics'), true);
    assert.equal(await page.isChecked('#set-motion'), false);
  });

  await check(`${tag}: with Animation off a result card appears all at once`, async () => {
    await tab(page, 'Run');
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 3);
    await page.click('#focus-stop');
    await page.waitForSelector('#result');
    assert.equal(await count(page, '#result .result-rest.in'), 1, 'the card is not staged');
    assert.ok(near(await cardSecs(page), 180, 4));
    await page.click('#result-done');
    await tab(page, 'Progress');
    await page.click('label[for="set-sound"]');
    await page.click('label[for="set-motion"]');
    assert.deepEqual((await snap(page)).settings, { sound: true, haptics: true, motion: true });
  });

  await check(`${tag}: example data is added, then removed (asking twice) without touching own entries`, async () => {
    await page.click('#demo-add');
    await page.waitForSelector('#demo-remove');
    assert.ok((await toasts(page)).includes('Six weeks of example data added.'));
    assert.ok(Number(await tile('Focus runs')) > 40);
    assert.ok(Number(await tile('Weeks made')) >= 6);
    await shot(page, `progress-example-${env.file}`);
    await page.click('#demo-remove');
    assert.equal(await txt(page, '#demo-remove'), 'Tap again to remove it');
    assert.ok(Number(await tile('Focus runs')) > 40, 'one tap does not remove');
    await page.click('#demo-remove');
    await page.waitForSelector('#demo-add');
    assert.equal(await tile('Focus runs'), '2');
    assert.equal(await tile('Tasks finished'), '1');
    assert.equal(await tile('Habit checks'), '1');
    assert.equal(await tile('Focus time'), '30 min');
  });

  let backup = null;
  await check(`${tag}: "Export a backup" saves a dated JSON file`, async () => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.click('#data-export')]);
    assert.equal(dl.suggestedFilename(), 'ghost-lap-backup-2026-11-18.json');
    backup = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-lap-')), dl.suggestedFilename());
    await dl.saveAs(backup);
    JSON.parse(fs.readFileSync(backup, 'utf8'));
    await page.waitForTimeout(300);
    assert.ok((await toasts(page)).includes('Backup file saved.'));
  });

  await check(`${tag}: "Erase everything" asks twice, empties every count, and stays empty after a reload`, async () => {
    await page.click('#data-erase');
    assert.equal(await txt(page, '#data-erase'), 'Tap again: this cannot be undone');
    assert.equal(await tile('Focus runs'), '2', 'one tap does not erase');
    await page.click('#data-erase');
    await page.waitForTimeout(400);
    assert.ok((await toasts(page)).includes('Everything erased.'));
    assert.equal(await tile('Focus time'), 'None yet');
    assert.equal(await count(page, '.tile'), 1, 'every other total is gone');
    await reload(page);
    const s = await snap(page);
    assert.equal(s.log.length + s.habits.length + s.checks.length, 0);
    await tab(page, 'Run');
    assert.match(await txt(page, '#status-line'), /Nothing logged yet/);
    assert.equal(await page.locator('.empty .chip', { hasText: 'Class' }).count(), 1, 'the first-run starter is back');
    await tab(page, 'Progress');
  });

  await check(`${tag}: importing the backup brings the erased entries back; a file that is not a backup is refused`, async () => {
    if (!backup) throw new Error('no backup file was exported');
    await page.setInputFiles('#data-file', backup);
    await page.waitForTimeout(600);
    assert.ok((await toasts(page)).some((t) => /^Backup brought in\./.test(t)));
    assert.equal(await tile('Focus runs'), '2');
    assert.equal(await tile('Tasks finished'), '1');
    assert.equal(await tile('Habit checks'), '1');
    const junk = path.join(path.dirname(backup), 'junk.json');
    fs.writeFileSync(junk, '{"hello":1}');
    await page.setInputFiles('#data-file', junk);
    await page.waitForTimeout(400);
    assert.ok((await toasts(page)).includes('That file is not a Ghost Lap backup.'));
    assert.equal(await tile('Focus runs'), '2');
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 8b. Progress, with example data: defects that need a fuller log to show.
async function progressDefects(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `progress, example data (${env.name})`;
  const phone = env.vp.width < 860;
  await loadDemo(page);

  if (phone) {
    // Every mark of both charts, at every size, is checked in tooltips().
    await check(`${tag}: the tooltip for today's column stays on screen`, async () => {
      await tab(page, 'Progress');
      const bar = page.locator('.chart rect[tabindex]').nth(13);
      await bar.scrollIntoViewIfNeeded();
      await bar.hover();
      await page.waitForSelector('.tip');
      await shot(page, `tooltip-today-${env.file}`);
      const t = await page.evaluate(() => {
        const r = document.querySelector('.tip').getBoundingClientRect();
        return { right: Math.round(r.right), vw: document.documentElement.clientWidth };
      });
      await page.mouse.move(5, 5);
      assert.ok(t.right <= t.vw, `the tooltip ends at ${t.right}px on a ${t.vw}px screen`);
    });
  }

  // Finish one timer so the pattern that is ready is revealed and listed on Progress.
  await tab(page, 'Run');
  await page.click('#focus-start');
  await page.waitForSelector('#focus-stop');
  await age(page, 'focus', 45);
  await page.click('#focus-stop');
  await card(page);
  const revealed = (await count(page, '#result-pattern')) === 1;
  await shot(page, `result-with-pattern-${env.file}`);
  await page.click('#result-done');
  await page.waitForSelector('.scrim', { state: 'detached' });
  await tab(page, 'Progress');

  const tabsReachable = async () => {
    if (!revealed || !(await count(page, '#patterns .row'))) throw new Skip('set-up: no pattern was revealed by the example data');
    const max = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    const blocked = [];
    for (let y = 0; y <= max; y += 20) {
      await page.evaluate((y) => window.scrollTo(0, y), y);
      const hits = await page.evaluate(HITS);
      const bad = Object.entries(hits).filter(([, v]) => v !== 'ok');
      if (bad.length) blocked.push(`scrolled ${y}px: ${bad.map(([k, v]) => `${k} is under ${v}`).join(', ')}`);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(3500); // let the toast and confetti clear
    await shot(page, `progress-with-pattern-${env.file}`);
    const pos = await page.evaluate(() => getComputedStyle(document.querySelector('#patterns .row')).position);
    assert.equal(blocked.length, 0, `${blocked.length} scroll positions blocked, e.g. ${blocked[0]} (the row is position: ${pos})`);
  };
  if (phone) {
    // A pattern row once carried the header's class name and with it the
    // header's sticky position and z-index, so it lay over the tab bar.
    // Here a missing pattern is a failure: the example data always has one ready.
    await check(`${tag}: with a pattern listed, the tab bar and the header can be tapped at every scroll position`, tabsReachable);
  } else {
    // At this size the page is too short for a pattern row to reach the header.
    await check(`${tag}: with a pattern listed, the header tabs can be clicked at every scroll position`, async () => {
      try {
        await tabsReachable();
      } catch (e) {
        if (!(e instanceof Skip)) throw e;
      }
    });
  }

  await check(`${tag}: revealed patterns are listed with what they are based on`, async () => {
    if (!revealed) return;
    assert.match(await txt(page, '#patterns'), /Based on .*, as of Wed 18 Nov\./);
  });

  await check(
    `${tag}: after the example data is removed, Run is back to its first-run state`,
    async () => {
      await page.click('#demo-remove');
      await page.click('#demo-remove');
      await page.waitForSelector('#demo-add');
      const own = (await snap(page)).log;
      for (const r of own) await page.evaluate((id) => window.ghostLap.actions.deleteRec(id), r.id);
      await tab(page, 'Run');
      await shot(page, `bug-empty-after-example-removed-${env.file}`);
      const main = await txt(page);
      assert.match(main, /Nothing logged yet/, 'set-up: the log is empty again');
      assert.equal(await page.locator('.empty .chip', { hasText: 'Class' }).count(), 1, `Run reads: "${main.slice(-230)}"`);
    },
  );

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 8c. Nothing in the page lies over the tab bar or the header.
async function tabBarOnTop(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `tab bar and header (${env.name})`;
  await loadDemo(page);

  // A pattern is revealed every three to seven finished timers, so a dozen
  // six-minute focus runs are enough for two.
  const revealed = await page.evaluate(() => {
    const { actions, store } = window.ghostLap;
    const kinds = [];
    for (let i = 0; i < 12 && kinds.length < 2; i++) {
      actions.startFocus();
      const a = store.state.active;
      store.state.active = { ...a, focus: { ...a.focus, start: a.focus.start - 6 * 60_000 }, focusU: Date.now() };
      store.state.rev++;
      store.commit(['active']);
      const out = actions.stopFocus();
      if (out && out.rec && out.rec.pattern) kinds.push(out.rec.pattern.kind);
    }
    return kinds;
  });
  await page.waitForTimeout(300);

  await check(`${tag}: set-up: two patterns have been revealed and both are listed on Progress`, async () => {
    assert.equal(revealed.length, 2, `revealed: ${revealed.join(', ') || 'none'}`);
    await tab(page, 'Progress');
    assert.equal(await count(page, '#patterns .row'), 2);
    await shot(page, `progress-two-patterns-${env.file}`);
  });

  await check(`${tag}: on each tab, at the top, middle and bottom of the page, a tap on every tab button lands on it and the brand is not covered`, async () => {
    const blocked = [];
    let scrolled = 0;
    for (const name of ['Run', 'Boards', 'Habits', 'Progress']) {
      // By address, not by tapping the tab: a covered tab is what this looks for.
      await page.evaluate((id) => {
        window.location.hash = id;
      }, name.toLowerCase());
      await page.waitForTimeout(200);
      assert.equal(await txt(page, '.tab[aria-current="page"]'), name);
      // The earlier weeks make the page long enough to scroll. They are open already once a habit has a week of history.
      if (name === 'Habits' && (await page.getAttribute('#habits-earlier', 'aria-expanded')) !== 'true') await page.click('#habits-earlier');
      const max = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
      if (max > 0) scrolled++;
      for (const [where, y] of [['top', 0], ['middle', Math.round(max / 2)], ['bottom', max]]) {
        await page.evaluate((y) => window.scrollTo(0, y), y);
        const hits = await page.evaluate(HITS);
        assert.deepEqual(Object.keys(hits), ['Run', 'Boards', 'Habits', 'Progress', 'brand']);
        const bad = Object.entries(hits).filter(([, v]) => v !== 'ok');
        if (bad.length) blocked.push(`${name}, ${where} (${y}px): ${bad.map(([k, v]) => `${k} is under ${v}`).join(', ')}`);
      }
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.equal(scrolled, 4, 'set-up: every tab has a page long enough to scroll');
    assert.deepEqual(blocked, []);
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 8d. A chart's tooltip stays inside the chart, whichever mark it is for.
async function tooltips(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `chart tooltips (${env.name})`;
  await loadDemo(page);

  // Shows the tooltip of every mark in turn, by keyboard focus (and by
  // pointer where asked), and lists the ones that are not where they should be.
  const sweep = async (marks, { hover = false, shotAt = -1, file = '' } = {}) => {
    const n = await marks.count();
    const bad = [];
    const seen = new Set();
    for (let i = 0; i < n; i++) {
      for (const how of hover ? ['focus', 'hover'] : ['focus']) {
        const mark = marks.nth(i);
        if (how === 'focus') await mark.focus();
        else await mark.hover();
        await page.waitForSelector('.tip');
        const box = await mark.boundingBox();
        const cx = box.x + box.width / 2;
        const t = await page.evaluate(TIPBOX);
        seen.add(t.text);
        if (i === shotAt && how === 'focus') await shot(page, `${file}-${env.file}`);
        const why = [];
        if (t.roomLeft < -0.5) why.push(`starts ${(-t.roomLeft).toFixed(1)}px left of the chart`);
        if (t.roomRight < -0.5) why.push(`ends ${(-t.roomRight).toFixed(1)}px right of the chart`);
        if (t.left < 0 || t.right > t.vw + 0.5) why.push(`spans ${Math.round(t.left)}..${Math.round(t.right)}px of ${t.vw}px`);
        if (t.pageWidth > t.vw + 1) why.push(`the page is ${t.pageWidth}px wide`);
        if (t.sheetWider > 1) why.push(`the sheet scrolls ${t.sheetWider}px sideways`);
        if (cx < t.left - 0.5 || cx > t.right + 0.5) why.push(`is not over its mark at ${Math.round(cx)}px (${Math.round(t.left)}..${Math.round(t.right)}px)`);
        if (why.length) bad.push(`mark ${i + 1} of ${n} by ${how}, "${t.text}": ${why.join(', ')}`);
        if (how === 'focus') await mark.evaluate((el) => el.blur());
        else await page.mouse.move(2, 2);
        await page.waitForSelector('.tip', { state: 'detached' });
      }
    }
    return { n, bad, texts: seen.size };
  };

  await check(`${tag}: Focus per day: the tooltip of each of the 14 columns stays inside the chart and over its column, and never widens the page`, async () => {
    await tab(page, 'Progress');
    const marks = page.locator('section[aria-labelledby="days-h"] .chart rect[tabindex]');
    await marks.first().scrollIntoViewIfNeeded();
    const r = await sweep(marks, { hover: true, shotAt: 13, file: 'tooltip-day-last' });
    assert.equal(r.n, 14);
    assert.ok(r.texts >= 2, 'set-up: the columns have different tooltips');
    assert.deepEqual(r.bad, []);
  });

  await check(`${tag}: result card: the tooltip of every dot stays inside the chart and over its dot, and never widens the card`, async () => {
    await tab(page, 'Boards');
    await page.locator('section[aria-labelledby="kinds-h"] button.row').first().click();
    await card(page);
    const marks = page.locator('#result .chart circle[tabindex]');
    await marks.first().scrollIntoViewIfNeeded();
    const n = await marks.count();
    assert.ok(n >= 5, `set-up: ${n} dots on the chart`);
    const r = await sweep(marks, { shotAt: n - 1, file: 'tooltip-dot-last' });
    await marks.first().focus();
    await page.waitForSelector('.tip');
    await shot(page, `tooltip-dot-first-${env.file}`);
    assert.deepEqual(r.bad, []);
  });
  await closeSheet(page);

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 8e. An entry of impossible length does not stop a chart from drawing. A
// damaged backup can hold one. The axis once made a tick for every eight
// hours of the longest entry: millions of them for 1e14 ms (the page hung),
// and more than an array holds for 1e300 ms ("Invalid array length").
async function hugeTimes(browser, env) {
  const tag = `charts (${env.name})`;
  // A page that hangs never answers, so every wait here has an end.
  const within = (ms, work) => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the page did not answer in ${ms / 1000} s`)), ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  for (const [ms, name] of [[1e14, '1e14 ms'], [1e300, '1e300 ms']]) {
    const { ctx, page, errors } = await open(browser, env);
    await loadDemo(page);
    await check(`${tag}: with a focus run and a task of ${name} in the log, the day chart and a card's dot chart still draw, each with a few axis steps`, async () => {
      const work = async () => {
        await page.evaluate((ms) => {
          const { store } = window.ghostLap;
          const st = store.state;
          const now = Date.now();
          const live = [...st.log.values()].filter((r) => !r.del);
          const focus = live.find((r) => r.kind === 'focus');
          const task = live.filter((r) => r.kind === 'task' && r.desc === 'Chem lab report').pop();
          st.log.set('huge-focus', { ...focus, id: 'huge-focus', start: now - 30 * 60_000, end: now - 60_000, ms, u: now });
          st.log.set('huge-task', { ...task, id: 'huge-task', start: task.start - 3 * 3_600_000, end: task.start - 2 * 3_600_000, ms, u: now });
          st.rev++;
          store.commit([]);
        }, ms);
        await tab(page, 'Progress');
        await page.waitForSelector('section[aria-labelledby="days-h"] .chart svg');
        const days = await page.evaluate(() => {
          const svg = document.querySelector('section[aria-labelledby="days-h"] .chart svg');
          return { steps: svg.querySelectorAll('text.axis[text-anchor="end"]').length, columns: svg.querySelectorAll('rect[tabindex]').length, nodes: svg.querySelectorAll('*').length };
        });
        assert.equal(days.columns, 14, 'the day chart has its 14 columns');
        assert.ok(days.steps >= 2 && days.steps <= 5, `the day chart's axis has ${days.steps} labels (${days.nodes} elements in the chart)`);

        await tab(page, 'Boards');
        await page.locator('section[aria-labelledby="kinds-h"] button.row', { hasText: 'Chem lab report' }).first().click();
        await page.waitForSelector('#result .chart svg');
        const dots = await page.evaluate(() => {
          const svg = document.querySelector('#result .chart svg');
          const sheet = document.querySelector('.sheet');
          return { steps: svg.querySelectorAll('text.axis:not(.strong)').length, dots: svg.querySelectorAll('circle[tabindex]').length, nodes: svg.querySelectorAll('*').length, wider: sheet.scrollWidth - sheet.clientWidth };
        });
        assert.ok(dots.dots >= 5, `set-up: ${dots.dots} dots on the chart`);
        assert.ok(dots.steps >= 2 && dots.steps <= 7, `the dot chart's axis has ${dots.steps} labels (${dots.nodes} elements in the chart)`);
        assert.ok(dots.wider <= 1, `the card scrolls ${dots.wider}px sideways`);
        await shot(page, `chart-huge-${name.replace(' ', '')}-${env.file}`);
        assert.deepEqual(errors, []);
      };
      await within(30_000, work());
    });
    // A page that hung cannot close its context either.
    await within(5000, ctx.close()).catch(() => {});
  }
}

// 9. Layout of every screen with a full log.
async function layout(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `layout (${env.name})`;
  const phone = env.vp.width < 860;
  await loadDemo(page);

  const screen = async (name, file) => {
    await check(`${tag}: ${name}: no horizontal scroll, nothing past the edge or overlapping, text readable`, async () => assertClean(page));
    if (!(await count(page, '.scrim'))) {
      await check(`${tag}: ${name}: scrolled to the bottom, the last control clears the tab bar`, async () => assertBottomClear(page));
    }
    await shot(page, `layout-${file}-${env.file}`);
  };

  await screen('Run', 'run');
  await page.fill('#task-desc', 'Econ reading ch 9');
  await page.waitForSelector('#task-target strong');
  await screen('Run with a description typed', 'run-typed');
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await page.click('#focus-start');
  await page.waitForSelector('#focus-stop');
  await screen('Run with both timers going', 'run-both');

  await age(page, 'focus', 31);
  await page.click('#focus-stop');
  await card(page);
  await screen('focus result card', 'card-focus');
  await page.click('#result-more');
  await page.locator('#edit-delete').scrollIntoViewIfNeeded();
  await screen('focus result card, details open', 'card-focus-details');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.scrim', { state: 'detached' });

  await age(page, 'task', 70);
  await page.click('#task-finish');
  await card(page);
  await screen('slow task result card', 'card-task');
  await page.click('#result-more');
  await page.locator('#edit-delete').scrollIntoViewIfNeeded();
  await screen('task result card, details open', 'card-task-details');
  await check(`${tag}: task result card: its last control can be scrolled fully into view inside the sheet`, async () => {
    const r = await page.evaluate(() => {
      const b = document.querySelector('#edit-delete').getBoundingClientRect();
      const s = document.querySelector('.sheet').getBoundingClientRect();
      return { bottom: b.bottom, sheetBottom: s.bottom, vh: window.innerHeight };
    });
    assert.ok(r.bottom <= r.sheetBottom && r.bottom <= r.vh, JSON.stringify(r));
  });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.scrim', { state: 'detached' });

  await page.locator('.chips.scroll .chip', { hasText: 'PCR setup' }).click();
  await page.waitForSelector('#steps-panel');
  await page.click('#step-add');
  await page.fill('#step-add-name', 'Spin down tubes');
  await screen('Run with a task in steps and the add-step form', 'run-steps');
  await page.locator('button', { hasText: 'Discard this timer' }).click();
  await page.waitForSelector('#task-desc');

  await tab(page, 'Boards');
  if (await count(page, '#log-more')) await page.click('#log-more');
  await screen('Boards with more of the log open', 'boards');
  await tab(page, 'Habits');
  await page.click('#habits-earlier');
  await screen('Habits with earlier weeks open', 'habits');
  await page.click('#habit-add');
  await page.waitForSelector('#habit');
  await screen('habit sheet', 'habit-sheet');
  await page.keyboard.press('Escape');
  await tab(page, 'Progress');
  await page.locator('main button', { hasText: 'Show as a table' }).click();
  await page.locator('section[aria-labelledby="how-h"] button').click();
  // A pattern row is listed here (the focus run above revealed one).
  await check(`${tag}: Progress with the table and the explainer open: no horizontal scroll, nothing past the edge or overlapping, text readable`, async () => assertClean(page));
  await check(`${tag}: Progress: scrolled to the bottom, the last control clears the tab bar`, async () => assertBottomClear(page));
  await shot(page, `layout-progress-${env.file}`);

  if (phone) {
    await check(`${tag}: the tab bar is fixed to the bottom of the screen and stays there when the page scrolls`, async () => {
      const at = async () => page.evaluate(() => Math.round(document.querySelector('.tabs').getBoundingClientRect().bottom));
      const vh = env.vp.height;
      assert.equal(await at(), vh);
      await page.evaluate(() => window.scrollTo(0, 600));
      assert.equal(await at(), vh);
      await page.evaluate(() => window.scrollTo(0, 0));
    });
  } else {
    await check(`${tag}: on a wide screen the tabs sit in the header and Run and Progress use two columns`, async () => {
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.tabs')).position), 'static');
      const cols = await page.evaluate(() => getComputedStyle(document.querySelector('.cols')).gridTemplateColumns.split(' ').length);
      assert.equal(cols, 2);
    });
  }

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 9b. One long unbroken word in every place that prints what a person typed:
// 150 characters with no space, and a pasted link.
const LONG_WORD = 'Supercalifragilisticexpialidocious'.repeat(5).slice(0, 150);
const LONG_LINK = 'https://docs.example.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit?usp=sharing&ouid=104857600123456789012&rtpof=true&sd=true#gid=1386834576';

async function longText(browser, env, LONG = LONG_WORD, what = '150 characters, no spaces') {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `${what} (${env.name})`;
  const file = `${LONG === LONG_WORD ? '' : 'link-'}${env.file}`;
  const fits = async () => assertClean(page, ['scroll', 'offscreen', 'overlap']);
  // Every toast on screen keeps its text inside its box, and its box inside the screen.
  const toastsFit = async (expect) => {
    const seen = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      return [...document.querySelectorAll('.toast')].map((el) => {
        const box = el.getBoundingClientRect();
        const inner = el.querySelector('span');
        const text = Math.round(inner.getBoundingClientRect().left + inner.scrollWidth);
        return { words: inner.innerText, ok: text <= box.right + 1 && box.left >= 0 && box.right <= vw, how: `the text runs to ${text}px; the toast spans ${Math.round(box.left)}..${Math.round(box.right)}px on a ${vw}px screen` };
      });
    });
    assert.ok(seen.some((t) => expect.test(t.words)), `set-up: no toast matching ${expect} among ${JSON.stringify(seen.map((t) => t.words.slice(0, 40)))}`);
    assert.deepEqual(seen.filter((t) => !t.ok).map((t) => t.how), []);
  };
  // The name as the page prints it inside a longer sentence.
  const quoted = new RegExp(LONG.slice(0, 24).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  await page.fill('#task-desc', LONG);
  await check(`${tag}: typed into the task box, the screen holds`, async () => {
    assert.equal((await page.inputValue('#task-desc')).length, LONG.length);
    await fits();
  });
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await check(`${tag}: as the running task's title, and in its rename box, the screen holds`, async () => {
    await fits();
    await page.click('.race-title');
    await page.waitForSelector('#task-rename');
    await fits();
  });
  await shot(page, `long-running-${file}`);
  if (await count(page, '#task-rename')) await page.keyboard.press('Enter');

  await page.click('#focus-start');
  await page.waitForSelector('#focus-stop');
  await check(`${tag}: in the focus heading ("on ‘…’") the name is shortened`, async () => {
    await page.click('#focus-stop'); // under 2 minutes: back to the start button
    await page.waitForSelector('#focus-start');
    const heading = (await txt(page, '#focus-h')).toLowerCase(); // printed in capitals
    assert.ok(heading.endsWith(`on ‘${LONG.slice(0, 34)}…’`.toLowerCase()), heading);
    await fits();
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
  });
  await age(page, 'focus', 5);
  await page.click('#focus-stop');
  await card(page);
  await page.click('#result-more');
  await check(`${tag}: as a focus card's "While on" fact, the card holds`, fits);
  await closeSheet(page);

  await age(page, 'task', 10);
  await page.click('#task-finish');
  await card(page);
  await shot(page, `long-card-title-${file}`);
  await check(`${tag}: as a result card's title, the card holds and its close button stays on screen`, async () => {
    await fits();
    const x = await page.evaluate(() => {
      const r = document.querySelector('#result button[aria-label="Close"]').getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
    });
    assert.ok(x.right <= env.vp.width && x.left >= 0, `the close button spans ${x.left}..${x.right}px`);
    assert.equal(x.width, 44, 'the close button keeps its size');
  });
  await check(`${tag}: queued from the card, the line that quotes it and its toast hold`, async () => {
    await page.fill('#queue-next', LONG);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.toast >> text=Queued');
    await page.waitForTimeout(300);
    assert.match(await txt(page, '.queue .label'), quoted);
    await page.locator('#queue-next').scrollIntoViewIfNeeded();
    await shot(page, `long-queue-label-${file}`);
    await fits();
    await toastsFit(/^Queued/);
  });
  await closeSheet(page);

  await page.waitForTimeout(4200); // toasts gone
  await check(`${tag}: as a start chip the name is cut with an ellipsis`, async () => {
    const chip = page.locator('.chips.scroll .chip').first();
    assert.ok((await chip.boundingBox()).width <= 240);
    // The queued task and the finished one each have a chip.
    assert.equal(await count(page, '.chips.scroll .chip.queued'), 1);
    for (const box of await page.locator('.chips.scroll .chip').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width))) assert.ok(box <= 240, `a chip is ${box}px wide`);
    await fits();
  });
  await tab(page, 'Boards');
  if (await count(page, '#log-more')) await page.click('#log-more');
  await check(`${tag}: on Boards (board row, kind row, log) the screen holds`, fits);
  await shot(page, `long-boards-${file}`);
  await tab(page, 'Run');

  await page.fill('#task-desc', LONG);
  await page.waitForSelector('#task-target strong');
  await shot(page, `long-target-line-${file}`);
  await check(`${tag}: the target line under the task box stays inside the screen`, async () => {
    assert.match(await txt(page, '#task-target'), quoted);
    await fits();
  });
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await shot(page, `long-mark-line-${file}`);
  await check(`${tag}: the running timer's target line stays inside the screen`, async () => {
    assert.match(await txt(page, '#task-mark'), quoted);
    await fits();
  });

  // Finished a second time, the card compares it with the first and draws both.
  await age(page, 'task', 14);
  await page.click('#task-finish');
  await card(page);
  await check(`${tag}: a second result card (the comparison that names the first, the chart and its tooltips) holds`, async () => {
    assert.match(await txt(page, '#result-compare'), quoted);
    await fits();
    const dots = page.locator('#result .chart circle[tabindex]');
    assert.equal(await dots.count(), 2);
    for (let i = 0; i < 2; i++) {
      await dots.nth(i).focus();
      await page.waitForSelector('.tip');
      const t = await page.evaluate(TIPBOX);
      if (i === 0) await shot(page, `long-tooltip-${file}`);
      assert.ok(t.roomLeft >= -0.5 && t.roomRight >= -0.5, `the tooltip "${t.text.slice(0, 30)}" spans ${Math.round(t.left)}..${Math.round(t.right)}px, outside its chart`);
      const spill = await page.evaluate(() => {
        const tip = document.querySelector('.tip');
        return [tip, ...tip.children].map((el) => el.scrollWidth - el.clientWidth);
      });
      assert.ok(spill.every((px) => px <= 1), `the tooltip's text runs ${Math.max(...spill)}px out of it`);
      await fits();
    }
    await page.locator('#result').focus();
  });
  await check(`${tag}: the card's details (the similar task, the rename box) hold`, async () => {
    await page.click('#result-more');
    await page.waitForSelector('#similar-list .row');
    await page.locator('#similar-list').scrollIntoViewIfNeeded();
    await fits();
    await page.locator('#edit-desc').scrollIntoViewIfNeeded();
    await fits();
  });
  await closeSheet(page);

  await page.fill('#task-desc', LONG);
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await age(page, 'task', 9 * 60);
  await page.waitForSelector('#stale-task');
  await shot(page, `long-stale-row-${file}`);
  await check(`${tag}: the "when did it end?" row stays inside the screen`, async () => {
    assert.match(await txt(page, '#stale-task'), quoted);
    await fits();
  });
  await page.locator('#stale-task .chip', { hasText: 'Discard' }).click();

  // A task in steps. A step's name is kept to 120 characters. A note is not shortened.
  const stepName = LONG.slice(0, 120);
  const stepped = `${LONG} in steps`;
  await page.fill('#task-desc', stepped);
  await page.waitForSelector('#steps-open');
  await page.click('#steps-open');
  await page.fill('#steps-text', [stepName, 'Short step', `${stepName.slice(0, 110)} again`].join('\n'));
  await check(`${tag}: the steps box, and the line under the task box that lists the steps, hold`, async () => {
    await fits();
    await page.click('#steps-text-use');
    await page.waitForSelector('#task-steps');
    assert.match(await txt(page, '#task-steps'), /^3 steps: /);
    await fits();
  });
  await page.click('#task-start');
  await page.waitForSelector('#steps-panel');
  await check(`${tag}: a running task's steps (the current one, the list, a note, the add-a-step box) hold`, async () => {
    await fits();
    await page.click('#step-note');
    await page.fill('#step-note-text', LONG);
    await fits();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.step-note');
    await fits();
    await page.click('#step-add');
    await page.fill('#step-add-name', stepName);
    await fits();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.step-list .step').length === 4);
    await fits();
  });
  await shot(page, `long-steps-${file}`);
  for (let i = 0; i < 3; i++) {
    await age(page, 'task', 3);
    await page.waitForTimeout(450); // a second tap on Next step within 700 ms is ignored
    await page.click('#step-next');
  }
  await age(page, 'task', 3);
  await page.click('#task-finish');
  await card(page);
  await check(`${tag}: the steps table on the result card, with the note, holds`, async () => {
    assert.equal(await count(page, '#steps-table tbody tr'), 4);
    assert.match(await txt(page, '#steps-table'), /Note: /);
    await fits();
    await page.locator('#steps-copy').scrollIntoViewIfNeeded();
    await shot(page, `long-steps-table-${file}`);
    await fits();
  });
  await closeSheet(page);
  await page.fill('#task-desc', stepped);
  await page.waitForSelector('#task-steps');
  await check(`${tag}: offered again, the line "4 steps from ‘…’" holds`, async () => {
    assert.match(await txt(page, '#task-steps'), /^4 steps from ‘/);
    await fits();
  });
  await page.fill('#task-desc', '');
  await page.waitForTimeout(3900); // toasts gone

  await tab(page, 'Habits');
  await page.click('#habit-add');
  await page.fill('#habit-name', LONG);
  const kept = (await page.inputValue('#habit-name')).length;
  await page.keyboard.press('Enter');
  await page.waitForSelector('.habit');
  await page.waitForSelector('.toast');
  await shot(page, `long-toast-${file}`);
  await check(`${tag}: a toast that quotes a long name keeps the text inside its box`, async () => toastsFit(/ added\. /));
  await page.waitForTimeout(4200); // toast gone
  await check(`${tag}: a habit name is cut at 60 characters and its row on Habits holds`, async () => {
    assert.equal(kept, 60);
    await fits();
  });
  await page.click('#habits-earlier');
  await page.locator('.history').scrollIntoViewIfNeeded();
  await shot(page, `long-earlier-weeks-${file}`);
  await check(`${tag}: the habit's name under Earlier weeks stays inside the screen`, fits);
  await tab(page, 'Run');
  await check(`${tag}: the habit's box under Today holds`, fits);

  await check(`${tag}: the toasts for ticking the habit, marking it as not applying, pausing and resuming it keep their text inside`, async () => {
    await page.click('.box');
    await page.waitForSelector('.toast');
    await toastsFit(/ checked\./);
    await tab(page, 'Habits');
    await page.locator('.habit .cell.today').first().click();
    await page.waitForSelector('.toast >> text=marked as not applying');
    await toastsFit(/marked as not applying/);
    await page.locator('.habit .habit-name').first().click();
    await page.waitForSelector('#habit');
    await fits(); // its sheet, with the name in the box
    await page.locator('#habit button', { hasText: 'Pause this habit' }).click();
    await page.waitForSelector('.toast >> text=paused.');
    await toastsFit(/ paused\. /);
    await fits(); // the habit is now a row under Paused
    await page.locator('section[aria-labelledby="paused-h"] button.row').click();
    await page.locator('#habit button', { hasText: 'Resume this habit' }).click();
    await page.waitForSelector('.toast >> text=is back on your list');
    await toastsFit(/is back on your list/);
    await fits();
  });

  // An older habit with open boxes last week. The Habits tab offers them as
  // chips after the first entry of today, for the days that had an entry or
  // came just after one.
  await page.evaluate((name) => {
    const { actions } = window.ghostLap;
    const DAY = 86_400_000;
    for (const [i, ago] of [9, 7, 5].entries()) actions.saveShort('focus', { id: `f-earlier-${i}`, start: Date.now() - ago * DAY, target: null }, 30 * 60_000);
    actions.saveHabit({ name, days: [true, true, true, true, true, true, true], created: Date.now() - 10 * DAY });
  }, [...LONG.slice(0, 60)].reverse().join(''));
  await tab(page, 'Habits');
  await check(`${tag}: the chips for a habit's earlier open days are cut with an ellipsis and hold`, async () => {
    const chips = page.locator('#backfill .chip');
    assert.ok((await chips.count()) >= 3, `set-up: ${await chips.count()} chips`);
    await chips.first().scrollIntoViewIfNeeded();
    await shot(page, `long-earlier-days-${file}`);
    await fits();
  });

  // A pattern can quote a habit's name. One is put on the latest focus run,
  // worded as core/insights.js words it.
  await page.evaluate((name) => {
    const { actions, store } = window.ghostLap;
    const run = [...store.state.log.values()].filter((r) => !r.del && r.kind === 'focus').sort((a, b) => a.end - b.end).pop();
    actions.patchRec(run.id, { pattern: { id: 'habit:long', kind: 'Habit days', text: `On days with '${name}' checked you logged a median 42 min of focus. On other days: 20 min.`, basis: '9 days with it and 11 without' } });
  }, LONG.slice(0, 60));
  await check(`${tag}: a pattern that quotes the habit's name holds on Progress and on a result card`, async () => {
    await tab(page, 'Progress');
    assert.match(await txt(page, '#patterns'), quoted);
    await page.locator('#patterns').scrollIntoViewIfNeeded();
    await shot(page, `long-pattern-${file}`);
    await fits();
    await tab(page, 'Boards');
    await page.locator('#board button.board-row').first().click();
    await card(page);
    assert.match(await txt(page, '#result-pattern'), quoted);
    await fits();
  });
  await closeSheet(page);

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 9c. Things that sit on top of other things.
// One more size for this scenario: the room above a card is counted in
// pixels, and a 360x640 phone has less of it than a 390x844 one.
const MID_LIGHT = { name: '360px light', file: 'w360-light', vp: { width: 360, height: 640 }, scheme: 'light' };

async function overlays(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `toasts and small print (${env.name})`;

  await page.click('#focus-start');
  await page.waitForSelector('#focus-stop');
  await page.click('#focus-stop');
  await page.waitForSelector('.toast');
  await page.waitForTimeout(500); // the toast slides in
  await shot(page, `toast-save-anyway-${env.file}`);

  // Contrast of the text colour of each of `texts` against the fill of
  // `fill`, all read from the computed styles.
  const contrast = (fill, texts) =>
    page.evaluate(
      ([fill, texts]) => {
        const parse = (s) => s.match(/[\d.]+/g).map(Number);
        const lum = ([r, g, b]) => {
          const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const bg = lum(parse(getComputedStyle(document.querySelector(fill)).backgroundColor));
        return texts.map((sel) => {
          const el = document.querySelector(sel);
          const fg = lum(parse(getComputedStyle(el).color));
          return { what: el.innerText, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) };
        });
      },
      [fill, texts],
    );
  const toastContrast = () => contrast('.toast', ['.toast span', '.toast button']);
  await check(`${tag}: the toast's message is readable`, async () => {
    const [msg] = await toastContrast();
    assert.ok(msg.ratio >= 4.5, `${msg.ratio.toFixed(2)}:1`);
  });
  // In the dark scheme the toast is near-white, so its button cannot be the
  // amber that works on the light scheme's dark toast.
  await check(`${tag}: the toast's action ("Save anyway", "Undo") is readable`, async () => {
    const [, action] = await toastContrast();
    assert.ok(action.ratio >= 4.5, `"${action.what}" is ${action.ratio.toFixed(2)}:1 against the toast`);
  });

  await check(`${tag}: a toast sits above the tab bar, not on it`, async () => {
    const r = await page.evaluate(() => {
      const t = document.querySelector('.toast').getBoundingClientRect();
      const tabs = document.querySelector('.tabs');
      const fixed = getComputedStyle(tabs).position === 'fixed';
      return { toastBottom: t.bottom, limit: fixed ? tabs.getBoundingClientRect().top : window.innerHeight };
    });
    assert.ok(r.toastBottom <= r.limit, JSON.stringify(r));
  });

  // A finished task, with its card's details open.
  await page.fill('#task-desc', 'Stats pset 7');
  await page.click('#task-start');
  await page.waitForSelector('#task-finish');
  await age(page, 'task', 12);
  await page.click('#task-finish');
  await card(page);
  await page.click('#result-more');
  await page.waitForSelector('#edit-cut');

  if (env.vp.width < 860) {
    await check(
      `${tag}: the hint in the "minutes to take off" box can be read in full`,
      async () => {
        const r = await page.evaluate(() => {
          const el = document.querySelector('#edit-cut');
          const cs = getComputedStyle(el);
          const probe = document.createElement('span');
          probe.textContent = el.placeholder;
          probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${cs.font}`;
          document.body.appendChild(probe);
          const need = probe.getBoundingClientRect().width;
          probe.remove();
          return { need: Math.round(need), room: Math.round(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) };
        });
        assert.ok(r.need <= r.room, `the hint needs ${r.need}px and the box has ${r.room}px`);
      },
    );

  }

  // While a sheet is open its own controls fill the bottom of the screen, so
  // a toast goes to the top instead. Where the newest toast is, what it lies
  // over, and whether it is still in front and still announced:
  const toastPlace = () =>
    page.evaluate(() => {
      const toast = [...document.querySelectorAll('.toast')].pop();
      const t = toast.getBoundingClientRect();
      const sheet = document.querySelector('.sheet');
      const s = sheet && sheet.getBoundingClientRect();
      // A control counts as far as it shows: the card does not draw the part
      // of a control that is scrolled out past its own edge.
      const over = (el) => {
        const r = el.getBoundingClientRect();
        const top = Math.max(r.top, s.top);
        const bottom = Math.min(r.bottom, s.bottom);
        return bottom > top && Math.min(r.right, t.right) - Math.max(r.left, t.left) > 4 && Math.min(bottom, t.bottom) - Math.max(top, t.top) > 4;
      };
      const at = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
      const tabs = document.querySelector('.tabs');
      // The height this toast has when its message takes two lines.
      const twin = toast.cloneNode(true);
      twin.style.animation = 'none';
      twin.querySelector('span').innerHTML = 'One line<br>and a second line';
      toast.parentElement.appendChild(twin);
      const twoLines = twin.getBoundingClientRect().height;
      twin.remove();
      return {
        // How far the toast reaches down into the open sheet's box, in px.
        onSheet: s ? Math.max(0, Math.round((t.bottom - s.top) * 10) / 10) : 0,
        sheetTop: s ? Math.round(s.top) : null,
        // What is left between a toast of two lines and the sheet, in px.
        twoLines: Math.round(twoLines),
        room: s ? Math.round((s.top - t.top - twoLines) * 10) / 10 : null,
        top: Math.round(t.top),
        bottom: Math.round(t.bottom),
        left: Math.round(t.left),
        right: Math.round(t.right),
        vw: document.documentElement.clientWidth,
        vh: window.innerHeight,
        tabsTop: getComputedStyle(tabs).position === 'fixed' ? Math.round(tabs.getBoundingClientRect().top) : window.innerHeight,
        covered: (s ? [...document.querySelectorAll('#result input, #result button')] : []).filter(over).map((el) => el.id || el.getAttribute('aria-label') || el.innerText.trim()),
        inFront: Boolean(at && toast.contains(at)),
        live: (toast.closest('[aria-live]') || toast).getAttribute('aria-live'),
      };
    });

  await page.waitForSelector('.toast', { state: 'detached' }); // the "Under 2 minutes" toast from above
  await page.evaluate(() => {
    const sheet = document.querySelector('.sheet');
    sheet.scrollTop = sheet.scrollHeight;
  });
  await page.fill('#edit-cut', '2');
  await page.locator('.details button', { hasText: 'Shorten' }).click();
  await page.waitForSelector('.toast >> text=End time moved earlier');
  await page.waitForTimeout(300); // the toast slides in
  await shot(page, `toast-over-card-${env.file}`);
  const onCard = await toastPlace();

  await check(`${tag}: a toast raised from a result card appears at the top of the screen, in front of the card, and is still announced`, async () => {
    assert.ok(onCard.top >= 0 && onCard.top <= 24 && onCard.bottom < onCard.vh / 2, `the toast spans ${onCard.top}..${onCard.bottom}px of ${onCard.vh}px`);
    assert.ok(onCard.left >= 0 && onCard.right <= onCard.vw, `the toast spans ${onCard.left}..${onCard.right}px of ${onCard.vw}px across`);
    assert.ok(onCard.inFront, 'something lies over the toast');
    assert.equal(onCard.live, 'polite');
  });
  await check(`${tag}: a toast raised from a result card does not cover the card's controls, its close button included`, async () => {
    assert.equal(await count(page, '#result button[aria-label="Close"]'), 1);
    assert.deepEqual(onCard.covered, [], `the toast lies over: ${onCard.covered.join(', ')}`);
  });
  // The card stops short of the top of the screen by the height of a toast of
  // two lines, so one toast has room of its own. On a phone this toast takes
  // two lines; on a laptop it takes one, and the room is measured.
  await check(`${tag}: a toast raised from a result card stays above the card, and the card leaves room there for a toast of two lines`, async () => {
    assert.ok(onCard.onSheet <= 0.5, `the toast spans ${onCard.top}..${onCard.bottom}px and the card starts at ${onCard.sheetTop}px: ${onCard.onSheet}px of the toast lies on the card`);
    assert.ok(onCard.twoLines >= 56 && onCard.twoLines <= 70, `set-up: a toast of two lines is ${onCard.twoLines}px high`);
    assert.ok(onCard.room >= 0, `a toast of two lines is ${onCard.twoLines}px high from ${onCard.top}px and the card starts at ${onCard.sheetTop}px: it would lie ${-onCard.room}px over the card`);
  });
  await check(`${tag}: when the card closes, a toast still showing goes back to the bottom, above the tab bar`, async () => {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await count(page, '.toast'), 1, 'set-up: the toast is still showing');
    const r = await toastPlace();
    assert.ok(r.top > r.vh / 2 && r.bottom <= r.tabsTop, `the toast spans ${r.top}..${r.bottom}px; the tab bar starts at ${r.tabsTop}px of ${r.vh}px`);
  });
  await closeSheet(page);

  // The room above a card is for one toast, and up to three can show at
  // once: "Save anyway" stays for seven seconds, long enough to finish a
  // task and correct it. The later ones then lie over the top edge of the
  // card until they go. That is accepted. They must still leave alone the
  // rows being used and the Close button.
  await check(`${tag}: with as many toasts showing as there can be, none lies over the Shorten row, the Rename row or the Close button`, async () => {
    await page.waitForSelector('.toast', { state: 'detached' });
    await page.fill('#task-desc', 'Stats pset 8');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await age(page, 'task', 12);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.click('#focus-stop');
    await page.waitForSelector('.toast >> text=Save anyway');
    await page.click('#task-finish');
    await page.waitForSelector('#result');
    await page.locator('#result .result').click(); // a tap shows the whole card at once
    await page.waitForSelector('#result .result-rest.in');
    await page.click('#result-more');
    await page.waitForSelector('#edit-cut');
    await page.evaluate(() => {
      const sheet = document.querySelector('.sheet');
      sheet.scrollTop = sheet.scrollHeight;
    });
    await page.fill('#edit-desc', 'Stats pset 8, redone');
    await page.locator('.details button', { hasText: 'Rename' }).click();
    await page.waitForSelector('.toast >> text=Description changed');
    await page.fill('#edit-cut', '2');
    await page.locator('.details button', { hasText: 'Shorten' }).click();
    await page.waitForSelector('.toast >> text=End time moved earlier');

    // Which of the controls matched by `sel` lie under a toast, and what a
    // tap at the middle of each would land on. Toasts are measured where
    // they come to rest, not part-way through sliding in.
    const under = (sel) =>
      page.evaluate((sel) => {
        const all = [...document.querySelectorAll('.toast')];
        for (const el of all) el.getAnimations().forEach((a) => a.finish());
        const spans = all.map((el) => el.getBoundingClientRect());
        const s = document.querySelector('.sheet').getBoundingClientRect();
        const name = (el) => el.id || el.getAttribute('aria-label') || el.innerText.trim();
        const out = { n: all.length, spans: spans.map((t) => `${Math.round(t.top)}..${Math.round(t.bottom)}px`).join(', '), seen: [], covered: [], blocked: [] };
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          const top = Math.max(r.top, s.top);
          const bottom = Math.min(r.bottom, s.bottom);
          if (bottom - top < r.height - 0.5) continue; // not fully in view inside the card
          out.seen.push(name(el));
          if (spans.some((t) => Math.min(r.right, t.right) - Math.max(r.left, t.left) > 0 && Math.min(bottom, t.bottom) - Math.max(top, t.top) > 0)) out.covered.push(name(el));
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!at || !(el === at || el.contains(at))) out.blocked.push(name(el));
        }
        return out;
      }, sel);

    const rows = await under('#edit-desc, #edit-desc ~ button, #edit-cut, #edit-cut ~ button');
    await shot(page, `toasts-three-over-card-${env.file}`);
    assert.ok(rows.n >= 2, `set-up: ${rows.n} toasts are showing`);
    assert.deepEqual(rows.seen, ['edit-desc', 'Rename', 'edit-cut', 'Shorten'], 'set-up: both rows are in view');
    assert.deepEqual([rows.covered, rows.blocked], [[], []], `toasts at ${rows.spans}`);

    await page.evaluate(() => {
      document.querySelector('.sheet').scrollTop = 0;
    });
    const close = await under('#result button[aria-label="Close"]');
    assert.ok(close.n >= 2, `set-up: ${close.n} toasts are still showing`);
    assert.deepEqual(close.seen, ['Close'], 'set-up: the Close button is in view');
    assert.deepEqual([close.covered, close.blocked], [[], []], `toasts at ${close.spans}`);
  });
  await closeSheet(page);

  // The chip of a queued task has a tinted fill of its own.
  await check(`${tag}: the "queued" label on a queued task's chip is readable`, async () => {
    await page.evaluate(() => window.ghostLap.actions.queueNext('Econ reading ch 9'));
    await page.waitForSelector('.chip.queued .t');
    const [label] = await contrast('.chip.queued', ['.chip.queued .t']);
    assert.equal(label.what, 'queued');
    assert.ok(label.ratio >= 4.5, `${label.ratio.toFixed(2)}:1 against the chip`);
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 9d. Two rows that were too wide for a 320px phone: the windows of the
// focus boards after days away (there are four then), and the row that asks
// when a timer left running really ended.
async function narrowRows(browser, env) {
  const tag = `narrow rows (${env.name})`;

  {
    const { ctx, page, errors } = await open(browser, env);
    await loadDemo(page);
    // Ten days away: every record and tick moves back, as in the bad-week
    // test. Then the first focus run back, three minutes long.
    await page.evaluate((shift) => {
      const { store } = window.ghostLap;
      const st = store.state;
      for (const [id, r] of st.log) if (!r.del) st.log.set(id, { ...r, start: r.start - shift, end: r.end - shift });
      for (const [id, c] of st.checks) st.checks.set(id, { ...c, u: c.u - shift, at: (c.at || c.u) - shift });
      st.rev++;
      store.commit([]);
    }, 10 * 24 * HOUR);
    await page.waitForTimeout(200);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 3);
    await page.click('#focus-stop');
    await card(page);
    await closeSheet(page);
    await tab(page, 'Boards');
    await page.waitForTimeout(2500); // the confetti for the run falls and goes
    await shot(page, `boards-four-windows-${env.file}`);

    const WINDOW = '.seg[aria-label="Window"]';
    await check(`${tag}: Boards after ten days away: the four windows stay inside their box, each label whole, and the page does not scroll sideways`, async () => {
      const r = await page.evaluate((sel) => {
        const seg = document.querySelector(sel);
        const box = seg.getBoundingClientRect();
        const de = document.documentElement;
        const out = { labels: [], bad: [], rows: 0, page: `${de.scrollWidth}px wide in ${de.clientWidth}px`, wider: de.scrollWidth - de.clientWidth, segWider: seg.scrollWidth - seg.clientWidth };
        const tops = new Set();
        for (const b of seg.querySelectorAll('button')) {
          const q = b.getBoundingClientRect();
          const label = b.innerText.trim();
          out.labels.push(label);
          tops.add(Math.round(q.top));
          const span = `${Math.round(q.left)}..${Math.round(q.right)}px`;
          if (q.left < box.left - 0.5 || q.right > box.right + 0.5 || q.top < box.top - 0.5 || q.bottom > box.bottom + 0.5) out.bad.push(`"${label}" (${span}) is outside its box (${Math.round(box.left)}..${Math.round(box.right)}px)`);
          if (q.right > de.clientWidth + 0.5) out.bad.push(`"${label}" (${span}) is past the edge of the screen`);
          if (b.scrollWidth > b.clientWidth + 1) out.bad.push(`"${label}" is cut: ${b.scrollWidth}px of text in ${b.clientWidth}px`);
          const at = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
          if (at !== b) out.bad.push(`a tap on "${label}" lands on something else`);
        }
        out.rows = tops.size;
        return out;
      }, WINDOW);
      assert.equal(r.labels.length, 4, `set-up: the windows are ${r.labels.join(', ')}`);
      assert.match(r.labels[0], /^Since \d+ \w+$/, 'set-up: the first window is the one since the return');
      assert.ok(r.wider <= 1, `the page is ${r.page}`);
      assert.ok(r.segWider <= 1, `the row of windows scrolls ${r.segWider}px sideways inside its box`);
      assert.deepEqual(r.bad, []);
    });
    await check(`${tag}: Boards after ten days away: each of the four windows can be chosen`, async () => {
      const options = page.locator(`${WINDOW} button`);
      for (let i = (await options.count()) - 1; i >= 0; i--) {
        await options.nth(i).click();
        assert.equal(await options.nth(i).getAttribute('aria-pressed'), 'true', await options.nth(i).innerText());
        assert.equal(await page.locator(`${WINDOW} button[aria-pressed="true"]`).count(), 1);
      }
    });
    await check(`${tag}: Boards after ten days away: no horizontal scroll, nothing past the edge or overlapping, text readable`, async () => assertClean(page));
    await check(`${tag}: Boards after ten days away: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
    await ctx.close();
  }

  {
    const { ctx, page, errors } = await open(browser, env);
    await page.fill('#task-desc', 'Essay outline');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    // On screen for 13 minutes, then closed until the next afternoon. The
    // first chip then names a day as well as a time, which makes it long.
    await page.clock.fastForward('13:00');
    await page.waitForTimeout(300);
    await leaveFor(page, '23:00:00');
    await page.waitForSelector('#stale-task');

    await check(`${tag}: a timer left running overnight: each answer in the row shows its whole text, on a second line where it needs one`, async () => {
      const r = await page.evaluate(() => {
        const row = document.querySelector('#stale-task');
        const box = row.getBoundingClientRect();
        const out = { chips: [], bad: [], longest: '', longestHeight: 0, shortHeight: Infinity };
        for (const chip of row.querySelectorAll('.chips .chip')) {
          const c = chip.getBoundingClientRect();
          const text = chip.innerText.replace(/\s+/g, ' ').trim();
          out.chips.push(text);
          if (text.length > out.longest.length) {
            out.longest = text;
            out.longestHeight = Math.round(c.height);
          }
          out.shortHeight = Math.min(out.shortHeight, Math.round(c.height));
          if (c.left < box.left - 0.5 || c.right > box.right + 0.5) out.bad.push(`"${text}" spans ${Math.round(c.left)}..${Math.round(c.right)}px, outside the row (${Math.round(box.left)}..${Math.round(box.right)}px)`);
          for (const el of [chip, ...chip.querySelectorAll('*')]) {
            if (el.scrollWidth > el.clientWidth + 1) out.bad.push(`"${text}" is cut: ${el.scrollWidth}px of text in ${el.clientWidth}px`);
            const q = el.getBoundingClientRect();
            if (q.left < c.left - 0.5 || q.right > c.right + 0.5 || q.top < c.top - 0.5 || q.bottom > c.bottom + 0.5) out.bad.push(`the text of "${text}" runs out of its chip`);
          }
        }
        return out;
      });
      assert.ok(r.chips.length >= 3, `set-up: the answers are ${r.chips.join(' | ')}`);
      assert.match(r.longest, /^\w{3} \d+ \w{3}, \d\d:\d\d, when this was last \w+/, 'set-up: the first answer names the day and time the app was last open');
      assert.deepEqual(r.bad, []);
      assert.ok(r.longestHeight > r.shortHeight + 10, `set-up: at this width "${r.longest}" needs two lines (it is ${r.longestHeight}px high, a chip of one line is ${r.shortHeight}px)`);
    });
    await shot(page, `stale-row-next-day-${env.file}`);

    await check(`${tag}: a timer left running overnight: "Pick a time" shows a box wide enough for its date, time and AM/PM, with Set whole beside or under it`, async () => {
      await page.locator('#stale-task .chip', { hasText: 'Pick a time' }).click();
      await page.waitForSelector('#stale-end-task');
      const r = await page.evaluate(() => {
        const row = document.querySelector('#stale-task').getBoundingClientRect();
        const input = document.querySelector('#stale-end-task');
        const set = input.closest('form').querySelector('button');
        // The width the box takes when nothing squeezes it.
        const twin = input.cloneNode(true);
        twin.removeAttribute('id');
        twin.style.cssText = 'position:absolute;visibility:hidden;width:auto;flex:none';
        document.body.appendChild(twin);
        const needs = twin.getBoundingClientRect().width;
        twin.remove();
        const i = input.getBoundingClientRect();
        const b = set.getBoundingClientRect();
        const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        const de = document.documentElement;
        return {
          needs: Math.round(needs),
          has: Math.round(i.width),
          inputInRow: i.left >= row.left - 0.5 && i.right <= row.right + 0.5,
          setInRow: b.left >= row.left - 0.5 && b.right <= row.right + 0.5 && b.bottom <= row.bottom + 0.5,
          setCut: set.scrollWidth > set.clientWidth + 1,
          apart: b.left >= i.right - 0.5 || b.top >= i.bottom - 0.5,
          tap: at === set,
          wider: de.scrollWidth - de.clientWidth,
        };
      });
      assert.ok(r.needs > 150, `set-up: the box needs ${r.needs}px`);
      assert.ok(r.has >= r.needs - 0.5, `the box is ${r.has}px wide and needs ${r.needs}px`);
      assert.deepEqual({ ...r, needs: 0, has: 0 }, { needs: 0, has: 0, inputInRow: true, setInRow: true, setCut: false, apart: true, tap: true, wider: 0 });
    });
    await shot(page, `stale-pick-next-day-${env.file}`);
    await check(`${tag}: a timer left running overnight, with "Pick a time" open: no horizontal scroll, nothing past the edge or overlapping, text readable`, async () => assertClean(page));
    await check(`${tag}: a timer left running overnight: a time typed in the box and Set log the task as ending then`, async () => {
      await page.fill('#stale-end-task', '2026-11-18T15:30');
      await page.locator('#stale-task button', { hasText: 'Set' }).click();
      await page.waitForSelector('#stale-task', { state: 'detached' });
      const s = await snap(page);
      assert.equal(s.log.length, 1);
      assert.ok(Math.abs(s.log[0].ms - 90 * MIN) < MIN, `logged ${Math.round(s.log[0].ms / MIN)} min`);
    });
    await check(`${tag}: a timer left running overnight: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
    await ctx.close();
  }
}

// 10. Keyboard.
async function keyboard(browser, env) {
  const { ctx, page, errors } = await open(browser, env);
  const tag = `keyboard (${env.name})`;

  await check(`${tag}: on a wide screen the cursor starts in the task box`, async () => {
    await expectFocus(page, 'input#task-desc[What are you starting?]');
  });

  await check(`${tag}: Enter in the task box starts the task, and Tab then goes to its controls`, async () => {
    await page.keyboard.type('Read chapter 4');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#task-finish');
    assert.equal((await snap(page)).active.task.desc, 'Read chapter 4');
    const next = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Tab');
      next.push(await focused(page));
    }
    assert.deepEqual(next, ['button[Read chapter 4]', 'button#task-pause[Pause]', 'button#task-finish[FINISH]']);
  });

  await check(`${tag}: Enter on Finish opens the card; Escape closes it; typing then lands in the task box`, async () => {
    await age(page, 'task', 30);
    await page.keyboard.press('Enter');
    await card(page);
    await expectFocus(page, /^div#result\[/, 'focus moves into the card');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await expectFocus(page, 'input#task-desc[What are you starting?]');
  });
  await closeSheet(page);

  await loadDemo(page);
  for (const name of ['Run', 'Boards', 'Habits', 'Progress']) {
    await check(`${tag}: Tab reaches every control on ${name}`, async () => {
      await tab(page, name);
      if (name === 'Habits') await page.click('#habits-earlier');
      await page.evaluate(() => {
        if (document.activeElement) document.activeElement.blur();
        window.scrollTo(0, 0);
      });
      const want = await page.evaluate(CONTROLS);
      const got = await tabStops(page);
      const missing = want.filter((w) => !got.includes(w));
      assert.ok(want.length >= 10, `only ${want.length} controls found`);
      assert.deepEqual(missing, []);
    });
  }

  await check(`${tag}: the focused control is outlined`, async () => {
    await tab(page, 'Boards');
    await page.keyboard.press('Tab');
    const o = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    });
    assert.equal(o.style, 'solid');
    assert.ok(o.width >= 2);
  });

  await check(`${tag}: a habit box takes Enter and Space`, async () => {
    await tab(page, 'Habits');
    const box = page.locator('.habit .cell.today').first();
    await box.focus();
    await page.keyboard.press('Enter');
    assert.match(await box.getAttribute('aria-label'), /: done$/);
    await page.keyboard.press('Space');
    assert.match(await box.getAttribute('aria-label'), /: did not apply$/);
    assert.ok(await box.evaluate((el) => el === document.activeElement), 'focus stays on the box');
  });

  await check(`${tag}: a sheet opened with the keyboard takes focus, Tab stays inside it, Escape returns to the button`, async () => {
    await page.locator('#habit-add').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#habit');
    await expectFocus(page, 'input#habit-name[Stats lecture, gym, ...]');
    const stops = await tabStops(page, 30);
    assert.ok(stops.length >= 9, `${stops.length} stops`);
    const outside = await page.evaluate(() => !document.querySelector('.sheet').contains(document.activeElement));
    assert.ok(!outside, 'focus left the sheet');
    for (const s of stops) assert.doesNotMatch(s, /habit-add|Show the last|Boards|Progress/, `Tab reached ${s} behind the sheet`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await expectFocus(page, 'button#habit-add[Add habit]');
  });
  await closeSheet(page);

  await check(`${tag}: a board entry opened with Enter closes with Escape and focus returns to its row`, async () => {
    await tab(page, 'Boards');
    const row = page.locator('#board button.board-row').first();
    await row.focus();
    const before = await focused(page);
    await page.keyboard.press('Enter');
    await card(page);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await expectFocus(page, before);
  });
  await closeSheet(page);

  await check(`${tag}: a tap outside a sheet, and its X, close it`, async () => {
    await page.locator('#board button.board-row').first().click();
    await card(page);
    await page.mouse.click(20, 400);
    await page.waitForSelector('.scrim', { state: 'detached' });
    await page.locator('#board button.board-row').first().click();
    await card(page);
    await page.locator('#result button[aria-label="Close"]').click();
    await page.waitForSelector('.scrim', { state: 'detached' });
  });
  await closeSheet(page);

  await tab(page, 'Run');
  await page.fill('#task-desc', 'Keyboard test');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#task-finish');
  await age(page, 'task', 3);
  await page.locator('#task-finish').focus();
  await page.keyboard.press('Enter');
  await card(page);

  await check(`${tag}: Tab goes round inside a result card`, async () => {
    const stops = await tabStops(page, 60);
    assert.ok(stops.includes('button#result-done[Done for now]'));
    assert.ok(await page.evaluate(() => document.querySelector('.sheet').contains(document.activeElement)), 'focus left the card');
    await page.locator('#result').focus();
  });

  // Where focus is, as seen from the open sheet: its first or last Tab stop,
  // somewhere else inside it, or outside it.
  const inSheet = () =>
    page.evaluate(() => {
      const sheet = document.querySelector('.sheet');
      const a = document.activeElement;
      const stops = [...sheet.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')].filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length > 0);
      if (!sheet.contains(a)) return 'outside';
      return a === sheet ? 'sheet' : a === stops[0] ? 'first' : a === stops[stops.length - 1] ? 'last' : 'inside';
    });

  // The card holds focus itself when it opens, with no control focused yet.
  await check(`${tag}: Shift+Tab on a card that has just opened goes to its last control, and on round inside the card`, async () => {
    assert.equal(await inSheet(), 'sheet', 'set-up: focus is on the card itself');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await inSheet(), 'last', `focus went to ${await focused(page)}`);
    const seen = new Set();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Shift+Tab');
      const where = await inSheet();
      assert.notEqual(where, 'outside', `press ${i + 2}: focus went to ${await focused(page)}, behind the card`);
      seen.add(where);
      if (where === 'last') break;
    }
    assert.deepEqual([...seen].sort(), ['first', 'inside', 'last'], 'Shift+Tab went all the way round');
    await page.keyboard.press('Tab');
    assert.equal(await inSheet(), 'first', 'Tab from the last control goes to the first');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await inSheet(), 'last', 'Shift+Tab from the first control goes to the last');
  });

  // The open card's Tab stops: how many there are and which one has focus
  // (-1: none of them). With `dropAt`, that stop first takes focus and then
  // loses it, so that nothing has focus.
  const cardStops = (dropAt = -1) =>
    page.evaluate((dropAt) => {
      const sheet = document.querySelector('.sheet');
      const stops = [...sheet.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')].filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length > 0);
      if (dropAt >= 0) {
        stops[dropAt].focus();
        stops[dropAt].blur();
      }
      return { n: stops.length, at: stops.indexOf(document.activeElement), nowhere: document.activeElement === document.body };
    }, dropAt);
  const cardScroll = () => page.evaluate(() => document.querySelector('.sheet').scrollTop);
  // A card that gets shorter cannot stay scrolled as far as it was.
  const cardScrollMax = () =>
    page.evaluate(() => {
      const sheet = document.querySelector('.sheet');
      return sheet.scrollHeight - sheet.clientHeight;
    });

  await check(`${tag}: with a card open that has just taken focus, focus that is nowhere comes into the card: Tab to the first control, Shift+Tab to the last`, async () => {
    for (const [key, want] of [['Tab', 'first'], ['Shift+Tab', 'last']]) {
      await page.locator('#result').focus(); // as when the card opens
      await page.evaluate(() => document.activeElement.blur());
      assert.equal(await focused(page), 'BODY', 'set-up: nothing has focus');
      await page.keyboard.press(key);
      assert.equal(await inSheet(), want, `after ${key} focus is on ${await focused(page)}`);
    }
  });

  await check(`${tag}: with a card open, focus lost from a control goes on from that control: Tab to the next one, Shift+Tab to the one before, round at the ends`, async () => {
    const { n } = await cardStops();
    assert.ok(n >= 5, `set-up: the card has ${n} Tab stops`);
    for (const [from, key, want] of [[2, 'Tab', 3], [2, 'Shift+Tab', 1], [n - 1, 'Tab', 0], [0, 'Shift+Tab', n - 1], [n - 1, 'Shift+Tab', n - 2], [0, 'Tab', 1]]) {
      assert.ok((await cardStops(from)).nowhere, 'set-up: nothing has focus');
      await page.keyboard.press(key);
      assert.equal((await cardStops()).at, want, `focus was lost at stop ${from + 1} of ${n}; ${key} went to ${await focused(page)}`);
    }
  });

  await check(`${tag}: with a card open, a control behind it cannot keep focus, and Tab from there stays in the card`, async () => {
    for (const sel of ['.tab', '#task-desc', '.brand']) {
      await page.evaluate((sel) => document.querySelector(sel).focus(), sel);
      assert.notEqual(await inSheet(), 'outside', `${sel} took focus behind the card`);
      await page.keyboard.press('Tab');
      assert.notEqual(await inSheet(), 'outside', `Tab after focusing ${sel} went to ${await focused(page)}`);
      await page.keyboard.press('Shift+Tab');
      assert.notEqual(await inSheet(), 'outside', `Shift+Tab after focusing ${sel} went to ${await focused(page)}`);
    }
    await page.locator('#result').focus();
  });

  await check(`${tag}: "New task" on a result card closes it and puts the cursor in the task box`, async () => {
    await page.click('#result-new-task');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await expectFocus(page, 'input#task-desc[What are you starting?]');
  });
  await closeSheet(page);

  // Three controls of a card turn themselves off or take themselves away
  // when they are used: Queue, Shorten and "Not the same kind". Focus is then
  // nowhere. The next Tab goes on from the control that was used. It does not
  // start again at Close, which would also scroll a long card back to its top.
  const finishByKeyboard = async (desc) => {
    await page.fill('#task-desc', desc);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#task-finish');
    await age(page, 'task', 40);
    await page.locator('#task-finish').focus();
    await page.keyboard.press('Enter');
    await card(page);
  };
  await finishByKeyboard('Read chapter 5');

  await check(`${tag}: Queue on a result card, pressed with Space, turns itself off; Tab then goes on to the details link`, async () => {
    await page.locator('#queue-next').focus();
    await page.keyboard.type('Econ reading ch 9');
    await page.keyboard.press('Tab');
    await expectFocus(page, 'button[Queue]');
    await page.keyboard.press('Space');
    await page.waitForSelector('.toast >> text=Queued');
    await expectFocus(page, 'BODY', 'Queue is off, so nothing has focus');
    await page.keyboard.press('Tab');
    assert.match(await focused(page), /^button#result-more\[/);
  });

  await check(`${tag}: Shorten, pressed with Space, turns itself off; Tab then goes on to "Delete this entry", Shift+Tab goes back to the minutes box, and the card stays scrolled where it was`, async () => {
    await page.locator('#result-more').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#edit-cut');
    for (const [key, want] of [['Tab', 'button#edit-delete[Delete this entry]'], ['Shift+Tab', 'input#edit-cut[Minutes]']]) {
      await page.locator('#edit-cut').focus();
      await page.keyboard.type('2');
      await page.keyboard.press('Tab');
      await expectFocus(page, 'button[Shorten]');
      const before = await cardScroll();
      assert.ok(before > 300, `set-up: the card is scrolled down (${before}px)`);
      await page.keyboard.press('Space');
      await expectFocus(page, 'BODY', 'Shorten is off, so nothing has focus');
      await page.keyboard.press(key);
      assert.equal(await focused(page), want, `after ${key}`);
      const after = await cardScroll();
      assert.ok(Math.abs(after - before) < 200, `${key} scrolled the card from ${before}px to ${after}px`);
    }
  });

  // Presses "Not the same kind" on row `i` of the card's list of similar
  // tasks and waits for that row to go (rows of the same wording go with
  // it). Then presses `key` and checks where focus is: on the nearest row
  // that is left in that direction, else on the control beyond the list.
  const setApartThen = async (i, key, beyond) => {
    const rows = page.locator('#similar-list .row');
    const n = await rows.count();
    assert.ok(n > i, `set-up: ${n} similar tasks are listed`);
    await page.evaluate(() => document.querySelectorAll('#similar-list .row').forEach((row, k) => row.setAttribute('data-was', String(k + 1))));
    await rows.nth(i).locator('.link').focus();
    const before = await cardScroll();
    assert.ok(before > 100, `set-up: the card is scrolled down (${before}px)`);
    await page.keyboard.press('Enter');
    await page.waitForFunction((was) => !document.querySelector(`#similar-list .row[data-was="${was}"]`), i + 1);
    await expectFocus(page, 'BODY', 'the row is gone, so nothing has focus');
    await page.keyboard.press(key);
    const r = await page.evaluate(
      ([was, back]) => {
        const left = [...document.querySelectorAll('#similar-list .row')].map((row) => Number(row.dataset.was));
        const next = back ? left.filter((k) => k < was).pop() : left.find((k) => k > was);
        const row = document.activeElement.closest('#similar-list .row');
        return { left: left.length, want: next ? `row ${next}` : null, at: row ? `row ${row.dataset.was}` : null };
      },
      [i + 1, key !== 'Tab'],
    );
    assert.equal(r.at || (await focused(page)), r.want || beyond, `row ${i + 1} of ${n} was set apart and ${r.left} rows are left; after ${key}`);
    const after = await cardScroll();
    const most = await cardScrollMax();
    assert.ok(Math.abs(after - Math.min(before, most)) < 200, `${key} scrolled the card from ${before}px to ${after}px (it can scroll to ${most}px)`);
  };

  // The example data's eight "Econ reading" tasks are listed under this card.
  // They all go when one is set apart.
  await check(`${tag}: "Not the same kind" takes its own row away, and the rows like it; Tab then goes on to the control after the list, and the card stays scrolled where it was`, async () => {
    await setApartThen(4, 'Tab', 'input#edit-desc[Description]');
  });
  await closeSheet(page);

  // Here only the last row is worded differently ("Write chem lab report").
  await check(`${tag}: "Not the same kind" on the last row takes it away; Shift+Tab then goes back to the row before it`, async () => {
    await finishByKeyboard('Chem lab report');
    await page.locator('#result-more').focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('#similar-list .row');
    await setApartThen((await count(page, '#similar-list .row')) - 1, 'Shift+Tab', 'button#result-more[Hide details]');
  });
  await closeSheet(page);

  await check(`${tag}: the address picks the tab: #habits opens Habits, nonsense opens Run, the brand goes to Run`, async () => {
    await page.goto(URL + '#habits');
    await reload(page);
    assert.match(await txt(page, '.tab[aria-current="page"]'), /Habits/);
    await page.evaluate(() => {
      window.location.hash = '#boards';
    });
    await page.waitForTimeout(200);
    assert.match(await txt(page, '.tab[aria-current="page"]'), /Boards/);
    await page.click('.brand');
    assert.match(await txt(page, '.tab[aria-current="page"]'), /Run/);
    await page.goto(URL + '#nonsense');
    await reload(page);
    assert.match(await txt(page, '.tab[aria-current="page"]'), /Run/);
  });

  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(errors, []));
  await ctx.close();
}

// 11. Days that are not this Wednesday afternoon.
async function otherDays(browser, env) {
  const tag = `other days (${env.name})`;
  {
    const { ctx, page, errors } = await open(browser, env, { time: '2026-11-17T10:00:00-05:00' });
    await check(`${tag}: on a Tuesday the Class starter (Mon/Wed/Fri) adds the habit and Today says nothing is scheduled`, async () => {
      await page.locator('.empty .chip', { hasText: 'Class' }).click();
      await page.locator('#habit button', { hasText: 'Add habit' }).click();
      await page.waitForSelector('#today-h');
      assert.equal(await count(page, '.box'), 0);
      assert.match(await txt(page, 'section[aria-labelledby="today-h"]'), /Nothing is scheduled for Tue\./);
      assert.deepEqual(errors, []);
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, env, { time: '2026-11-19T03:57:00-05:00' });
    await check(`${tag}: before 04:00 it is still yesterday; at 04:00 the open page moves to the new day`, async () => {
      await page.evaluate(() => window.ghostLap.actions.saveHabit({ name: 'Gym', days: [true, true, true, true, true, true, true] }));
      await page.waitForSelector('.box');
      await page.click('.box');
      assert.equal((await snap(page)).checks[0].day, '2026-11-18', 'a tick at 03:57 on Thursday belongs to Wednesday');
      await tab(page, 'Habits');
      assert.equal(await txt(page, '.col-h.today'), 'We');
      await page.clock.fastForward('05:00');
      await page.waitForTimeout(600);
      assert.equal(await txt(page, '.col-h.today'), 'Th');
      await tab(page, 'Run');
      assert.equal(await page.getAttribute('.box', 'aria-checked'), 'false', "Thursday's box is open");
      assert.deepEqual(errors, []);
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, env, { time: '2026-11-23T09:00:00-05:00' });
    await check(`${tag}: on a Monday morning the week's board is empty and says the top spot is open`, async () => {
      await loadDemo(page);
      await tab(page, 'Boards');
      assert.equal(await page.locator('.seg button', { hasText: 'This week' }).getAttribute('aria-pressed'), 'true');
      assert.match(await txt(page, 'section[aria-labelledby="board-h"] .empty'), /This week’s board is open\. The next focus run takes the top spot\./);
      assert.deepEqual(errors, []);
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, env, { reducedMotion: 'reduce' });
    await check(`${tag}: with the system set to reduce motion, a result card appears all at once`, async () => {
      await page.click('#focus-start');
      await page.waitForSelector('#focus-stop');
      await age(page, 'focus', 6);
      await page.click('#focus-stop');
      await page.waitForSelector('#result');
      assert.equal(await count(page, '#result .result-rest.in'), 1);
      assert.equal(await page.locator('#result .result-line:not(.in)').count(), 0);
      assert.ok(near(await cardSecs(page), 360, 4));
      assert.deepEqual(errors, []);
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, env, { time: '2026-11-18T23:50:00-05:00' });
    await check(`${tag}: a focus run across midnight is one run, filed under the day it started`, async () => {
      await page.click('#focus-start');
      await page.waitForSelector('#focus-stop');
      await page.clock.fastForward('30:00');
      await page.waitForTimeout(400);
      assert.ok(near(await timerSecs(page, 'Focus time'), 1800, 4));
      await page.click('#focus-stop');
      await card(page);
      await page.click('#result-done');
      await tab(page, 'Boards');
      assert.match(await txt(page, '#board'), /^1 30:0\d (new )?today$/i);
      await tab(page, 'Progress');
      assert.equal(await page.locator('.chart rect[tabindex]').nth(13).getAttribute('aria-label'), 'Wed 18 Nov: 30 min');
      assert.deepEqual(errors, []);
    });
    await ctx.close();
  }
}

// 12. Results that could flatter: a focus run left on, a task dropped early,
// and the timer that makes the week.
async function honesty(browser, env) {
  const tag = `honest results (${env.name})`;
  const T0 = new Date(NOW).getTime();
  const DAYMS = 24 * HOUR;
  // Finished entries put straight into the log, through the page's own hook.
  const put = async (page, recs) => {
    await page.evaluate((list) => {
      const { store } = window.ghostLap;
      for (const r of list) store.state.log.set(r.id, { ...r, u: r.end });
      store.state.rev++;
      store.commit([]);
    }, recs);
    await page.waitForTimeout(250);
  };
  const focusRec = (i, daysAgo, minutes) => ({ id: `hf${i}`, kind: 'focus', start: T0 - daysAgo * DAYMS - minutes * MIN, end: T0 - daysAgo * DAYMS, ms: minutes * MIN, note: '', why: '', target: null });
  const taskRec = (i, daysAgo, minutes, desc) => ({ id: `ht${i}`, kind: 'task', desc, start: T0 - daysAgo * DAYMS - minutes * MIN, end: T0 - daysAgo * DAYMS, ms: minutes * MIN, pausedMs: 0, target: null });
  const shortRuns = [15, 13, 12, 10, 9, 8].map((d, i) => focusRec(i, d, 5 + (i % 3)));
  const allErrors = [];

  // A focus run far past anything recent, with the page off screen for most of it.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, shortRuns);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.clock.fastForward('06:00');
    await page.waitForTimeout(300);
    await leaveFor(page, '01:36:00');
    await check(`${tag}: a focus run of 102 minutes, against recent runs of 5 to 7, is asked about before it is saved or ranked`, async () => {
      await page.waitForSelector('#stale-focus');
      assert.equal(await count(page, '#focus-stop'), 0, 'it is not shown as an ordinary running timer');
      assert.equal(await count(page, '#result'), 0);
      assert.equal((await snap(page)).log.length, 6, 'nothing is logged yet');
      assert.match(await txt(page, '#stale-focus-seen'), /^14:06, when this was last on screen$/);
      assert.equal(await count(page, '#stale-focus-now'), 1);
    });
    await shot(page, `honest-left-on-${env.file}`);
    await check(`${tag}: "when this was last on screen" logs the six minutes, tagged as edited, with no record`, async () => {
      await page.click('#stale-focus-seen');
      await page.waitForSelector('#stale-focus', { state: 'detached' });
      assert.match((await toasts(page)).join(' | '), /Logged as 6:0\d, ending 14:06\. It is tagged as edited\./);
      const s = await snap(page);
      const rec = s.log.find((r) => !r.id.startsWith('hf'));
      assert.ok(rec && Math.abs(rec.ms - 6 * MIN) < 5000, `logged ${rec && Math.round(rec.ms / 1000)} s`);
      assert.equal(rec.edited, 1);
      assert.ok(!rec.find, 'no find');
      assert.equal(await count(page, '#result'), 0, 'and no celebration');
    });
    await ctx.close();
  }
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, shortRuns);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 102);
    await check(`${tag}: "Just now" saves the whole run and gives it its card`, async () => {
      await page.waitForSelector('#stale-focus');
      await page.click('#stale-focus-now');
      await card(page);
      assert.ok(near(await cardSecs(page), 102 * 60, 6));
      const rec = (await snap(page)).log.find((r) => !r.id.startsWith('hf'));
      assert.ok(!rec.edited, 'the person said it ran until now: it is not tagged as edited');
      assert.match(await txt(page, '#result-find'), /longest focus run on record/i);
    });
    await ctx.close();
  }

  // A timer left on after midnight: a time is printed with its calendar date
  // (the app's own day turns at 04:00), and the box takes the times the row names.
  {
    const { ctx, page, errors } = await open(browser, env, { time: '2026-11-19T01:30:00-05:00' });
    allErrors.push(errors);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.clock.fastForward('20:00');
    await page.waitForTimeout(300);
    await leaveFor(page, '08:10:00');
    await check(`${tag}: a run started at 01:30 and found at 10:00 the same morning is not dated the day before`, async () => {
      await page.waitForSelector('#stale-focus');
      assert.match(await txt(page, '#stale-focus p'), /^A focus run has been running since 01:30\. When did it end\?$/);
      assert.match(await txt(page, '#stale-focus-seen'), /^01:50, when this was last on screen$/);
      await page.locator('#stale-focus .chip', { hasText: 'Pick a time' }).click();
      await page.waitForSelector('#stale-end-focus');
      assert.equal(await page.getAttribute('#stale-end-focus', 'min'), '2026-11-19T01:30');
      await page.fill('#stale-end-focus', '2026-11-19T01:45');
      await page.locator('#stale-focus button', { hasText: 'Set' }).click();
      await page.waitForSelector('#stale-focus', { state: 'detached' });
      assert.match((await toasts(page)).join(' | '), /Logged as 1[45]:\d\d, ending 01:45\. It is tagged as edited\./);
      await tab(page, 'Boards');
      assert.match(await txt(page, '#log'), /Focus run today, 01:45/);
    });
    await ctx.close();
  }

  // A timer the app is asking about is not activity today: the week is not
  // shown as made and then taken back.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, [focusRec(30, 2, 6), focusRec(31, 1, 5), focusRec(32, 9, 6), focusRec(33, 8, 5)]);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await page.clock.fastForward('01:30');
    await page.waitForTimeout(300);
    await leaveFor(page, '02:00:00');
    await check(`${tag}: a focus run that is being asked about does not make the week`, async () => {
      await page.waitForSelector('#stale-focus');
      assert.match(await txt(page, '#week-line'), /^2 of 3 active days this week\. Today would make the week\./);
      assert.equal(await count(page, '.dot-day.today.on'), 0, "today's dot is not lit");
      await page.click('#stale-focus-seen');
      await page.waitForSelector('#stale-focus', { state: 'detached' });
      assert.match(await txt(page, '#week-line'), /^2 of 3 active days this week\. Today would make the week\./, 'and the answer changes nothing that was shown');
    });
    await ctx.close();
  }
  // Discard on the row can be undone, like Discard on a running timer.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, shortRuns);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 102);
    await check(`${tag}: "Discard" on the row offers Undo, and Undo brings the timer back`, async () => {
      await page.waitForSelector('#stale-focus');
      await page.locator('#stale-focus .chip', { hasText: 'Discard' }).click();
      await page.waitForSelector('#stale-focus', { state: 'detached' });
      await toastAction(page, 'Timer discarded', 'Undo').click();
      await page.waitForSelector('#stale-focus');
      assert.ok((await snap(page)).active.focus, 'the timer is back');
    });
    await check(`${tag}: starting a new run over a timer with no end time to go by can be undone too`, async () => {
      await page.click('#focus-start');
      await page.waitForSelector('#focus-stop');
      assert.equal((await snap(page)).log.length, 6, 'nothing is logged for the old one');
      await toastAction(page, 'had no end time to go by', 'Undo').click();
      await page.waitForSelector('#stale-focus');
      const a = (await snap(page)).active.focus;
      assert.ok(Date.parse(NOW) - a.start > 100 * MIN, 'the 102-minute timer is back in place of the new one');
    });
    await ctx.close();
  }

  // A task dropped after nine minutes, where ten earlier ones took 48 to 57.
  const sets = Array.from({ length: 10 }, (_, i) => taskRec(i, 16 - i, 48 + i, `Stats problem set ${i + 1}`));
  const abandon = async () => {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, sets);
    await page.fill('#task-desc', 'Stats problem set 11');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await age(page, 'task', 9);
    await page.click('#task-finish');
    await card(page);
    return { ctx, page };
  };
  {
    const { ctx, page } = await abandon();
    await check(`${tag}: a task finished in a fifth of its quickest earlier time is asked about, not celebrated`, async () => {
      assert.match(await txt(page, '#result-compare'), /^Well under your quickest of this kind so far \(48:00\)\.$/);
      assert.match(await txt(page, '#result-ask'), /Finished, or stopped partway\?/);
      assert.equal(await count(page, '#result-rank'), 0, 'no rank line');
      assert.doesNotMatch(await txt(page, '#result'), /under the target|fastest of|your fastest/i);
      const rec = (await snap(page)).log.find((r) => r.desc === 'Stats problem set 11');
      assert.equal(rec.ask, 'short');
      assert.ok(!rec.find || rec.find.type !== 'record', 'no speed record');
    });
    await shot(page, `honest-short-task-${env.file}`);
    await check(`${tag}: "Stopped partway" keeps it out of the kind's fastest time`, async () => {
      await page.click('#ask-partway');
      await page.waitForSelector('#result-ask', { state: 'detached' });
      assert.match(await txt(page, '#result-compare'), /^Stopped partway\. Logged, and left out of comparisons\.$/);
      const rec = (await snap(page)).log.find((r) => r.desc === 'Stats problem set 11');
      assert.deepEqual([rec.why, rec.ask], ['partway', undefined]);
      await closeSheet(page);
      await tab(page, 'Boards');
      const row = await txt(page, page.locator('section[aria-labelledby="kinds-h"] .row').first());
      assert.match(row, /11 logged/);
      assert.match(row, /48:00 fastest/, row);
      assert.doesNotMatch(row, /9:0\d fastest/, row);
    });
    await ctx.close();
  }
  {
    const { ctx, page } = await abandon();
    await check(`${tag}: "Finished" gives the record it had earned, and the card then reads like any other`, async () => {
      await page.click('#ask-finished');
      await page.waitForSelector('#result-ask', { state: 'detached' });
      // The two buttons are gone: focus moves to the row that took their place.
      await page.waitForFunction(() => Boolean(document.activeElement && document.activeElement.closest('#result .why')), null, { timeout: 3000 });
      assert.match(await txt(page, '#result-find'), /Fastest of your 11 tasks of this kind\./);
      assert.match(await txt(page, '#result-compare'), /under the target/);
      const rec = (await snap(page)).log.find((r) => r.desc === 'Stats problem set 11');
      assert.equal(rec.ask, undefined);
      assert.equal(rec.find.type, 'record');
    });
    await ctx.close();
  }

  // Every task card carries the same optional row, quick or slow.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await put(page, sets);
    const cardFor = async (desc, minutes) => {
      await page.fill('#task-desc', desc);
      await page.click('#task-start');
      await page.waitForSelector('#task-finish');
      await age(page, 'task', minutes);
      await page.click('#task-finish');
      await card(page);
      const row = await txt(page, '#result .why');
      await page.click('#result-done');
      await page.waitForSelector('.scrim', { state: 'detached' });
      return row;
    };
    await check(`${tag}: the "anything different?" row is on a quick card, an ordinary one and a slow one alike`, async () => {
      const quick = await cardFor('Stats problem set 11', 40);
      const usual = await cardFor('Stats problem set 12', 52);
      const slow = await cardFor('Stats problem set 13', 110);
      for (const row of [quick, usual, slow]) assert.match(row, /^Anything different about this one\? Optional\. .*Stopped partway/);
      assert.equal(quick, usual);
      assert.equal(usual, slow);
    });
    await ctx.close();
  }

  // The timer that makes the week says so on its card.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    // Monday and Tuesday of this week (today is Wednesday), and three days the week before.
    await put(page, [focusRec(20, 9, 20), focusRec(21, 8, 20), focusRec(22, 7, 20), focusRec(23, 2, 20), focusRec(24, 1, 20)]);
    await check(`${tag}: the card of the timer that makes the week says the week is made`, async () => {
      assert.match(await txt(page, '#status-line'), /^A 2 min timer today makes the week\.$/);
      await page.click('#focus-start');
      await page.waitForSelector('#focus-stop');
      await age(page, 'focus', 3);
      await page.click('#focus-stop');
      await card(page);
      assert.match(await txt(page, '#result-find'), /^Week made Three active days this week\. Weeks made so far: 2\.$/i);
    });
    await shot(page, `honest-week-made-${env.file}`);
    await ctx.close();
  }

  // Home does not list past empty boxes; the Habits tab offers them.
  {
    const { ctx, page, errors } = await open(browser, env);
    allErrors.push(errors);
    await loadDemo(page);
    await page.click('#focus-start');
    await page.waitForSelector('#focus-stop');
    await age(page, 'focus', 6);
    await page.click('#focus-stop');
    await card(page);
    await page.click('#result-done');
    await page.waitForSelector('.scrim', { state: 'detached' });
    await check(`${tag}: after a timer today, Run still lists no earlier empty boxes`, async () => {
      assert.doesNotMatch(await txt(page, 'main'), /open boxes/i);
    });
    await ctx.close();
  }
  await check(`${tag}: no console errors or uncaught exceptions`, async () => assert.deepEqual(allErrors.flat(), []));
}

// ---------------------------------------------------------------- run

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  if (!fs.existsSync(path.resolve(__dirname, '../../dist/index.html'))) {
    console.log('FAIL   dist/index.html is missing: run "npm run build" first');
    process.exit(1);
  }
  const browser = await chromium.launch();
  const jobs = [];
  const run = (name, fn) => jobs.push({ name, fn });

  for (const env of [ENV.phoneLight, ENV.phoneDark, ENV.laptopLight, ENV.laptopDark]) run(`first run (${env.name})`, () => firstRun(browser, env));
  for (const env of [ENV.phoneLight, ENV.laptopDark]) {
    run(`task (${env.name})`, () => taskFlow(browser, env));
    run(`focus (${env.name})`, () => focusFlow(browser, env));
    run(`both timers (${env.name})`, () => bothTimers(browser, env));
  }
  run('left running (phone light)', async () => {
    const errs = (await staleTimers(browser, ENV.phoneLight, true)).flat();
    await check('left running (phone light): no console errors or uncaught exceptions', async () => assert.deepEqual(errs, []));
  });
  run('left running (laptop dark)', async () => {
    const errs = (await staleTimers(browser, ENV.laptopDark, false)).flat();
    await check('left running (laptop dark): no console errors or uncaught exceptions', async () => assert.deepEqual(errs, []));
  });
  for (const env of [ENV.phoneDark, ENV.laptopLight]) {
    run(`boards (${env.name})`, () => boardsFlow(browser, env));
    run(`habits (${env.name})`, () => habitsFlow(browser, env));
    run(`progress (${env.name})`, () => progressFlow(browser, env));
  }
  for (const env of [ENV.phoneLight, ENV.laptopLight]) run(`progress, example data (${env.name})`, () => progressDefects(browser, env));
  for (const env of [ENV.phoneLight, ENV.phoneDark]) run(`tab bar and header (${env.name})`, () => tabBarOnTop(browser, env));
  for (const env of [ENV.smallLight, ENV.phoneLight, ENV.phoneDark, ENV.laptopLight]) run(`chart tooltips (${env.name})`, () => tooltips(browser, env));
  run('charts, entries of impossible length (phone light)', () => hugeTimes(browser, ENV.phoneLight));
  for (const env of [ENV.smallLight, ENV.phoneLight, ENV.phoneDark, ENV.laptopLight, ENV.laptopDark]) run(`layout (${env.name})`, () => layout(browser, env));
  for (const env of [ENV.smallLight, ENV.phoneLight]) run(`150 characters (${env.name})`, () => longText(browser, env));
  for (const env of [ENV.smallLight, ENV.phoneLight]) run(`a pasted link (${env.name})`, () => longText(browser, env, LONG_LINK, 'a pasted link'));
  for (const env of [ENV.smallLight, MID_LIGHT, ENV.phoneLight, ENV.phoneDark, ENV.laptopDark]) run(`toasts (${env.name})`, () => overlays(browser, env));
  run('narrow rows (320px light)', () => narrowRows(browser, ENV.smallLight));
  run('keyboard (laptop light)', () => keyboard(browser, ENV.laptopLight));
  run('other days (phone light)', () => otherDays(browser, ENV.phoneLight));
  run('honest results (phone light)', () => honesty(browser, ENV.phoneLight));

  // FLOWS_JOBS=1 runs the scenarios one after another.
  const width = Math.max(1, Math.min(8, Number(process.env.FLOWS_JOBS) || 4));
  const lines = jobs.map(() => []);
  const done = jobs.map(() => false);
  let next = 0;
  let printed = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      await sink.run(lines[i], async () => {
        try {
          await jobs[i].fn();
        } catch (e) {
          tally.fail++;
          say(`FAIL   ${jobs[i].name}: the scenario stopped part-way\n         ${short(e)}`);
        }
      });
      done[i] = true;
      while (printed < jobs.length && done[printed]) console.log(lines[printed++].join('\n'));
    }
  };
  await Promise.all(Array.from({ length: width }, worker));

  await browser.close();
  console.log(
    `\n${tally.fail ? 'FAIL' : 'PASS'} screens test: ${tally.pass} passed, ${tally.fail} failed, ${tally.bug} known defects reproduced` +
      `${tally.fixed ? `, ${tally.fixed} known defects no longer reproduce` : ''}${tally.skip ? `, ${tally.skip} skipped` : ''}. Screenshots in test/e2e/shots/.`,
  );
  process.exit(tally.fail ? 1 : 0);
})().catch((e) => {
  console.error('FAIL screens test crashed:', e);
  process.exit(1);
});
