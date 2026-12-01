// Stats: task comparisons, focus boards, habit counts, daily and weekly totals.
//
// Every timestamp is built in local time from fixed dates, so nothing here
// reads the real clock. Wednesday 18 November 2026 is "today" in most tests:
// its week runs Mon 16 to Sun 22, and the week before runs Mon 9 to Sun 15.
//
// Tests marked `todo` fail on purpose: each one states a rule from the
// README or from a doc comment in src/core/stats.js that the code does not
// keep. They are findings, not broken tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  median, quantile, compareTask, PERIODS, boards, dayBoards, placement, bestPlacing, bestRun,
  isDue, cellState, habitSummary, backAfterMiss, habitGrid, dailyTotals, weekSummary, whyBreakdown,
} from '../src/core/stats.js';
import { dayKey, addDays, weekStart, weekdayOf, daysBetween } from '../src/core/time.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const TODAY = '2026-11-18';
const NOW = at(2026, 11, 18, 14, 0);

let seq = 0;
const run = (minutes, end, extra = {}) => ({ id: `r${++seq}`, kind: 'focus', start: end - minutes * MIN, end, ms: minutes * MIN, note: '', why: '', target: null, ...extra });
const task = (id, ms, end, desc = 'write lab report') => ({ id, kind: 'task', desc, start: end - ms, end, ms, pausedMs: 0, target: null });
const sim = (...list) => list.map((t) => ({ task: t, score: 1 }));
const valueFrom = (map) => (id, day) => map[day] || 0;
const ids = (rows) => rows.map((x) => x.run.id);

// Index 0 = Sunday.
const MWF = [false, true, false, true, false, true, false];
const TTH = [false, false, true, false, true, false, false];
const EVERY = [true, true, true, true, true, true, true];

/** A small repeatable random source, so the property tests never flake. */
function rng(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// ------------------------------------------------------------------ fixtures are what they claim

test('fixture dates: 18 Nov 2026 is a Wednesday in the week of Mon 16', () => {
  assert.equal(weekdayOf(TODAY), 3);
  assert.equal(weekStart(TODAY), '2026-11-16');
  assert.equal(dayKey(NOW), TODAY);
});

// ------------------------------------------------------------------ median, quantile

test('median: empty, one value, odd and even counts, unsorted input', () => {
  assert.equal(median([]), 0);
  assert.equal(median([7]), 7);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([40, 10, 30, 20]), 25);
  assert.equal(median([5, 5, 5, 5]), 5);
  assert.equal(median([10, 2, 30]), 10, 'sorted as numbers, not as text');
  assert.equal(median([1, 2]), 2, 'a half millisecond is rounded up');
});

test('median and quantile leave the list they were given alone', () => {
  const list = [30, 10, 20];
  median(list);
  quantile(list, 0.5);
  assert.deepEqual(list, [30, 10, 20]);
});

test('quantile: ends, interpolation, clamping, unsorted input, short lists', () => {
  assert.equal(quantile([], 0.5), 0);
  assert.equal(quantile([42], 0), 42);
  assert.equal(quantile([42], 0.37), 42);
  assert.equal(quantile([42], 1), 42);
  const list = [40, 10, 30, 20];
  assert.equal(quantile(list, 0), 10);
  assert.equal(quantile(list, 1), 40);
  assert.equal(quantile(list, 0.5), 25);
  assert.equal(quantile(list, 1 / 3), 20);
  assert.equal(quantile(list, 0.25), 18, '10 + 0.75 * 10 = 17.5, rounded');
  assert.equal(quantile(list, 0.75), 33, '30 + 0.25 * 10 = 32.5, rounded');
  assert.equal(quantile(list, -3), 10, 'q below 0 is the smallest');
  assert.equal(quantile(list, 9), 40, 'q above 1 is the largest');
  assert.equal(quantile([0, 100], 0.9), 90);
});

test('quantile at 0.5 agrees with median, and quantiles never run backwards', () => {
  const rand = rng(7);
  for (let trial = 0; trial < 200; trial++) {
    const list = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => Math.floor(rand() * 90 * MIN));
    assert.equal(quantile(list, 0.5), median(list), JSON.stringify(list));
    let prev = -Infinity;
    for (let q = 0; q <= 1.0001; q += 0.05) {
      const v = quantile(list, q);
      assert.ok(v >= prev, `quantile went down at q=${q} for ${JSON.stringify(list)}`);
      assert.ok(v >= Math.min(...list) && v <= Math.max(...list));
      prev = v;
    }
  }
});

test('median and quantile take very large values without losing them', () => {
  const big = Number.MAX_SAFE_INTEGER - 1;
  assert.equal(median([big]), big);
  assert.equal(median([1, big, big]), big);
  assert.equal(quantile([0, big], 1), big);
  assert.equal(quantile([0, big], 0), 0);
});

test(
  'median and quantile of fractions stay between the smallest and the largest value',
  { todo: 'BUG: median() rounds only when the count is even and quantile() always rounds, so median([0.5, 0.7]) is 1 and quantile([0.2, 0.4], 0.5) is 0' },
  () => {
    const m = median([0.5, 0.7]);
    assert.ok(m >= 0.5 && m <= 0.7, `median([0.5, 0.7]) = ${m}`);
    const q = quantile([0.2, 0.4], 0.5);
    assert.ok(q >= 0.2 && q <= 0.4, `quantile([0.2, 0.4], 0.5) = ${q}`);
  },
);

// ------------------------------------------------------------------ compareTask

test('compareTask with nothing similar: first, rank 1 of 1, no previous', () => {
  const t = task('t', 30 * MIN, NOW);
  const c = compareTask(t, []);
  assert.deepEqual(
    { n: c.n, medianMs: c.medianMs, fastestMs: c.fastestMs, slowestMs: c.slowestMs, rank: c.rank, of: c.of, deltaMs: c.deltaMs, ratio: c.ratio, verdict: c.verdict, previous: c.previous },
    { n: 0, medianMs: 0, fastestMs: 0, slowestMs: 0, rank: 1, of: 1, deltaMs: 0, ratio: 1, verdict: 'first', previous: null },
  );
  assert.deepEqual(c.points, [{ id: 't', desc: 'write lab report', ms: 30 * MIN, end: NOW, isThis: true }]);
});

test('compareTask with one earlier task: verdict comes from the ratio alone', () => {
  const prior = task('a', 100 * MIN, NOW - 7 * 24 * HOUR);
  const verdictFor = (minutes) => compareTask(task('t', minutes * MIN, NOW), sim(prior));
  assert.equal(verdictFor(50).verdict, 'faster', 'one earlier task is not enough to call a record');
  assert.equal(verdictFor(90).verdict, 'faster', '10% under is the edge of faster');
  assert.equal(verdictFor(91).verdict, 'typical');
  assert.equal(verdictFor(100).verdict, 'typical');
  assert.equal(verdictFor(109).verdict, 'typical');
  assert.equal(verdictFor(110).verdict, 'slower', '10% over is the edge of slower');
  assert.equal(verdictFor(400).verdict, 'slower', 'one earlier task is not enough to call a slowest');

  const fast = verdictFor(80);
  assert.deepEqual([fast.n, fast.rank, fast.of], [1, 1, 2]);
  assert.equal(fast.medianMs, 100 * MIN);
  assert.equal(fast.fastestMs, 100 * MIN);
  assert.equal(fast.slowestMs, 100 * MIN);
  assert.equal(fast.deltaMs, -20 * MIN, 'negative means faster than usual');
  assert.equal(fast.ratio, 0.8);
  assert.equal(fast.previous.task, prior);
  assert.equal(fast.previous.deltaMs, -20 * MIN);

  const slow = verdictFor(130);
  assert.deepEqual([slow.rank, slow.of], [2, 2]);
  assert.equal(slow.deltaMs, 30 * MIN);
});

test('compareTask with two earlier tasks: fastest and slowest need a strict record', () => {
  const a = task('a', 100 * MIN, NOW - 14 * 24 * HOUR);
  const b = task('b', 200 * MIN, NOW - 7 * 24 * HOUR);
  const cmp = (minutes) => compareTask(task('t', minutes * MIN, NOW), sim(a, b));
  assert.equal(cmp(120).medianMs, 150 * MIN);
  assert.deepEqual([cmp(99).verdict, cmp(99).rank, cmp(99).of], ['fastest', 1, 3]);
  assert.deepEqual([cmp(100).verdict, cmp(100).rank], ['faster', 1], 'a tie with the fastest is not a new record');
  assert.deepEqual([cmp(150).verdict, cmp(150).rank], ['typical', 2]);
  assert.deepEqual([cmp(200).verdict, cmp(200).rank], ['slower', 2], 'a tie with the slowest is not the slowest');
  assert.deepEqual([cmp(201).verdict, cmp(201).rank], ['slowest', 3]);
});

test('compareTask: a tie takes the better place, and rank never passes `of`', () => {
  const priors = [60, 60, 60].map((m, i) => task(`p${i}`, m * MIN, NOW - (i + 1) * 24 * HOUR));
  const c = compareTask(task('t', 60 * MIN, NOW), sim(...priors));
  assert.deepEqual([c.rank, c.of, c.verdict], [1, 4, 'typical']);

  const rand = rng(11);
  for (let trial = 0; trial < 200; trial++) {
    const n = Math.floor(rand() * 9);
    const list = Array.from({ length: n }, (_, i) => task(`p${i}`, (1 + Math.floor(rand() * 5)) * 10 * MIN, NOW - (i + 1) * HOUR));
    const t = task('t', (1 + Math.floor(rand() * 5)) * 10 * MIN, NOW);
    const r = compareTask(t, sim(...list));
    assert.equal(r.n, n);
    assert.equal(r.of, n + 1);
    assert.ok(r.rank >= 1 && r.rank <= r.of);
    assert.equal(r.rank, 1 + list.filter((p) => p.ms < t.ms).length);
    assert.equal(r.points.length, n + 1);
    assert.equal(r.points[n].isThis, true);
    if (n) {
      assert.ok(r.fastestMs <= r.medianMs && r.medianMs <= r.slowestMs);
      assert.equal(r.deltaMs, t.ms - r.medianMs);
    }
  }
});

test('compareTask: tasks that took no time at all do not produce NaN or Infinity', () => {
  const zeros = [0, 0, 0].map((ms, i) => task(`z${i}`, ms, NOW - (i + 1) * HOUR));
  const c = compareTask(task('t', 45 * MIN, NOW), sim(...zeros));
  assert.equal(c.medianMs, 0);
  assert.ok(Number.isFinite(c.ratio));
  assert.deepEqual([c.rank, c.of, c.deltaMs], [4, 4, 45 * MIN]);
  const z = compareTask(task('t', 0, NOW), sim(...zeros));
  assert.ok(Number.isFinite(z.ratio));
  assert.deepEqual([z.rank, z.of, z.deltaMs], [1, 4, 0]);
});

test('compareTask uses only tasks that finished earlier, so an old result never changes', () => {
  const old1 = task('o1', 40 * MIN, at(2026, 11, 2, 10));
  const old2 = task('o2', 50 * MIN, at(2026, 11, 9, 10));
  const t = task('t', 45 * MIN, at(2026, 11, 16, 10));
  const later1 = task('l1', 5 * MIN, at(2026, 11, 17, 10));
  const later2 = task('l2', 500 * MIN, at(2026, 11, 18, 10));

  const before = compareTask(t, sim(old1, old2));
  const after = compareTask(t, sim(later2, old2, later1, old1));
  assert.deepEqual(after, before);
  assert.equal(after.n, 2);
  assert.deepEqual(after.points.map((p) => p.id), ['o1', 'o2', 't']);
});

test('compareTask ignores the task itself if it is in the list, and does not reorder the list', () => {
  const old1 = task('o1', 40 * MIN, at(2026, 11, 2, 10));
  const old2 = task('o2', 50 * MIN, at(2026, 11, 9, 10));
  const t = task('t', 45 * MIN, at(2026, 11, 16, 10));
  const list = sim(old2, t, old1);
  const c = compareTask(t, list);
  assert.equal(c.n, 2);
  assert.deepEqual(list.map((x) => x.task.id), ['o2', 't', 'o1']);
});

test('compareTask: previous is the most recent earlier task whatever the list order; points run oldest first', () => {
  const a = task('a', 30 * MIN, at(2026, 10, 1, 10), 'report A');
  const b = task('b', 60 * MIN, at(2026, 11, 10, 10), 'report B');
  const c = task('c', 45 * MIN, at(2026, 10, 20, 10), 'report C');
  const t = task('t', 50 * MIN, at(2026, 11, 18, 10));
  const r = compareTask(t, sim(b, a, c));
  assert.equal(r.previous.task.id, 'b');
  assert.equal(r.previous.deltaMs, -10 * MIN);
  assert.deepEqual(r.points.map((p) => p.id), ['a', 'c', 'b', 't']);
  assert.deepEqual(r.points.map((p) => p.isThis), [false, false, false, true]);
  assert.deepEqual(r.points[0], { id: 'a', desc: 'report A', ms: 30 * MIN, end: a.end, isThis: false });
});

// ------------------------------------------------------------------ boards

/** Runs placed on purpose around the window edges, as seen from Wed 18 Nov 14:00. */
function edgeRuns() {
  return {
    sunLate: run(50, at(2026, 11, 16, 2, 0)), // Monday 02:00 is still Sunday 15: last week
    monFirst: run(20, at(2026, 11, 16, 4, 0)), // Monday 04:00 is the first minute of this week
    tue: run(30, at(2026, 11, 17, 10, 0)),
    wed: run(30, at(2026, 11, 18, 9, 0)), // same length as tue, later
    d29: run(90, at(2026, 10, 20, 9, 0)), // 29 days back: the oldest day of the 30
    d30: run(95, at(2026, 10, 19, 9, 0)), // 30 days back: outside
    d30Late: run(97, at(2026, 10, 20, 3, 59)), // 03:59 on the 20th still belongs to the 19th: outside
    lastYear: run(120, at(2025, 12, 31, 9, 0)),
  };
}

test('PERIODS lists the three standing windows, this week first', () => {
  assert.deepEqual(PERIODS, ['week', 'd30', 'all']);
});

test('boards: week, 30 days and all time, longest first, with the 04:00 day edge', () => {
  const r = edgeRuns();
  const b = boards(Object.values(r), NOW);
  assert.deepEqual(ids(b.week), [r.tue.id, r.wed.id, r.monFirst.id], 'equal lengths: the earlier run stays ahead');
  assert.deepEqual(ids(b.d30), [r.d29.id, r.sunLate.id, r.tue.id, r.wed.id, r.monFirst.id]);
  assert.deepEqual(ids(b.all), [r.lastYear.id, r.d30Late.id, r.d30.id, r.d29.id, r.sunLate.id, r.tue.id, r.wed.id, r.monFirst.id]);
  assert.deepEqual(b.since, [], 'since is empty unless a since day is given');
  for (const p of ['week', 'd30', 'all']) assert.deepEqual(b[p].map((x) => x.rank), b[p].map((_, i) => i + 1));
});

test('boards: the since window, and the limit', () => {
  const r = edgeRuns();
  const b = boards(Object.values(r), NOW, { sinceDay: '2026-11-17', limit: 2 });
  assert.deepEqual(ids(b.since), [r.tue.id, r.wed.id]);
  assert.deepEqual(ids(b.week), [r.tue.id, r.wed.id]);
  assert.deepEqual(ids(b.all), [r.lastYear.id, r.d30Late.id]);
  assert.equal(boards(Object.values(r), NOW).all.length, 8, 'the default limit of 10 keeps all 8');
  const many = Array.from({ length: 25 }, (_, i) => run(10 + i, at(2026, 11, 17, 8, i)));
  assert.equal(boards(many, NOW).week.length, 10);
  assert.equal(boards(many, NOW).week[0].run.ms, 34 * MIN);
  const sinceFromSunday = boards(Object.values(r), NOW, { sinceDay: '2026-11-15' });
  assert.deepEqual(ids(sinceFromSunday.since), [r.sunLate.id, r.tue.id, r.wed.id, r.monFirst.id], 'a run ending Monday 02:00 counts from Sunday');
});

test('boards: the top spot opens on Monday at 04:00, not at midnight', () => {
  const lastWeek = [run(60, at(2026, 11, 18, 10)), run(45, at(2026, 11, 22, 23, 30))];
  assert.equal(boards(lastWeek, at(2026, 11, 22, 23, 59)).week.length, 2);
  assert.equal(boards(lastWeek, at(2026, 11, 23, 3, 59)).week.length, 2, 'Monday 03:59 is still Sunday');
  assert.deepEqual(boards(lastWeek, at(2026, 11, 23, 4, 0)).week, [], 'Monday 04:00: this week is open');
  assert.equal(boards(lastWeek, at(2026, 11, 23, 4, 0)).d30.length, 2, 'nothing is lost: 30 days still has them');

  const lateSunday = run(30, at(2026, 11, 23, 2, 0)); // ends Monday 02:00
  const monday = run(5, at(2026, 11, 23, 9, 0));
  const b = boards([...lastWeek, lateSunday, monday], at(2026, 11, 23, 9, 30));
  assert.deepEqual(ids(b.week), [monday.id], 'a run that ended Monday 02:00 belongs to last week');
});

test('boards: a week that straddles New Year is one week', () => {
  // Mon 28 Dec 2026 to Sun 3 Jan 2027.
  const dec29 = run(10, at(2026, 12, 29, 10));
  const jan1 = run(20, at(2027, 1, 1, 10));
  const jan3Late = run(15, at(2027, 1, 4, 1, 0)); // Monday 01:00 is still Sunday 3 Jan
  const dec27 = run(40, at(2026, 12, 27, 10)); // the Sunday before
  const b = boards([dec29, jan1, jan3Late, dec27], at(2027, 1, 2, 12));
  assert.deepEqual(ids(b.week), [jan1.id, jan3Late.id, dec29.id]);
  assert.deepEqual(ids(boards([dec29, jan1, jan3Late, dec27], at(2027, 1, 4, 5)).week), [], 'Monday 4 Jan starts a new week');
});

test('boards: nothing logged, one run, and the list passed in is left alone', () => {
  assert.deepEqual(boards([], NOW), { week: [], d30: [], all: [], since: [] });
  assert.deepEqual(boards([], NOW, { sinceDay: TODAY }), { week: [], d30: [], all: [], since: [] });
  const only = run(12, at(2026, 11, 18, 10));
  const b = boards([only], NOW, { sinceDay: TODAY });
  for (const p of ['week', 'd30', 'all', 'since']) assert.deepEqual(b[p], [{ run: only, rank: 1 }]);
  const list = [run(5, at(2026, 11, 18, 10)), run(50, at(2026, 11, 18, 11)), run(20, at(2026, 11, 18, 12))];
  const order = list.map((x) => x.id);
  boards(list, NOW);
  dayBoards(list, NOW);
  assert.deepEqual(list.map((x) => x.id), order);
});

// ------------------------------------------------------------------ dayBoards

test('dayBoards: several short runs can beat one long run, and 02:00 belongs to the day before', () => {
  const runs = [
    run(40, at(2026, 11, 16, 10)), // Monday: one run of 40
    run(15, at(2026, 11, 17, 9)), // Tuesday: 15 + 15 + 20 = 50
    run(15, at(2026, 11, 17, 15)),
    run(20, at(2026, 11, 18, 2, 0)), // Wednesday 02:00 still counts for Tuesday
    run(10, at(2026, 11, 18, 4, 0)), // Wednesday proper
  ];
  const b = dayBoards(runs, NOW);
  assert.deepEqual(
    b.week.map((x) => [x.day, x.ms / MIN, x.runs, x.rank]),
    [['2026-11-17', 50, 3, 1], ['2026-11-16', 40, 1, 2], ['2026-11-18', 10, 1, 3]],
  );
  assert.equal(boards(runs, NOW).week[0].run.ms, 40 * MIN, 'the single-run board has Monday on top');
  assert.deepEqual(b.since, []);
});

test('dayBoards: windows, the since day, the limit and equal days', () => {
  const r = edgeRuns();
  const b = dayBoards(Object.values(r), NOW, { sinceDay: '2026-11-17' });
  assert.deepEqual(b.week.map((x) => x.day), ['2026-11-17', '2026-11-18', '2026-11-16'], 'equal totals: the earlier day stays ahead');
  assert.deepEqual(b.d30.map((x) => x.day), ['2026-10-20', '2026-11-15', '2026-11-17', '2026-11-18', '2026-11-16']);
  assert.deepEqual(b.all.map((x) => [x.day, x.ms / MIN, x.runs]), [
    ['2026-10-19', 192, 2],
    ['2025-12-31', 120, 1],
    ['2026-10-20', 90, 1],
    ['2026-11-15', 50, 1],
    ['2026-11-17', 30, 1],
    ['2026-11-18', 30, 1],
    ['2026-11-16', 20, 1],
  ]);
  assert.deepEqual(b.since.map((x) => x.day), ['2026-11-17', '2026-11-18']);
  assert.deepEqual(b.all.map((x) => x.rank), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(dayBoards(Object.values(r), NOW, { limit: 3 }).all.length, 3);
  assert.deepEqual(dayBoards([], NOW), { week: [], d30: [], all: [], since: [] });
});

test('dayBoards: the week resets on Monday at 04:00', () => {
  const runs = [run(60, at(2026, 11, 19, 10)), run(30, at(2026, 11, 23, 3, 0))];
  assert.deepEqual(dayBoards(runs, at(2026, 11, 23, 3, 30)).week.map((x) => x.day), ['2026-11-19', '2026-11-22']);
  assert.deepEqual(dayBoards(runs, at(2026, 11, 23, 4, 0)).week, []);
});

// ------------------------------------------------------------------ placement

test('placement: rank and size in each window, judged against earlier runs only', () => {
  const r = edgeRuns();
  const all = Object.values(r);
  assert.deepEqual(placement(r.wed, all), {
    week: { rank: 2, of: 3 }, // tue is the same length and came first
    d30: { rank: 4, of: 5 },
    all: { rank: 7, of: 8 },
    since: { rank: 1, of: 1 },
  });
  assert.deepEqual(placement(r.tue, all).week, { rank: 1, of: 2 }, 'wed came later and is not counted against tue');
  assert.deepEqual(placement(r.monFirst, all).week, { rank: 1, of: 1 }, 'first run of the week: nothing to place against');
  assert.deepEqual(placement(r.sunLate, all).week, { rank: 1, of: 1 }, 'Monday 02:00 competes in the week before');
  assert.deepEqual(placement(r.sunLate, all).d30, { rank: 4, of: 4 }, 'seen from Sunday 15, the three October runs are all inside 30 days, and all longer');
  assert.deepEqual(placement(r.d29, all).d30, { rank: 3, of: 3 }, 'last of three on its own day: d30 and d30Late were the day before');
  assert.deepEqual(placement(r.lastYear, all), { week: { rank: 1, of: 1 }, d30: { rank: 1, of: 1 }, all: { rank: 1, of: 1 }, since: { rank: 1, of: 1 } });
});

test('placement: the since window', () => {
  const r = edgeRuns();
  const all = Object.values(r);
  assert.deepEqual(placement(r.wed, all, '2026-11-17').since, { rank: 2, of: 2 });
  assert.deepEqual(placement(r.wed, all, '2026-11-18').since, { rank: 1, of: 1 });
  assert.deepEqual(placement(r.wed, all, '2026-11-15').since, { rank: 3, of: 4 });
  assert.deepEqual(placement(r.d29, all, '2026-11-17').since, { rank: 1, of: 1 }, 'a run from before the since day has no since placing');
});

test('placement: works for a run not yet in the list, an empty list and a list of one', () => {
  const fresh = run(25, NOW);
  assert.deepEqual(placement(fresh, []), { week: { rank: 1, of: 1 }, d30: { rank: 1, of: 1 }, all: { rank: 1, of: 1 }, since: { rank: 1, of: 1 } });
  assert.deepEqual(placement(fresh, [fresh]).all, { rank: 1, of: 1 });
  const shorter = run(10, NOW - HOUR);
  assert.deepEqual(placement(fresh, [shorter]).all, { rank: 1, of: 2 });
  assert.deepEqual(placement(fresh, [shorter, fresh]).all, { rank: 1, of: 2 });
});

test('placement agrees with the board as it stood when the run ended', () => {
  const rand = rng(12345);
  const base = at(2026, 10, 1, 0, 0);
  for (let trial = 0; trial < 150; trial++) {
    const n = 1 + Math.floor(rand() * 20);
    const used = new Set();
    const runs = [];
    for (let i = 0; i < n; i++) {
      let end;
      do end = base + Math.floor(rand() * 60 * 24 * 60) * MIN;
      while (used.has(end));
      used.add(end);
      runs.push({ id: `p${trial}-${i}`, ms: (2 + Math.floor(rand() * 6)) * 10 * MIN, end });
    }
    const sinceDay = rand() < 0.5 ? addDays('2026-10-01', Math.floor(rand() * 60)) : null;
    for (const r of runs) {
      const place = placement(r, runs, sinceDay);
      const upTo = runs.filter((x) => x.end <= r.end);
      const b = boards(upTo, r.end, { limit: Infinity, sinceDay });
      for (const p of ['week', 'd30', 'all']) {
        const row = b[p].find((x) => x.run.id === r.id);
        assert.ok(row, `${p}: the run is on its own board`);
        assert.deepEqual(place[p], { rank: row.rank, of: b[p].length }, p);
      }
      if (sinceDay && dayKey(r.end) >= sinceDay) {
        const row = b.since.find((x) => x.run.id === r.id);
        assert.deepEqual(place.since, { rank: row.rank, of: b.since.length });
      } else {
        assert.deepEqual(place.since, { rank: 1, of: 1 });
      }
      assert.ok(place.all.of >= place.d30.of && place.d30.of >= place.week.of, 'windows nest');
      assert.ok(place.all.rank >= place.d30.rank && place.d30.rank >= place.week.rank, 'a wider window never ranks higher');

      const best = bestPlacing(place, sinceDay);
      if (best) {
        assert.ok(best.rank <= 3, 'top three only');
        assert.ok(best.of >= 2, 'never "#1 of 1"');
        assert.ok(best.rank < best.of, 'never a last place');
        const pool = runs.filter((x) => x.id !== r.id && x.end <= r.end);
        assert.ok(pool.some((x) => x.ms < r.ms), 'a reported placing means a shorter earlier run really exists');
      }
    }
  }
});

// ------------------------------------------------------------------ bestPlacing

test('bestPlacing: the widest window that qualifies wins', () => {
  const place = { week: { rank: 1, of: 4 }, d30: { rank: 2, of: 9 }, all: { rank: 3, of: 40 }, since: { rank: 1, of: 5 } };
  assert.deepEqual(bestPlacing(place, '2026-11-10'), { period: 'all', rank: 3, of: 40 });
  assert.deepEqual(bestPlacing({ ...place, all: { rank: 4, of: 40 } }, '2026-11-10'), { period: 'd30', rank: 2, of: 9 });
  assert.deepEqual(bestPlacing({ ...place, all: { rank: 9, of: 40 }, d30: { rank: 5, of: 9 } }, '2026-11-10'), { period: 'since', rank: 1, of: 5 });
  assert.deepEqual(bestPlacing({ ...place, all: { rank: 9, of: 40 }, d30: { rank: 5, of: 9 } }), { period: 'week', rank: 1, of: 4 }, 'since is skipped without a since day');
  assert.deepEqual(bestPlacing({ ...place, all: { rank: 9, of: 40 }, d30: { rank: 5, of: 9 }, since: { rank: 4, of: 5 } }, '2026-11-10'), { period: 'week', rank: 1, of: 4 });
});

test('bestPlacing: a last place and "#1 of 1" are not placings', () => {
  const one = { rank: 1, of: 1 };
  assert.equal(bestPlacing({ week: one, d30: one, all: one, since: one }), null);
  assert.equal(bestPlacing({ week: one, d30: one, all: one, since: one }, TODAY), null);
  assert.equal(bestPlacing({ week: { rank: 2, of: 2 }, d30: { rank: 3, of: 3 }, all: { rank: 3, of: 3 }, since: one }), null, 'last in every window');
  assert.equal(bestPlacing({ week: { rank: 4, of: 9 }, d30: { rank: 5, of: 20 }, all: { rank: 6, of: 30 }, since: one }), null, 'outside the top three everywhere');
  assert.deepEqual(
    bestPlacing({ week: { rank: 1, of: 2 }, d30: { rank: 3, of: 3 }, all: { rank: 3, of: 3 }, since: one }),
    { period: 'week', rank: 1, of: 2 },
    'last on the wide boards, but first of two this week',
  );
  assert.equal(bestPlacing({}), null, 'missing windows are skipped');
  assert.equal(bestPlacing({ week: { rank: 1, of: 2 } }).period, 'week');
});

test('bestPlacing never reports a last place or a board of one, for any rank and size', () => {
  for (let of = 1; of <= 12; of++) {
    for (let rank = 1; rank <= of; rank++) {
      for (const p of ['week', 'd30', 'all', 'since']) {
        const one = { rank: 1, of: 1 };
        const place = { week: one, d30: one, all: one, since: one, [p]: { rank, of } };
        const best = bestPlacing(place, TODAY);
        if (rank <= 3 && rank < of) assert.deepEqual(best, { period: p, rank, of });
        else assert.equal(best, null, `${p} ${rank} of ${of}`);
      }
    }
  }
});

test('a week of focus runs: who gets a placing and who does not', () => {
  const mon = run(20, at(2026, 11, 16, 10));
  const tue = run(35, at(2026, 11, 17, 10));
  const wedShort = run(5, at(2026, 11, 18, 10));
  const wedTie = run(35, at(2026, 11, 18, 11));
  const all = [mon, tue, wedShort, wedTie];
  assert.equal(bestPlacing(placement(mon, all)), null, 'the first run of the week is "#1 of 1"');
  assert.deepEqual(bestPlacing(placement(tue, all)), { period: 'all', rank: 1, of: 2 });
  assert.equal(bestPlacing(placement(wedShort, all)), null, 'shortest so far: last place is never reported');
  assert.deepEqual(bestPlacing(placement(wedTie, all)), { period: 'all', rank: 2, of: 4 }, 'a tie goes to the run that got there first');
});

// ------------------------------------------------------------------ bestRun

test('bestRun: the longest run in a window, or null', () => {
  const r = edgeRuns();
  const all = Object.values(r);
  assert.equal(bestRun(all, 'week', NOW), r.tue, 'equal lengths: the first one found is kept');
  assert.equal(bestRun(all, 'd30', NOW), r.d29);
  assert.equal(bestRun(all, 'all', NOW), r.lastYear);
  assert.equal(bestRun(all, 'since', NOW), null);
  assert.equal(bestRun(all, 'since', NOW, '2026-11-18'), r.wed);
  assert.equal(bestRun([], 'all', NOW), null);
  assert.equal(bestRun(all, 'week', at(2026, 11, 23, 4, 0)), null, 'a new week has no best yet');
});

// ------------------------------------------------------------------ habits: isDue, cellState

const lecture = { id: 'lec', name: 'Stats lecture', days: MWF, created: at(2026, 10, 5, 9, 0), order: 0, archived: false };
const gym = { id: 'gym', name: 'Gym', days: EVERY, created: at(2026, 10, 1, 9, 0), order: 1, archived: false };

test('isDue follows the weekday flags, Sunday first', () => {
  assert.equal(isDue(lecture, '2026-11-16'), true); // Monday
  assert.equal(isDue(lecture, '2026-11-17'), false);
  assert.equal(isDue(lecture, '2026-11-18'), true);
  assert.equal(isDue(lecture, '2026-11-22'), false); // Sunday
  assert.equal(isDue({ id: 'x', days: [true, false, false, false, false, false, false] }, '2026-11-22'), true);
  assert.equal(isDue({ id: 'x' }, '2026-11-18'), false, 'a habit with no days is never due');
  assert.equal(isDue({ id: 'x', days: [] }, '2026-11-18'), false);
});

test('cellState: every state, and which one wins when two apply', () => {
  const inGap = (day) => day >= '2026-10-20' && day <= '2026-10-30';
  // Entered values win over everything else.
  assert.equal(cellState(lecture, '2026-11-16', 1, TODAY), 'done');
  assert.equal(cellState(lecture, '2026-11-17', 1, TODAY), 'done', 'ticked on a day off');
  assert.equal(cellState(lecture, '2026-09-28', 1, TODAY), 'done', 'ticked before the habit was set up');
  assert.equal(cellState(lecture, '2026-10-21', 1, TODAY, inGap), 'done');
  assert.equal(cellState(lecture, '2026-11-16', 2, TODAY), 'excused');
  assert.equal(cellState(lecture, TODAY, 2, TODAY), 'excused');
  assert.equal(cellState(lecture, '2026-11-20', 1, TODAY), 'done', 'a value on a day still to come is shown as entered');
  assert.equal(cellState(lecture, '2026-11-20', 2, TODAY), 'excused', 'a lecture known to be cancelled on Friday');
  const fromAheadClock = { ...lecture, created: at(2026, 11, 19, 9, 0) };
  assert.equal(cellState(fromAheadClock, TODAY, 0, TODAY), 'open', 'due today is open even if another device stamped the habit a day ahead');
  // Nothing entered.
  assert.equal(cellState(lecture, TODAY, 0, TODAY), 'open');
  assert.equal(cellState(lecture, '2026-11-20', 0, TODAY), 'future');
  assert.equal(cellState(lecture, '2026-11-19', 0, TODAY), 'future', 'a day that has not come is future even if it is a day off');
  assert.equal(cellState(lecture, '2026-11-17', 0, TODAY), 'off');
  assert.equal(cellState(lecture, '2026-11-16', 0, TODAY), 'none');
  assert.equal(cellState(lecture, '2026-10-02', 0, TODAY), 'before', 'a due weekday before the habit was set up');
  assert.equal(cellState(lecture, '2026-10-03', 0, TODAY), 'off', 'a day off before the habit was set up');
  assert.equal(cellState(lecture, '2026-10-21', 0, TODAY, inGap), 'gap');
  assert.equal(cellState(lecture, '2026-10-22', 0, TODAY, inGap), 'off', 'a day off inside a gap is still a day off');
  assert.equal(cellState(lecture, '2026-10-21', 0, TODAY), 'none', 'without the gap test it is a plain no-entry');
  assert.equal(cellState(lecture, TODAY, 0, TODAY, () => true), 'open', 'today is never a gap');
  assert.equal(cellState(lecture, '2026-11-16', undefined, TODAY), 'none', 'no value is the same as 0');
});

// ------------------------------------------------------------------ habitSummary

/**
 * The lecture habit, Mon/Wed/Fri, set up on Mon 5 Oct and ticked that day.
 * Walking back from Wed 18 Nov (open):
 *   Mon 16 done, Fri 13 nothing, Wed 11 excused, Mon 9 done, Fri 6 done,
 *   Wed 4 done, Mon 2 nothing, Fri 30 Oct to Fri 23 Oct done (4),
 *   Wed 21 Oct nothing, Mon 19 Oct back to Mon 5 Oct done (7).
 */
function lectureLog() {
  const map = {
    '2026-11-16': 1,
    '2026-11-11': 2,
    '2026-11-09': 1,
    '2026-11-06': 1,
    '2026-11-04': 1,
    '2026-10-30': 1,
    '2026-10-28': 1,
    '2026-10-26': 1,
    '2026-10-23': 1,
  };
  for (const d of ['2026-10-19', '2026-10-16', '2026-10-14', '2026-10-12', '2026-10-09', '2026-10-07', '2026-10-05']) map[d] = 1;
  return map;
}

test('habitSummary: the rolling count covers the last 8 occurrences that were done or left empty', () => {
  const sum = habitSummary(lecture, valueFrom(lectureLog()), TODAY);
  // Mon16 D, Fri13 -, Mon9 D, Fri6 D, Wed4 D, Mon2 -, Fri30 D, Wed28 D. Today (open) and Wed 11 (excused) are left out.
  assert.equal(sum.done, 6);
  assert.equal(sum.of, 8);
  assert.equal(sum.rate, 0.75);
  assert.equal(sum.run, 1, 'Mon 16 only: Fri 13 was left empty');
  assert.equal(sum.bestRun, 7, 'Mon 5 Oct to Mon 19 Oct');
  assert.equal(sum.openToday, true);
  assert.equal(sum.weekDone, 1);
  assert.equal(sum.weekDue, 3);
});

test('habitSummary: ticking today counts it, excusing today leaves it out', () => {
  const log = lectureLog();
  const ticked = habitSummary(lecture, valueFrom({ ...log, [TODAY]: 1 }), TODAY);
  // Wed18 D, Mon16 D, Fri13 -, Mon9 D, Fri6 D, Wed4 D, Mon2 -, Fri30 D.
  assert.deepEqual([ticked.done, ticked.of, ticked.run, ticked.openToday, ticked.weekDone, ticked.weekDue], [6, 8, 2, false, 2, 3]);
  const excused = habitSummary(lecture, valueFrom({ ...log, [TODAY]: 2 }), TODAY);
  assert.deepEqual([excused.done, excused.of, excused.run, excused.openToday, excused.weekDone, excused.weekDue], [6, 8, 1, false, 1, 2]);
});

test('habitSummary: a tick on a day off is one more box', () => {
  const sum = habitSummary(lecture, valueFrom({ ...lectureLog(), '2026-11-17': 1 }), TODAY);
  // Tue17 D, Mon16 D, Fri13 -, Mon9 D, Fri6 D, Wed4 D, Mon2 -, Fri30 D.
  assert.deepEqual([sum.done, sum.of, sum.run], [6, 8, 2]);
  assert.deepEqual([sum.weekDone, sum.weekDue], [2, 4]);
});

test('habitSummary: excused days are skipped by the count and do not break a run', () => {
  const log = {};
  for (let i = 1; i <= 12; i++) log[addDays(TODAY, -i)] = 1;
  log[addDays(TODAY, -2)] = 2;
  log[addDays(TODAY, -5)] = 2;
  const sum = habitSummary(gym, valueFrom(log), TODAY);
  assert.deepEqual([sum.done, sum.of, sum.run, sum.bestRun], [8, 8, 10, 10]);
});

test('habitSummary: an open box today does not break the run, and the best run on record is kept', () => {
  const log = {};
  for (let i = 1; i <= 6; i++) log[addDays(TODAY, -i)] = 1;
  const open = habitSummary(gym, valueFrom(log), TODAY);
  assert.deepEqual([open.run, open.bestRun, open.openToday], [6, 6, true]);
  const done = habitSummary(gym, valueFrom({ ...log, [TODAY]: 1 }), TODAY);
  assert.deepEqual([done.run, done.bestRun, done.openToday], [7, 7, false]);
  // Seen a day later, with today's box left empty. (What `run` does here is the todo test further down.)
  const nextDay = habitSummary(gym, valueFrom(log), addDays(TODAY, 1));
  assert.equal(nextDay.bestRun, 6);
  assert.deepEqual([nextDay.done, nextDay.of], [6, 8]);
});

test('habitSummary: gap days are left out; without the gap test they count as empty', () => {
  // Done 20-27 Oct, nothing at all 28 Oct-10 Nov, then 11-17 Nov done except Fri 13.
  const log = {};
  for (let d = '2026-10-20'; d <= '2026-10-27'; d = addDays(d, 1)) log[d] = 1;
  for (let d = '2026-11-11'; d <= '2026-11-17'; d = addDays(d, 1)) log[d] = 1;
  delete log['2026-11-13'];
  const inGap = (day) => day >= '2026-10-28' && day <= '2026-11-10';
  const withGap = habitSummary(gym, valueFrom(log), TODAY, { inGap });
  // 17 D, 16 D, 15 D, 14 D, 13 -, 12 D, 11 D, then straight to 27 Oct D.
  assert.deepEqual([withGap.done, withGap.of, withGap.run], [7, 8, 4]);
  assert.equal(withGap.bestRun, 10, '11 and 12 Nov join the eight days before the gap');
  const without = habitSummary(gym, valueFrom(log), TODAY);
  // 17 D, 16 D, 15 D, 14 D, 13 -, 12 D, 11 D, 10 -.
  assert.deepEqual([without.done, without.of, without.run, without.bestRun], [6, 8, 4, 8]);
});

test('habitSummary: days before the habit was set up are left out', () => {
  const fresh = { id: 'new', name: 'Reading', days: EVERY, created: at(2026, 11, 14, 10, 0) };
  // Set up and ticked on Sat 14; nothing on 15, 16, 17; today open.
  const sum = habitSummary(fresh, valueFrom({ '2026-11-14': 1 }), TODAY);
  assert.deepEqual([sum.done, sum.of, sum.rate, sum.run, sum.bestRun], [1, 4, 0.25, 0, 1]);
  // A tick filled in for a day before it was set up is a real box and counts.
  const backfilled = habitSummary(fresh, valueFrom({ '2026-11-14': 1, '2026-11-12': 1 }), TODAY);
  assert.deepEqual([backfilled.done, backfilled.of], [2, 5]);
});

test('habitSummary: nothing to count gives a null rate, never 0 of 0 as a number', () => {
  const fresh = { id: 'new', name: 'Reading', days: EVERY, created: at(2026, 11, 18, 10, 0) };
  const empty = habitSummary(fresh, valueFrom({}), TODAY);
  assert.deepEqual([empty.done, empty.of, empty.rate, empty.run, empty.bestRun, empty.openToday], [0, 0, null, 0, 0, true]);
  const allExcused = {};
  for (let i = 0; i <= 80; i++) allExcused[addDays(TODAY, -i)] = 2;
  const ex = habitSummary(gym, valueFrom(allExcused), TODAY);
  assert.deepEqual([ex.done, ex.of, ex.rate, ex.run, ex.openToday, ex.weekDone, ex.weekDue], [0, 0, null, 0, false, 0, 4]);
  const neverDue = { id: 'nd', name: 'Never', days: [false, false, false, false, false, false, false], created: at(2026, 10, 1) };
  const nd = habitSummary(neverDue, valueFrom({}), TODAY);
  assert.deepEqual([nd.done, nd.of, nd.rate, nd.openToday, nd.weekDue], [0, 0, null, false, 0]);
});

test('habitSummary: the window option', () => {
  const log = lectureLog();
  const one = habitSummary(lecture, valueFrom(log), TODAY, { window: 1 });
  assert.deepEqual([one.done, one.of], [1, 1]);
  const three = habitSummary(lecture, valueFrom(log), TODAY, { window: 3 });
  assert.deepEqual([three.done, three.of], [2, 3]);
  const whole = habitSummary(lecture, valueFrom(log), TODAY, { window: 1000 });
  // 19 occurrences from Mon 5 Oct to Mon 16 Nov, less the excused Wed 11: 15 done, 3 left empty.
  assert.deepEqual([whole.done, whole.of], [15, 18]);
  assert.equal(whole.bestRun, one.bestRun, 'the window does not change the runs');
  const none = habitSummary(lecture, valueFrom(log), TODAY, { window: 0 });
  assert.deepEqual([none.done, none.of, none.rate], [0, 0, null]);
});

test('habitSummary: this week counts Monday to Sunday, future due days included', () => {
  // Sunday 22 Nov: the whole week is behind us.
  const log = { '2026-11-16': 1, '2026-11-18': 2, '2026-11-21': 1 };
  const sum = habitSummary(lecture, valueFrom(log), '2026-11-22');
  assert.deepEqual([sum.weekDone, sum.weekDue, sum.openToday], [2, 3, false], 'Mon done, Wed excused, Fri empty, Sat an extra');
  // Monday 16 Nov: nothing yet, three ahead.
  const monday = habitSummary(lecture, valueFrom({}), '2026-11-16');
  assert.deepEqual([monday.weekDone, monday.weekDue, monday.openToday], [0, 3, true]);
});

test('habitSummary: ticking a box never lowers the count, and one empty box costs at most one', () => {
  const rand = rng(99);
  for (let trial = 0; trial < 200; trial++) {
    const days = Array.from({ length: 7 }, () => rand() < 0.6);
    const habit = { id: 'h', name: 'h', days, created: at(2026, 9, 1 + Math.floor(rand() * 20), 10) };
    const log = {};
    for (let i = 0; i <= 70; i++) {
      const x = rand();
      if (x < 0.5) log[addDays(TODAY, -i)] = 1;
      else if (x < 0.6) log[addDays(TODAY, -i)] = 2;
    }
    const gapFrom = addDays(TODAY, -(20 + Math.floor(rand() * 20)));
    const inGap = rand() < 0.5 ? (d) => d >= gapFrom && d <= addDays(gapFrom, 8) && !log[d] : null;
    const before = habitSummary(habit, valueFrom(log), TODAY, { inGap });
    assert.ok(before.done <= before.of && before.of <= 8);
    assert.ok(before.run <= before.bestRun);
    assert.ok(before.weekDone <= before.weekDue);

    const day = addDays(TODAY, -Math.floor(rand() * 40));
    if (log[day] === 1) continue;
    const after = habitSummary(habit, valueFrom({ ...log, [day]: 1 }), TODAY, { inGap });
    assert.ok(after.done >= before.done, `ticking ${day} lowered done from ${before.done} to ${after.done}`);
    assert.ok(after.of >= before.of);
    assert.ok(after.bestRun >= before.bestRun);
    if (before.of) assert.ok(after.done / after.of >= before.done / before.of);

    // Clearing one ticked box takes at most one box off the rolling count.
    const ticked = Object.keys(log).filter((d) => log[d] === 1);
    if (!ticked.length) continue;
    const gone = ticked[Math.floor(rand() * ticked.length)];
    const cleared = { ...log };
    delete cleared[gone];
    const less = habitSummary(habit, valueFrom(cleared), TODAY, { inGap });
    assert.ok(less.done >= before.done - 1, `clearing ${gone} took ${before.done - less.done} boxes off the count`);
  }
});

test(
  'README "no streaks that reset": one empty box costs one box, not the whole "in a row" number',
  { todo: 'BUG: habitSummary().run is a streak that resets to 0 on one empty due day; the Habits screen shows it as "N in a row" (README and the comment above isDue() say there is no such number)' },
  () => {
    // README, "Nothing is taken away": "There are no points, levels or streaks that reset."
    // ui/habits.jsx prints `run` beside the habit name as "N in a row" once it reaches 3.
    // If the fix is to stop showing or stop returning `run`, this test goes with it.
    const log = {};
    for (let i = 1; i <= 6; i++) log[addDays(TODAY, -i)] = 1;
    const before = habitSummary(gym, valueFrom(log), TODAY);
    assert.equal(before.run, 6);
    // The same six ticks, seen one day later with one box left empty.
    const later = habitSummary(gym, valueFrom(log), addDays(TODAY, 1));
    assert.ok(later.run >= before.run - 1, `"${before.run} in a row" became ${later.run} after one empty day`);
  },
);

test(
  'changing which days a habit is due leaves the boxes from before the change as they were',
  { todo: 'BUG: isDue() applies the current schedule to every past day, so saving new due days turns past days into "no entry", drops the rolling count and zeroes the runs' },
  () => {
    // Every Mon/Wed/Fri lecture attended from 5 Oct to Mon 16 Nov.
    const log = {};
    for (let d = '2026-10-05'; d <= '2026-11-16'; d = addDays(d, 1)) if (isDue(lecture, d)) log[d] = 1;
    const valueOf = valueFrom(log);
    const before = habitSummary(lecture, valueOf, TODAY);
    assert.deepEqual([before.done, before.of, before.run, before.bestRun], [8, 8, 19, 19]);

    // The timetable changes to Tue/Thu. actions.saveHabit() stores { ...existing, days } and nothing else,
    // so the record cannot say when the change was made. A fix has to store that; build `edited` the
    // way the app then does.
    const edited = { ...lecture, days: TTH };
    const after = habitSummary(edited, valueOf, TODAY);
    assert.equal(cellState(edited, '2026-11-12', 0, TODAY), 'off', 'Thu 12 Nov was not a due day when it happened');
    assert.deepEqual([after.done, after.of], [8, 8], 'nothing was left empty on a day it was due');
    assert.equal(after.bestRun, before.bestRun, 'the best run on record does not shrink');
    assert.equal(backAfterMiss(edited, valueOf, '2026-11-19', '2026-11-19'), false, 'the first Thursday is not a return after a miss');
  },
);

test(
  'resuming a paused habit does not count the paused weeks as empty boxes',
  { todo: 'BUG: nothing records when a habit was paused; "Resume this habit" only clears `archived`, so every due day of the pause is "no entry" and the count restarts at 0 of 8' },
  () => {
    // Gym every day, ticked 1-20 Oct, paused on 21 Oct, resumed today. Timers ran all through, so there is no gap.
    const log = {};
    for (let d = '2026-10-01'; d <= '2026-10-20'; d = addDays(d, 1)) log[d] = 1;
    // sheets.jsx saves { id, archived: true } to pause and { id, archived: false } to resume, so the
    // resumed record is the same as one that was never paused. A fix has to store the paused stretch;
    // build `resumed` the way the app then does.
    const paused = { ...gym, archived: true };
    const resumed = { ...paused, archived: false };
    const sum = habitSummary(resumed, valueFrom(log), TODAY);
    assert.notEqual(cellState(resumed, '2026-11-10', 0, TODAY), 'none', 'a day the habit was paused is not an empty box');
    assert.deepEqual([sum.done, sum.of], [8, 8], `after resuming it reads ${sum.done} of last ${sum.of}`);
  },
);

test(
  'a habit set up after its day was over does not start with an empty box',
  { todo: 'BUG: the day a habit is created counts as "no entry" if it is not ticked, even when it was created at 01:00 (still the day before), so the first ever tick reads "1 of last 2" and counts as back after a miss' },
  () => {
    // Set up at 01:00 on Tuesday 17 Nov, which is still Monday 16 in app days. Monday's lecture was 15 hours earlier.
    const habit = { id: 'new', name: 'Stats lecture', days: MWF, created: at(2026, 11, 17, 1, 0), order: 0, archived: false };
    const valueOf = valueFrom({ [TODAY]: 1 });
    const sum = habitSummary(habit, valueOf, TODAY);
    assert.deepEqual([sum.done, sum.of], [1, 1], `the first tick reads ${sum.done} of last ${sum.of}`);
    assert.equal(backAfterMiss(habit, valueOf, TODAY, TODAY), false);
  },
);

test(
  'game.js gapTest says "staying away never looks better than showing up": 6 days away must not read worse than 7',
  { todo: 'BUG: six days away turns six boxes into "no entry" (2 of last 8, run 1); a seventh day away makes it a gap that is left out (8 of last 8, run kept)' },
  async () => {
    const M = await import('../src/core/model.js');
    const G = await import('../src/core/game.js');
    const comeBackAfter = (away) => {
      const state = M.emptyState();
      const habit = { id: 'gym', name: 'Gym', days: EVERY, created: at(2026, 9, 1, 9), order: 0, archived: false };
      M.putHabit(state, habit, habit.created);
      for (let i = 0; i < 20; i++) {
        const day = addDays('2026-11-01', -i);
        const ts = at(2026, 11, 1, 18) - i * 24 * HOUR;
        M.setCheck(state, habit.id, day, 1, ts, ts);
      }
      const today = addDays('2026-11-01', away + 1);
      const now = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)), 18, 0).getTime();
      M.setCheck(state, habit.id, today, 1, now, now);
      return habitSummary(habit, (id, d) => M.checkValue(state, id, d), today, { inGap: G.gapTest(state, now) });
    };
    const six = comeBackAfter(6);
    const seven = comeBackAfter(7);
    assert.ok(
      six.done / six.of >= seven.done / seven.of && six.run >= seven.run,
      `back after 6 days: ${six.done} of ${six.of}, run ${six.run}; back after 7 days: ${seven.done} of ${seven.of}, run ${seven.run}`,
    );
  },
);

// ------------------------------------------------------------------ backAfterMiss

test('backAfterMiss: true only when the last due day before it was left empty', () => {
  const v = (map) => valueFrom(map);
  assert.equal(backAfterMiss(lecture, v({ '2026-11-11': 1 }), '2026-11-16', TODAY), true, 'Fri 13 was left empty');
  assert.equal(backAfterMiss(lecture, v({ '2026-11-13': 1 }), '2026-11-16', TODAY), false, 'Fri 13 was done');
  assert.equal(backAfterMiss(lecture, v({ '2026-11-13': 2 }), '2026-11-16', TODAY), true, 'excused Fri is skipped, Wed 11 was empty');
  assert.equal(backAfterMiss(lecture, v({ '2026-11-13': 2, '2026-11-11': 1 }), '2026-11-16', TODAY), false, 'excused Fri is skipped, Wed 11 was done');
  assert.equal(backAfterMiss(lecture, v({ '2026-11-15': 1 }), '2026-11-16', TODAY), false, 'an extra tick on Sunday is the last thing before it');
  assert.equal(backAfterMiss(lecture, v({ '2026-11-16': 1 }), TODAY, TODAY), false, 'ordinary check, Monday was done');
  assert.equal(backAfterMiss(lecture, v({}), TODAY, TODAY), true);
});

test('backAfterMiss: the first check of a new habit, a backfilled day, and nothing but excused days', () => {
  const fresh = { id: 'new', name: 'Reading', days: EVERY, created: at(2026, 11, 18, 10, 0) };
  assert.equal(backAfterMiss(fresh, valueFrom({}), TODAY, TODAY), false, 'nothing before it but days before the habit existed');
  // Filling in last Friday from the following Wednesday: judged by what came before that Friday.
  assert.equal(backAfterMiss(lecture, valueFrom({ '2026-11-11': 1 }), '2026-11-13', TODAY), false);
  assert.equal(backAfterMiss(lecture, valueFrom({ '2026-11-09': 1 }), '2026-11-13', TODAY), true);
  const excused = {};
  for (let i = 1; i <= 90; i++) excused[addDays(TODAY, -i)] = 2;
  assert.equal(backAfterMiss(gym, valueFrom(excused), TODAY, TODAY), false);
  const neverDue = { id: 'nd', name: 'Never', days: [false, false, false, false, false, false, false], created: at(2026, 10, 1) };
  assert.equal(backAfterMiss(neverDue, valueFrom({}), TODAY, TODAY), false);
});

test(
  'backAfterMiss: an empty due day followed by a gap is still "one or more due days with no entry"',
  { todo: 'BUG: backAfterMiss() returns false as soon as it meets a gap day, so the first check after a week or more away is never the "return after a miss" its doc comment describes' },
  () => {
    // Ticked to 3 Nov. On 4 Nov a timer ran but the box stayed empty. Then nothing at all for nine days.
    const log = {};
    for (let d = '2026-10-20'; d <= '2026-11-03'; d = addDays(d, 1)) log[d] = 1;
    const inGap = (d) => d >= '2026-11-05' && d <= '2026-11-13';
    const today = '2026-11-14';
    assert.equal(cellState(gym, '2026-11-04', 0, today, inGap), 'none');
    assert.equal(cellState(gym, '2026-11-05', 0, today, inGap), 'gap');
    assert.equal(backAfterMiss(gym, valueFrom(log), today, today, inGap), true);
  },
);

// ------------------------------------------------------------------ habitGrid

test('habitGrid: weeks oldest first, Monday to Sunday, one cell a day', () => {
  const habit = { id: 'lec2', name: 'Lecture', days: MWF, created: at(2026, 11, 4, 10, 0) };
  const log = { '2026-11-04': 1, '2026-11-06': 2, '2026-11-10': 1, '2026-11-11': 1, '2026-11-16': 1 };
  const grid = habitGrid(habit, valueFrom(log), TODAY, 3);
  assert.deepEqual(grid.map((w) => w.start), ['2026-11-02', '2026-11-09', '2026-11-16']);
  assert.deepEqual(grid.map((w) => w.cells.map((c) => c.state)), [
    ['before', 'off', 'done', 'off', 'excused', 'off', 'off'],
    ['none', 'done', 'done', 'off', 'none', 'off', 'off'],
    ['done', 'off', 'open', 'future', 'future', 'future', 'future'],
  ]);
  assert.deepEqual(grid[1].cells.map((c) => c.day), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']);
  assert.deepEqual(grid[0].cells.map((c) => c.value), [0, 0, 1, 0, 2, 0, 0]);
  for (const w of grid) {
    assert.equal(weekdayOf(w.start), 1);
    assert.equal(w.cells.length, 7);
    assert.equal(w.cells[0].day, w.start);
  }
});

test('habitGrid: the default is 12 weeks, the last one is this week, and gaps are marked', () => {
  const grid = habitGrid(gym, valueFrom({}), TODAY);
  assert.equal(grid.length, 12);
  assert.equal(grid[11].start, '2026-11-16');
  assert.equal(grid[0].start, '2026-08-31');
  for (let i = 1; i < grid.length; i++) assert.equal(daysBetween(grid[i - 1].start, grid[i].start), 7);
  assert.deepEqual(habitGrid(gym, valueFrom({}), TODAY, 0), []);
  const one = habitGrid(gym, valueFrom({}), '2026-11-22', 1);
  assert.deepEqual(one.map((w) => w.start), ['2026-11-16'], 'on a Sunday the week still started six days ago');
  assert.equal(one[0].cells[6].state, 'open');
  const inGap = (d) => d >= '2026-11-02' && d <= '2026-11-10';
  const gapped = habitGrid(gym, valueFrom({}), TODAY, 3, inGap);
  assert.deepEqual(gapped[0].cells.map((c) => c.state), ['gap', 'gap', 'gap', 'gap', 'gap', 'gap', 'gap']);
  assert.deepEqual(gapped[1].cells.map((c) => c.state), ['gap', 'gap', 'none', 'none', 'none', 'none', 'none']);
});

test('habitGrid: weeks across a month end, a year end and a leap day', () => {
  const newYear = habitGrid(gym, valueFrom({}), '2027-01-01', 2);
  assert.deepEqual(newYear.map((w) => w.start), ['2026-12-21', '2026-12-28']);
  assert.deepEqual(newYear[1].cells.map((c) => c.day), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(newYear[1].cells.map((c) => c.state), ['none', 'none', 'none', 'none', 'open', 'future', 'future']);
  const leap = habitGrid(gym, valueFrom({}), '2028-03-01', 1);
  assert.deepEqual(leap[0].cells.map((c) => c.day), ['2028-02-28', '2028-02-29', '2028-03-01', '2028-03-02', '2028-03-03', '2028-03-04', '2028-03-05']);
});

// ------------------------------------------------------------------ dailyTotals

test('dailyTotals: n days ending at the given day, oldest first, split at 04:00', () => {
  const runs = [
    run(30, at(2026, 11, 18, 2, 0)), // Wednesday 02:00 counts for Tuesday
    run(20, at(2026, 11, 18, 4, 0)), // the first minute of Wednesday
    run(45, at(2026, 11, 17, 23, 0)),
    run(10, at(2026, 11, 15, 12, 0)), // outside the three days
  ];
  const tasks = [
    task('a', 5 * MIN, at(2026, 11, 18, 3, 59)),
    task('b', 90 * MIN, at(2026, 11, 18, 5, 0)), // started 03:30, finished 05:00: it counts where it finished
    task('c', 9 * MIN, at(2026, 11, 19, 12, 0)), // tomorrow
  ];
  assert.deepEqual(dailyTotals(tasks, runs, TODAY, 3), [
    { day: '2026-11-16', focusMs: 0, runCount: 0, bestRunMs: 0, taskMs: 0, taskCount: 0 },
    { day: '2026-11-17', focusMs: 75 * MIN, runCount: 2, bestRunMs: 45 * MIN, taskMs: 5 * MIN, taskCount: 1 },
    { day: '2026-11-18', focusMs: 20 * MIN, runCount: 1, bestRunMs: 20 * MIN, taskMs: 90 * MIN, taskCount: 1 },
  ]);
});

test('dailyTotals: nothing logged, zero days, one day', () => {
  assert.deepEqual(dailyTotals([], [], TODAY, 0), []);
  assert.deepEqual(dailyTotals([], [], TODAY, 1), [{ day: TODAY, focusMs: 0, runCount: 0, bestRunMs: 0, taskMs: 0, taskCount: 0 }]);
  const days = dailyTotals([], [], TODAY, 14);
  assert.equal(days.length, 14);
  assert.equal(days[0].day, '2026-11-05');
  assert.equal(days[13].day, TODAY);
});

test('dailyTotals: across a month end and a year end', () => {
  const runs = [
    run(10, at(2026, 11, 1, 3, 59)), // 03:59 on 1 Nov belongs to 31 Oct
    run(25, at(2026, 11, 1, 4, 0)),
    run(15, at(2027, 1, 1, 1, 0)), // 01:00 on New Year's Day belongs to 31 Dec
    run(35, at(2027, 1, 1, 10, 0)),
  ];
  assert.deepEqual(dailyTotals([], runs, '2026-11-01', 2).map((d) => [d.day, d.focusMs / MIN]), [['2026-10-31', 10], ['2026-11-01', 25]]);
  assert.deepEqual(dailyTotals([], runs, '2027-01-01', 3).map((d) => [d.day, d.focusMs / MIN]), [['2026-12-30', 0], ['2026-12-31', 15], ['2027-01-01', 35]]);
  const leap = dailyTotals([], [run(5, at(2028, 2, 29, 12))], '2028-03-01', 3);
  assert.deepEqual(leap.map((d) => [d.day, d.runCount]), [['2028-02-28', 0], ['2028-02-29', 1], ['2028-03-01', 0]]);
});

test('dailyTotals: a long history adds up, and the days always sum to the runs inside them', () => {
  const rand = rng(5);
  const runs = [];
  for (let i = 0; i < 3000; i++) runs.push(run(2 + Math.floor(rand() * 120), at(2026, 1, 1, 0, 0) + Math.floor(rand() * 320 * 24 * 60) * MIN));
  const days = dailyTotals([], runs, TODAY, 400);
  assert.equal(days.length, 400);
  assert.equal(days.reduce((s, d) => s + d.runCount, 0), runs.filter((r) => dayKey(r.end) <= TODAY).length);
  assert.equal(days.reduce((s, d) => s + d.focusMs, 0), runs.filter((r) => dayKey(r.end) <= TODAY).reduce((s, r) => s + r.ms, 0));
  for (const d of days) assert.ok(d.bestRunMs <= d.focusMs);
});

// ------------------------------------------------------------------ weekSummary

function twoWeeks() {
  return [
    run(10, at(2026, 11, 9, 10)), // last Monday
    run(20, at(2026, 11, 11, 10)), // last Wednesday
    run(5, at(2026, 11, 12, 3, 0)), // last Thursday 03:00: still last Wednesday
    run(40, at(2026, 11, 12, 10)), // last Thursday
    run(80, at(2026, 11, 16, 3, 0)), // this Monday 03:00: still last Sunday
    run(15, at(2026, 11, 16, 10)), // this Monday
    run(25, at(2026, 11, 18, 10)), // this Wednesday
    run(3, at(2026, 11, 19, 3, 0)), // Thursday 03:00: still this Wednesday
    run(99, at(2026, 11, 19, 10)), // this Thursday
  ];
}
const brief = (x) => [x.focusMs / MIN, x.runCount, x.bestRunMs / MIN, x.activeDays];

test('weekSummary on a Wednesday: this week so far against Monday to Wednesday of last week', () => {
  const ws = weekSummary([], twoWeeks(), TODAY);
  assert.deepEqual(brief(ws.thisWeek), [43, 3, 25, 2]);
  assert.deepEqual(brief(ws.lastWeekSameDays), [35, 3, 20, 2]);
  assert.deepEqual(brief(ws.lastWeek), [155, 5, 80, 4]);
});

test('weekSummary on a Monday and on a Sunday', () => {
  const mon = weekSummary([], twoWeeks(), '2026-11-16');
  assert.deepEqual(brief(mon.thisWeek), [15, 1, 15, 1]);
  assert.deepEqual(brief(mon.lastWeekSameDays), [10, 1, 10, 1], 'Monday is compared with last Monday alone');
  assert.deepEqual(brief(mon.lastWeek), [155, 5, 80, 4]);
  const sun = weekSummary([], twoWeeks(), '2026-11-22');
  assert.deepEqual(brief(sun.thisWeek), [142, 4, 99, 3]);
  assert.deepEqual(sun.lastWeekSameDays, sun.lastWeek, 'on a Sunday the same days are the whole week');
});

test('weekSummary: tasks, active days, and an empty log', () => {
  const tasks = [
    task('a', 30 * MIN, at(2026, 11, 16, 11)), // Monday, same day as a run
    task('b', 50 * MIN, at(2026, 11, 17, 11)), // Tuesday, a day with no run
    task('c', 20 * MIN, at(2026, 11, 10, 11)), // last Tuesday
    task('d', 70 * MIN, at(2026, 11, 14, 11)), // last Saturday: not in the same days
  ];
  const ws = weekSummary(tasks, twoWeeks(), TODAY);
  assert.deepEqual([ws.thisWeek.taskMs / MIN, ws.thisWeek.taskCount, ws.thisWeek.activeDays], [80, 2, 3]);
  assert.deepEqual([ws.lastWeekSameDays.taskMs / MIN, ws.lastWeekSameDays.taskCount, ws.lastWeekSameDays.activeDays], [20, 1, 3]);
  assert.deepEqual([ws.lastWeek.taskMs / MIN, ws.lastWeek.taskCount, ws.lastWeek.activeDays], [90, 2, 6]);
  const zero = { focusMs: 0, runCount: 0, bestRunMs: 0, taskMs: 0, taskCount: 0, activeDays: 0 };
  assert.deepEqual(weekSummary([], [], TODAY), { thisWeek: zero, lastWeekSameDays: zero, lastWeek: zero });
});

test('weekSummary across New Year', () => {
  // This week: Mon 28 Dec 2026 to Sun 3 Jan 2027. Today is Friday 1 Jan.
  const runs = [
    run(30, at(2026, 12, 22, 10)), // last Tuesday
    run(50, at(2026, 12, 26, 10)), // last Saturday: after "the same days"
    run(10, at(2026, 12, 29, 10)),
    run(20, at(2027, 1, 1, 10)),
    run(60, at(2027, 1, 2, 10)), // tomorrow
  ];
  const ws = weekSummary([], runs, '2027-01-01');
  assert.deepEqual(brief(ws.thisWeek), [30, 2, 20, 2]);
  assert.deepEqual(brief(ws.lastWeekSameDays), [30, 1, 30, 1]);
  assert.deepEqual(brief(ws.lastWeek), [80, 2, 50, 2]);
});

test('weekSummary: this week plus the rest of last week is never more than the two weeks hold', () => {
  const rand = rng(21);
  for (let trial = 0; trial < 100; trial++) {
    const runs = Array.from({ length: Math.floor(rand() * 30) }, () => run(2 + Math.floor(rand() * 60), at(2026, 11, 2, 0, 0) + Math.floor(rand() * 21 * 24 * 60) * MIN));
    const today = addDays('2026-11-09', Math.floor(rand() * 14));
    const ws = weekSummary([], runs, today);
    const start = weekStart(today);
    const inRange = (a, b) => runs.filter((r) => dayKey(r.end) >= a && dayKey(r.end) <= b);
    assert.equal(ws.thisWeek.runCount, inRange(start, today).length);
    assert.equal(ws.lastWeek.runCount, inRange(addDays(start, -7), addDays(start, -1)).length);
    assert.equal(ws.lastWeekSameDays.runCount, inRange(addDays(start, -7), addDays(today, -7)).length);
    assert.ok(ws.lastWeekSameDays.focusMs <= ws.lastWeek.focusMs);
    assert.ok(ws.lastWeekSameDays.activeDays <= daysBetween(start, today) + 1);
  }
});

// ------------------------------------------------------------------ whyBreakdown

test('whyBreakdown: counts reasons since a day, most common first, and skips runs with no reason', () => {
  const runs = [
    run(10, at(2026, 11, 18, 10), { why: 'phone' }),
    run(10, at(2026, 11, 17, 10), { why: 'tired' }),
    run(10, at(2026, 11, 16, 10), { why: 'tired' }),
    run(10, at(2026, 11, 15, 10)),
    run(10, at(2026, 11, 1, 3, 0), { why: 'phone' }), // 03:00 on 1 Nov belongs to 31 Oct: before the day asked for
    run(10, at(2026, 11, 1, 4, 0), { why: 'done' }),
  ];
  assert.deepEqual(whyBreakdown(runs, '2026-11-01'), [{ why: 'tired', count: 2 }, { why: 'phone', count: 1 }, { why: 'done', count: 1 }]);
  assert.deepEqual(whyBreakdown([], '2026-11-01'), []);
  assert.deepEqual(whyBreakdown(runs, '2026-12-01'), []);
});

// ------------------------------------------------------------------ clock changes
//
// The suite runs in whatever timezone the machine has, which is often UTC
// and has no clock changes. These run the same functions in a child process
// with TZ set, on the days the clocks change.

const STATS_URL = new URL('../src/core/stats.js', import.meta.url).href;
const TIME_URL = new URL('../src/core/time.js', import.meta.url).href;

function inZone(tz, body) {
  const code = `
    import * as S from ${JSON.stringify(STATS_URL)};
    import * as T from ${JSON.stringify(TIME_URL)};
    const MIN = 60000;
    const at = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
    const out = {};
    out.zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    out.shifts = new Date(2026, 0, 15).getTimezoneOffset() !== new Date(2026, 6, 15).getTimezoneOffset();
    ${body}
    console.log(JSON.stringify(out));
  `;
  const text = execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
  return JSON.parse(text);
}

test('clock change days in New York: the day still turns at 04:00 and no day is lost or doubled', (t) => {
  const out = inZone(
    'America/New_York',
    `
    // Clocks go back on Sun 1 Nov 2026 and forward on Sun 8 Mar 2026.
    const runs = [
      { id: 'a', ms: 30 * MIN, end: at(2026, 11, 1, 3, 30) },  // 03:30 after the clocks went back: still Saturday
      { id: 'b', ms: 20 * MIN, end: at(2026, 11, 1, 4, 0) },   // Sunday proper
      { id: 'c', ms: 40 * MIN, end: at(2026, 3, 8, 3, 30) },   // 03:30 after the clocks went forward: still Saturday
      { id: 'd', ms: 10 * MIN, end: at(2026, 3, 8, 4, 30) },   // Sunday proper
    ];
    out.autumn = S.dailyTotals([], runs, '2026-11-01', 2).map((d) => [d.day, d.focusMs / MIN]);
    out.spring = S.dailyTotals([], runs, '2026-03-08', 2).map((d) => [d.day, d.focusMs / MIN]);
    out.dayBoard = S.dayBoards(runs, at(2026, 11, 1, 12)).week.map((d) => [d.day, d.ms / MIN]);
    out.grid = S.habitGrid({ id: 'h', days: [true, true, true, true, true, true, true], created: at(2026, 1, 1) }, () => 0, '2026-11-08', 3)
      .map((w) => w.cells.map((c) => c.day));
    out.springGrid = S.habitGrid({ id: 'h', days: [true, true, true, true, true, true, true], created: at(2026, 1, 1) }, () => 0, '2026-03-15', 2)
      .map((w) => w.cells.map((c) => c.day));
    const old = { id: 'e', ms: 50 * MIN, end: at(2026, 10, 10, 12) };
    out.d30In = S.boards([old], at(2026, 11, 8, 12)).d30.length;   // 29 days back, across the change
    out.d30Out = S.boards([old], at(2026, 11, 9, 12)).d30.length;  // 30 days back
    const log = {};
    for (let i = 1; i <= 40; i++) log[T.addDays('2026-11-18', -i)] = 1;
    const sum = S.habitSummary({ id: 'h', days: [true, true, true, true, true, true, true], created: at(2026, 9, 1) }, (id, d) => log[d] || 0, '2026-11-18');
    out.sum = [sum.done, sum.of, sum.run, sum.bestRun];
    const ws = S.weekSummary([], runs, '2026-11-01');
    out.week = [ws.thisWeek.runCount, ws.thisWeek.activeDays];
    `,
  );
  if (!out.shifts) return t.skip('this Node build has no timezone data for America/New_York');
  assert.deepEqual(out.autumn, [['2026-10-31', 30], ['2026-11-01', 20]]);
  assert.deepEqual(out.spring, [['2026-03-07', 40], ['2026-03-08', 10]]);
  assert.deepEqual(out.dayBoard, [['2026-10-31', 30], ['2026-11-01', 20]]);
  const days = out.grid.flat();
  assert.equal(days.length, 21);
  assert.equal(new Set(days).size, 21, 'no day appears twice in the week the clocks go back');
  assert.deepEqual(out.grid[1], ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']);
  assert.deepEqual(out.springGrid[0], ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08']);
  assert.deepEqual(out.springGrid[1], ['2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14', '2026-03-15']);
  assert.equal(out.d30In, 1);
  assert.equal(out.d30Out, 0);
  assert.deepEqual(out.sum, [8, 8, 40, 40]);
  assert.deepEqual(out.week, [2, 2]);
});

test('clock change days in London and on Lord Howe Island (a half-hour change)', (t) => {
  const london = inZone(
    'Europe/London',
    `
    // Clocks go back on Sun 25 Oct 2026 and forward on Sun 29 Mar 2026.
    const runs = [
      { id: 'a', ms: 30 * MIN, end: at(2026, 10, 25, 3, 30) },
      { id: 'b', ms: 20 * MIN, end: at(2026, 10, 25, 4, 0) },
      { id: 'c', ms: 40 * MIN, end: at(2026, 3, 29, 3, 30) },
      { id: 'd', ms: 10 * MIN, end: at(2026, 3, 29, 4, 30) },
    ];
    out.autumn = S.dailyTotals([], runs, '2026-10-25', 2).map((d) => [d.day, d.focusMs / MIN]);
    out.spring = S.dailyTotals([], runs, '2026-03-29', 2).map((d) => [d.day, d.focusMs / MIN]);
    out.place = S.placement(runs[1], runs).week;
    `,
  );
  if (!london.shifts) return t.skip('this Node build has no timezone data for Europe/London');
  assert.deepEqual(london.autumn, [['2026-10-24', 30], ['2026-10-25', 20]]);
  assert.deepEqual(london.spring, [['2026-03-28', 40], ['2026-03-29', 10]]);
  assert.deepEqual(london.place, { rank: 2, of: 2 });

  const howe = inZone(
    'Australia/Lord_Howe',
    `
    // Clocks go back half an hour on Sun 5 Apr 2026 and forward on Sun 4 Oct 2026.
    const runs = [
      { id: 'a', ms: 30 * MIN, end: at(2026, 4, 5, 3, 45) },
      { id: 'b', ms: 20 * MIN, end: at(2026, 4, 5, 4, 0) },
      { id: 'c', ms: 40 * MIN, end: at(2026, 10, 4, 3, 45) },
      { id: 'd', ms: 10 * MIN, end: at(2026, 10, 4, 4, 15) },
    ];
    out.autumn = S.dailyTotals([], runs, '2026-04-05', 2).map((d) => [d.day, d.focusMs / MIN]);
    out.spring = S.dailyTotals([], runs, '2026-10-04', 2).map((d) => [d.day, d.focusMs / MIN]);
    `,
  );
  if (!howe.shifts) return t.skip('this Node build has no timezone data for Australia/Lord_Howe');
  assert.deepEqual(howe.autumn, [['2026-04-04', 30], ['2026-04-05', 20]]);
  assert.deepEqual(howe.spring, [['2026-10-03', 40], ['2026-10-04', 10]]);
});
