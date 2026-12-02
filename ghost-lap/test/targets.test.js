// Targets: the time shown before a timer starts (src/core/targets.js).
//
// Two kinds of test live here.
//   1. Simulations. A made-up person with a known ability logs a few hundred
//      timers, each one given the target the app would have shown, and the
//      outcome is measured: how often the target is beaten, how many misses
//      come in a row after ability drops, whether targets come back up.
//   2. Unit cases for each rule in the file's header and in the README
//      ("Targets come down to meet you", "Boards open on this week").
//
// A test marked todo with "BUG:" is a defect in the code, not in the test.
// The measured numbers are printed as diagnostics (node --test shows them).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  P_START, P_MIN, P_MAX, TASK_WIN_SLACK, FOCUS_FLOOR, FOCUS_CAP, SHORT_START,
  beatTarget, difficulty, recentRecord, taskTarget, stepsTarget, taskMarks, usualRange,
  focusTarget, shortStartTarget, focusMarks, markStatus, marksBetween, targetSource,
} from '../src/core/targets.js';
import { dayKey, daysBetween, weekStart } from '../src/core/time.js';

const MIN = 60_000;

// Wednesday 18 November 2026, 14:00 local time.
const NOW = new Date(2026, 10, 18, 14, 0).getTime();
const TODAY = dayKey(NOW);
/** A local wall-clock time `daysAgo` days before NOW's date. */
const at = (daysAgo, h = 13, m = 0) => new Date(2026, 10, 18 - daysAgo, h, m).getTime();

let seq = 0;
/** A finished focus run that ended at 13:00 `daysAgo` days ago. */
function run(daysAgo, minutes, extra = {}) {
  const end = extra.end ?? at(daysAgo);
  const ms = Math.round(minutes * MIN);
  return { id: `f${seq++}`, kind: 'focus', start: end - ms, end, ms, note: '', why: '', ...extra, end };
}
/** A finished task that ended at 13:00 `daysAgo` days ago. */
function task(desc, daysAgo, minutes, extra = {}) {
  const end = extra.end ?? at(daysAgo);
  const ms = Math.round(minutes * MIN);
  return { id: `t${seq++}`, kind: 'task', desc, start: end - ms, end, ms, pausedMs: 0, ...extra, end };
}
const ghost = (ms) => ({ ms, basis: 'ghost', ghostId: 'g', ghostDesc: '', ghostDay: TODAY });
const KIND = 'Stats problem set';

// ------------------------------------------------------------------ a seeded PRNG

/** mulberry32: a small seeded generator, uniform on [0, 1). */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Standard normal by Box-Muller. */
function gauss(rand) {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}
/** Lognormal with the given median. */
const lognormal = (rand, median, sigma) => median * Math.exp(sigma * gauss(rand));

// ------------------------------------------------------------------ the simulated person

/**
 * Focus runs, three a day (09:00, 13:00, 17:00) from Monday 5 January 2026.
 * Each run's length is lognormal around ability(i) minutes; each gets the
 * target the app would offer and is stored with it.
 *   lastGhost  also pass lastGhostId, as the app does (ui/actions.js)
 *   extra(i, runs, now)  more options for focusTarget (back, eased, ...)
 *   startOf(i)  when run i starts
 */
function simFocus({ seed = 1, n = 200, sigma = 0.4, ability = () => 25, lastGhost = false, extra = () => ({}), startOf = null } = {}) {
  const rand = prng(seed);
  const runs = [];
  for (let i = 0; i < n; i++) {
    const now = startOf ? startOf(i) : new Date(2026, 0, 5 + Math.floor(i / 3), 9 + 4 * (i % 3), 0).getTime();
    const opts = { p: difficulty(runs), missRun: recentRecord(runs).missRun, ...extra(i, runs, now) };
    if (lastGhost) {
      const last = runs[runs.length - 1];
      opts.lastGhostId = last && last.target ? last.target.ghostId : null;
    }
    const offer = focusTarget(runs, now, opts);
    const ms = Math.max(2 * MIN, Math.round(lognormal(rand, ability(i), sigma) * MIN));
    runs.push({ id: `f${i}`, kind: 'focus', start: now, end: now + ms, ms, note: '', why: '', target: offer.target });
  }
  return runs;
}

/** Tasks of one kind, two a day (09:00, 15:00), lognormal around ability(i) minutes. */
function simTask({ seed = 1, n = 200, sigma = 0.3, ability = () => 45, lastGhost = false } = {}) {
  const rand = prng(seed);
  const list = [];
  for (let i = 0; i < n; i++) {
    const now = new Date(2026, 0, 5 + Math.floor(i / 2), 9 + 6 * (i % 2), 0).getTime();
    const desc = `${KIND} ${i + 1}`;
    const opts = { p: difficulty(list), missRun: recentRecord(list).missRun };
    if (lastGhost) {
      const last = list[list.length - 1];
      opts.lastGhostId = last && last.target ? last.target.ghostId : null;
    }
    const offer = taskTarget(desc, list, now, opts);
    const ms = Math.max(MIN, Math.round(lognormal(rand, ability(i), sigma) * MIN));
    list.push({ id: `t${i}`, kind: 'task', desc, start: now, end: now + ms, ms, pausedMs: 0, target: offer.target });
  }
  return list;
}

/** Share of targets beaten among recs[from..to) that had one. */
function winRate(recs, from = 0, to = recs.length) {
  let wins = 0;
  let total = 0;
  for (let i = from; i < to; i++) {
    const won = beatTarget(recs[i]);
    if (won === null) continue;
    total++;
    if (won) wins++;
  }
  return total ? wins / total : NaN;
}
/** Longest run of consecutive misses in recs[from..to). */
function longestMissRun(recs, from = 0, to = recs.length) {
  let best = 0;
  let cur = 0;
  for (let i = from; i < to; i++) {
    const won = beatTarget(recs[i]);
    if (won === false) best = Math.max(best, ++cur);
    else if (won === true) cur = 0;
  }
  return best;
}
/** Win rate at each position from..from+len, averaged over many simulated people. */
function winCurve(make, from, len, seeds) {
  const wins = new Array(len).fill(0);
  for (let s = 1; s <= seeds; s++) {
    const recs = make(s);
    for (let k = 0; k < len; k++) if (beatTarget(recs[from + k])) wins[k]++;
  }
  return wins.map((w) => w / seeds);
}
/** First position where the next `width` positions average at least `level`, or -1. */
function recoveredAt(curve, level = 0.7, width = 10) {
  for (let k = 0; k + width <= curve.length; k++) {
    const mean = curve.slice(k, k + width).reduce((a, b) => a + b, 0) / width;
    if (mean >= level) return k;
  }
  return -1;
}
/** Win rate given how many misses came immediately before (0, 1, 2, 3+). */
function winsAfterMisses(make, from, seeds) {
  const rows = [0, 1, 2, 3].map(() => ({ wins: 0, total: 0 }));
  for (let s = 1; s <= seeds; s++) {
    const recs = make(s);
    let missRun = 0;
    recs.forEach((rec, i) => {
      const won = beatTarget(rec);
      if (won === null) return;
      if (i >= from) {
        const row = rows[Math.min(missRun, 3)];
        row.total++;
        if (won) row.wins++;
      }
      missRun = won ? 0 : missRun + 1;
    });
  }
  return rows.map((row) => (row.total ? row.wins / row.total : NaN));
}
const middle = (nums) => [...nums].sort((a, b) => a - b)[nums.length >> 1];
const mean = (nums) => nums.reduce((a, b) => a + b, 0) / nums.length;
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const mins = (ms) => (ms / MIN).toFixed(1);
const tally = (nums) => JSON.stringify(nums.reduce((h, v) => ({ ...h, [v]: (h[v] || 0) + 1 }), {}));

// ------------------------------------------------------------------ 1. a steady person

test('steady focus runs: targets are beaten between 60% and 80% of the time', (t) => {
  const rates = [];
  const bases = {};
  for (let seed = 1; seed <= 10; seed++) {
    const runs = simFocus({ seed, n: 200 });
    const rate = winRate(runs);
    rates.push(rate);
    assert.ok(rate >= 0.6 && rate <= 0.8, `seed ${seed}: win rate ${pct(rate)}`);
    for (const r of runs) bases[r.target.basis] = (bases[r.target.basis] || 0) + 1;
  }
  t.diagnostic(`focus, steady at 25 min: win rate mean ${pct(mean(rates))}, range ${pct(Math.min(...rates))} to ${pct(Math.max(...rates))}; targets by basis ${JSON.stringify(bases)}`);
  // The same with lastGhostId passed, as the app does.
  const withLast = [];
  for (let seed = 1; seed <= 10; seed++) withLast.push(winRate(simFocus({ seed, n: 200, lastGhost: true })));
  assert.ok(Math.min(...withLast) >= 0.6 && Math.max(...withLast) <= 0.8);
  t.diagnostic(`focus, steady, avoiding the previous ghost: win rate mean ${pct(mean(withLast))}`);
});

test('steady tasks of one kind: targets are beaten between 60% and 80% of the time', (t) => {
  const rates = [];
  for (let seed = 1; seed <= 10; seed++) {
    const list = simTask({ seed, n: 200 });
    const rate = winRate(list);
    rates.push(rate);
    assert.ok(rate >= 0.6 && rate <= 0.8, `seed ${seed}: win rate ${pct(rate)}`);
    assert.equal(list[0].target.basis, 'first', 'the first task of a kind has nothing to race');
  }
  t.diagnostic(`tasks, steady at 45 min: win rate mean ${pct(mean(rates))}, range ${pct(Math.min(...rates))} to ${pct(Math.max(...rates))}`);
  const withLast = [];
  for (let seed = 1; seed <= 10; seed++) withLast.push(winRate(simTask({ seed, n: 200, lastGhost: true })));
  assert.ok(Math.min(...withLast) >= 0.6 && Math.max(...withLast) <= 0.8);
  t.diagnostic(`tasks, steady, avoiding the previous ghost: win rate mean ${pct(mean(withLast))}`);
});

test('the win rate does not depend much on how variable the person is', () => {
  for (const sigma of [0.15, 0.6]) {
    const f = winRate(simFocus({ seed: 3, n: 200, sigma }));
    const k = winRate(simTask({ seed: 3, n: 200, sigma }));
    assert.ok(f >= 0.6 && f <= 0.82, `focus sigma ${sigma}: ${pct(f)}`);
    assert.ok(k >= 0.6 && k <= 0.82, `tasks sigma ${sigma}: ${pct(k)}`);
  }
});

// ------------------------------------------------------------------ 2. a sudden drop

const DROP_AT = 60;
/** Simulate each person once; several tests read the same logs. */
const once = (make) => {
  const seen = new Map();
  return (seed) => {
    if (!seen.has(seed)) seen.set(seed, make(seed));
    return seen.get(seed);
  };
};
const focusDrop = once((seed) => simFocus({ seed, n: 110, ability: (i) => (i < DROP_AT ? 25 : 12.5) }));
const taskDrop = once((seed) => simTask({ seed, n: 110, ability: (i) => (i < DROP_AT ? 45 : 90) }));

test('focus ability halves: targets come down within about two misses', (t) => {
  const SEEDS = 60;
  const streaks = [];
  for (let seed = 1; seed <= SEEDS; seed++) streaks.push(longestMissRun(focusDrop(seed), DROP_AT, DROP_AT + 30));
  const curve = winCurve(focusDrop, DROP_AT, 50, SEEDS);
  const back = recoveredAt(curve);
  t.diagnostic(`focus drop: longest miss run in the 30 runs after, over ${SEEDS} people: ${tally(streaks)} (median ${middle(streaks)}, max ${Math.max(...streaks)})`);
  t.diagnostic(`focus drop: win rate by run after the drop: ${curve.slice(0, 12).map((x) => x.toFixed(2)).join(' ')}`);
  t.diagnostic(`focus drop: first five runs ${pct(mean(curve.slice(0, 5)))}, next five ${pct(mean(curve.slice(5, 10)))}; back to 70% over ten runs from run ${back + 1} after the drop`);
  assert.equal(middle(streaks), 2, 'the usual worst case is two misses in a row');
  assert.ok(streaks.filter((s) => s <= 3).length >= 0.95 * SEEDS, 'four in a row is rare');
  assert.ok(Math.max(...streaks) <= 4);
  assert.ok(back >= 0 && back <= 15, `win rate recovers within 15 runs (got ${back})`);
  assert.ok(mean(curve.slice(20, 50)) >= 0.68, 'and stays recovered');
});

test('focus: after two misses in a row the next target is nearly always beaten', (t) => {
  const [w0, w1, w2, w3] = winsAfterMisses(focusDrop, DROP_AT, 120);
  t.diagnostic(`focus drop: win rate after 0, 1, 2, 3+ misses in a row: ${[w0, w1, w2, w3].map(pct).join(', ')}`);
  assert.ok(w2 >= 0.85, `after two misses: ${pct(w2)}`);
  assert.ok(w3 >= 0.85, `after three misses: ${pct(w3)}`);
});

test('tasks take twice as long: targets ease and the win rate recovers', (t) => {
  const SEEDS = 60;
  const streaks = [];
  for (let seed = 1; seed <= SEEDS; seed++) streaks.push(longestMissRun(taskDrop(seed), DROP_AT, DROP_AT + 30));
  const curve = winCurve(taskDrop, DROP_AT, 50, SEEDS);
  const back = recoveredAt(curve);
  t.diagnostic(`task slowdown: longest miss run in the 30 tasks after, over ${SEEDS} people: ${tally(streaks)} (median ${middle(streaks)}, max ${Math.max(...streaks)})`);
  t.diagnostic(`task slowdown: win rate by task after the change: ${curve.slice(0, 12).map((x) => x.toFixed(2)).join(' ')}`);
  t.diagnostic(`task slowdown: first five ${pct(mean(curve.slice(0, 5)))}, next five ${pct(mean(curve.slice(5, 10)))}; back to 70% over ten tasks from task ${back + 1} after the change`);
  assert.ok(middle(streaks) <= 3);
  assert.ok(Math.max(...streaks) <= 6);
  assert.ok(back >= 0 && back <= 15, `win rate recovers within 15 tasks (got ${back})`);
  assert.ok(mean(curve.slice(20, 50)) >= 0.68);
});

test('tasks: after two misses in a row the held target is nearly always beaten', (t) => {
  // targets.js: "in a bad stretch the targets come down to meet the person
  // within two timers" and, for tasks, "After a third miss, the slower of
  // the two: a fourth should not happen." Focus runs pass the same checks
  // (see the two focus tests above).
  const [w0, w1, w2, w3] = winsAfterMisses(taskDrop, DROP_AT, 120);
  const streaks = [];
  for (let seed = 1; seed <= 60; seed++) streaks.push(longestMissRun(taskDrop(seed), DROP_AT, DROP_AT + 30));
  const threePlus = streaks.filter((x) => x >= 3).length / streaks.length;
  t.diagnostic(`task slowdown: win rate after 0, 1, 2, 3+ misses in a row: ${[w0, w1, w2, w3].map(pct).join(', ')}; ${pct(threePlus)} of people had three or more misses in a row`);
  assert.ok(w2 >= 0.85, `after two misses the held target was beaten only ${pct(w2)} of the time`);
  assert.ok(threePlus <= 0.25, `${pct(threePlus)} of people had three or more misses in a row`);
});

test('a single miss never makes the next target harder (tasks, built by hand)', () => {
  // Seven similar tasks; the 52-minute one is from the same weekday a week ago.
  const list = [task(KIND, 20, 80), task(KIND, 15, 40), task(KIND, 12, 46), task(KIND, 7, 52), task(KIND, 6, 48), task(KIND, 3, 50), task(KIND, 2, 51)];
  const morning = new Date(2026, 10, 18, 9, 0).getTime();
  const first = taskTarget(KIND, list, morning, { p: difficulty(list), missRun: 0, lastGhostId: null }).target;
  assert.equal(first.ms, 52 * MIN);
  const done = { id: 'tnew', kind: 'task', desc: KIND, start: morning, end: morning + 54 * MIN, ms: 54 * MIN, pausedMs: 0, target: first };
  assert.equal(beatTarget(done), false, '54 min against 52 min is a miss');
  const after = [...list, done];
  // The options the app passes (ui/actions.js offerTask).
  const next = taskTarget(KIND, after, NOW, { p: difficulty(after), missRun: recentRecord(after).missRun, lastGhostId: first.ghostId }).target;
  assert.ok(next.ms >= first.ms, `missed ${mins(first.ms)} min, next target ${mins(next.ms)} min`);
});

test('a single miss never makes the next target harder (simulated)', (t) => {
  // README: "A miss eases the next one by more than twice what a win
  // tightens it." Difficulty p does move that way, but the entry picked near
  // the new quantile is often on the harder side of the one just missed.
  const count = (recs, harder) => {
    let misses = 0;
    let worse = 0;
    for (let i = 20; i + 1 < recs.length; i++) {
      if (beatTarget(recs[i]) !== false || !recs[i + 1].target.ms) continue;
      misses++;
      if (harder(recs[i + 1].target.ms, recs[i].target.ms)) worse++;
    }
    return [misses, worse];
  };
  let tm = 0;
  let tw = 0;
  let fm = 0;
  let fw = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const [a, b] = count(simTask({ seed, lastGhost: true }), (next, missed) => next < missed);
    const [c, d] = count(simFocus({ seed, lastGhost: true }), (next, missed) => next > missed);
    tm += a;
    tw += b;
    fm += c;
    fw += d;
  }
  t.diagnostic(`next target harder than the one just missed: tasks ${tw} of ${tm} misses (${pct(tw / tm)}), focus ${fw} of ${fm} (${pct(fw / fm)})`);
  assert.equal(tw, 0, `tasks: ${tw} of ${tm} misses were followed by a harder target`);
  assert.equal(fw, 0, `focus: ${fw} of ${fm} misses were followed by a harder target`);
});

// ------------------------------------------------------------------ 3. recovery

test('when ability returns, focus targets come back up', (t) => {
  for (const low of [12.5, 3.5]) {
    const before = [];
    const during = [];
    const after = [];
    for (let seed = 1; seed <= 12; seed++) {
      const runs = simFocus({ seed, n: 180, ability: (i) => (i < 60 || i >= 100 ? 25 : low) });
      const mid = (a, b) => middle(runs.slice(a, b).map((r) => r.target.ms));
      before.push(mid(40, 60));
      during.push(mid(80, 100));
      after.push(mid(140, 180));
    }
    t.diagnostic(`focus 25 -> ${low} -> 25 min: median target before ${mins(mean(before))}, during ${mins(mean(during))}, 40 to 80 runs after ${mins(mean(after))} min`);
    assert.ok(mean(during) < 0.6 * mean(before), 'targets came down in the low stretch');
    assert.ok(mean(after) >= 0.85 * mean(before), 'and came back up afterwards');
    assert.ok(mean(after) > FOCUS_FLOOR * 2, 'they do not stay at the floor');
  }
});

test('when tasks speed up again, task targets tighten again', (t) => {
  const before = [];
  const during = [];
  const after = [];
  for (let seed = 1; seed <= 12; seed++) {
    const list = simTask({ seed, n: 180, ability: (i) => (i < 60 || i >= 100 ? 45 : 90) });
    const mid = (a, b) => middle(list.slice(a, b).map((r) => r.target.ms));
    before.push(mid(40, 60));
    during.push(mid(80, 100));
    after.push(mid(140, 180));
  }
  t.diagnostic(`tasks 45 -> 90 -> 45 min: median target before ${mins(mean(before))}, during ${mins(mean(during))}, 40 to 80 tasks after ${mins(mean(after))} min`);
  assert.ok(mean(during) > 1.5 * mean(before));
  assert.ok(mean(after) <= 1.15 * mean(before));
});

// ------------------------------------------------------------------ 4. coming back

test('first focus run back after days away: a small fixed target', () => {
  const runs = simFocus({ seed: 5, n: 60 });
  const now = runs[runs.length - 1].end + 6 * 24 * 60 * MIN;
  const p = difficulty(runs);
  const { target, harder } = focusTarget(runs, now, { p, missRun: recentRecord(runs).missRun, back: { away: 5, done: 0 } });
  assert.equal(target.basis, 'start');
  assert.equal(target.ms, 5 * MIN);
  assert.equal(target.eased, true);
  assert.equal(harder, null);
  assert.equal(targetSource(target, dayKey(now)), 'A short one to get going');
  // Smaller the longer the gap, and never above five minutes.
  const first = (away) => focusTarget(runs, now, { p, back: { away, done: 0 } }).target;
  assert.equal(first(3).ms, 5 * MIN);
  assert.equal(first(7).ms, 3 * MIN);
  assert.equal(first(21).ms, 2 * MIN);
  assert.equal(first(400).ms, 2 * MIN);
  for (const away of [3, 5, 6, 7, 20, 21, 90]) {
    assert.equal(first(away).basis, 'start');
    assert.ok(first(away).ms <= 5 * MIN && first(away).ms >= 2 * MIN);
  }
  // The same whatever the miss run or difficulty was before the gap.
  assert.deepEqual(focusTarget(runs, now, { p: P_MIN, missRun: 0, back: { away: 5, done: 0 } }).target, focusTarget(runs, now, { p: P_MAX, missRun: 4, back: { away: 5, done: 0 } }).target);
});

test('first run back is never above what was normal before', () => {
  const short = [run(20, 3), run(19, 4), run(18, 3.5), run(17, 4.5), run(16, 3), run(15, 4)];
  const { target } = focusTarget(short, NOW, { back: { away: 5, done: 0 } });
  assert.equal(target.basis, 'start');
  assert.ok(target.ms <= 3.5 * MIN && target.ms >= 2 * MIN, `got ${mins(target.ms)} min`);
  // A fixed short target does not move the difficulty, whether hit or not.
  const hit = run(0, 9, { target });
  const fell = run(0, 2, { target });
  assert.equal(difficulty([...short, hit]), difficulty(short));
  assert.equal(difficulty([...short, fell]), difficulty(short));
  assert.equal(recentRecord([...short, fell]).missRun, 0);
});

test('runs two to four back are held under 8, 12 and 15 minutes', (t) => {
  const limits = [5, 8, 12, 15];
  const seen = [];
  for (let seed = 1; seed <= 15; seed++) {
    // 60 steady runs, six days away, then four runs back on consecutive slots.
    const gapDays = 6;
    const startOf = (i) => new Date(2026, 0, 5 + Math.floor(i / 3) + (i >= 60 ? gapDays : 0), 9 + 4 * (i % 3), 0).getTime();
    const runs = simFocus({ seed, n: 68, startOf, extra: (i) => (i >= 60 && i < 64 ? { back: { away: 5, done: i - 60 } } : {}) });
    assert.equal(runs[60].target.basis, 'start');
    assert.equal(runs[60].target.ms, 5 * MIN);
    for (let done = 1; done <= 3; done++) {
      const rec = runs[60 + done];
      const last = runs[60 + done - 1];
      const recent = middle(runs.slice(55 + done, 60 + done).map((r) => r.ms));
      const allowed = Math.max(FOCUS_FLOOR, Math.min(limits[done] * MIN, 1.2 * last.ms, 0.9 * recent));
      assert.ok(rec.target.ms <= limits[done] * MIN, `seed ${seed} run ${done + 1} back: ${mins(rec.target.ms)} min`);
      assert.ok(rec.target.ms <= Math.round(allowed), `seed ${seed} run ${done + 1} back: ${mins(rec.target.ms)} min, allowed ${mins(allowed)}`);
      assert.ok(rec.target.ms >= FOCUS_FLOOR);
      assert.notEqual(rec.target.basis, 'start');
    }
    seen.push(runs.slice(60, 66).map((r) => mins(r.target.ms)).join('/'));
  }
  t.diagnostic(`targets for the six runs after six days away (first three people): ${seen.slice(0, 3).join('   ')}`);
});

test('coming back with nothing ever logged, or with opts.hover', () => {
  assert.deepEqual(focusTarget([], NOW, { back: { away: 9, done: 0 } }).target, { ms: SHORT_START, basis: 'start' });
  const runs = [run(3, 20), run(2, 25), run(1, 30), run(1, 22), run(0, 24)];
  const hover = focusTarget(runs, NOW, { hover: true });
  assert.deepEqual(hover.target, { ms: 2 * MIN, basis: 'start', eased: true });
  assert.equal(hover.harder, null);
  assert.deepEqual(shortStartTarget(), { ms: 5 * MIN, basis: 'start' });
});

// ------------------------------------------------------------------ 5. never the best, never out of range

test('a task ghost is never the fastest earlier task of its kind (two or more to pick from)', () => {
  let ghosts = 0;
  for (let seed = 1; seed <= 6; seed++) {
    for (const make of [() => simTask({ seed, n: 150, lastGhost: true }), () => simTask({ seed, n: 110, ability: (i) => (i < 60 ? 45 : 90) })]) {
      const list = make();
      list.forEach((rec, i) => {
        if (i < 2) return;
        const earlier = list.slice(0, i);
        const best = Math.min(...earlier.map((r) => r.ms));
        assert.ok(rec.target.ms > best, `seed ${seed} task ${i}: target ${mins(rec.target.ms)} min, best so far ${mins(best)}`);
        if (rec.target.basis !== 'ghost') return;
        ghosts++;
        const src = earlier.find((r) => r.id === rec.target.ghostId);
        assert.ok(src, 'the ghost is a real earlier task');
        assert.equal(src.ms, rec.target.ms);
        assert.equal(rec.target.ghostDesc, src.desc);
        assert.equal(rec.target.ghostDay, dayKey(src.end));
      });
    }
  }
  assert.ok(ghosts > 1000);
});

test('with one earlier task of the kind the target is not that task\'s time', () => {
  const only = task(`${KIND} 1`, 7, 40);
  const { target } = taskTarget(`${KIND} 2`, [only], NOW);
  assert.ok(target.ms > only.ms, `target ${mins(target.ms)} min is the only (so the fastest) earlier time`);
});

test('focus targets stay between the floor and the cap, and a ghost is a real, shorter-than-best run', () => {
  let ghosts = 0;
  const people = [
    () => simFocus({ seed: 2, n: 150, lastGhost: true }),
    () => simFocus({ seed: 3, n: 110, ability: (i) => (i < 60 ? 25 : 12.5) }),
    () => simFocus({ seed: 4, n: 90, ability: () => 150, sigma: 0.25 }),
    () => simFocus({ seed: 5, n: 90, ability: () => 3.5, sigma: 0.3 }),
    () => simFocus({ seed: 6, n: 90, ability: (i) => (i % 9 === 0 ? 240 : 20) }),
  ];
  for (const make of people) {
    const runs = make();
    runs.forEach((rec, i) => {
      const tg = rec.target;
      assert.ok(Number.isInteger(tg.ms));
      // What the Start button says is what is raced: whole minutes only.
      assert.equal(tg.ms % MIN, 0, `run ${i}: ${tg.ms} ms is not a whole number of minutes`);
      if (tg.basis === 'start') {
        assert.ok(tg.ms <= 5 * MIN && tg.ms >= 2 * MIN);
        return;
      }
      // The floor is 5:00, and comes down only for someone whose recent runs
      // are shorter than that; never under the 2:00 from which a run is saved.
      assert.ok(tg.ms >= 2 * MIN, `run ${i}: ${mins(tg.ms)} min is under 2 minutes`);
      const lastFive = runs.slice(Math.max(0, i - 5), i);
      if (lastFive.every((r) => r.ms >= 6.25 * MIN)) assert.ok(tg.ms >= FOCUS_FLOOR, `run ${i}: ${mins(tg.ms)} min is under the floor`);
      assert.ok(tg.ms <= FOCUS_CAP, `run ${i}: ${mins(tg.ms)} min is over the cap`);
      if (tg.basis !== 'ghost') return;
      ghosts++;
      const earlier = runs.slice(0, i);
      const src = earlier.find((r) => r.id === tg.ghostId);
      assert.ok(src, 'the ghost is a real earlier run');
      assert.equal(tg.ms, Math.floor(src.ms / MIN) * MIN, 'the run it names, rounded down to the minute');
      assert.equal(tg.ghostDay, dayKey(src.end));
      assert.ok(tg.ms < Math.max(...earlier.map((r) => r.ms)), 'never the longest run');
    });
  }
  assert.ok(ghosts > 250);
});

test('the harder option is harder than the target, and absent on held and fixed targets', () => {
  const runs = simFocus({ seed: 7, n: 80 });
  const now = runs[runs.length - 1].end + 20 * 60 * MIN;
  const offer = focusTarget(runs, now, { p: 0.9 });
  assert.ok(offer.harder, 'at an easy setting the usual time is offered as the harder option');
  assert.ok(offer.harder.ms > offer.target.ms * 1.05);
  assert.equal(offer.harder.ms, Math.floor(offer.usualMs / MIN) * MIN);
  assert.deepEqual({ basis: offer.harder.basis, harder: offer.harder.harder }, { basis: 'scaled', harder: true });
  assert.equal(focusTarget(runs, now, { p: 0.9, missRun: 3 }).harder, null);
  assert.equal(focusTarget(runs, now, { p: 0.9, missRun: 3 }).target.basis, 'capped');

  const list = simTask({ seed: 7, n: 80 });
  const tOffer = taskTarget(`${KIND} 500`, list, list[list.length - 1].end + 60 * MIN, { p: 0.9 });
  assert.ok(tOffer.harder && tOffer.harder.ms < tOffer.target.ms * 0.97);
  // "Usual" is the median of every comparable task of the kind: the number
  // Boards and the result card give, not the median of the target's pool.
  const sorted = list.map((x) => x.ms).sort((a, b) => a - b);
  assert.equal(tOffer.harder.ms, (sorted[39] + sorted[40]) / 2);
  assert.ok(tOffer.harder.ms > sorted[0], 'the harder option is not the best time either');
});

test('focus: the harder option differs from the target when the usual run is over the cap', () => {
  const long = [run(6, 150), run(5, 140), run(4, 160), run(3, 150), run(2, 145), run(1, 155)];
  const { target, harder } = focusTarget(long, NOW, { p: 0.5 });
  assert.equal(target.ms, FOCUS_CAP);
  assert.ok(harder === null || harder.ms > target.ms, `harder option ${harder && mins(harder.ms)} min, target ${mins(target.ms)} min`);
});

test('focus runs of 3 to 4 minutes: targets come down far enough to be beaten', (t) => {
  const rates = [];
  const streaks = [];
  for (let seed = 1; seed <= 10; seed++) {
    const runs = simFocus({ seed, n: 100, ability: () => 3.5, sigma: 0.3 });
    rates.push(winRate(runs, 10));
    streaks.push(longestMissRun(runs, 10));
  }
  t.diagnostic(`focus, steady at 3.5 min: win rate mean ${pct(mean(rates))}; longest miss run median ${middle(streaks)}, max ${Math.max(...streaks)}`);
  // By hand: twelve runs of 3 to 3.8 minutes, five misses in a row, easing on.
  const low = [];
  for (let d = 12; d >= 1; d--) low.push(run(d, 3 + (d % 3) * 0.4));
  const offer = focusTarget(low, NOW, { p: P_MAX, missRun: 5, eased: true }).target;
  // And the second run back after five weeks away: the first target was 2:00
  // and the run lasted 2:30.
  const old = [run(40, 25), run(39, 20), run(38, 30), run(37, 22), run(36, 27), run(35, 24)];
  const firstBack = focusTarget(old, NOW - 30 * MIN, { back: { away: 34, done: 0 }, eased: true }).target;
  assert.deepEqual(firstBack, { ms: 2 * MIN, basis: 'start', eased: true });
  const log = [...old, run(0, 2.5, { end: NOW - 20 * MIN, target: firstBack })];
  const secondBack = focusTarget(log, NOW, { p: difficulty(log), missRun: 0, back: { away: 34, done: 1 }, eased: true }).target;
  t.diagnostic(`second run back after a 2:30 run: target ${mins(secondBack.ms)} min, "${targetSource(secondBack, TODAY)}"`);
  assert.ok(offer.ms <= Math.max(...low.map((r) => r.ms)), `target ${mins(offer.ms)} min; the longest run in the log is ${mins(Math.max(...low.map((r) => r.ms)))} min`);
  assert.ok(secondBack.ms <= 1.2 * 2.5 * MIN, `second run back: target ${mins(secondBack.ms)} min after a 2.5 min run`);
  assert.ok(mean(rates) >= 0.5, `win rate ${pct(mean(rates))}`);
  assert.ok(Math.max(...streaks) <= 5, `${Math.max(...streaks)} misses in a row`);
});

// ------------------------------------------------------------------ 6. cold start

test('cold start, focus: zero to four earlier runs', () => {
  const zero = focusTarget([], NOW);
  assert.deepEqual(zero, { target: { ms: 5 * MIN, basis: 'start' }, pool: [], usualMs: 0, harder: null });

  const one = focusTarget([run(2, 30)], NOW);
  assert.deepEqual(one.target, { ms: 24 * MIN, basis: 'scaled' });
  assert.equal(one.pool.length, 1);
  assert.equal(one.usualMs, 30 * MIN);

  // A long first run does not set a long second target.
  assert.equal(focusTarget([run(2, 70)], NOW).target.ms, 25 * MIN);
  assert.equal(focusTarget([run(2, 400)], NOW).target.ms, 25 * MIN);

  const two = focusTarget([run(3, 20), run(2, 30)], NOW);
  assert.deepEqual(two.target, { ms: 20 * MIN, basis: 'scaled' });

  const three = focusTarget([run(4, 10), run(3, 60), run(2, 20)], NOW);
  assert.deepEqual(three.target, { ms: 16 * MIN, basis: 'scaled' });

  // From four runs on, a real run near the easy end.
  const four = [run(4, 26), run(3, 20), run(2, 24), run(1, 22)];
  const got = focusTarget(four, NOW);
  assert.equal(got.target.basis, 'ghost');
  assert.equal(got.target.ms, 20 * MIN);
  assert.equal(got.target.ghostId, four[1].id);
  assert.equal(got.target.ghostDesc, '');
  assert.equal(got.target.ghostDay, dayKey(four[1].end));

  // Runs under a minute, and edited ones, are not a basis for anything.
  assert.equal(focusTarget([run(1, 0.5), run(1, 40, { edited: 1 })], NOW).target.basis, 'start');
});

test('cold start, tasks: zero to three earlier tasks of the kind', () => {
  const zero = taskTarget(`${KIND} 1`, [], NOW);
  assert.deepEqual(zero, { target: { ms: 0, basis: 'first' }, similar: [], pool: [], usualMs: 0, harder: null, count: 0, matches: 0 });
  assert.equal(taskTarget('', [task(KIND, 1, 30)], NOW).target.basis, 'first');
  assert.equal(taskTarget(`${KIND} 1`, [task('Clean the kitchen', 1, 30)], NOW).target.basis, 'first');
  assert.equal(beatTarget({ kind: 'task', ms: 30 * MIN, target: zero.target }), null);
  assert.equal(targetSource(zero.target, TODAY), '');

  const a = task(`${KIND} 1`, 9, 50);
  // One: a little over it, because the only time is also the best time.
  const one = taskTarget(`${KIND} 2`, [a], NOW);
  assert.deepEqual(one.target, { ms: 57.5 * MIN, basis: 'scaled', over: true, ghostDesc: a.desc, ghostDay: dayKey(a.end) });
  assert.match(targetSource(one.target, TODAY), /^A little over \u2018Stats problem set 1\u2019, /);
  assert.equal(one.harder, null);
  assert.equal(one.usualMs, 50 * MIN);

  // Two: the slower one, whichever order they come in.
  const b = task(`${KIND} 2`, 5, 40);
  assert.equal(taskTarget(`${KIND} 3`, [a, b], NOW).target.ghostId, a.id);
  const c = task(`${KIND} 2`, 5, 64);
  assert.equal(taskTarget(`${KIND} 3`, [a, c], NOW).target.ghostId, c.id);
  assert.equal(taskTarget(`${KIND} 3`, [a, c], NOW).harder, null);

  // Three: one of them, never the fastest.
  const d = task(`${KIND} 3`, 2, 60);
  const three = taskTarget(`${KIND} 4`, [a, b, d], NOW);
  assert.equal(three.target.basis, 'ghost');
  assert.ok([a.id, d.id].includes(three.target.ghostId));
  assert.equal(three.pool.length, 3);
  assert.equal(three.usualMs, 50 * MIN);
  assert.deepEqual(usualRange(three.pool), { lo: 45 * MIN, hi: 55 * MIN });
  assert.equal(usualRange([a, b]), null);

  // Three with everything else unusable is still a first.
  const unusable = [task(KIND, 3, 30, { edited: 1 }), task(KIND, 2, 200, { why: 'bigger' })];
  const none = taskTarget(KIND, unusable, NOW);
  assert.equal(none.target.basis, 'first');
  assert.equal(none.similar.length, 2);
  assert.deepEqual(none.pool, []);
});

test('tasks marked as bigger, or with a hand-set end, are not used for targets', () => {
  const base = [task(KIND, 9, 50), task(KIND, 7, 46), task(KIND, 5, 52), task(KIND, 3, 48)];
  const plain = taskTarget(KIND, base, NOW);
  const more = [...base, task(KIND, 2, 150, { why: 'bigger' }), task(KIND, 1, 5, { edited: 1 })];
  const got = taskTarget(KIND, more, NOW);
  assert.deepEqual(got.target, plain.target);
  assert.deepEqual(got.pool.map((x) => x.id).sort(), base.map((x) => x.id).sort());
  assert.equal(got.usualMs, plain.usualMs);

  const fbase = [run(9, 30), run(7, 26), run(5, 22), run(3, 28), run(2, 24)];
  const fmore = [...fbase.slice(0, 4), run(2.5, 3, { edited: 1 }), fbase[4]];
  assert.deepEqual(focusTarget(fmore, NOW).target, focusTarget(fbase, NOW).target);
});

test('a focus run with a hand-set end time does not set the next target', () => {
  const steady = [run(9, 30), run(8, 26), run(7, 28), run(6, 24), run(5, 27), run(4, 25), run(3, 29), run(2, 26)];
  const edited = run(0, 3, { end: NOW - 20 * MIN, edited: 1, target: ghost(24 * MIN) });
  const without = focusTarget(steady, NOW, { p: P_START }).target;
  const withEdited = focusTarget([...steady, edited], NOW, { p: P_START }).target;
  assert.equal(without.ms, 24 * MIN);
  assert.deepEqual(withEdited, without, `target ${mins(withEdited.ms)} min (${withEdited.basis}) with the edited entry, ${mins(without.ms)} min without`);
});

test('a task stopped partway is left out of the pool and the target', () => {
  const base = [task(KIND, 9, 50), task(KIND, 7, 46), task(KIND, 5, 52), task(KIND, 3, 48)];
  const plain = taskTarget(KIND, base, NOW);
  const withPartway = [...base, task(KIND, 2, 12, { why: 'partway' }), task(KIND, 1, 9, { why: 'partway' })];
  const got = taskTarget(KIND, withPartway, NOW);
  assert.deepEqual(got.pool.map((x) => mins(x.ms)).sort(), base.map((x) => mins(x.ms)).sort(), 'pool');
  assert.equal(got.usualMs, plain.usualMs, 'usual time');
  assert.equal(got.target.ms, plain.target.ms, `target ${mins(got.target.ms)} min, was ${mins(plain.target.ms)} min before the two partway entries`);
});

test('a partway entry is never the ghost itself', () => {
  const list = [task(KIND, 8, 50), task(KIND, 3, 10, { why: 'partway' }), task(KIND, 2, 12, { why: 'partway' })];
  const { target } = taskTarget(KIND, list, NOW, { p: P_MIN });
  assert.ok(target.ms >= 50 * MIN, `target ${mins(target.ms)} min, from '${target.basis}'`);
});

test('a task stopped partway does not count as a win', () => {
  const tg = ghost(48 * MIN);
  const part = task(KIND, 1, 10, { why: 'partway', target: tg });
  assert.equal(difficulty([part]), P_START, 'difficulty after one partway task');
  const recs = [task(KIND, 3, 60, { target: tg }), task(KIND, 2, 70, { target: tg }), part];
  assert.equal(recentRecord(recs).missRun, 2, 'two misses, then a task that was not finished');
});

// ------------------------------------------------------------------ difficulty, recentRecord, beatTarget

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const fwin = (extra = {}) => run(1, 30, { target: { ...ghost(20 * MIN), ...extra } });
const fmiss = (extra = {}) => run(1, 10, { target: { ...ghost(20 * MIN), ...extra } });

test('beatTarget: focus by reaching it, tasks by coming in at or under it with 3% slack', () => {
  assert.equal(beatTarget(run(1, 20, { target: ghost(20 * MIN) })), true);
  assert.equal(beatTarget(run(1, 19.99, { target: ghost(20 * MIN) })), false);
  assert.equal(beatTarget(task(KIND, 1, 40, { target: ghost(40 * MIN) })), true);
  assert.equal(beatTarget(task(KIND, 1, 40 * TASK_WIN_SLACK, { target: ghost(40 * MIN) })), true);
  assert.equal(beatTarget(task(KIND, 1, 41.3, { target: ghost(40 * MIN) })), false);
  for (const target of [null, undefined, { ms: 0, basis: 'first' }, stepsTarget(), { ms: 5 * MIN, basis: 'first' }]) {
    assert.equal(beatTarget(run(1, 20, { target })), null);
  }
  assert.equal(beatTarget(null), null);
  assert.deepEqual(stepsTarget(), { ms: 0, basis: 'steps' });
});

test('difficulty: the steps in the header', () => {
  assert.equal(difficulty([]), P_START);
  near(difficulty([fwin()]), 0.675);
  near(difficulty([fmiss()]), 0.76);
  near(difficulty([fmiss(), fmiss()]), 0.92); // 0.06 + 0.06 + 0.10
  near(difficulty([fmiss(), fwin(), fmiss()]), 0.795); // not in a row: no extra
  near(difficulty([fwin({ eased: true })]), 0.685);
  near(difficulty([fmiss({ eased: true })]), 0.78);
  // A miss costs more than twice what a win gains, eased or not.
  assert.ok(0.06 > 2 * 0.025 && 0.08 > 2 * 0.015);
  // Clamped at both ends.
  near(difficulty(Array.from({ length: 30 }, () => fwin())), P_MIN);
  near(difficulty(Array.from({ length: 30 }, () => fmiss())), P_MAX);
  // The extra for a second miss comes once per run of misses.
  near(difficulty([fwin(), fwin(), fwin(), fwin(), fmiss(), fmiss(), fmiss()]), 0.7 - 0.1 + 0.18 + 0.1);
  // Tasks count the same way.
  near(difficulty([task(KIND, 1, 30, { target: ghost(40 * MIN) })]), 0.675);
  near(difficulty([task(KIND, 1, 50, { target: ghost(40 * MIN) })]), 0.76);
});

test('difficulty: what does not count', () => {
  const base = [fwin(), fmiss(), fwin()];
  const p = difficulty(base);
  const same = (rec) => near(difficulty([...base, rec]), p);
  same(run(1, 1, { target: { ms: 5 * MIN, basis: 'start', eased: true } })); // a fixed short target, missed
  same(run(1, 60, { target: { ms: 5 * MIN, basis: 'start' } })); // or beaten
  same(run(1, 10, { target: { ms: 20 * MIN, basis: 'scaled', harder: true } })); // a harder one the person chose, missed
  same(run(1, 10, { target: ghost(20 * MIN), edited: 1 })); // a hand-set end time
  same(run(1, 10, { target: null }));
  same(run(1, 10));
  same(task(KIND, 1, 30, { target: { ms: 0, basis: 'first' } }));
  same(task(KIND, 1, 30, { target: stepsTarget() }));
  // A harder target that was beaten does count, as a win.
  near(difficulty([...base, run(1, 30, { target: { ms: 20 * MIN, basis: 'scaled', harder: true } })]), p - 0.025);
  // Capped targets count, at the eased rates.
  near(difficulty([...base, run(1, 3, { target: { ms: 5 * MIN, basis: 'capped', eased: true } })]), p + 0.08);
});

test('recentRecord: wins of the last eight counted targets and the current miss run', () => {
  assert.deepEqual(recentRecord([]), { wins: 0, total: 0, missRun: 0 });
  const recs = [fmiss(), fwin(), fwin(), fwin(), fwin(), fwin(), fwin(), fwin(), fmiss(), fmiss()];
  assert.deepEqual(recentRecord(recs), { wins: 6, total: 8, missRun: 2 });
  assert.deepEqual(recentRecord(recs, 3), { wins: 1, total: 3, missRun: 2 });
  assert.equal(recentRecord([...recs, fwin()]).missRun, 0);
  // Fixed short targets and edited entries are passed over, not counted.
  const shortOne = run(1, 9, { target: { ms: 5 * MIN, basis: 'start' } });
  assert.equal(recentRecord([...recs, shortOne]).missRun, 2);
  assert.equal(recentRecord([...recs, run(1, 60, { target: ghost(20 * MIN), edited: 1 })]).missRun, 2);
  assert.equal(recentRecord(Array.from({ length: 12 }, () => fmiss())).missRun, 12);
});

test('missing a harder target the person chose does not start a miss run', () => {
  // Ten ordinary wins against a 15-minute target, then three attempts at the
  // harder 30-minute option that ended at 22 to 24 minutes.
  const steady = [];
  for (let d = 12; d >= 3; d--) steady.push(run(d, 22 + (d % 5), { target: ghost(15 * MIN) }));
  const harder = { ms: 30 * MIN, basis: 'scaled', harder: true };
  const recs = [...steady, run(2, 24, { target: harder }), run(1, 23, { target: harder }), run(0, 22, { end: NOW - 3 * 60 * MIN, target: harder })];
  assert.equal(difficulty(recs), difficulty(steady), 'difficulty ignores them, as its comment says');
  const rr = recentRecord(recs);
  const next = focusTarget(recs, NOW, { p: difficulty(recs), missRun: rr.missRun }).target;
  assert.equal(rr.missRun, 0, `missRun is ${rr.missRun}`);
  assert.ok(next.ms >= 15 * MIN, `next target ${mins(next.ms)} min (${next.basis}) after runs of 24, 23 and 22 min`);
});

// ------------------------------------------------------------------ holding the target after misses

test('focus: two misses hold the target to three quarters of the shorter of the last two runs, three to the floor', () => {
  const runs = [run(9, 30), run(8, 26), run(7, 28), run(6, 24), run(5, 27), run(4, 25), run(3, 29), run(2, 12), run(1, 14)];
  const free = focusTarget(runs, NOW, { p: 0.92 });
  assert.ok(free.target.ms > 9 * MIN);
  const two = focusTarget(runs, NOW, { p: 0.92, missRun: 2 });
  assert.deepEqual(two.target, { ms: 9 * MIN, basis: 'capped', eased: true });
  assert.equal(two.harder, null);
  const three = focusTarget(runs, NOW, { p: 0.92, missRun: 3 });
  assert.deepEqual(three.target, { ms: FOCUS_FLOOR, basis: 'capped', eased: true });
  assert.equal(targetSource(two.target, TODAY), 'Set from your last few times');
  // The hold only ever lowers a target.
  const easy = [run(5, 6), run(4, 6.5), run(3, 30), run(2, 28), run(1, 29)];
  const offer = focusTarget(easy, NOW, { p: P_MAX, missRun: 2 });
  assert.ok(offer.target.ms <= focusTarget(easy, NOW, { p: P_MAX }).target.ms);
});

test('focus: a run that just ended well short holds the next target near it', () => {
  const runs = [run(9, 30), run(8, 26), run(7, 28), run(6, 24), run(5, 27), run(4, 25), run(3, 29), run(2, 26)];
  const lastEnd = NOW - 20 * MIN;
  const shortRun = run(0, 8, { end: lastEnd, target: ghost(24 * MIN) });
  const soon = focusTarget([...runs, shortRun], NOW, { p: 0.76, missRun: 1 });
  assert.equal(soon.target.basis, 'capped');
  assert.ok(soon.target.ms <= 1.2 * 8 * MIN + 1 && soon.target.ms >= FOCUS_FLOOR);
  // Two hours later the same history gives an ordinary target.
  const later = focusTarget([...runs, shortRun], NOW + 120 * MIN, { p: 0.76, missRun: 1 });
  assert.notEqual(later.target.basis, 'capped');
  // A run that reached 70% of its target does not trigger it.
  const close = run(0, 17, { end: lastEnd, target: ghost(24 * MIN) });
  assert.notEqual(focusTarget([...runs, close], NOW, { p: 0.76, missRun: 1 }).target.basis, 'capped');
});

test('tasks: two misses hold the target to a little over the slower of the last two, three to the slowest of three', () => {
  // A good stretch around 45 minutes, then two slow ones.
  const list = [task(KIND, 13, 44), task(KIND, 12, 46), task(KIND, 10, 43), task(KIND, 9, 47), task(KIND, 8, 45), task(KIND, 6, 48), task(KIND, 2, 80), task(KIND, 1, 95)];
  // With no misses on record the target still does not come from the good
  // stretch: it is never much quicker than both of the last two times, so it
  // is the quicker of them, by name.
  const free = taskTarget(KIND, list, NOW, { p: P_START });
  assert.deepEqual(free.target, { ms: 80 * MIN, basis: 'ghost', ghostId: list[6].id, ghostDesc: KIND, ghostDay: dayKey(list[6].end), eased: true });
  // One slow task alone changes nothing.
  const one = taskTarget(KIND, list.slice(0, 7), NOW, { p: P_START });
  assert.ok(one.target.ms < 50 * MIN, 'after a single slow one the target comes from the good stretch');
  assert.equal(one.target.eased, undefined);
  const two = taskTarget(KIND, list, NOW, { p: 0.92, missRun: 2 });
  assert.equal(two.target.eased, true);
  // The source line names the entry the time is taken from.
  const named = { over: true, ghostDesc: KIND, ghostDay: dayKey(list[7].end) };
  assert.deepEqual(two.target, { ms: Math.round(1.15 * 95 * MIN), basis: 'capped', eased: true, ...named });
  const three = taskTarget(KIND, list, NOW, { p: P_MAX, missRun: 3 });
  assert.deepEqual(three.target, { ms: Math.round(1.2 * 95 * MIN), basis: 'capped', eased: true, ...named });
  // One freak long task does not set the target by itself: the slower of
  // the two counts for at most twice the quicker.
  const freak = [...list.slice(0, 6), task(KIND, 2, 150), task(KIND, 1, 50)];
  const cut = taskTarget(KIND, freak, NOW, { p: 0.92, missRun: 2 }).target;
  assert.deepEqual(cut, { ms: Math.round(1.15 * 100 * MIN), basis: 'capped', eased: true });
  assert.equal(targetSource(cut, TODAY), 'Set from your last few times', 'a time that was cut down names no entry');
  assert.equal(targetSource(three.target, TODAY), 'A little over \u2018Stats problem set\u2019, yesterday');
  assert.ok(three.harder && three.harder.ms < three.target.ms);
  // The hold only ever raises a task target.
  for (const p of [P_MIN, P_START, 0.76, 0.92, P_MAX]) {
    const unheld = taskTarget(KIND, list, NOW, { p }).target.ms;
    for (const missRun of [2, 3, 6]) {
      assert.ok(taskTarget(KIND, list, NOW, { p, missRun }).target.ms >= unheld, `p ${p}, missRun ${missRun}`);
    }
  }
});

test('easing draws task targets from the last 14 days when there are three or more there', () => {
  const list = [task(KIND, 27, 30), task(KIND, 25, 31), task(KIND, 22, 32), task(KIND, 20, 29), task(KIND, 18, 33), task(KIND, 9, 55), task(KIND, 6, 60), task(KIND, 2, 58)];
  const plain = taskTarget(KIND, list, NOW);
  assert.equal(plain.pool.length, 8);
  const eased = taskTarget(KIND, list, NOW, { eased: true });
  assert.equal(eased.pool.length, 3);
  assert.equal(eased.target.eased, true);
  assert.ok(eased.target.ms >= 58 * MIN);
  assert.ok(eased.target.ms >= plain.target.ms);
  // Fewer than three recent ones: the wider pool is used.
  const sparse = list.filter((x) => daysBetween(dayKey(x.end), TODAY) !== 6);
  assert.equal(taskTarget(KIND, sparse, NOW, { eased: true }).pool.length, 7);
});

// ------------------------------------------------------------------ which entry becomes the ghost

test('among equal candidates the ghost is from about a week ago, then the same weekday, then the most recent', () => {
  // One 20-minute run at 13:00 on each of the last twelve days.
  const runs = [];
  for (let d = 12; d >= 1; d--) runs.push(run(d, 20));
  const byAge = (id) => daysBetween(dayKey(runs.find((r) => r.id === id).end), TODAY);
  const first = focusTarget(runs, NOW).target;
  assert.equal(byAge(first.ghostId), 7, 'same weekday, a week ago');
  assert.equal(targetSource(first, TODAY), 'From your run last Wednesday');
  // Not the same one twice in a row: the next choice is still 5 to 9 days old.
  const second = focusTarget(runs, NOW, { lastGhostId: first.ghostId }).target;
  assert.notEqual(second.ghostId, first.ghostId);
  assert.equal(byAge(second.ghostId), 5);
  // Nothing 5 to 9 days old: the same weekday two weeks back beats a newer entry.
  const gaps = [run(14, 20), run(12, 20), run(11, 20), run(3, 20), run(2, 20)];
  assert.equal(focusTarget(gaps, NOW).target.ghostId, gaps[0].id);
  // Neither: the most recent.
  const recent = [run(4, 20), run(3, 20), run(2, 20), run(1, 20), run(1, 20, { end: at(1, 16) })];
  assert.equal(focusTarget(recent, NOW).target.ghostId, recent[4].id);
  // With one candidate, the previous ghost is used again rather than nothing.
  const lone = [run(4, 40), run(3, 41), run(2, 20), run(1, 42), run(1, 43, { end: at(1, 16) })];
  assert.equal(focusTarget(lone, NOW).target.ghostId, lone[0].id);
  assert.equal(focusTarget(lone, NOW, { lastGhostId: lone[0].id }).target.ghostId, lone[0].id);

  const list = [];
  for (let d = 12; d >= 1; d--) list.push(task(`${KIND} ${d}`, d, 40));
  const tFirst = taskTarget(`${KIND} 99`, list, NOW).target;
  assert.equal(tFirst.ghostDay, dayKey(at(7)));
  assert.equal(targetSource(tFirst, TODAY), 'From ‘Stats problem set 7’, last Wednesday');
  const tSecond = taskTarget(`${KIND} 99`, list, NOW, { lastGhostId: tFirst.ghostId }).target;
  assert.notEqual(tSecond.ghostId, tFirst.ghostId);
});

test('in a steady log most targets are a real entry from about a week ago', (t) => {
  const share = (recs) => {
    let week = 0;
    let total = 0;
    for (const rec of recs.slice(30)) {
      total++;
      if (rec.target.basis !== 'ghost') continue;
      const age = daysBetween(rec.target.ghostDay, dayKey(rec.start));
      if (age >= 5 && age <= 9) week++;
    }
    return week / total;
  };
  const f = share(simFocus({ seed: 9, n: 200, lastGhost: true }));
  const k = share(simTask({ seed: 9, n: 200, lastGhost: true }));
  t.diagnostic(`share of targets that are a real entry from 5 to 9 days before: focus ${pct(f)}, tasks ${pct(k)}`);
  assert.ok(f > 0.5 && k > 0.5);
});

// ------------------------------------------------------------------ 7. marks

const kinds = (marks) => marks.map((m) => `${m.kind}@${mins(m.ms)}`);
const real = (marks) => marks.filter((m) => m.kind !== 'round');

/** Many (runs, now, target, eased) cases: simulated logs plus random ones. */
function markCases() {
  const cases = [];
  for (let seed = 1; seed <= 4; seed++) {
    const runs = simFocus({ seed, n: 120, lastGhost: true });
    for (let i = 0; i < runs.length; i += 2) cases.push({ runs: runs.slice(0, i), now: runs[i].start, target: runs[i].target, eased: i % 5 === 0 });
  }
  const rand = prng(42);
  for (let c = 0; c < 400; c++) {
    const runs = [];
    const n = Math.floor(rand() * 25);
    for (let i = 0; i < n; i++) {
      const end = NOW - Math.floor(rand() * 60 * 24 * 60) * MIN - 60 * MIN;
      const ms = Math.max(2 * MIN, Math.round(lognormal(rand, 25, 0.7) * MIN));
      runs.push({ id: `r${c}_${i}`, kind: 'focus', start: end - ms, end, ms });
    }
    runs.sort((a, b) => a.end - b.end);
    const target = rand() < 0.9 ? { ms: Math.round((5 + rand() * 85) * MIN), basis: 'scaled' } : null;
    cases.push({ runs, now: NOW, target, eased: rand() < 0.3 });
  }
  return cases;
}

test('focusMarks: ascending, nothing but all-time marks past 90 minutes, labels match kinds', () => {
  let count = 0;
  for (const c of markCases()) {
    const marks = focusMarks(c.runs, c.now, c.target, { eased: c.eased });
    assert.ok(marks.length > 0);
    marks.forEach((m, i) => {
      count++;
      assert.ok(Number.isFinite(m.ms) && m.ms > 0);
      assert.ok(['target', 'week', 'month', 'all', 'round'].includes(m.kind));
      if (i > 0) assert.ok(m.ms > marks[i - 1].ms, `not ascending: ${kinds(marks).join(' ')}`);
      if (m.ms > FOCUS_CAP) assert.equal(m.kind, 'all', `${m.kind} mark at ${mins(m.ms)} min`);
      if (m.kind === 'round') {
        assert.equal(m.ms % (5 * MIN), 0);
        assert.equal(m.label, `${m.ms / MIN} minutes`);
      }
      if (m.kind === 'target') assert.equal(m.ms, c.target.ms);
      if (m.kind === 'all') assert.match(m.label, /^(1st|2nd|3rd) of all time$/);
      if (m.kind === 'week') assert.match(m.label, /^(1st|2nd|3rd) this week$/);
      if (c.eased) assert.ok(m.kind !== 'month' && m.kind !== 'all', 'while eased, marks come from this week only');
    });
    assert.ok(marks.filter((m) => m.kind === 'target').length <= 1);
  }
  assert.ok(count > 5000);
});

test('focusMarks: week, 30-day and all-time marks sit one second past a real run', () => {
  for (const c of markCases().slice(0, 300)) {
    const marks = focusMarks(c.runs, c.now, c.target, { eased: c.eased });
    const today = dayKey(c.now);
    for (const m of marks) {
      if (m.kind === 'round' || m.kind === 'target') continue;
      if (m.kind === 'week' && !c.runs.some((r) => weekStart(dayKey(r.end)) === weekStart(today))) continue; // the open top spot
      const src = c.runs.filter((r) => r.ms + 1000 === m.ms);
      assert.ok(src.length > 0, `${m.kind} mark at ${m.ms} matches no run`);
      if (m.kind === 'week') assert.ok(src.some((r) => weekStart(dayKey(r.end)) === weekStart(today)));
      if (m.kind === 'month') assert.ok(src.some((r) => daysBetween(dayKey(r.end), today) < 30));
    }
  }
});

test('focusMarks: under 30 minutes there is a mark at most about 6 minutes after the last', (t) => {
  let widest = 0;
  for (const c of markCases()) {
    const marks = focusMarks(c.runs, c.now, c.target, { eased: c.eased });
    let prev = 0;
    for (const m of marks) {
      if (m.ms > 30 * MIN) break;
      widest = Math.max(widest, m.ms - prev);
      prev = m.ms;
    }
    assert.ok(marks.some((m) => m.ms >= 30 * MIN), 'marks reach 30 minutes');
  }
  t.diagnostic(`widest gap between marks under 30 minutes: ${mins(widest)} min`);
  assert.ok(widest <= 8 * MIN, `widest gap ${mins(widest)} min`);
});

test('focusMarks: with nothing logged the marks are the target and round numbers', () => {
  const marks = focusMarks([], NOW, { ms: 5 * MIN, basis: 'start' });
  assert.deepEqual(kinds(marks.slice(1)), ['target@5.0', 'round@10.0', 'round@15.0', 'round@20.0', 'round@25.0', 'round@30.0', 'round@40.0', 'round@50.0', 'round@60.0', 'round@70.0', 'round@80.0', 'round@90.0']);
  assert.deepEqual(markStatus([], 5 * MIN), { passed: null, next: null });
  assert.deepEqual(marksBetween([], 0, 5 * MIN), []);
  // No target at all (an old record): still marks, still ascending.
  const bare = focusMarks([run(1, 20)], NOW, null);
  assert.ok(bare.length > 3 && !bare.some((m) => m.kind === 'target'));
});

test('focusMarks: huge runs do not break anything', () => {
  const runs = [run(40, 600), run(30, 720), run(20, 100000), run(10, 95), run(3, 91), run(1, 200)];
  const marks = focusMarks(runs, NOW, { ms: FOCUS_CAP, basis: 'scaled' });
  assert.ok(marks.length < 60);
  for (const m of marks) if (m.ms > FOCUS_CAP) assert.equal(m.kind, 'all');
  assert.equal(focusTarget(runs, NOW).target.ms <= FOCUS_CAP, true);
  assert.equal(markStatus(marks, 100001 * MIN).next, null);
});

test('focusMarks: no two marks are closer than 2 minutes', (t) => {
  const marks = focusMarks([run(1, 20)], NOW, { ms: 9 * MIN, basis: 'scaled' });
  let closest = Infinity;
  let crowded = 0;
  const cases = markCases();
  for (const c of cases) {
    const ms = focusMarks(c.runs, c.now, c.target, { eased: c.eased }).map((m) => m.ms);
    const gap = Math.min(...ms.slice(1).map((x, i) => x - ms[i]));
    closest = Math.min(closest, gap);
    if (gap < 2 * MIN) crowded++;
  }
  t.diagnostic(`closest pair of marks: ${(closest / 1000).toFixed(0)} s apart; ${crowded} of ${cases.length} cases have a pair under 2 minutes`);
  assert.ok(!marks.some((m, i) => i > 0 && m.ms - marks[i - 1].ms < 2 * MIN), `marks ${kinds(marks.slice(0, 4)).join(' ')}`);
  assert.equal(crowded, 0);
});

test('focusMarks: the target is always one of the marks', (t) => {
  // The first run back after three weeks away: a 2:00 target, an empty week.
  const old = [run(30, 25), run(29, 20)];
  const back = focusMarks(old, NOW, { ms: 2 * MIN, basis: 'start', eased: true }, { eased: true });
  // An ordinary day: this week's longest run is 18:30, the target is 20:00.
  const ordinary = focusMarks([run(1, 18.5)], NOW, { ms: 20 * MIN, basis: 'scaled' });
  const cases = markCases().filter((c) => c.target && c.target.ms);
  const missing = cases.filter((c) => !focusMarks(c.runs, c.now, c.target, { eased: c.eased }).some((m) => m.kind === 'target')).length;
  t.diagnostic(`target mark missing in ${missing} of ${cases.length} cases`);
  assert.ok(back.some((m) => m.kind === 'target'), `2:00 target, marks ${kinds(back.slice(0, 3)).join(' ')}`);
  assert.ok(ordinary.some((m) => m.kind === 'target'), `20:00 target, marks ${kinds(ordinary.slice(3, 6)).join(' ')}`);
  assert.equal(missing, 0);
});

test('focusMarks: of two crowded places on the same board the higher one is kept', (t) => {
  const runs = [run(45, 30), run(44, 22), run(43, 20), run(42, 56), run(41, 58), run(40, 60)];
  const marks = focusMarks(runs, NOW, { ms: 20 * MIN, basis: 'scaled' });
  let noTop = 0;
  let total = 0;
  for (const c of markCases()) {
    if (c.eased || c.runs.length < 5) continue;
    total++;
    const best = Math.max(...c.runs.map((r) => r.ms)) + 1000;
    // The target comes first: within two minutes of it the place gives way.
    if (c.target && Math.abs(c.target.ms - best) < 2 * MIN) continue;
    if (!focusMarks(c.runs, c.now, c.target).some((m) => m.ms === best)) noTop++;
  }
  t.diagnostic(`no mark at the all-time best in ${noTop} of ${total} cases`);
  assert.deepEqual(real(marks).filter((m) => m.kind === 'all').map((m) => m.label).slice(-1), ['1st of all time'], `all-time marks: ${real(marks).filter((m) => m.kind === 'all').map((m) => `${m.label}@${mins(m.ms)}`).join(', ')}`);
  assert.equal(markStatus(marks, 61 * MIN).passed.label, '1st of all time');
  // The same on the week board.
  const week = focusMarks([run(2, 23.5), run(1, 22)], NOW, { ms: 10 * MIN, basis: 'scaled' }, { eased: true });
  assert.ok(week.some((m) => m.label === '1st this week'), `week marks: ${real(week).map((m) => `${m.label}@${mins(m.ms)}`).join(', ')}`);
  assert.equal(noTop, 0);
});

test('focusMarks: in an empty week the open top spot is not marked before a run can be saved', () => {
  // README: "A focus run of two minutes or more is saved, ranked".
  const marks = focusMarks([], NOW, { ms: 5 * MIN, basis: 'start' });
  const top = marks.find((m) => m.kind === 'week');
  assert.ok(top.ms >= 2 * MIN, `"${top.label}" at ${mins(top.ms)} min`);
  assert.equal(markStatus(marks, 90 * 1000).passed, null, 'nothing has been passed at 1:30');
});

test('markStatus: last passed and next ahead; far 30-day and all-time marks wait until 80%', () => {
  const runs = [run(50, 70), run(45, 66), run(40, 62), run(20, 50), run(12, 44), run(9, 21), run(2, 26), run(1, 18)];
  const marks = focusMarks(runs, NOW, { ms: 15 * MIN, basis: 'scaled' });
  assert.ok(marks.some((m) => m.kind === 'month') && marks.some((m) => m.kind === 'all') && marks.some((m) => m.kind === 'week'));
  for (let elapsed = 0; elapsed <= 100 * MIN; elapsed += 7919) {
    const { passed, next } = markStatus(marks, elapsed);
    if (passed) assert.ok(passed.ms <= elapsed);
    if (next) {
      assert.ok(next.ms > elapsed);
      if (next.kind === 'month' || next.kind === 'all') assert.ok(elapsed >= 0.8 * next.ms, `${next.label} offered at ${mins(elapsed)} of ${mins(next.ms)} min`);
      // Nothing nearer was skipped unless it was a far board mark.
      for (const m of marks) {
        if (m.ms > elapsed && m.ms < next.ms) assert.ok((m.kind === 'month' || m.kind === 'all') && elapsed < 0.8 * m.ms);
      }
    }
    if (passed && next) assert.ok(passed.ms < next.ms);
  }
  assert.equal(markStatus(marks, 0).passed, null);
  assert.equal(markStatus(marks, 15 * MIN).passed.kind, 'target', 'a mark is passed at its exact time');
  const far = marks.find((m) => m.kind === 'all');
  assert.equal(markStatus(marks, far.ms).passed, far);
  // The same over many logs.
  for (const c of markCases().slice(0, 250)) {
    const ms = focusMarks(c.runs, c.now, c.target, { eased: c.eased });
    for (let elapsed = 0; elapsed <= 95 * MIN; elapsed += 61_000) {
      const { next } = markStatus(ms, elapsed);
      if (next && (next.kind === 'month' || next.kind === 'all')) assert.ok(elapsed >= 0.8 * next.ms);
    }
  }
});

test('marksBetween: real marks passed in (from, to], never round ones', () => {
  const runs = [run(50, 70), run(45, 66), run(40, 62), run(20, 50), run(12, 44), run(9, 21), run(2, 26), run(1, 18)];
  const marks = focusMarks(runs, NOW, { ms: 15 * MIN, basis: 'scaled' });
  const got = marksBetween(marks, 15 * MIN, 45 * MIN);
  assert.ok(got.length >= 2);
  for (const m of got) {
    assert.notEqual(m.kind, 'round');
    assert.ok(m.ms > 15 * MIN && m.ms <= 45 * MIN);
  }
  assert.ok(!got.some((m) => m.kind === 'target'), 'the lower bound is exclusive');
  assert.ok(marksBetween(marks, 15 * MIN - 1, 15 * MIN).some((m) => m.kind === 'target'), 'the upper bound is inclusive');
  assert.deepEqual(marksBetween(marks, 30 * MIN, 30 * MIN), []);
  assert.deepEqual(marksBetween(marks, 40 * MIN, 20 * MIN), []);
  assert.deepEqual(real(marks), marksBetween(marks, 0, Infinity));
});

test('taskMarks: the target, then the slow end of the usual range', () => {
  const pool = [task(KIND, 9, 40), task(KIND, 7, 50), task(KIND, 5, 60), task(KIND, 3, 70)];
  const marks = taskMarks(ghost(45 * MIN), pool);
  assert.deepEqual(marks, [
    { ms: 45 * MIN, kind: 'target', label: 'your target' },
    { ms: 62.5 * MIN, kind: 'range', label: 'the end of your usual range' },
  ]);
  // No second mark when it would sit on top of the target or before it.
  assert.deepEqual(taskMarks(ghost(60 * MIN), pool).map((m) => m.kind), ['target']);
  assert.deepEqual(taskMarks(ghost(70 * MIN), pool).map((m) => m.kind), ['target']);
  // Under three similar tasks there is no usual range.
  assert.deepEqual(taskMarks(ghost(45 * MIN), pool.slice(0, 2)).map((m) => m.kind), ['target']);
  // No target: the range alone (a first task has an empty pool and no marks).
  assert.deepEqual(taskMarks(stepsTarget(), pool).map((m) => m.kind), ['range']);
  assert.deepEqual(taskMarks(null, pool).map((m) => m.kind), ['range']);
  assert.deepEqual(taskMarks({ ms: 0, basis: 'first' }, []), []);
  // Ascending for every target the code itself produces.
  const list = simTask({ seed: 11, n: 120, lastGhost: true });
  for (let i = 1; i < list.length; i++) {
    const offer = taskTarget(list[i].desc, list.slice(0, i), list[i].start, { p: difficulty(list.slice(0, i)) });
    for (const tg of [offer.target, offer.harder].filter(Boolean)) {
      const ms = taskMarks(tg, offer.pool).map((m) => m.ms);
      assert.ok(ms.length >= 1 && ms.length <= 2);
      if (ms.length === 2) assert.ok(ms[1] > ms[0] * 1.05);
    }
  }
});

// ------------------------------------------------------------------ targetSource

const BANNED = [
  [/\bbecause\b/i, '"because"'],
  [/\bmiss(ed|es|ing)?\b/i, '"missed"'],
  [/\b(fell|fall|came|come|ended|ran|was|were) (up )?short\b|\bshort of\b|\btoo short\b|\bshorter\b/i, '"short" as a cause'],
  [/\b\d+ days? (away|ago|off|since|without)\b|\bdays away\b|\bafter \d+ days?\b/i, 'a number of days away'],
  [/\b(slump|drop|eas(y|ier|ed)|lower(ed)?|struggl\w*|bad)\b/i, 'a verdict'],
];

test('targetSource names a source, never a cause', () => {
  const seen = new Set();
  const check = (target, today) => {
    const line = targetSource(target, today);
    seen.add(line.replace(/‘.*’, .*/, '‘...’').replace(/your run .*/, 'your run ...'));
    assert.equal(typeof line, 'string');
    if (target && target.basis !== 'first') assert.ok(line.length > 0, `no line for ${JSON.stringify(target)}`);
    for (const [re, what] of BANNED) assert.ok(!re.test(line), `${what} in "${line}"`);
    assert.ok(!/\.$/.test(line), 'the screen adds the full stop');
  };
  // Every target a bad stretch produces: a drop, a comeback after 5 and after 40 days, hovering.
  for (let seed = 1; seed <= 4; seed++) {
    const dropped = simFocus({ seed, n: 110, ability: (i) => (i < 60 ? 25 : 6) });
    for (const rec of dropped) check(rec.target, dayKey(rec.start));
    const slowed = simTask({ seed, n: 110, ability: (i) => (i < 60 ? 45 : 120) });
    for (const rec of slowed) check(rec.target, dayKey(rec.start));
    const now = dropped[dropped.length - 1].end;
    for (const away of [5, 40]) {
      for (let done = 0; done < 4; done++) {
        const later = now + (away + 1) * 24 * 60 * MIN;
        for (const eased of [false, true]) {
          const offer = focusTarget(dropped, later, { p: difficulty(dropped), missRun: recentRecord(dropped).missRun, eased, back: { away, done } });
          check(offer.target, dayKey(later));
          if (offer.harder) check(offer.harder, dayKey(later));
        }
      }
    }
    check(focusTarget(dropped, now, { hover: true }).target, dayKey(now));
    const tOffer = taskTarget(`${KIND} 999`, slowed, slowed[slowed.length - 1].end + MIN, { p: P_MAX, missRun: 3, eased: true });
    check(tOffer.target, dayKey(slowed[slowed.length - 1].end));
    if (tOffer.harder) check(tOffer.harder, TODAY);
  }
  check(shortStartTarget(), TODAY);
  check(stepsTarget(), TODAY);
  check({ ms: 0, basis: 'first' }, TODAY);
  check(null, TODAY);
  assert.deepEqual([...seen].sort(), [
    '',
    'A little over \u2018...\u2019',
    'A short one to get going',
    'From your run ...',
    'From ‘...’',
    'Set from your last 14 days',
    'Set from your last few times',
    'Set from your recent times',
    'Timed step by step, with no target to race',
    'Your usual time',
  ].sort());
});

test('targetSource: how the ghost\'s day reads, across a month and a year end', () => {
  const g = (daysAgo, desc = '') => ({ ms: 20 * MIN, basis: 'ghost', ghostId: 'x', ghostDesc: desc, ghostDay: dayKey(at(daysAgo)) });
  assert.equal(targetSource(g(0), TODAY), 'From your run earlier today');
  assert.equal(targetSource(g(1), TODAY), 'From your run yesterday');
  assert.equal(targetSource(g(2), TODAY), 'From your run Monday');
  assert.equal(targetSource(g(6), TODAY), 'From your run Thursday');
  assert.equal(targetSource(g(7), TODAY), 'From your run last Wednesday');
  assert.equal(targetSource(g(13), TODAY), 'From your run last Thursday');
  assert.equal(targetSource(g(14), TODAY), 'From your run 4 Nov');
  assert.equal(targetSource(g(18), TODAY), 'From your run 31 Oct');
  assert.equal(targetSource(g(0, 'Essay draft'), TODAY), 'From ‘Essay draft’, today');
  assert.equal(targetSource(g(8, 'Essay draft'), TODAY), 'From ‘Essay draft’, last Tuesday');
  const jan = dayKey(new Date(2027, 0, 12, 14, 0).getTime());
  assert.equal(targetSource({ ms: 1, basis: 'ghost', ghostDesc: '', ghostDay: '2026-12-28' }, jan), 'From your run 28 Dec 2026');
  assert.equal(targetSource({ ms: 1, basis: 'ghost', ghostDesc: '', ghostDay: '2027-01-04' }, jan), 'From your run last Monday');
  // Other bases.
  assert.equal(targetSource({ ms: 9 * MIN, basis: 'scaled' }, TODAY), 'Set from your recent times');
  assert.equal(targetSource({ ms: 9 * MIN, basis: 'scaled', harder: true }, TODAY), 'Your usual time');
  assert.equal(targetSource({ ms: 9 * MIN, basis: 'capped', eased: true }, TODAY), 'Set from your last few times');
  assert.equal(targetSource(undefined, TODAY), '');
});

test('a day rolls over at 04:00: a ghost from 01:30 belongs to the evening before', () => {
  const lateRuns = [];
  for (let d = 12; d >= 1; d--) lateRuns.push(run(d, 20, { end: at(d - 1, 1, 30) })); // 01:30 the next calendar day
  const night = new Date(2026, 10, 19, 2, 0).getTime(); // 02:00 Thursday, still Wednesday's day
  assert.equal(dayKey(night), TODAY);
  const { target, pool } = focusTarget(lateRuns, night);
  assert.equal(pool.length, 12);
  assert.equal(target.basis, 'ghost');
  assert.equal(daysBetween(target.ghostDay, TODAY), 7);
  assert.equal(targetSource(target, TODAY), 'From your run last Wednesday');
  // Week marks: Monday 03:00 still belongs to the week before.
  const sunday = [run(0, 30, { end: new Date(2026, 10, 16, 3, 0).getTime() })];
  const monday = new Date(2026, 10, 16, 9, 0).getTime();
  assert.ok(!focusMarks(sunday, monday, null, { eased: true }).some((m) => m.ms === 30 * MIN + 1000), 'last week\'s run is not on this week\'s marks');
});

test('pools and ghosts across a month end, a leap day and a year end', () => {
  // One 20-minute run a day at 13:00 for the 12 days before each date.
  for (const [y, m, d] of [[2027, 0, 3], [2028, 2, 2], [2026, 11, 1], [2026, 2, 1]]) {
    const now = new Date(y, m, d, 14, 0).getTime();
    const runs = [];
    for (let back = 12; back >= 1; back--) {
      const end = new Date(y, m, d - back, 13, 0).getTime();
      runs.push({ id: `b${back}`, kind: 'focus', start: end - 20 * MIN, end, ms: 20 * MIN });
    }
    const { target, pool } = focusTarget(runs, now);
    assert.equal(pool.length, 12);
    assert.equal(target.ghostId, 'b7', `${y}-${m + 1}-${d}`);
    assert.equal(daysBetween(target.ghostDay, dayKey(now)), 7);
    assert.match(targetSource(target, dayKey(now)), /^From your run last (Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day$/);
    // Fifteen days later only the 14-day window has moved on: the same runs are now the wider pool.
    const later = new Date(y, m, d + 15, 14, 0).getTime();
    assert.equal(focusTarget(runs, later).pool.length, 12);
    assert.equal(focusMarks(runs, later, null).filter((mk) => mk.kind === 'week').length, 1, 'an empty week has one open spot');
  }
});

test('the week-old ghost is still found across a clock change (child process in a DST zone)', async () => {
  const { execFileSync } = await import('node:child_process');
  const src = new URL('../src/core/', import.meta.url).href;
  const script = `
    import { focusTarget, targetSource, focusMarks } from '${src}targets.js';
    import { dayKey, daysBetween } from '${src}time.js';
    const MIN = 60000;
    const out = [];
    // New York: clocks go back on Sunday 1 Nov 2026 and forward on Sunday 8 Mar 2026.
    for (const [m, d] of [[10, 4], [2, 11]]) {
      for (const hour of [13, 1]) {
        const now = new Date(2026, m, d, hour === 1 ? 2 : 14, 0).getTime();
        const runs = [];
        for (let back = 12; back >= 1; back--) {
          const end = new Date(2026, m, d - back, hour, 30).getTime();
          runs.push({ id: 'b' + back, kind: 'focus', start: end - 20 * MIN, end, ms: 20 * MIN });
        }
        const t = focusTarget(runs, now).target;
        out.push([t.ghostId, daysBetween(t.ghostDay, dayKey(now)), targetSource(t, dayKey(now)), focusMarks(runs, now, t).length > 5]);
      }
    }
    console.log(JSON.stringify(out));
  `;
  const got = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' }));
  assert.equal(got.length, 4);
  for (const [id, age, line, marksOk] of got) {
    assert.equal(age, 7, `${id}: ${line}`);
    assert.match(line, /^From your run last (Tues|Wednes)day$/);
    assert.equal(marksOk, true);
  }
});

test('an eased target worked out from older runs does not claim the last 14 days', () => {
  const old = [run(41, 20), run(40, 30)];
  const { target, pool } = focusTarget(old, NOW, { eased: true });
  assert.equal(target.basis, 'scaled');
  assert.ok(pool.every((r) => daysBetween(dayKey(r.end), TODAY) > 14));
  assert.doesNotMatch(targetSource(target, TODAY), /14 days/);
});

// ------------------------------------------------------------------ 8. determinism and purity

const freeze = (x) => {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) {
    Object.freeze(x);
    Object.values(x).forEach(freeze);
  }
  return x;
};

test('the same inputs give the same target, and inputs are not changed', () => {
  const runs = freeze(simFocus({ seed: 21, n: 90, lastGhost: true, ability: (i) => (i < 60 ? 25 : 12.5) }));
  const list = freeze(simTask({ seed: 21, n: 90, lastGhost: true }));
  const before = JSON.stringify([runs, list]);
  for (let i = 0; i <= runs.length; i += 3) {
    const some = freeze(runs.slice(0, i));
    const now = i < runs.length ? runs[i].start : runs[runs.length - 1].end + MIN;
    for (const extra of [{}, { eased: true }, { missRun: 2 }, { missRun: 3 }, { back: { away: 8, done: 0 } }, { back: { away: 8, done: 2 } }, { hover: true }]) {
      const opts = freeze({ p: difficulty(some), lastGhostId: i ? runs[i - 1].target.ghostId : null, ...extra });
      const a = focusTarget(some, now, opts);
      const b = focusTarget(some, now, opts);
      assert.deepEqual(a, b);
      assert.equal(JSON.stringify(a), JSON.stringify(focusTarget(JSON.parse(JSON.stringify(some)), now, { ...opts })), 'a copy of the log gives the same answer');
      assert.deepEqual(focusMarks(some, now, a.target, opts), focusMarks(some, now, b.target, opts));
    }
  }
  for (let i = 0; i <= list.length; i += 3) {
    const some = freeze(list.slice(0, i));
    const now = i < list.length ? list[i].start : list[list.length - 1].end + MIN;
    for (const extra of [{}, { eased: true }, { missRun: 2 }, { missRun: 3 }]) {
      const opts = freeze({ p: difficulty(some), lastGhostId: i ? list[i - 1].target.ghostId : null, ...extra });
      const a = taskTarget(`${KIND} 77`, some, now, opts);
      const b = taskTarget(`${KIND} 77`, some, now, opts);
      assert.deepEqual(a, b);
      assert.deepEqual(taskMarks(a.target, a.pool), taskMarks(b.target, b.pool));
    }
  }
  assert.equal(JSON.stringify([runs, list]), before);
  assert.equal(difficulty(runs), difficulty(runs));
  assert.deepEqual(recentRecord(list), recentRecord(list));
  // The simulation itself is repeatable.
  assert.deepEqual(simFocus({ seed: 5, n: 40 }), simFocus({ seed: 5, n: 40 }));
  assert.notDeepEqual(simFocus({ seed: 5, n: 40 }).map((r) => r.ms), simFocus({ seed: 6, n: 40 }).map((r) => r.ms));
});

test('defaults: with no options the target is the one for p = 0.7 and no misses', () => {
  const runs = simFocus({ seed: 8, n: 50 });
  const now = runs[runs.length - 1].end + 5 * 60 * MIN;
  assert.deepEqual(focusTarget(runs, now), focusTarget(runs, now, { p: P_START, missRun: 0, eased: false, back: null, hover: false, lastGhostId: null }));
  const list = simTask({ seed: 8, n: 50 });
  assert.deepEqual(taskTarget(KIND, list, now), taskTarget(KIND, list, now, { p: P_START, missRun: 0, eased: false, unlike: null, lastGhostId: null }));
  // Easier settings never give a harder target from the same log.
  let prevF = Infinity;
  let prevT = 0;
  for (const p of [0.5, 0.6, 0.7, 0.8, 0.9, 0.95]) {
    const f = focusTarget(runs, now, { p }).target.ms;
    const k = taskTarget(KIND, list, now, { p }).target.ms;
    assert.ok(f <= prevF * 1.18, `focus target at p=${p} is ${mins(f)} min after ${mins(prevF)}`);
    assert.ok(k >= prevT * 0.82, `task target at p=${p} is ${mins(k)} min after ${mins(prevT)}`);
    prevF = f;
    prevT = k;
  }
});

// ------------------------------------------------------------------ misses are counted per kind

test('tasks: misses on other kinds of task do not hold this kind', () => {
  // A steady kind, then three slow tasks of three other kinds that each
  // missed a target.
  const emails = [13, 11, 9, 7, 5, 3].map((d, i) => task('Reply to emails', d, 12 + (i % 3)));
  const missedElsewhere = [
    task('Laundry', 2, 70, { target: ghost(40 * MIN) }),
    task('Spanish vocab', 1, 55, { target: ghost(20 * MIN) }),
    task('Chem lab report', 1, 120, { target: ghost(60 * MIN), end: at(1, 16) }),
  ];
  const list = [...emails, ...missedElsewhere].sort((a, b) => a.end - b.end);
  assert.equal(recentRecord(list).missRun, 3, 'three misses in a row across the whole log');
  const offer = taskTarget('Reply to emails', list, NOW, { p: difficulty(list) });
  assert.notEqual(offer.target.basis, 'capped');
  assert.ok(offer.target.ms <= 14 * MIN, `the email target stays among the email times, got ${mins(offer.target.ms)} min`);
  assert.equal(offer.target.basis, 'ghost', 'and it is still one of them');
});

test('tasks: two misses of the same kind do hold it, and the source line names the entry', () => {
  const sets = [13, 11, 9, 7].map((d, i) => task(KIND, d, 44 + i));
  const slow = [task(KIND, 2, 80, { target: ghost(46 * MIN) }), task(KIND, 1, 95, { target: ghost(50 * MIN) })];
  const list = [...sets, ...slow];
  const offer = taskTarget(KIND, list, NOW, { p: difficulty(list) });
  assert.deepEqual(offer.target, { ms: Math.round(1.15 * 95 * MIN), basis: 'capped', eased: true, over: true, ghostDesc: KIND, ghostDay: dayKey(slow[1].end) });
  assert.equal(targetSource(offer.target, TODAY), 'A little over ‘Stats problem set’, yesterday');
});

test('tasks: count is every earlier task of the kind that is fit to compare, however the target pool was cut', () => {
  const old = Array.from({ length: 40 }, (_, i) => task(KIND, 100 - i, 40 + (i % 7)));
  const recent = [task(KIND, 3, 45), task(KIND, 2, 46), task(KIND, 1, 47)];
  const left = [task(KIND, 5, 5, { why: 'partway' }), task(KIND, 4, 300, { why: 'bigger' }), task(KIND, 4, 9, { edited: 1, end: at(4, 16) }), task(KIND, 3, 4, { ask: 'short', end: at(3, 16) })];
  const offer = taskTarget(KIND, [...old, ...recent, ...left].sort((a, b) => a.end - b.end), NOW);
  assert.equal(offer.count, 43);
  assert.ok(offer.pool.length < offer.count);
  assert.ok(offer.pool.every((t) => !t.why && !t.edited && !t.ask), 'and none of the four is in the pool');
});

test('focus: the target is a whole number of minutes, rounded down from the run it names', () => {
  const runs = [14, 12, 10, 8, 6, 4, 2].map((d, i) => run(d, 21.4 + i * 1.3));
  for (const p of [P_MIN, P_START, 0.9]) {
    const offer = focusTarget(runs, NOW, { p });
    assert.equal(offer.target.ms % MIN, 0, `p ${p}: ${offer.target.ms}`);
    if (offer.target.basis === 'ghost') {
      const src = runs.find((r) => r.id === offer.target.ghostId);
      assert.equal(offer.target.ms, Math.floor(src.ms / MIN) * MIN);
    }
    if (offer.harder) {
      assert.equal(offer.harder.ms % MIN, 0);
      assert.ok(offer.harder.ms > offer.target.ms);
    }
  }
});
