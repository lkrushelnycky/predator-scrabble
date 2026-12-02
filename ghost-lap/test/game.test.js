// Game rules (src/core/game.js), patterns (src/core/insights.js) and the
// words on a result card (src/core/result.js).
//
// Part A checks each rule on small hand-built logs. Part B is the bad-week
// copy test: it builds several bad histories, collects every string the home
// screen and a result card would show, and checks them against the design
// rules in the README.
//
// Every timestamp is built in local time from fixed dates, so nothing here
// reads the real clock. Wednesday 18 November 2026, 14:00 is "now" in most
// tests: its week runs Mon 16 to Sun 22.
//
// Tests marked `todo` fail on purpose. Each one states a rule from the
// README or from a doc comment in src/core that the code does not keep.
// They are findings, not broken tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MIN_SAVED_MS, WEEK_TARGET, activeDays, daysAway, activeToday, comeback, gapTest, sinceDay, signals, inDip, dipChange, eased,
  totals, nextHourMark, nextCountMark, milestonesCrossed, totalLine, bestSince, findFor, veryShort, checkFeedback, openBoxes,
  week, weekLine, lastWeekRecap, longStretch, withinReach, todayLine, statusLine, queued,
} from '../src/core/game.js';
import { patterns, patternReady, shownPatterns } from '../src/core/insights.js';
import { taskResult, focusResult, nextTargetLine, unlikeSet } from '../src/core/result.js';
import { emptyState, putRec, removeRec, putHabit, setCheck, stampFlag, setPlan, tasks, focusRuns, activeHabits } from '../src/core/model.js';
import { taskTarget, focusTarget, difficulty, recentRecord, slide, targetSource } from '../src/core/targets.js';
import { similarTo, unlikeKey } from '../src/core/similarity.js';
import { addDemo } from '../src/core/demo.js';
import { habitSummary } from '../src/core/stats.js';
import { checkValue } from '../src/core/model.js';
import { dayKey, addDays, daysBetween, weekdayOf, weekStart, words } from '../src/core/time.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (y, mo, d, h = 12, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const nov = (d, h = 12, mi = 0) => at(2026, 11, d, h, mi);
const key = (d) => `2026-11-${String(d).padStart(2, '0')}`;
const dayAt = (day, h = 12, mi = 0) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, h, mi).getTime();
};
const TODAY = '2026-11-18';
const NOW = nov(18, 14);

// Index 0 = Sunday.
const EVERY = [true, true, true, true, true, true, true];
const MWF = [false, true, false, true, false, true, false];
const TTS = [false, false, true, false, true, false, true];

let seq = 0;
/** Put a finished focus run in the log. Returns the stored record. */
function addFocus(st, end, minutes, extra = {}) {
  const ms = Math.round(minutes * MIN);
  const rec = { id: `f${++seq}`, kind: 'focus', start: end - ms, end, ms, note: '', why: '', target: null, ...extra };
  putRec(st, rec, end);
  return st.log.get(rec.id);
}
/** Put a finished task in the log. Returns the stored record. */
function addTask(st, end, minutes, desc = 'Stats problem set', extra = {}) {
  const ms = Math.round(minutes * MIN);
  const rec = { id: `t${++seq}`, kind: 'task', desc, start: end - ms, end, ms, pausedMs: 0, target: null, ...extra };
  putRec(st, rec, end);
  return st.log.get(rec.id);
}
function addHabit(st, id, name, days, created, extra = {}) {
  putHabit(st, { id, name, days, created, order: st.habits.size, archived: false, ...extra }, created);
  return st.habits.get(id);
}
/** Tick (v = 1), excuse (v = 2) or clear (v = 0) a habit box; `when` is the time of the tap. */
const tick = (st, id, day, when, v = 1) => setCheck(st, id, day, v, when);
const timers = (st) => [...tasks(st), ...focusRuns(st)];

// The next four helpers repeat, step for step, what src/ui/actions.js does
// when the person asks for a target or stops a timer (offerFocus, offerTask,
// saveFinished and the dip check). The UI module cannot be loaded here, and
// the rules only mean something when they are called the way the app calls
// them.
function offerFocus(st, now) {
  const runs = focusRuns(st);
  const last = runs[runs.length - 1];
  return focusTarget(runs, now, {
    p: difficulty(runs),
    eased: eased(st, now),
    missRun: recentRecord(runs).missRun,
    back: comeback(st, now),
    hover: false,
    lastGhostId: last && last.target ? last.target.ghostId : null,
  });
}
function offerTask(st, desc, now) {
  const list = tasks(st);
  const last = list[list.length - 1];
  return taskTarget(desc, list, now, {
    p: difficulty(list),
    eased: eased(st, now),
    slide: slide(list),
    unlike: unlikeSet(st),
    lastGhostId: last && last.target ? last.target.ghostId : null,
  });
}
function checkDip(st, now) {
  const change = dipChange(st, now);
  if (change) stampFlag(st, change === 'on' ? 'dip:on' : 'dip:off', now);
  return change;
}
function saveFinished(st, given, now) {
  let rec = given;
  const today = dayKey(now);
  const before = totals(st);
  const away = daysAway(st, now);
  const isEased = eased(st, now);
  const firstToday = !timers(st).some((r) => dayKey(r.end) === today && r.ms >= MIN_SAVED_MS);
  const ready = rec.ms >= MIN_SAVED_MS ? patternReady(st, now, { eased: isEased }) : null;
  const similar = rec.kind === 'task' ? similarTo(rec.desc, tasks(st), { excludeId: rec.id, unlike: unlikeSet(st), limit: Infinity }) : [];
  if (rec.kind === 'task' && !rec.steps && !rec.why && !rec.edited && veryShort(rec, similar)) rec = { ...rec, ask: 'short' };
  putRec(st, rec, now);
  const find = findFor(st, rec, { before, away, firstToday, similar, eased: isEased });
  if (find || ready) {
    const saved = { ...rec };
    if (find) saved.find = find;
    if (ready) saved.pattern = { id: ready.id, kind: ready.kind, text: ready.text, basis: ready.basis };
    putRec(st, saved, now);
  }
  if (ready) stampFlag(st, `pat:${ready.id}`, now);
  checkDip(st, now);
  return { rec: st.log.get(rec.id), find, pattern: ready, wasEased: isEased };
}
/** Open the app, take the offered target, run a focus timer for `minutes`, stop it at `end`. */
function doFocus(st, end, minutes, extra = {}) {
  const ms = Math.round(minutes * MIN);
  const start = end - ms;
  checkDip(st, start);
  const target = offerFocus(st, start).target;
  return saveFinished(st, { id: `f${++seq}`, kind: 'focus', start, end, ms, note: '', why: '', target, ...extra }, end);
}
/** Open the app, type a task, take the offered target, finish it at `end`. */
function doTask(st, end, minutes, desc, extra = {}) {
  const ms = Math.round(minutes * MIN);
  const start = end - ms;
  checkDip(st, start);
  const target = offerTask(st, desc, start).target;
  return saveFinished(st, { id: `t${++seq}`, kind: 'task', desc, start, end, ms, pausedMs: 0, target, ...extra }, end);
}
/** Tick a habit box the way the app does, and return the toast. */
function doCheck(st, habit, day, now) {
  setCheck(st, habit.id, day, 1, now);
  const fb = checkFeedback(st, habit, day, now);
  checkDip(st, now);
  return fb;
}

/** A small repeatable random source, so nothing here can flake. */
function rng(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// ------------------------------------------------------------------ fixtures are what they claim

test('fixture dates: 18 Nov 2026 is a Wednesday in the week of Mon 16', () => {
  assert.equal(weekdayOf(TODAY), 3);
  assert.equal(weekStart(TODAY), '2026-11-16');
  assert.equal(dayKey(NOW), TODAY);
  assert.equal(key(9), '2026-11-09');
});

// ================================================================== PART A
// ------------------------------------------------------------------ activeDays, daysAway

test('activeDays: timers of two minutes or more and ticks count; short timers, excused and cleared boxes do not', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addFocus(st, nov(10, 10), 2); // exactly two minutes counts
  addFocus(st, nov(11, 10), 1.98); // just under does not
  addTask(st, nov(12, 10), 2, 'Laundry');
  addTask(st, nov(13, 10), 1, 'Laundry');
  tick(st, 'g', key(9), nov(14, 18)); // a box for the 9th ticked on the 14th counts on the 14th
  tick(st, 'g', key(15), nov(15, 18), 2); // "didn't apply" is not activity
  tick(st, 'g', key(16), nov(16, 18));
  tick(st, 'g', key(16), nov(16, 19), 0); // ticked, then cleared
  const gone = addFocus(st, nov(16, 10), 30);
  removeRec(st, gone.id, nov(16, 11));
  addFocus(st, nov(18, 3, 30), 30); // ends 03:30: still the 17th
  assert.deepEqual(activeDays(st), [key(10), key(12), key(14), key(17)]);
  assert.equal(MIN_SAVED_MS, 2 * MIN);
});

test('activeDays: sorted, one entry per day, and recomputed when the log changes', () => {
  const st = emptyState();
  addFocus(st, nov(12, 10), 10);
  addFocus(st, nov(10, 10), 10);
  addFocus(st, nov(12, 15), 10);
  assert.deepEqual(activeDays(st), [key(10), key(12)]);
  addTask(st, nov(11, 9), 5, 'Laundry');
  assert.deepEqual(activeDays(st), [key(10), key(11), key(12)]);
  assert.deepEqual(activeDays(emptyState()), []);
});

test('daysAway: full empty days since the last active day, once there are three or more', () => {
  const st = emptyState();
  assert.equal(daysAway(st, NOW), 0, 'no entries at all');
  addFocus(st, nov(14, 10), 10);
  assert.equal(daysAway(st, nov(14, 20)), 0, 'same day');
  assert.equal(daysAway(st, nov(15, 9)), 0, 'yesterday');
  assert.equal(daysAway(st, nov(16, 9)), 0, 'one empty day is not time away');
  assert.equal(daysAway(st, nov(17, 9)), 0, 'nor is a weekend off');
  assert.equal(daysAway(st, NOW), 3);
  assert.equal(daysAway(st, nov(19, 3, 59)), 3, 'before 04:00 it is still the 18th');
  assert.equal(daysAway(st, nov(19, 4, 0)), 4);
  assert.equal(daysAway(st, nov(13, 9)), 0, 'a last entry dated after "now" is not a negative count');
  assert.equal(daysAway(st, at(2027, 1, 2, 12)), 48, 'across the month and the year');
});

test('activeToday: true only once something is entered on the current day', () => {
  const st = emptyState();
  assert.equal(activeToday(st, NOW), false);
  addFocus(st, nov(17, 10), 10);
  assert.equal(activeToday(st, NOW), false);
  addFocus(st, nov(18, 10), 1);
  assert.equal(activeToday(st, NOW), false, 'a one-minute run does not make the day active');
  addFocus(st, nov(18, 11), 2);
  assert.equal(activeToday(st, NOW), true);
});

// ------------------------------------------------------------------ comeback

test('comeback: nothing for a new log, a two-day weekend, or an ordinary day', () => {
  const st = emptyState();
  assert.equal(comeback(st, NOW), null);
  addFocus(st, nov(13, 10), 30); // Friday
  assert.equal(comeback(st, nov(13, 12)), null);
  assert.equal(comeback(st, nov(14, 12)), null);
  assert.equal(comeback(st, nov(16, 12)), null, 'Saturday and Sunday off is two days');
});

test('comeback: three empty days start it, with the count, no runs done yet and today as the day back', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 30);
  assert.equal(comeback(st, nov(13, 12)), null, 'two empty days');
  assert.deepEqual(comeback(st, nov(14, 12)), { away: 3, done: 0, since: key(14) });
  assert.deepEqual(comeback(st, nov(30, 12)), { away: 19, done: 0, since: '2026-11-30' });
});

test('comeback: after the first entry back it counts focus runs since, and tasks do not count as runs', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 30);
  addTask(st, nov(14, 10), 20, 'Laundry');
  assert.deepEqual(comeback(st, nov(14, 12)), { away: 3, done: 0, since: key(14) });
  addFocus(st, nov(14, 13), 5);
  assert.deepEqual(comeback(st, nov(14, 14)), { away: 3, done: 1, since: key(14) });
  addFocus(st, nov(15, 10), 8);
  addFocus(st, nov(15, 11), 9);
  assert.deepEqual(comeback(st, nov(15, 12)), { away: 3, done: 3, since: key(14) });
});

test('comeback: it stops after four focus runs', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 30);
  for (let i = 0; i < 3; i++) addFocus(st, nov(14, 10 + i), 5);
  assert.equal(comeback(st, nov(14, 14)).done, 3);
  addFocus(st, nov(14, 15), 5);
  assert.equal(comeback(st, nov(14, 16)), null);
});

test('comeback: it lasts through three active days back and stops on the fourth', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 30);
  addTask(st, nov(14, 10), 20, 'Laundry');
  addTask(st, nov(15, 10), 20, 'Laundry');
  addTask(st, nov(16, 10), 20, 'Laundry');
  assert.deepEqual(comeback(st, nov(16, 12)), { away: 3, done: 0, since: key(14) });
  assert.deepEqual(comeback(st, nov(17, 9)), { away: 3, done: 0, since: key(14) }, 'the next morning, before anything is entered');
  addTask(st, nov(17, 10), 20, 'Laundry');
  assert.equal(comeback(st, nov(17, 12)), null);
});

test('comeback: a second absence starts a new one', () => {
  const st = emptyState();
  addFocus(st, nov(1, 10), 30);
  addFocus(st, nov(6, 10), 5); // back after four days
  assert.deepEqual(comeback(st, nov(8, 12)), { away: 4, done: 1, since: key(6) });
  assert.deepEqual(comeback(st, nov(10, 12)), { away: 3, done: 0, since: key(10) });
});

// ------------------------------------------------------------------ gapTest, sinceDay

test('gapTest: in a stretch of empty days the first two still count and the rest is a gap', () => {
  const st = emptyState();
  addFocus(st, nov(1, 10), 10);
  addFocus(st, nov(4, 10), 10); // 2nd and 3rd empty: no gap
  addFocus(st, nov(8, 10), 10); // 5th to 7th empty: the 7th is a gap
  addFocus(st, nov(16, 10), 10); // 9th to 15th empty: 11th to 15th are a gap
  const inGap = gapTest(st, nov(16, 12));
  const gaps = [];
  for (let d = 1; d <= 16; d++) if (inGap(key(d))) gaps.push(d);
  assert.deepEqual(gaps, [7, 11, 12, 13, 14, 15]);
  assert.equal(inGap('2026-10-25'), true, 'days before the first entry ever are left out too');
  assert.equal(inGap(key(20)), false, 'nor are days after today');
});

test('gapTest: the empty days up to yesterday are a gap from the third on, and today never is', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 10);
  const inGap = (now, d) => gapTest(st, now)(key(d));
  assert.equal(inGap(nov(11, 12), 10), false, 'one empty day');
  assert.equal(inGap(nov(12, 12), 11), false, 'two empty days');
  assert.deepEqual([10, 11, 12].map((d) => inGap(nov(13, 12), d)), [false, false, true], 'three empty days');
  assert.deepEqual([10, 11, 12, 16, 17].map((d) => inGap(nov(17, 12), d)), [false, false, true, true, false]);
  assert.equal(gapTest(emptyState(), NOW)(key(10)), true, 'with nothing entered at all, every past day is left out');
  assert.equal(gapTest(emptyState(), NOW)(TODAY), false);
});

test('gapTest: staying away longer never leaves fewer empty boxes to count', () => {
  // The number of past days that still count against a daily habit, for 0 to 30 days away.
  let before = -1;
  for (let n = 0; n <= 30; n++) {
    const st = emptyState();
    addFocus(st, nov(1, 10), 10);
    const now = dayAt(addDays(key(1), n + 1), 12);
    const inGap = gapTest(st, now);
    let counted = 0;
    for (let i = 1; i <= n; i++) if (!inGap(addDays(key(1), i))) counted++;
    assert.ok(counted >= before, `${n} days away: ${counted} counted, ${before} the day before`);
    assert.equal(counted, Math.min(n, 2));
    before = counted;
  }
});

test('sinceDay: the day back after a gap of a week or more, for 14 days', () => {
  const st = emptyState();
  addFocus(st, nov(1, 10), 30);
  assert.equal(sinceDay(st, NOW), null, 'still away: there is no day back yet');
  addFocus(st, nov(9, 10), 5); // seven empty days before it
  assert.equal(sinceDay(st, nov(9, 12)), key(9));
  addFocus(st, nov(11, 10), 5);
  assert.equal(sinceDay(st, NOW), key(9), 'later entries do not move it');
  assert.equal(sinceDay(st, nov(23, 12)), key(9), '14 days after the day back');
  assert.equal(sinceDay(st, nov(24, 12)), null, '15 days after it');
  addFocus(st, nov(24, 10), 5); // twelve empty days before this one
  assert.equal(sinceDay(st, nov(24, 12)), key(24), 'a second absence gives a new day back');
});

test('sinceDay: nothing after a gap of six days, and nothing 15 days on', () => {
  const st = emptyState();
  addFocus(st, nov(1, 10), 30);
  addFocus(st, nov(8, 10), 5); // six empty days
  assert.equal(sinceDay(st, nov(8, 12)), null);
  const st2 = emptyState();
  addFocus(st2, at(2026, 10, 20, 10), 30);
  addFocus(st2, nov(3, 10), 5);
  for (let d = 4; d <= 18; d++) addFocus(st2, nov(d, 10), 5);
  assert.equal(sinceDay(st2, nov(17, 12)), key(3), '14 days on');
  assert.equal(sinceDay(st2, nov(18, 12)), null, '15 days on');
});

// ------------------------------------------------------------------ signals

// With today = 18 Nov, R is 11 to 17 Nov and B is 14 Oct to 10 Nov.
const B_FROM = '2026-10-14';
/** A steady baseline: `perWeek` active days in each of B's four weeks, one focus run of `minutes` on each. */
function baseline(st, perWeek = 5, minutes = 30) {
  for (let w = 0; w < 4; w++) for (let i = 0; i < perWeek; i++) addFocus(st, dayAt(addDays(B_FROM, w * 7 + i), 10), minutes);
}
const FLAGS = ['activeDays', 'minutes', 'habits', 'targets', 'focusLength'];
const flagged = (sig) => FLAGS.filter((k) => sig[k]);

test('signals: the windows are the 7 days to yesterday and the 28 days before them', () => {
  assert.equal(addDays(TODAY, -35), B_FROM);
  assert.equal(addDays(TODAY, -8), key(10));
  assert.equal(addDays(TODAY, -7), key(11));
});

test('signals: a week like the four before it flags nothing', () => {
  const st = emptyState();
  baseline(st);
  for (let d = 11; d <= 15; d++) addFocus(st, nov(d, 10), 30);
  const sig = signals(st, NOW);
  assert.deepEqual(flagged(sig), []);
  assert.equal(sig.count, 0);
});

test('signals: activeDays and minutes flag a week with two of the usual five days', () => {
  const st = emptyState();
  baseline(st);
  addFocus(st, nov(11, 10), 30);
  addFocus(st, nov(12, 10), 30);
  const sig = signals(st, NOW);
  assert.deepEqual(flagged(sig), ['activeDays', 'minutes']);
  assert.equal(sig.count, 2);
});

test('signals: three of the usual five days, at the usual length, is not a drop', () => {
  const st = emptyState();
  baseline(st);
  for (const d of [11, 12, 13]) addFocus(st, nov(d, 10), 30);
  // 3 is more than half of 5, and 90 minutes is exactly 60% of the usual 150.
  assert.deepEqual(flagged(signals(st, NOW)), []);
});

test('signals: today is not part of the recent week', () => {
  const st = emptyState();
  baseline(st);
  for (let i = 0; i < 6; i++) addFocus(st, nov(18, 8 + i), 30); // three hours today
  assert.deepEqual(flagged(signals(st, NOW)), ['activeDays', 'minutes']);
});

test('signals: minutes alone, when the days are there but the time is not', () => {
  const st = emptyState();
  baseline(st);
  for (let d = 11; d <= 15; d++) addTask(st, nov(d, 10), 10, 'Reply to emails');
  assert.deepEqual(flagged(signals(st, NOW)), ['minutes']);
});

test('signals: focusLength alone, when runs are under 60% of their usual median', () => {
  const st = emptyState();
  baseline(st);
  for (let d = 11; d <= 15; d++) {
    addFocus(st, nov(d, 10), 17); // 17 < 0.6 * 30
    addTask(st, nov(d, 12), 40, 'Reply to emails'); // keeps the minutes up
  }
  assert.deepEqual(flagged(signals(st, NOW)), ['focusLength']);
  const st2 = emptyState();
  baseline(st2);
  for (let d = 11; d <= 15; d++) {
    addFocus(st2, nov(d, 10), 18); // exactly 60% is not under it
    addTask(st2, nov(d, 12), 40, 'Reply to emails');
  }
  assert.deepEqual(flagged(signals(st2, NOW)), []);
});

test('signals: focusLength needs three runs on each side, and ignores edited runs', () => {
  const st = emptyState();
  baseline(st);
  for (let d = 11; d <= 15; d++) addTask(st, nov(d, 12), 40, 'Reply to emails');
  addFocus(st, nov(11, 10), 5);
  addFocus(st, nov(12, 10), 5);
  addFocus(st, nov(13, 10), 5, { edited: 1 });
  assert.equal(signals(st, NOW).focusLength, false);
  addFocus(st, nov(14, 10), 5);
  assert.equal(signals(st, NOW).focusLength, true);
});

test('signals: habits flags a rate 30 points under the baseline, with at least three due boxes', () => {
  const build = (ticked) => {
    const st = emptyState();
    addHabit(st, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
    baseline(st);
    for (let i = 0; i < 28; i++) tick(st, 'g', addDays(B_FROM, i), dayAt(addDays(B_FROM, i), 19));
    for (let d = 11; d <= 17; d++) addFocus(st, nov(d, 10), 30);
    for (let d = 11; d < 11 + ticked; d++) tick(st, 'g', key(d), nov(d, 19));
    return st;
  };
  assert.deepEqual(flagged(signals(build(4), NOW)), ['habits'], '4 of 7 against 28 of 28');
  assert.deepEqual(flagged(signals(build(5), NOW)), [], '5 of 7 is within 30 points');
});

test('signals: excused boxes are not counted as due, and a habit newer than the baseline cannot flag', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
  baseline(st);
  for (let i = 0; i < 28; i++) tick(st, 'g', addDays(B_FROM, i), dayAt(addDays(B_FROM, i), 19));
  for (let d = 11; d <= 17; d++) addFocus(st, nov(d, 10), 30);
  for (let d = 11; d <= 14; d++) tick(st, 'g', key(d), nov(d, 19), 2); // four days marked "didn't apply"
  for (let d = 15; d <= 17; d++) tick(st, 'g', key(d), nov(d, 19));
  assert.equal(signals(st, NOW).habits, false, '3 of 3 due boxes, not 3 of 7');
  const fresh = emptyState();
  addHabit(fresh, 'g', 'Gym', EVERY, nov(11, 8)); // created at the start of the recent week, never ticked
  baseline(fresh, 7);
  for (let d = 11; d <= 17; d++) addFocus(fresh, nov(d, 10), 30);
  assert.equal(signals(fresh, NOW).habits, false, 'there is no baseline rate to fall from');
});

test('signals: targets flags three misses in a row, or three wins or fewer in the last eight', () => {
  const miss = (st, end) => addFocus(st, end, 10, { target: { ms: 30 * MIN, basis: 'ghost' } });
  const win = (st, end) => addFocus(st, end, 30, { target: { ms: 20 * MIN, basis: 'ghost' } });
  const st = emptyState();
  miss(st, nov(16, 10));
  miss(st, nov(16, 11));
  assert.equal(signals(st, NOW).targets, false);
  miss(st, nov(16, 12));
  assert.deepEqual(flagged(signals(st, NOW)), ['targets']);
  win(st, nov(16, 13));
  assert.equal(signals(st, NOW).targets, false, 'a win ends the run of misses');
  const st2 = emptyState();
  for (let i = 0; i < 8; i++) (i % 2 === 0 && i < 6 ? win : miss)(st2, nov(10, 8 + i)); // W M W M W M M M
  assert.equal(recentRecord(focusRuns(st2)).wins, 3);
  assert.equal(signals(st2, NOW).targets, true);
});

test('signals: a new user is never flagged for a quiet week (fewer than 8 active days in the baseline)', () => {
  const st = emptyState();
  for (let i = 0; i < 7; i++) addFocus(st, dayAt(addDays(B_FROM, i), 10), 60);
  const sig = signals(st, NOW); // nothing at all in the recent week
  assert.deepEqual(flagged(sig), []);
  addFocus(st, dayAt(addDays(B_FROM, 7), 10), 60); // the eighth active day
  assert.deepEqual(flagged(signals(st, NOW)), ['activeDays', 'minutes']);
});

test('signals: an empty log flags nothing', () => {
  const sig = signals(emptyState(), NOW);
  assert.deepEqual(sig, { activeDays: false, minutes: false, habits: false, targets: false, focusLength: false, count: 0 });
});

// ------------------------------------------------------------------ the dip flag, eased

/** Baseline plus a recent week with two active days: two signals. */
function droppedOff() {
  const st = emptyState();
  baseline(st);
  addFocus(st, nov(11, 10), 30);
  addFocus(st, nov(12, 10), 30);
  return st;
}
/** Baseline plus a full recent week, active on the last five days: no signals, 3 of the last 5 days active. */
function recovered() {
  const st = emptyState();
  baseline(st);
  for (let d = 13; d <= 17; d++) addFocus(st, nov(d, 10), 30);
  return st;
}

test('dipChange: comes on with two signals, not with one', () => {
  const st = droppedOff();
  assert.equal(inDip(st), false);
  assert.equal(dipChange(st, NOW), 'on');
  const one = emptyState();
  baseline(one);
  for (let d = 11; d <= 15; d++) addTask(one, nov(d, 10), 10, 'Reply to emails');
  assert.equal(signals(one, NOW).count, 1);
  assert.equal(dipChange(one, NOW), null);
  assert.equal(dipChange(emptyState(), NOW), null);
});

test('dipChange: once on it stays on for three days, then goes off when 3 of the last 5 days are active and at most one signal is true', () => {
  const st = recovered();
  stampFlag(st, 'dip:on', NOW - 3 * DAY + 1);
  assert.equal(inDip(st), true);
  assert.equal(dipChange(st, NOW), null, 'one millisecond short of three days');
  const st2 = recovered();
  stampFlag(st2, 'dip:on', NOW - 3 * DAY);
  assert.equal(dipChange(st2, NOW), 'off');
  stampFlag(st2, 'dip:off', NOW);
  assert.equal(inDip(st2), false);
});

test('dipChange: it does not go off while two signals are true, or while the last seven days are far under the usual week', () => {
  const st = droppedOff();
  for (let d = 16; d <= 18; d++) addFocus(st, nov(d, 9), 5); // three active days, but the week is still far down
  stampFlag(st, 'dip:on', NOW - 5 * DAY);
  assert.equal(signals(st, NOW).count >= 2, true);
  assert.equal(dipChange(st, NOW), null);
  // Five active days a week before; two long days in the last seven. Minutes are back, days are not.
  const st2 = emptyState();
  baseline(st2);
  for (const d of [16, 17]) addFocus(st2, nov(d, 10), 120);
  stampFlag(st2, 'dip:on', NOW - 5 * DAY);
  assert.ok(signals(st2, NOW).count <= 1, `signals: ${signals(st2, NOW).count}`);
  assert.equal(dipChange(st2, NOW), null, 'two active days against a usual five');
  addFocus(st2, nov(15, 10), 30);
  assert.equal(dipChange(st2, NOW), 'off', 'three active days in the last seven is enough');
});

test('dipChange: after going off it cannot come back on for three days', () => {
  const st = droppedOff();
  stampFlag(st, 'dip:on', NOW - 10 * DAY);
  stampFlag(st, 'dip:off', NOW - 3 * DAY + 1);
  assert.equal(inDip(st), false);
  assert.equal(dipChange(st, NOW), null);
  const st2 = droppedOff();
  stampFlag(st2, 'dip:on', NOW - 10 * DAY);
  stampFlag(st2, 'dip:off', NOW - 3 * DAY);
  assert.equal(dipChange(st2, NOW), 'on');
});

test('inDip: "erase everything" clears it', () => {
  const st = emptyState();
  st.flags = { 'dip:on': 1000, wipedAt: 2000 };
  assert.equal(inDip(st), false);
  st.flags = { 'dip:on': 3000, wipedAt: 2000 };
  assert.equal(inDip(st), true);
  st.flags = { 'dip:on': 3000, 'dip:off': 3000 };
  assert.equal(inDip(st), false, 'off at the same instant wins');
});

test('eased: true in a dip or in the first days back, false otherwise', () => {
  const steady = recovered();
  addFocus(steady, nov(18, 9), 30);
  assert.equal(eased(steady, NOW), false);
  stampFlag(steady, 'dip:on', NOW - DAY);
  assert.equal(eased(steady, NOW), true);
  const back = emptyState();
  addFocus(back, nov(10, 10), 30);
  assert.equal(eased(back, NOW), true, 'seven empty days');
  assert.equal(eased(emptyState(), NOW), false);
});

test('dip: a person active two days a week leaves the eased state once their weeks are back to normal', () => {
  const st = emptyState();
  const monday = '2026-08-31';
  const log = [];
  for (let w = 0; w < 18; w++) {
    if (w === 6) continue; // one week off
    for (const offset of [1, 3]) {
      const day = addDays(monday, w * 7 + offset);
      doFocus(st, dayAt(day, 10), 30);
      doFocus(st, dayAt(day, 11), 30);
      log.push({ day, dip: inDip(st), signals: signals(st, dayAt(day, 12)).count });
    }
  }
  assert.equal(log.some((x) => x.dip), true, 'the week off does start a dip');
  const last = log[log.length - 1]; // the eleventh normal week after it
  assert.equal(last.signals, 0, 'no signal is true any more');
  assert.equal(last.dip, false, `still eased on ${last.day}, eleven normal weeks after the week off`);
});

test('targets: a steady Tue/Thu person is offered a real past run as the focus target', () => {
  const st = emptyState();
  const monday = '2026-08-31';
  const bases = [];
  const statusOnTuesday = [];
  for (let w = 0; w < 10; w++) {
    for (const offset of [1, 3]) {
      const day = addDays(monday, w * 7 + offset);
      if (w >= 4 && offset === 1) statusOnTuesday.push(statusLine(st, dayAt(day, 9), { focusTargetMs: offerFocus(st, dayAt(day, 9)).target.ms }));
      const a = doFocus(st, dayAt(day, 10), 28 + ((w + offset) % 5));
      const b = doFocus(st, dayAt(day, 11), 30 + ((w * 3 + offset) % 7));
      if (w >= 4) bases.push(a.rec.target.basis, b.rec.target.basis);
    }
  }
  // Six steady weeks of 28 to 36 minute runs, twice a week.
  assert.equal(bases.length, 24);
  assert.equal(bases.includes('ghost'), true, `targets offered in weeks 5 to 10: ${[...new Set(bases)].join(', ')}; home line every Tuesday: "${statusOnTuesday[0]}"`);
});

// ------------------------------------------------------------------ totals and milestones

test('totals: sums focus time, counts tasks, timers, ticks and active days', () => {
  const st = emptyState();
  assert.deepEqual(totals(st), { focusMs: 0, runs: 0, tasks: 0, timers: 0, checks: 0, activeDays: 0 });
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addFocus(st, nov(10, 10), 30);
  addFocus(st, nov(10, 11), 1); // saved on request: counted, though the day would not be active from it alone
  addTask(st, nov(11, 10), 45, 'Essay');
  addTask(st, nov(12, 10), 1, 'Reply to emails');
  tick(st, 'g', key(13), nov(13, 19));
  tick(st, 'g', key(14), nov(14, 19), 2);
  assert.deepEqual(totals(st), { focusMs: 31 * MIN, runs: 2, tasks: 2, timers: 4, checks: 1, activeDays: 3 });
});

test('totals: unchanged by an absence, whenever they are read', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 30);
  addTask(st, nov(10, 12), 20, 'Essay');
  const before = { ...totals(st) };
  // Read everything else at a time three months on; none of it may change a total.
  const later = at(2027, 2, 20, 12);
  statusLine(st, later, {});
  week(st, later);
  signals(st, later);
  assert.deepEqual(totals(st), before);
  assert.equal(totalLine(st), '30 min of focus in total. 30 min to 1 hour.');
});

test('nextHourMark: every hour to 10, every 2 to 30, every 5 to 100, then every 10', () => {
  const next = (h) => nextHourMark(h * HOUR) / HOUR;
  assert.equal(next(0), 1);
  assert.equal(nextHourMark(HOUR - 1), HOUR);
  assert.equal(next(1), 2, 'a total exactly on a mark aims at the next one');
  assert.equal(next(9.5), 10);
  assert.equal(next(10), 12);
  assert.equal(next(11), 12);
  assert.equal(next(12), 14);
  assert.equal(next(29.99), 30);
  assert.equal(next(30), 35);
  assert.equal(next(34.9), 35);
  assert.equal(next(99), 100);
  assert.equal(next(100), 110);
  assert.equal(next(105), 110);
  assert.equal(next(1000), 1010);
});

test('nextHourMark: for every minute up to 300 hours the mark is the next one on the grid', () => {
  const onGrid = (h) => (h <= 10 ? Number.isInteger(h) : h <= 30 ? (h - 10) % 2 === 0 : h <= 100 ? (h - 30) % 5 === 0 : (h - 100) % 10 === 0);
  for (let m = 0; m <= 300 * 60; m++) {
    const ms = m * MIN;
    const h = nextHourMark(ms) / HOUR;
    assert.ok(h * HOUR > ms && onGrid(h), `${m} min -> ${h} h`);
    for (let x = Math.floor(ms / HOUR) + 1; x < h; x++) assert.ok(!onGrid(x), `${m} min skipped the ${x} h mark`);
  }
});

test('nextCountMark: 1, 5, 10, 25, 50, 75, 100, then every 50', () => {
  const pairs = [[0, 1], [1, 5], [4, 5], [5, 10], [9, 10], [10, 25], [24, 25], [25, 50], [50, 75], [75, 100], [99, 100], [100, 150], [149, 150], [150, 200], [1234, 1250]];
  for (const [n, mark] of pairs) assert.equal(nextCountMark(n), mark, `after ${n}`);
});

test('milestonesCrossed: the hour mark and the task mark passed between two totals', () => {
  const t = (focusMin, taskCount) => ({ focusMs: focusMin * MIN, tasks: taskCount });
  assert.deepEqual(milestonesCrossed(t(50, 4), t(55, 4)), []);
  assert.deepEqual(milestonesCrossed(t(50, 4), t(70, 4)), [{ kind: 'hours', at: HOUR, big: false }]);
  assert.deepEqual(milestonesCrossed(t(50, 4), t(60, 4)), [{ kind: 'hours', at: HOUR, big: false }], 'landing exactly on the mark');
  assert.deepEqual(milestonesCrossed(t(590, 4), t(610, 4)), [{ kind: 'hours', at: 10 * HOUR, big: true }]);
  assert.deepEqual(milestonesCrossed(t(30, 4), t(215, 4)), [{ kind: 'hours', at: 3 * HOUR, big: false }], 'several at once: the last one');
  assert.deepEqual(milestonesCrossed(t(50, 4), t(50, 5)), [{ kind: 'tasks', at: 5, big: false }]);
  assert.deepEqual(milestonesCrossed(t(50, 0), t(50, 1)), [{ kind: 'tasks', at: 1, big: false }]);
  assert.deepEqual(milestonesCrossed(t(50, 99), t(50, 100)), [{ kind: 'tasks', at: 100, big: true }]);
  assert.deepEqual(milestonesCrossed(t(50, 149), t(50, 150)), [{ kind: 'tasks', at: 150, big: false }]);
  assert.deepEqual(milestonesCrossed(t(50, 199), t(70, 200)), [{ kind: 'hours', at: HOUR, big: false }, { kind: 'tasks', at: 200, big: true }]);
  assert.deepEqual(milestonesCrossed(t(70, 5), t(50, 4)), [], 'a deletion crosses nothing');
});

test('totalLine: nothing before the first timer, a task count before the first run, then focus time and the next mark', () => {
  const st = emptyState();
  assert.equal(totalLine(st), null);
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  tick(st, 'g', key(10), nov(10, 19));
  assert.equal(totalLine(st), null, 'ticks alone give no total');
  addTask(st, nov(10, 10), 20, 'Essay');
  assert.equal(totalLine(st), '1 task finished in total.');
  addTask(st, nov(11, 10), 20, 'Essay');
  assert.equal(totalLine(st), '2 tasks finished in total.');
  addFocus(st, nov(11, 12), 20);
  assert.equal(totalLine(st), '20 min of focus in total. 40 min to 1 hour.');
  // The example in the doc comment of totalLine ("37 h 42 min of focus in
  // total. 18 min to 38 hours.") cannot be produced: past 30 hours the marks
  // are five hours apart, so the next one after 37 h 42 min is 40 hours.
  const big = emptyState();
  addFocus(big, nov(11, 12), 37 * 60 + 42);
  assert.equal(totalLine(big), '37 h 42 min of focus in total. 2 h 18 min to 40 hours.');
  const nine = emptyState();
  addFocus(nine, nov(11, 12), 8 * 60 + 42);
  assert.equal(totalLine(nine), '8 h 42 min of focus in total. 18 min to 9 hours.');
});

// ------------------------------------------------------------------ bestSince

test('bestSince (focus): no record from one or two runs; then "longest of N so far"; "on record" from the sixth', () => {
  const st = emptyState();
  const a = addFocus(st, nov(10, 10), 10);
  assert.equal(bestSince(st, a), null);
  const b = addFocus(st, nov(10, 11), 12);
  assert.equal(bestSince(st, b), null);
  const c = addFocus(st, nov(10, 12), 14);
  assert.deepEqual(bestSince(st, c), { type: 'record', tier: 2, text: 'Longest of your 3 focus runs so far.' });
  addFocus(st, nov(10, 13), 5);
  const e = addFocus(st, nov(10, 14), 16);
  assert.deepEqual(bestSince(st, e), { type: 'record', tier: 2, text: 'Longest of your 5 focus runs so far.' });
  const f = addFocus(st, nov(10, 15), 18);
  assert.deepEqual(bestSince(st, f), { type: 'record', tier: 3, text: 'Your longest focus run on record.' });
  const tie = addFocus(st, nov(10, 16), 18);
  assert.equal(bestSince(st, tie), null, 'equalling the longest is not a record');
});

test('bestSince (focus): "longest since" needs three days and three runs in between; the tier follows the distance', () => {
  const build = (daysBack) => {
    const st = emptyState();
    addFocus(st, dayAt(addDays(TODAY, -daysBack), 10), 60);
    for (let i = 0; i < 3; i++) addFocus(st, dayAt(addDays(TODAY, -1), 10 + i), 10);
    return { st, rec: addFocus(st, nov(18, 10), 30) };
  };
  let x = build(5); // Friday 13 Nov
  assert.deepEqual(bestSince(x.st, x.rec), { type: 'since', tier: 1, text: 'Longest focus run since Friday.' });
  x = build(3);
  assert.deepEqual(bestSince(x.st, x.rec), { type: 'since', tier: 1, text: 'Longest focus run since Sunday.' });
  x = build(2);
  assert.equal(bestSince(x.st, x.rec), null, 'two days is not far enough back');
  x = build(7);
  assert.deepEqual(bestSince(x.st, x.rec), { type: 'since', tier: 2, text: 'Longest focus run since 11 Nov.' });
  x = build(29);
  assert.equal(bestSince(x.st, x.rec).tier, 2);
  x = build(30);
  assert.deepEqual(bestSince(x.st, x.rec), { type: 'since', tier: 3, text: 'Longest focus run since 19 Oct.' });
  const few = emptyState();
  addFocus(few, nov(8, 10), 60);
  addFocus(few, nov(17, 10), 10);
  addFocus(few, nov(17, 11), 10);
  assert.equal(bestSince(few, addFocus(few, nov(18, 10), 30)), null, 'only two runs since');
});

test('bestSince: an edited record earns nothing, and later runs are not looked at', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) addFocus(st, nov(10, 8 + i), 10);
  const edited = addFocus(st, nov(11, 10), 20, { edited: 1 });
  assert.equal(bestSince(st, edited), null);
  const rec = addFocus(st, nov(12, 10), 30);
  addFocus(st, nov(13, 10), 90); // finished afterwards
  assert.equal(bestSince(st, rec).text, 'Your longest focus run on record.');
});

test('bestSince: an edited run stays on the boards, so it still stands in the way of a record', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) addFocus(st, nov(10, 8 + i), 10);
  addFocus(st, nov(11, 10), 40, { edited: 1 });
  const rec = addFocus(st, nov(12, 10), 30);
  assert.equal(bestSince(st, rec), null);
  assert.equal(focusResult(st, rec, rec.end).placing, '2nd longest of 8 on record.');
});

test('bestSince (task): fastest of its kind from four, the full record from six, "fastest of your last N" after a quicker old one', () => {
  const sim = (list) => list.map((task) => ({ task, score: 1 }));
  const st = emptyState();
  const old = [50, 52, 54].map((m, i) => addTask(st, nov(10 + i, 10), m));
  const two = addTask(st, nov(13, 10), 40);
  assert.equal(bestSince(st, two, sim(old.slice(0, 2))), null, 'two earlier tasks are too few');
  assert.deepEqual(bestSince(st, two, sim(old)), { type: 'record', tier: 2, text: 'Fastest of your 4 tasks of this kind.' });
  const more = [...old, two, addTask(st, nov(14, 10), 48)];
  const six = addTask(st, nov(15, 10), 39);
  assert.deepEqual(bestSince(st, six, sim(more)), { type: 'record', tier: 3, text: 'Fastest of your 6 tasks of this kind.' });
  // 39 on the 15th, then three slower ones, then 45: the fastest of the last four, not the fastest ever.
  const after = [...more, six, ...[50, 51, 52].map((m, i) => addTask(st, nov(16, 9 + i), m))];
  const late = addTask(st, nov(17, 10), 45);
  assert.deepEqual(bestSince(st, late, sim(after)), { type: 'since', tier: 2, text: 'Fastest of your last 4 similar tasks.' });
  const slow = addTask(st, nov(17, 12), 80);
  assert.equal(bestSince(st, slow, sim([...after, late])), null);
  const partway = addTask(st, nov(17, 14), 5, 'Stats problem set', { why: 'partway' });
  assert.equal(bestSince(st, partway, sim([...after, late])), null, 'a task stopped partway sets no record');
});

test('bestSince (task): edited and partway tasks are not records to beat', () => {
  const sim = (list) => list.map((task) => ({ task, score: 1 }));
  const st = emptyState();
  const pool = [
    addTask(st, nov(10, 10), 5, 'Stats problem set', { why: 'partway' }),
    addTask(st, nov(11, 10), 6, 'Stats problem set', { edited: 1 }),
    ...[50, 52, 54].map((m, i) => addTask(st, nov(12 + i, 10), m)),
  ];
  const rec = addTask(st, nov(16, 10), 40);
  assert.equal(bestSince(st, rec, sim(pool)).text, 'Fastest of your 4 tasks of this kind.');
});

// ------------------------------------------------------------------ findFor

/** Add a record and work out its find the way the app does, storing it on the record. */
function finish(st, rec, ctx = {}) {
  const now = rec.end;
  const before = totals(st);
  const away = daysAway(st, now);
  const firstToday = !timers(st).some((r) => dayKey(r.end) === dayKey(now) && r.ms >= MIN_SAVED_MS);
  putRec(st, rec, now);
  const find = findFor(st, st.log.get(rec.id), { before, away, firstToday, similar: [], eased: false, ...ctx });
  if (find) putRec(st, { ...rec, find }, now);
  return find;
}
const focusRec = (end, minutes, extra = {}) => ({ id: `f${++seq}`, kind: 'focus', start: end - Math.round(minutes * MIN), end, ms: Math.round(minutes * MIN), note: '', why: '', target: null, ...extra });
const taskRec = (end, minutes, desc = 'Stats problem set', extra = {}) => ({ id: `t${++seq}`, kind: 'task', desc, start: end - Math.round(minutes * MIN), end, ms: Math.round(minutes * MIN), pausedMs: 0, target: null, ...extra });

test('findFor: nothing notable gives null', () => {
  const st = emptyState();
  // Eight runs, four hours exactly, the last on Monday the 9th: Wednesday
  // the 11th is then the second active day of its week, not the third.
  for (let d = 2; d <= 9; d++) addFocus(st, nov(d, 10), 30);
  assert.equal(finish(st, focusRec(nov(11, 10), 20)), null);
  assert.equal(finish(st, focusRec(nov(11, 11), 5)), null);
  const earlier = addTask(st, nov(4, 12), 25, 'Essay');
  assert.equal(finish(st, taskRec(nov(11, 12), 30, 'Essay'), { similar: [{ task: earlier, score: 1 }] }), null);
});

test('findFor: the very first focus run has no find; the very first task has one', () => {
  const st = emptyState();
  assert.equal(finish(st, focusRec(nov(10, 10), 2)), null);
  assert.deepEqual(finish(st, taskRec(nov(10, 12), 30, 'Essay')), { type: 'tasks', tier: 1, text: 'First task finished.' });
});

test('findFor: a timer under two minutes earns nothing, even across a milestone', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 59.5);
  assert.equal(finish(st, focusRec(nov(10, 12), 1.9)), null);
  assert.ok(totals(st).focusMs > HOUR);
  assert.equal(finish(st, taskRec(nov(10, 13), 1, 'Essay')), null, 'not even "First task finished"');
});

test('findFor: hour milestones are tier 2, a 10-hour mark is tier 3', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 50);
  assert.deepEqual(finish(st, focusRec(nov(10, 12), 20)), { type: 'hours', tier: 2, text: '1 hour of focus in total.' });
  const big = emptyState();
  for (let i = 0; i < 5; i++) addFocus(big, nov(10, 4 + 3 * i, 30), 118); // 9 h 50 min
  assert.deepEqual(finish(big, focusRec(nov(11, 12), 20)), { type: 'hours', tier: 3, text: '10 hours of focus in total.' });
  const two = emptyState();
  addFocus(two, nov(10, 10), 110);
  assert.equal(finish(two, focusRec(nov(10, 12), 20)).text, '2 hours of focus in total.');
});

test('findFor: task-count milestones read as ordinals, tier 1 below 25, tier 2 from 25, tier 3 on a hundred', () => {
  const nth = (n) => {
    const st = emptyState();
    for (let i = 0; i < n - 1; i++) addTask(st, at(2026, 9, 1, 8, i), 4, `Chore ${i}`);
    const rec = addTask(st, nov(10, 10), 10, 'Unrelated errand');
    return findFor(st, rec, { before: { focusMs: 0, tasks: n - 1 }, away: 0, firstToday: false, similar: [{ task: tasks(st)[0], score: 1 }], eased: false });
  };
  assert.deepEqual(nth(5), { type: 'tasks', tier: 1, text: '5th task finished.' });
  assert.deepEqual(nth(10), { type: 'tasks', tier: 1, text: '10th task finished.' });
  assert.deepEqual(nth(25), { type: 'tasks', tier: 2, text: '25th task finished.' });
  assert.deepEqual(nth(75), { type: 'tasks', tier: 2, text: '75th task finished.' });
  assert.deepEqual(nth(100), { type: 'tasks', tier: 3, text: '100th task finished.' });
  assert.deepEqual(nth(150), { type: 'tasks', tier: 2, text: '150th task finished.' });
  assert.equal(nth(6), null);
});

test('findFor: the first timer after three or more empty days says since when, once', () => {
  const st = emptyState();
  for (let d = 10; d <= 13; d++) addFocus(st, nov(d, 10), 30);
  assert.deepEqual(finish(st, focusRec(nov(18, 10), 5)), { type: 'back', tier: 2, text: 'First timer since Friday.' });
  assert.equal(finish(st, focusRec(nov(18, 11), 4)), null, 'the second timer of the day is not "first"');
  const long = emptyState();
  addFocus(long, nov(6, 10), 30);
  assert.equal(finish(long, focusRec(nov(18, 10), 5)).text, 'First timer since 6 Nov.');
  const weekend = emptyState();
  addFocus(weekend, nov(15, 10), 30);
  assert.equal(finish(weekend, focusRec(nov(18, 10), 5)), null, 'two empty days are not an absence');
});

test('findFor: the same kind of find is not repeated within three timers', () => {
  // The first two runs are on Monday and Tuesday, so that nothing else
  // (longest on a Wednesday, most in a day) is true of the later ones.
  // A chore early on Wednesday is the third active day's first entry, so the
  // runs after it do not also make the week.
  const st = emptyState();
  assert.equal(finish(st, focusRec(nov(16, 8, 0), 3)), null);
  assert.equal(finish(st, focusRec(nov(17, 8, 0), 4)), null);
  addTask(st, nov(18, 8, 5), 3, 'Chore z');
  assert.equal(finish(st, focusRec(nov(18, 8, 20), 5)).text, 'Longest of your 3 focus runs so far.');
  assert.equal(finish(st, focusRec(nov(18, 8, 30), 6)), null, 'one timer later');
  const st2 = emptyState();
  finish(st2, focusRec(nov(16, 8, 0), 3));
  finish(st2, focusRec(nov(17, 8, 0), 4));
  addTask(st2, nov(18, 8, 5), 3, 'Chore z');
  assert.equal(finish(st2, focusRec(nov(18, 8, 20), 5)).type, 'record');
  addTask(st2, nov(18, 9, 0), 3, 'Chore a');
  addTask(st2, nov(18, 9, 10), 3, 'Chore b');
  assert.equal(finish(st2, focusRec(nov(18, 9, 20), 6)), null, 'two timers later');
  addTask(st2, nov(18, 9, 30), 3, 'Chore c');
  addTask(st2, nov(18, 9, 40), 3, 'Chore d');
  addTask(st2, nov(18, 9, 50), 3, 'Chore e');
  assert.deepEqual(finish(st2, focusRec(nov(18, 10, 0), 7)), { type: 'record', tier: 2, text: 'Longest of your 5 focus runs so far.' }, 'three timers later it may appear again');
});

test('findFor: a rare (tier 3) find may repeat, but the full celebration happens once a day', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) addFocus(st, nov(10, 8 + i), 3);
  assert.deepEqual(finish(st, focusRec(nov(18, 10), 5)), { type: 'record', tier: 3, text: 'Your longest focus run on record.' });
  assert.deepEqual(finish(st, focusRec(nov(18, 11), 6)), { type: 'record', tier: 2, text: 'Your longest focus run on record.' }, 'second record of the day: shown, at tier 2');
  assert.deepEqual(finish(st, focusRec(nov(18, 12), 7)), { type: 'record', tier: 2, text: 'Your longest focus run on record.' }, 'and the third');
  assert.deepEqual(finish(st, focusRec(nov(19, 10), 8)), { type: 'record', tier: 3, text: 'Your longest focus run on record.' }, 'a new day');
});

test('findFor: the highest tier wins, and among equals the milestone comes first', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) addFocus(st, nov(10, 8 + i), 9); // 54 min
  // 12 minutes: crosses one hour (tier 2) and is the longest on record (tier 3).
  assert.equal(finish(st, focusRec(nov(18, 10), 12)).type, 'record');
  const st2 = emptyState();
  addFocus(st2, nov(10, 8), 20);
  addFocus(st2, nov(10, 9), 25);
  // 30 minutes: crosses one hour (tier 2) and is the longest of three (tier 2).
  assert.equal(finish(st2, focusRec(nov(18, 10), 30)).type, 'hours');
});

test('findFor: a new kind of task sets the time to beat; the 10th and 25th of a kind are noted', () => {
  const st = emptyState();
  addTask(st, nov(9, 10), 20, 'Laundry');
  const first = addTask(st, nov(10, 10), 13 + 1 / 60, 'Clear inbox');
  const ctx = { before: { focusMs: 0, tasks: 1 }, away: 0, firstToday: false, eased: false };
  assert.deepEqual(findFor(st, first, { ...ctx, similar: [] }), { type: 'baseline', tier: 1, text: 'First of its kind. 13:01 is now the time to beat.' });
  const nine = [];
  for (let i = 0; i < 9; i++) nine.push({ task: addTask(st, nov(11, 8 + i), 10, 'Clear inbox'), score: 1 });
  const tenth = addTask(st, nov(12, 10), 30, 'Clear inbox');
  assert.deepEqual(findFor(st, tenth, { ...ctx, before: { focusMs: 0, tasks: 11 }, similar: nine }), { type: 'nth', tier: 1, text: '10th task of this kind.' });
  const eleventh = addTask(st, nov(12, 12), 30, 'Clear inbox');
  assert.equal(findFor(st, eleventh, { ...ctx, before: { focusMs: 0, tasks: 12 }, similar: [...nine, { task: tenth, score: 1 }] }), null);
});

test('findFor: a task broken into steps earns no speed record, only a note the first time its steps are timed', () => {
  const st = emptyState();
  const pool = [50, 52, 54, 56, 58].map((m, i) => ({ task: addTask(st, nov(10 + i, 10), m, 'PCR setup'), score: 1 }));
  const ctx = { before: { focusMs: 0, tasks: 5 }, away: 0, firstToday: false, eased: false, similar: pool };
  const plain = addTask(st, nov(16, 10), 30, 'PCR setup');
  assert.equal(findFor(st, plain, ctx).text, 'Fastest of your 6 tasks of this kind.');
  const stepped = addTask(st, nov(16, 12), 29, 'PCR setup', { steps: [{ name: 'Thaw', ms: 9 * MIN }, { name: 'Mix', ms: 20 * MIN }] });
  assert.deepEqual(findFor(st, stepped, { ...ctx, before: { focusMs: 0, tasks: 6 }, similar: [...pool, { task: plain, score: 1 }] }), {
    type: 'stepsfirst',
    tier: 1,
    text: 'First run with its steps timed. Next time each step shows its usual time.',
  });
  const again = addTask(st, nov(17, 12), 28, 'PCR setup', { steps: [{ name: 'Thaw', ms: 8 * MIN }, { name: 'Mix', ms: 20 * MIN }] });
  assert.equal(findFor(st, again, { ...ctx, before: { focusMs: 0, tasks: 7 }, similar: [...pool, { task: plain, score: 1 }, { task: stepped, score: 1 }] }), null);
});

test('findFor: longest run on a weekday (not while eased), and more focus than the same day last week', () => {
  const build = () => {
    const st = emptyState();
    for (const day of ['2026-10-28', '2026-11-04', '2026-11-11']) addFocus(st, dayAt(day, 10), 20); // Wednesdays
    for (const day of ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16']) addFocus(st, dayAt(day, 10), 45); // Mondays
    return st;
  };
  const st = build();
  assert.deepEqual(finish(st, focusRec(nov(18, 10), 30)), { type: 'weekday', tier: 2, text: 'Your longest run on a Wednesday.' });
  const easedSt = build();
  assert.deepEqual(finish(easedSt, focusRec(nov(18, 10), 30), { eased: true }), { type: 'weekago', tier: 1, text: 'More focus time today than last Wednesday.' });
  const less = build();
  assert.equal(finish(less, focusRec(nov(18, 10), 19)), null, 'under last Wednesday, and not the longest Wednesday');
});

test('findFor: most focus in a day since an earlier day, said when the total passes it and not again', () => {
  // Lengths are chosen so that no run here crosses an hour mark.
  const build = (withBigDay) => {
    const st = emptyState();
    if (withBigDay) addFocus(st, nov(9, 10), 60);
    for (let d = 12; d <= 16; d++) addFocus(st, nov(d, 10), 25);
    return st;
  };
  const st = build(true);
  assert.equal(finish(st, focusRec(nov(18, 10), 15)), null, '15 minutes passes no earlier day');
  assert.deepEqual(finish(st, focusRec(nov(18, 11), 15)), { type: 'daytotal', tier: 2, text: 'Most focus time in a day since 9 Nov.' });
  addTask(st, nov(18, 11, 10), 3, 'Chore a');
  addTask(st, nov(18, 11, 20), 3, 'Chore b');
  addTask(st, nov(18, 11, 30), 3, 'Chore c');
  assert.equal(finish(st, focusRec(nov(18, 12), 5)), null, 'already past those days: nothing new to say');
  const noBig = build(false);
  finish(noBig, focusRec(nov(18, 10), 15));
  assert.deepEqual(finish(noBig, focusRec(nov(18, 11), 15)), { type: 'daytotal', tier: 2, text: 'Most focus time in one day on record.' });
  const four = emptyState();
  for (let d = 13; d <= 16; d++) addFocus(four, nov(d, 10), 25);
  assert.equal(finish(four, focusRec(nov(18, 10), 22)).type, 'hours'); // 122 minutes in total
  assert.equal(finish(four, focusRec(nov(18, 11), 8)), null, 'four earlier days are too few to call it');
});

/** Replay the example data in the order it was logged, working out each find as the app would have. */
function replayDemo() {
  const src = emptyState();
  addDemo(src, NOW);
  const st = emptyState();
  for (const h of src.habits.values()) st.habits.set(h.id, h);
  const ticks = [...src.checks.values()].sort((a, b) => a.at - b.at);
  const recs = timers(src).sort((a, b) => a.end - b.end);
  let i = 0;
  const out = [];
  for (const rec of recs) {
    while (i < ticks.length && ticks[i].at <= rec.end) st.checks.set(ticks[i].id, ticks[i++]);
    st.rev++;
    const { find, target, pattern, ...plain } = rec;
    const res = saveFinished(st, { ...plain, target }, rec.end);
    out.push({ rec: res.rec, find: res.find, pattern: res.pattern });
  }
  return { st, out };
}

test('findFor over the example data: roughly half of the timers end with no find', () => {
  const { out } = replayDemo();
  assert.ok(out.length >= 80, `${out.length} timers`);
  const none = out.filter((x) => !x.find).length / out.length;
  assert.ok(none >= 0.4 && none <= 0.65, `${Math.round(none * 100)}% of ${out.length} timers had no find`);
  const rare = out.filter((x) => x.find && x.find.tier >= 3).length / out.length;
  assert.ok(rare > 0 && rare <= 0.15, `${Math.round(rare * 100)}% were tier 3`);
});

test('findFor over the example data: no kind repeats within three timers below tier 3, and one tier-3 find a day at most', () => {
  const { out } = replayDemo();
  const perDay = new Map();
  out.forEach((x, i) => {
    if (!x.find) return;
    if (x.find.tier >= 3) {
      const d = dayKey(x.rec.end);
      perDay.set(d, (perDay.get(d) || 0) + 1);
      return;
    }
    const recent = out.slice(Math.max(0, i - 3), i).map((y) => y.find && y.find.type);
    // A tier-3 find shown at tier 2 (the second of a day) is exempt, like any tier-3 find.
    const demoted = out.slice(0, i).some((y) => y.find && y.find.tier >= 3 && dayKey(y.rec.end) === dayKey(x.rec.end));
    if (!demoted) assert.ok(!recent.includes(x.find.type), `"${x.find.text}" repeats a "${x.find.type}" find within three timers`);
  });
  for (const [d, n] of perDay) assert.equal(n, 1, `${n} tier-3 finds on ${d}`);
});

test('findFor over the example data: every find is true of the log it came from', () => {
  const { out } = replayDemo();
  const runsBefore = (rec) => out.map((x) => x.rec).filter((r) => r.kind === 'focus' && r.end < rec.end);
  for (const { rec, find } of out) {
    if (!find) continue;
    if (find.text === 'Your longest focus run on record.' || /^Longest of your \d+ focus runs so far\.$/.test(find.text)) {
      assert.ok(runsBefore(rec).every((r) => r.ms < rec.ms), `${find.text} (${rec.id})`);
    }
    const hours = /^(\d+) hours? of focus in total\.$/.exec(find.text);
    if (hours) {
      const total = runsBefore(rec).reduce((s, r) => s + r.ms, 0);
      assert.ok(total < Number(hours[1]) * HOUR && total + rec.ms >= Number(hours[1]) * HOUR, find.text);
    }
    const tasksDone = /^(\d+)(?:st|nd|rd|th) task finished\.$/.exec(find.text);
    if (tasksDone) assert.equal(out.filter((x) => x.rec.kind === 'task' && x.rec.end <= rec.end).length, Number(tasksDone[1]), find.text);
  }
});

test('findFor: "Second day in a row with a timer" is only said on the second day', () => {
  const st = emptyState();
  stampFlag(st, 'dip:on', nov(12, 8));
  const firstOfDay = [];
  for (let d = 12; d <= 14; d++) {
    for (let k = 0; k < 4; k++) {
      const res = doFocus(st, nov(d, 10 + k), 10 + k);
      if (k === 0) firstOfDay.push({ day: key(d), eased: res.wasEased, text: res.find ? res.find.text : null });
    }
  }
  assert.equal(firstOfDay[1].text, 'Second day in a row with a timer.', 'the 13th is the second day');
  assert.equal(firstOfDay[2].eased, true);
  assert.notEqual(firstOfDay[2].text, 'Second day in a row with a timer.', 'the 14th is the third day in a row');
});

test('findFor: "Second day in a row with a timer" needs a timer yesterday', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  stampFlag(st, 'dip:on', nov(12, 8));
  addFocus(st, nov(6, 10), 10); // the week before, so Saturday is only the second active day of its week
  tick(st, 'g', key(13), nov(13, 18)); // yesterday: one tick, no timer
  const res = doFocus(st, nov(14, 10), 6);
  assert.equal(timers(st).filter((r) => dayKey(r.end) === key(13)).length, 0);
  assert.equal(res.find, null, `got "${res.find && res.find.text}"`);
});

test('findFor: "longest on record" agrees with the board on the same card', () => {
  const st = emptyState();
  for (let d = 1; d <= 6; d++) addFocus(st, nov(d, 10), 20 + d);
  addFocus(st, nov(7, 10), 90, { edited: 1 }); // a run whose end was corrected: still on the all-time board
  const res = doFocus(st, nov(9, 10), 40);
  const card = focusResult(st, res.rec, res.rec.end);
  const findSaysLongest = Boolean(res.find) && /longest focus run on record/i.test(res.find.text);
  const boardSaysOtherwise = /^(2nd|3rd) longest of \d+ on record\.$/.test(card.placing);
  assert.ok(!(findSaysLongest && boardSaysOtherwise), `find: "${res.find && res.find.text}", placing: "${card.placing}"`);
});

test('findFor: "Fastest of your N tasks of this kind" is only said of the fastest', () => {
  const st = emptyState();
  for (let i = 0; i < 40; i++) addTask(st, at(2026, 9, 1 + i, 10), i === 2 ? 5 : 12 + (i % 4), 'Reply to emails'); // the third took 5 minutes
  const res = doTask(st, at(2026, 10, 12, 10), 10, 'Reply to emails');
  const faster = tasks(st).filter((t) => t.ms < res.rec.ms).length;
  assert.equal(faster, 1);
  assert.ok(!res.find || res.find.type !== 'record', `41 tasks of this kind, one of them faster, and the find is "${res.find && res.find.text}" (tier ${res.find && res.find.tier})`);
});

// ------------------------------------------------------------------ checkFeedback

test('checkFeedback: an ordinary tick is tier 0 and ends with the rolling count', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(16, 8));
  tick(st, 'g', key(16), nov(16, 19));
  tick(st, 'g', key(17), nov(17, 19));
  tick(st, 'g', TODAY, NOW);
  assert.deepEqual(checkFeedback(st, gym, TODAY, NOW), { tier: 0, text: 'Gym checked. 3 of last 3.' });
});

test('checkFeedback: the first tick after an empty due day is tier 1 and names the last ticked day', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(10, 8));
  for (const d of [10, 11, 12, 13]) tick(st, 'g', key(d), nov(d, 19));
  tick(st, 'g', TODAY, NOW);
  // 14th and 15th empty and counted, 16th and 17th left out as a gap: 10th to 13th and today, of seven.
  assert.deepEqual(checkFeedback(st, gym, TODAY, NOW), { tier: 1, text: 'Gym checked. First since Fri 13 Nov. 5 of last 7.' });
});

test('checkFeedback: an excused day in between is not a miss', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(16, 8));
  tick(st, 'g', key(16), nov(16, 19));
  tick(st, 'g', key(17), nov(17, 19), 2);
  tick(st, 'g', TODAY, NOW);
  assert.deepEqual(checkFeedback(st, gym, TODAY, NOW), { tier: 0, text: 'Gym checked. 2 of last 2.' });
});

test('checkFeedback: after a long absence only its first two days count, and the tick is still a return', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
  for (let i = 0; i < 7; i++) tick(st, 'g', addDays('2026-10-26', i), dayAt(addDays('2026-10-26', i), 19));
  tick(st, 'g', TODAY, NOW); // 16 empty days before it: 2nd to 17th Nov
  // Today, then the 3rd and 2nd (empty, counted), then five ticked days: 6 of 8, not 1 of 8.
  const valueOf = (id, d) => checkValue(st, id, d);
  const sum = habitSummary(gym, valueOf, TODAY, { inGap: gapTest(st, NOW) });
  assert.deepEqual([sum.done, sum.of], [6, 8]);
  // The count was 6 of 8 before the tick as well (a ticked day dropped out of
  // the eight as today came in), so the toast does not repeat it.
  assert.deepEqual(checkFeedback(st, gym, TODAY, NOW), { tier: 1, text: 'Gym checked. First since Sun 1 Nov.' });
});

test('checkFeedback: the last of several due habits today is tier 1', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(17, 8));
  const cls = addHabit(st, 'c', 'Stats lecture', MWF, nov(17, 8));
  tick(st, 'g', key(17), nov(17, 19));
  tick(st, 'c', TODAY, nov(18, 11));
  assert.deepEqual(checkFeedback(st, cls, TODAY, nov(18, 11)), { tier: 0, text: 'Stats lecture checked.' });
  tick(st, 'g', TODAY, NOW);
  assert.deepEqual(checkFeedback(st, gym, TODAY, NOW), { tier: 1, text: 'Gym checked. That is all of today’s. 2 of last 2.' });
  const solo = emptyState();
  const only = addHabit(solo, 'g', 'Gym', EVERY, nov(17, 8));
  tick(solo, 'g', key(17), nov(17, 19));
  tick(solo, 'g', TODAY, NOW);
  assert.equal(checkFeedback(solo, only, TODAY, NOW).tier, 0, 'a single habit is not "all of today’s"');
});

test('checkFeedback: the count shown is never zero', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, at(2026, 9, 1, 8));
  for (let d = 1; d <= 17; d++) addFocus(st, nov(d, 10), 10); // using the app every day, gym boxes left empty
  tick(st, 'g', '2026-10-20', NOW); // fills in a box from four weeks ago on the 12-week grid
  const fb = checkFeedback(st, gym, '2026-10-20', NOW);
  assert.doesNotMatch(fb.text, /\b0 of\b/, fb.text);
});

test('checkFeedback: the days between setting a habit up and the first entry are an absence like any other', () => {
  // Set up on the 1st, nothing entered, first tick 17 days later.
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  tick(st, 'g', TODAY, NOW);
  // The same absence after one tick on the 1st costs two boxes.
  const st2 = emptyState();
  const gym2 = addHabit(st2, 'g', 'Gym', EVERY, at(2026, 10, 31, 8));
  tick(st2, 'g', key(1), nov(1, 19));
  tick(st2, 'g', TODAY, NOW);
  assert.equal(checkFeedback(st2, gym2, TODAY, NOW).text, 'Gym checked. First since Sun 1 Nov. 2 of last 4.');
  // Before the first entry ever there is nothing to count: one box, so no count is shown.
  assert.equal(checkFeedback(st, gym, TODAY, NOW).text, 'Gym checked.');
});

// ------------------------------------------------------------------ openBoxes

test('openBoxes: empty due boxes of the last seven days, oldest first; not today, not done, excused, off-days or archived habits', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  const cls = addHabit(st, 'c', 'Stats lecture', MWF, nov(1, 8));
  addHabit(st, 'old', 'Flute', EVERY, nov(1, 8), { archived: true });
  for (let d = 9; d <= 17; d++) addFocus(st, nov(d, 10), 10);
  tick(st, 'g', key(12), nov(12, 19));
  tick(st, 'g', key(13), nov(13, 19), 2);
  tick(st, 'c', key(13), nov(13, 19));
  const got = openBoxes(st, NOW).map((x) => `${x.habit.id}@${x.day.slice(8)}`);
  assert.deepEqual(got, ['g@11', 'c@11', 'g@14', 'g@15', 'g@16', 'c@16', 'g@17']);
  assert.equal(openBoxes(st, NOW)[0].habit, gym);
  assert.equal(cls.days[3], true);
});

test('openBoxes: days before the habit existed and days in a gap are not offered', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(15, 8));
  for (let d = 9; d <= 17; d++) addFocus(st, nov(d, 10), 10);
  assert.deepEqual(openBoxes(st, NOW).map((x) => x.day), [key(16), key(17)], 'not the day it was set up, nor any day before');
  const away = emptyState();
  addHabit(away, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
  addFocus(away, nov(8, 10), 10); // then nine empty days: the 9th and 10th count but are more than a week back
  assert.deepEqual(openBoxes(away, NOW), []);
  const short = emptyState();
  addHabit(short, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
  for (let d = 9; d <= 13; d++) tick(short, 'g', key(d), nov(d, 19)); // ticked every day to the 13th, then four empty days
  assert.deepEqual(openBoxes(short, NOW).map((x) => x.day), [key(14), key(15)], 'only the first two days of an absence are offered');
  assert.deepEqual(openBoxes(emptyState(), NOW), []);
});

// ------------------------------------------------------------------ the week

/** A log with one ten-minute run on each of the given days. */
function activeOn(...days) {
  const st = emptyState();
  for (const d of days) addFocus(st, dayAt(d, 10), 10);
  return st;
}

test('week: seven cells from Monday, today and the future marked', () => {
  const wk = week(emptyState(), NOW);
  assert.deepEqual(wk.cells.map((c) => c.day), [16, 17, 18, 19, 20, 21, 22].map(key));
  assert.deepEqual(wk.cells.map((c) => c.today), [false, false, true, false, false, false, false]);
  assert.deepEqual(wk.cells.map((c) => c.future), [false, false, false, true, true, true, true]);
  assert.deepEqual({ active: wk.active, made: wk.made, reachable: wk.reachable, weeksMade: wk.weeksMade }, { active: 0, made: false, reachable: true, weeksMade: 0 });
  assert.equal(WEEK_TARGET, 3);
});

test('week: three active days make the week, and it joins the lifetime count', () => {
  const two = week(activeOn(key(16), key(17)), NOW);
  assert.deepEqual({ active: two.active, made: two.made, weeksMade: two.weeksMade }, { active: 2, made: false, weeksMade: 0 });
  const three = week(activeOn(key(16), key(17), key(18)), NOW);
  assert.deepEqual({ active: three.active, made: three.made, weeksMade: three.weeksMade }, { active: 3, made: true, weeksMade: 1 });
  const earlier = week(activeOn(key(2), key(4), key(6), key(9), key(10), key(16)), NOW); // 3 in the week of the 2nd, 2 in the week of the 9th
  assert.deepEqual({ active: earlier.active, made: earlier.made, weeksMade: earlier.weeksMade }, { active: 1, made: false, weeksMade: 1 });
});

test('week: a week counts by its own Monday to Sunday, across a month and a year end', () => {
  // Mon 28 Dec 2026 to Sun 3 Jan 2027.
  const st = activeOn('2026-12-28', '2026-12-31', '2027-01-03', '2027-01-04');
  const wk = week(st, at(2027, 1, 3, 12));
  assert.equal(wk.cells[0].day, '2026-12-28');
  assert.equal(wk.cells[6].day, '2027-01-03');
  assert.deepEqual({ active: wk.active, made: wk.made, weeksMade: wk.weeksMade }, { active: 3, made: true, weeksMade: 1 });
});

test('week: a running timer past two minutes counts today', () => {
  const st = activeOn(key(16), key(17));
  assert.equal(week(st, NOW).made, false);
  const live = week(st, NOW, { liveToday: true });
  assert.deepEqual({ active: live.active, made: live.made, weeksMade: live.weeksMade }, { active: 3, made: true, weeksMade: 1 });
  assert.equal(week(st, NOW).made, false, 'and the two answers are kept apart');
});

test('week: reachable until fewer days are left than the week still needs', () => {
  assert.equal(week(emptyState(), nov(20, 12)).reachable, true, 'Friday, nothing yet: Fri, Sat, Sun');
  assert.equal(week(emptyState(), nov(21, 12)).reachable, false, 'Saturday, nothing yet');
  assert.equal(week(activeOn(key(16)), nov(21, 12)).reachable, true, 'Saturday with one day in');
  assert.equal(week(activeOn(key(16)), nov(22, 12)).reachable, false, 'Sunday with one day in');
  assert.equal(week(activeOn(key(16), key(22)), nov(22, 12)).reachable, false, 'Sunday, two days in, today already counted');
});

test('weekLine: each state of the week has its own line', () => {
  const line = (days, now = NOW, opts) => weekLine(week(activeOn(...days), now, opts));
  assert.equal(line([]), 'Three active days make the week. Today would be the first.');
  assert.equal(line([key(16)]), '1 of 3 active days this week. Today would be the second.');
  assert.equal(line([key(18)]), '1 of 3 active days this week. 2 more make the week.');
  assert.equal(line([key(16), key(17)]), '2 of 3 active days this week. Today would make the week.');
  assert.equal(line([key(16), key(18)]), '2 of 3 active days this week. One more makes the week.');
  assert.equal(line([key(16), key(17), key(18)]), 'Week made: 3 active days.');
  assert.equal(line([key(16), key(17), key(18), key(19)], nov(19, 12)), 'Week made, and 4 active days so far.');
  assert.equal(line([key(16), key(17)], NOW, { liveToday: true }), 'Week made: 3 active days.');
  // A week that can no longer reach three shows its days and no target.
  assert.equal(line([], nov(21, 12)), 'Today would be the first active day this week.');
  assert.equal(line([key(16)], nov(22, 12)), 'Today would be active day 2 this week.');
  assert.equal(line([key(22)], nov(22, 12)), '1 active day this week.');
  assert.equal(line([key(16), key(22)], nov(22, 12)), '2 active days this week.');
});

test('weekLine: for every week there can be, the line has no zero count and never says what is lacking', () => {
  const days = [16, 17, 18, 19, 20, 21, 22].map(key);
  for (let t = 0; t < 7; t++) {
    for (let mask = 0; mask < 1 << (t + 1); mask++) {
      const on = days.filter((_, i) => i <= t && mask & (1 << i));
      const wk = week(activeOn(...on), dayAt(days[t], 12));
      const line = weekLine(wk);
      assert.equal(wk.active, on.length);
      assert.doesNotMatch(line, /\b0\b|\bno\b|\bnone\b|missed|behind|short|only/i, `${on.join(',')} on ${days[t]}: ${line}`);
      assert.equal(wk.made, on.length >= 3);
      if (wk.made) assert.match(line, /^Week made/);
      if (!wk.reachable) assert.doesNotMatch(line, /of 3|make/, `a week out of reach names no target: ${line}`);
    }
  }
});

test('week: weeksMade never goes down as timers and ticks are added', () => {
  const rand = rng(11);
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, at(2026, 9, 1, 8));
  let made = 0;
  for (let i = 0; i < 300; i++) {
    const day = addDays('2026-09-01', Math.floor(rand() * 84));
    const roll = rand();
    if (roll < 0.4) addFocus(st, dayAt(day, 6 + Math.floor(rand() * 16)), 1 + rand() * 30);
    else if (roll < 0.7) addTask(st, dayAt(day, 6 + Math.floor(rand() * 16)), 1 + rand() * 30, 'Essay');
    else {
      // A box is only ever filled in here, never changed: done or "didn't apply" on an empty box.
      const box = addDays(day, -Math.floor(rand() * 3));
      if (!st.checks.has(`g@${box}`)) tick(st, 'g', box, dayAt(day, 20), rand() < 0.8 ? 1 : 2);
    }
    const now = week(st, NOW).weeksMade;
    assert.ok(now >= made, `step ${i}: ${made} -> ${now}`);
    made = now;
  }
  assert.ok(made >= 8, `${made} weeks made by the end`);
  assert.equal(week(st, at(2027, 6, 1, 12)).weeksMade, made, 'and it is the same count months later');
});

// ------------------------------------------------------------------ lastWeekRecap

test('lastWeekRecap: totals for last week, Monday to Sunday', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addFocus(st, nov(8, 10), 99); // the Sunday before: not last week
  addFocus(st, nov(9, 10), 30);
  addFocus(st, nov(9, 12), 45);
  addTask(st, nov(11, 10), 20, 'Essay');
  tick(st, 'g', key(13), nov(13, 19));
  tick(st, 'g', key(14), nov(14, 19), 2);
  addFocus(st, nov(16, 10), 77); // this week
  assert.deepEqual(lastWeekRecap(st, NOW), { monday: key(16), activeDays: 3, focusMs: 75 * MIN, bestRunMs: 45 * MIN, tasks: 1, checks: 1 });
});

test('lastWeekRecap: no recap of a week with fewer than two active days', () => {
  const st = emptyState();
  assert.equal(lastWeekRecap(st, NOW), null);
  addFocus(st, nov(9, 10), 30);
  addFocus(st, nov(9, 12), 30);
  assert.equal(lastWeekRecap(st, NOW), null, 'one active day');
  addTask(st, nov(15, 10), 5, 'Essay');
  assert.equal(lastWeekRecap(st, NOW).activeDays, 2);
});

// ------------------------------------------------------------------ longStretch

test('longStretch: four timers back to back', () => {
  const st = emptyState();
  const now = nov(18, 12, 5);
  addFocus(st, nov(18, 12, 0), 20); // 11:40 to 12:00
  addTask(st, nov(18, 11, 35), 20, 'Essay'); // 11:15 to 11:35
  addFocus(st, nov(18, 11, 5), 20); // 10:45 to 11:05
  assert.equal(longStretch(st, now), false, 'three timers, one hour');
  addTask(st, nov(18, 10, 30), 20, 'Essay'); // 10:10 to 10:30, a 15-minute break after it
  assert.equal(longStretch(st, now), true);
});

test('longStretch: a break of more than 15 minutes ends the chain, and so does 15 minutes since the last stop', () => {
  const st = emptyState();
  addFocus(st, nov(18, 12, 0), 20);
  addTask(st, nov(18, 11, 35), 20, 'Essay');
  addFocus(st, nov(18, 11, 5), 20);
  addTask(st, nov(18, 10, 29), 20, 'Essay'); // a 16-minute break after it
  assert.equal(longStretch(st, nov(18, 12, 5)), false);
  const st2 = emptyState();
  for (let i = 0; i < 4; i++) addFocus(st2, nov(18, 9 + i, 0), 50);
  assert.equal(longStretch(st2, nov(18, 12, 15)), true);
  assert.equal(longStretch(st2, nov(18, 12, 16)), false, '16 minutes after the last stop the stretch is over');
});

test('longStretch: two hours of timers, however few', () => {
  const st = emptyState();
  addFocus(st, nov(18, 12, 0), 120);
  assert.equal(longStretch(st, nov(18, 12, 10)), true);
  const st2 = emptyState();
  addFocus(st2, nov(18, 12, 0), 119);
  assert.equal(longStretch(st2, nov(18, 12, 10)), false);
  assert.equal(longStretch(emptyState(), NOW), false);
});

test('longStretch: a focus run inside a task does not break the chain', () => {
  const st = emptyState();
  addFocus(st, nov(18, 9, 28), 20); // 09:08 to 09:28
  addTask(st, nov(18, 9, 55), 25, 'Reply to emails'); // 09:30 to 09:55
  addTask(st, nov(18, 12, 0), 60, 'Essay', { start: nov(18, 10, 0), pausedMs: 60 * MIN }); // 10:00 to 12:00
  addFocus(st, nov(18, 11, 30), 30); // 11:00 to 11:30, during the essay
  // Four timers since 09:08 with breaks of two and five minutes.
  assert.equal(longStretch(st, nov(18, 12, 5)), true);
});

test('longStretch: a task and the focus run inside it are not two hours', () => {
  const st = emptyState();
  addTask(st, nov(18, 11, 5), 65, 'Essay'); // 10:00 to 11:05
  addFocus(st, nov(18, 11, 4), 60); // 10:04 to 11:04
  assert.equal(longStretch(st, nov(18, 11, 6)), false);
});

// ------------------------------------------------------------------ withinReach

test('withinReach: nothing before the first timer', () => {
  assert.equal(withinReach(emptyState(), NOW), null);
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  tick(st, 'g', TODAY, NOW);
  assert.equal(withinReach(st, NOW), null);
});

/** One run on Monday of this week: the only thing in reach can be the hour mark. */
function oneRun(minutes) {
  const st = emptyState();
  addFocus(st, nov(16, 10), minutes);
  return st;
}

test('withinReach: the hour mark qualifies up to 30 minutes away, and up to 15 when eased', () => {
  assert.deepEqual(withinReach(oneRun(40), NOW), { minutes: 20, order: 1, text: '20 min more focus reaches 1 hour in total.' });
  assert.equal(withinReach(oneRun(30), NOW).text, '30 min more focus reaches 1 hour in total.');
  assert.equal(withinReach(oneRun(29), NOW), null, '31 minutes away');
  assert.equal(withinReach(oneRun(40), NOW, { eased: true }), null, '20 minutes away is too far when eased');
  assert.equal(withinReach(oneRun(45), NOW, { eased: true }).text, '15 min more focus reaches 1 hour in total.');
  assert.equal(withinReach(oneRun(44), NOW, { eased: true }), null, '16 minutes away');
  assert.equal(withinReach(oneRun(115), NOW).text, '5 min more focus reaches 2 hours in total.');
});

test('withinReach: the smallest cost named is two minutes, the shortest run that is saved', () => {
  assert.equal(withinReach(oneRun(58), NOW).text, '2 min more focus reaches 1 hour in total.');
  assert.equal(withinReach(oneRun(58.5), NOW).text, '2 min more focus reaches 1 hour in total.');
  assert.equal(withinReach(oneRun(59.5), NOW).text, '2 min more focus reaches 1 hour in total.');
  assert.equal(withinReach(oneRun(57.6), NOW).text, '3 min more focus reaches 1 hour in total.', 'rounded up: 2 minutes would fall 24 seconds short');
});

test('withinReach: passing yesterday, with a minute to spare', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 5);
  addFocus(st, nov(17, 10), 12);
  assert.equal(withinReach(st, NOW).text, '13 min more focus today passes yesterday’s 12 min.');
  addFocus(st, nov(18, 10), 4);
  assert.equal(withinReach(st, NOW).text, '9 min more focus today passes yesterday’s 12 min.');
  addFocus(st, nov(18, 11), 8);
  const after = withinReach(st, NOW);
  assert.ok(!after || !/yesterday/.test(after.text), 'already level with yesterday: nothing to pass');
});

test('withinReach: yesterday is out of reach when it would take more than the cap', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 35); // keeps the hour mark far away
  addFocus(st, nov(17, 10), 29);
  assert.equal(withinReach(st, NOW).text, '30 min more focus today passes yesterday’s 29 min.');
  assert.equal(withinReach(st, NOW, { eased: true }), null);
  const far = emptyState();
  addFocus(far, nov(9, 10), 35);
  addFocus(far, nov(17, 10), 30);
  assert.equal(withinReach(far, NOW), null, 'a strong yesterday is not shown as a deficit');
});

test('withinReach: third place on this week’s board, and an open board', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 100); // last week; total is now 100 min
  addFocus(st, nov(16, 9), 10);
  addFocus(st, nov(16, 10), 8);
  addFocus(st, nov(16, 11), 6); // total 124 min; Tuesday empty, so no "yesterday" line; one active day
  assert.deepEqual(withinReach(st, NOW), { minutes: 7, order: 3, text: 'A 7 min focus run takes 3rd this week.' });
  const open = emptyState();
  addFocus(open, nov(9, 10), 62);
  addTask(open, nov(16, 10), 20, 'Essay');
  assert.deepEqual(withinReach(open, NOW), { minutes: 2, order: 3, text: 'The top spot on this week’s board is open. The next focus run takes it.' });
  const twoRuns = emptyState();
  addFocus(twoRuns, nov(9, 10), 62);
  addFocus(twoRuns, nov(16, 9), 10);
  addFocus(twoRuns, nov(16, 10), 8);
  assert.equal(withinReach(twoRuns, NOW), null, 'with one or two runs on the board there is no board line');
});

test('withinReach: making the week comes first when today is the third day', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 62);
  addFocus(st, nov(16, 10), 10);
  addFocus(st, nov(17, 10), 3);
  assert.deepEqual(withinReach(st, NOW), { minutes: 2, order: 0, text: 'A 2 min timer today makes the week.' });
  assert.equal(withinReach(st, NOW, { liveToday: true }).text, '4 min more focus today passes yesterday’s 3 min.', 'a running timer has already made it');
  addFocus(st, nov(18, 10), 2);
  assert.doesNotMatch(withinReach(st, NOW).text, /makes the week/);
});

test('withinReach: the cheapest candidate wins', () => {
  const st = emptyState();
  addFocus(st, nov(9, 10), 50);
  addFocus(st, nov(16, 9), 20);
  addFocus(st, nov(16, 10), 18);
  addFocus(st, nov(16, 11), 16); // total 104: 16 to two hours; third place costs 17; Monday only
  assert.equal(withinReach(st, NOW).text, '16 min more focus reaches 2 hours in total.');
  addFocus(st, nov(17, 10), 9); // yesterday 9: passing it costs 10; total 113: 7 to two hours
  assert.equal(withinReach(st, NOW).text, 'A 2 min timer today makes the week.');
  addFocus(st, nov(18, 9), 2); // today active: week made; total 115
  assert.equal(withinReach(st, NOW).text, '5 min more focus reaches 2 hours in total.');
});

test('withinReach: the minutes it names are enough to get there', () => {
  const st = emptyState();
  addFocus(st, nov(16, 10), 57.6); // 2 min 24 s short of an hour
  const reach = withinReach(st, NOW);
  const named = Number(/^(\d+) min more focus reaches 1 hour/.exec(reach.text)[1]);
  addFocus(st, nov(18, 15), named);
  assert.ok(totals(st).focusMs >= HOUR, `"${reach.text}" but after ${named} min the total line reads "${totalLine(st)}"`);
});

// ------------------------------------------------------------------ todayLine, statusLine, queued

test('todayLine: plain totals for today, and nothing when there are none', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addHabit(st, 'c', 'Stats lecture', MWF, nov(1, 8));
  addFocus(st, nov(17, 10), 30);
  assert.equal(todayLine(st, NOW), '');
  addFocus(st, nov(18, 9), 52);
  assert.equal(todayLine(st, NOW), 'Today: 52 min of focus.');
  addFocus(st, nov(18, 11), 60);
  addTask(st, nov(18, 12), 20, 'Essay');
  assert.equal(todayLine(st, NOW), 'Today: 1 h 52 min of focus across 2 runs, 1 task.');
  addTask(st, nov(18, 13), 20, 'Essay');
  tick(st, 'g', TODAY, NOW);
  assert.equal(todayLine(st, NOW), 'Today: 1 h 52 min of focus across 2 runs, 2 tasks, 1 of 2 habits.');
});

test('statusLine 1: an empty log', () => {
  assert.equal(statusLine(emptyState(), NOW, { focusTargetMs: 5 * MIN, patternReady: true }), 'Nothing logged yet. Your first timer sets the first time to beat.');
});

test('statusLine 2: back after three or more days comes before everything else', () => {
  const st = emptyState();
  addFocus(st, nov(13, 10), 58); // two minutes from an hour: something is in reach
  addFocus(st, nov(14, 10), 0.5); // and a 30-second run that does not count as activity
  assert.equal(daysAway(st, NOW), 4);
  assert.ok(withinReach(st, NOW));
  assert.equal(statusLine(st, NOW, { focusTargetMs: 5 * MIN, patternReady: true }), 'First target: 5 min. Nothing to catch up on.');
  assert.equal(statusLine(st, NOW, { focusTargetMs: 2 * MIN }), 'First target: 2 min. Nothing to catch up on.');
  assert.equal(statusLine(st, NOW, {}), 'First target: 5 min. Nothing to catch up on.', 'no target passed (a run is going): the default');
  assert.equal(statusLine(st, nov(17, 12), { focusTargetMs: 5 * MIN }), 'First target: 5 min. Nothing to catch up on.', 'three days');
  assert.doesNotMatch(statusLine(st, nov(16, 12), { focusTargetMs: 5 * MIN }), /catch up/, 'two days is a weekend');
});

test('statusLine 3: after a long unbroken stretch it only states today’s total', () => {
  const st = emptyState();
  addFocus(st, nov(17, 10), 30);
  addFocus(st, nov(18, 13, 50), 125); // two hours, just stopped
  assert.equal(statusLine(st, NOW, { focusTargetMs: 20 * MIN, patternReady: true }), 'Today: 2 h 5 min of focus.');
});

test('statusLine 4: a waiting pattern comes before anything within reach', () => {
  const st = oneRun(40);
  assert.equal(statusLine(st, NOW, { focusTargetMs: 20 * MIN, patternReady: true }), 'A pattern from your log is ready. It shows after your next finished timer.');
  assert.equal(statusLine(st, NOW, { focusTargetMs: 20 * MIN }), '20 min more focus reaches 1 hour in total.');
});

test('statusLine 5: what is within reach, with the eased cap applied', () => {
  const st = oneRun(40);
  addFocus(st, nov(18, 10), 3);
  assert.equal(statusLine(st, NOW, {}), '17 min more focus reaches 1 hour in total.');
  assert.equal(statusLine(st, NOW, { eased: true }), 'Today: 3 min of focus.');
});

test('statusLine 6: nothing today and nothing in reach gives the first target', () => {
  const st = oneRun(20);
  assert.equal(withinReach(st, NOW), null);
  assert.equal(statusLine(st, NOW, { focusTargetMs: 12 * MIN }), 'Nothing logged today yet. First target: 12 min.');
  assert.equal(statusLine(st, NOW, {}), 'Nothing logged today yet.');
});

test('statusLine 7: today’s totals once something is logged', () => {
  const st = oneRun(20);
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addTask(st, nov(18, 10), 25, 'Essay');
  assert.equal(statusLine(st, NOW, { focusTargetMs: 12 * MIN }), 'Today: 1 task.');
  const ticked = oneRun(20);
  addHabit(ticked, 'g', 'Gym', EVERY, nov(1, 8));
  tick(ticked, 'g', key(17), NOW); // yesterday's box, ticked today
  assert.equal(statusLine(ticked, NOW, { focusTargetMs: 12 * MIN }), 'Today has its first entry.');
});

test('statusLine: it does not say "Nothing logged today yet" when a task was logged today', () => {
  const st = emptyState();
  addFocus(st, nov(10, 10), 45);
  addFocus(st, nov(16, 10), 40);
  addTask(st, nov(18, 10), 1.5, 'Reply to emails'); // 90 seconds: saved by the app (20 s or more)
  assert.equal(todayLine(st, NOW), 'Today: 1 task.');
  assert.doesNotMatch(statusLine(st, NOW, { focusTargetMs: 8 * MIN }), /Nothing logged today/);
});

test('statusLine: it is never empty', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  addFocus(st, nov(18, 3, 50), 130); // ends 03:50: the 17th
  const now = nov(18, 4, 2);
  tick(st, 'g', key(17), now); // yesterday's box, ticked at 04:02
  assert.equal(activeToday(st, now), true);
  assert.notEqual(statusLine(st, now, { focusTargetMs: 8 * MIN }), '');
});

test('queued: the task queued for next time is kept for three days', () => {
  const st = emptyState();
  assert.equal(queued(st, NOW), null);
  for (let d = 10; d <= 22; d++) addFocus(st, nov(d, 10), 10);
  setPlan(st, { desc: 'Chem lab report' }, NOW);
  assert.equal(queued(st, NOW), 'Chem lab report');
  assert.equal(queued(st, NOW + 3 * DAY), 'Chem lab report');
  assert.equal(queued(st, NOW + 3 * DAY + 1), null, 'dropped without comment');
  setPlan(st, null, NOW + 1000);
  assert.equal(queued(st, NOW + 2000), null);
  setPlan(st, { desc: '' }, NOW + 3000);
  assert.equal(queued(st, NOW + 4000), null);
});

test('queued: dropped at once after three or more days away', () => {
  const st = emptyState();
  addFocus(st, nov(14, 10), 10);
  setPlan(st, { desc: 'Chem lab report' }, nov(16, 9)); // queued on the 16th without starting anything
  assert.equal(queued(st, nov(17, 12)), 'Chem lab report', 'two days away');
  assert.equal(queued(st, nov(18, 12)), null, 'three days away, though queued two days ago');
});

// ------------------------------------------------------------------ patterns

const pat = (st, prefix, now = NOW) => patterns(st, now).find((p) => p.id.startsWith(prefix)) || null;

test('patterns: nothing from an empty or a small log', () => {
  assert.deepEqual(patterns(emptyState(), NOW), []);
  const st = emptyState();
  for (let d = 10; d <= 13; d++) addFocus(st, nov(d, 9), 40);
  for (let d = 14; d <= 17; d++) addFocus(st, nov(d, 19), 10);
  assert.deepEqual(patterns(st, NOW), []);
});

/** `m` morning runs and `e` evening runs, each on its own day. */
function timeOfDay(m, e, morningMin = 40, eveningMin = 20) {
  const st = emptyState();
  for (let i = 0; i < m; i++) addFocus(st, dayAt(addDays('2026-10-20', i), 9, 40), morningMin);
  for (let i = 0; i < e; i++) addFocus(st, dayAt(addDays('2026-11-01', i), 19, 40), eveningMin);
  return st;
}

test('patterns, time of day: five runs on each side and a 15% difference', () => {
  assert.deepEqual(pat(timeOfDay(5, 5), 'tod:'), {
    id: 'tod:morning:evening',
    kind: 'Time of day',
    text: 'Focus runs started in the morning last a median 40 min. Started in the evening: 20 min.',
    basis: '5 and 5 runs',
    helpful: true,
    strength: 50,
  });
  assert.equal(pat(timeOfDay(5, 4), 'tod:'), null, 'four evening runs');
  assert.equal(pat(timeOfDay(4, 5), 'tod:'), null, 'four morning runs');
  assert.equal(pat(timeOfDay(7, 5, 40, 34), 'tod:').basis, '7 and 5 runs', '15% apart');
  assert.equal(pat(timeOfDay(5, 5, 40, 35), 'tod:'), null, '12.5% apart');
  assert.equal(pat(timeOfDay(5, 5, 20, 40), 'tod:').id, 'tod:evening:morning', 'the longer side is named first');
});

test('patterns: edited runs, runs under two minutes and runs older than 120 days are left out', () => {
  const st = timeOfDay(5, 4);
  addFocus(st, nov(10, 19, 40), 20, { edited: 1 });
  addFocus(st, nov(11, 19, 40), 1.5);
  addFocus(st, at(2026, 7, 1, 19, 40), 20);
  assert.equal(pat(st, 'tod:'), null);
  addFocus(st, nov(12, 19, 40), 20);
  assert.ok(pat(st, 'tod:'));
});

test('patterns, order in the day: five first runs against five later ones', () => {
  const build = (days, firstMin, laterMin) => {
    const st = emptyState();
    for (let i = 0; i < days; i++) {
      const day = addDays('2026-11-02', i);
      addFocus(st, dayAt(day, 9, 40), firstMin);
      addFocus(st, dayAt(day, 11, 40), laterMin);
    }
    return st;
  };
  assert.deepEqual(pat(build(5, 40, 20), 'first:'), {
    id: 'first:first',
    kind: 'Order in the day',
    text: 'Your first focus run of a day lasts a median 40 min. Later runs: 20 min.',
    basis: '5 and 5 runs',
    helpful: true,
    strength: 50,
  });
  assert.equal(pat(build(4, 40, 20), 'first:'), null);
  assert.equal(pat(build(5, 20, 40), 'first:').text, 'Your later focus runs last a median 40 min. The first of the day: 20 min.');
  assert.equal(pat(build(5, 40, 35), 'first:'), null, '12.5% apart');
});

test('patterns, starting again: five short runs followed by another, 60% of them longer', () => {
  const build = (pairs, longerOnes) => {
    const st = emptyState();
    for (let i = 0; i < pairs; i++) {
      const day = addDays('2026-11-02', i);
      addFocus(st, dayAt(day, 9, 10), 6);
      addFocus(st, dayAt(day, 10, 0), i < longerOnes ? 25 : 4);
    }
    return st;
  };
  const p = pat(build(5, 5), 'restart');
  assert.equal(p.text, 'After a focus run under 10 minutes, your next run that day was longer 5 times out of 5.');
  assert.equal(p.basis, '5 short runs that were followed by another');
  assert.equal(pat(build(4, 4), 'restart'), null);
  assert.equal(pat(build(5, 3), 'restart').text, 'After a focus run under 10 minutes, your next run that day was longer 3 times out of 5.');
  assert.equal(pat(build(5, 2), 'restart'), null, '40% is not a pattern');
});

test('patterns, weekday: three weekdays with five runs each, and the best 15% over the rest', () => {
  const build = (perDay, mondayMin, wednesdays = true) => {
    const st = emptyState();
    for (let w = 0; w < perDay; w++) {
      addFocus(st, dayAt(addDays('2026-10-05', w * 7), 10), mondayMin); // Mondays
      addFocus(st, dayAt(addDays('2026-10-06', w * 7), 10), 20); // Tuesdays
      if (wednesdays) addFocus(st, dayAt(addDays('2026-10-07', w * 7), 10), 20); // Wednesdays
    }
    return st;
  };
  const p = pat(build(5, 40), 'wd:');
  assert.equal(p.id, 'wd:1');
  assert.equal(p.text, 'Monday is your longest-focus weekday: median 40 min a run. Other days: 20 min.');
  assert.equal(p.basis, '5 and 10 runs');
  assert.equal(pat(build(4, 40), 'wd:'), null, 'four runs a weekday');
  assert.equal(pat(build(5, 40, false), 'wd:'), null, 'only two weekdays');
  assert.equal(pat(build(5, 22), 'wd:'), null, '9% apart');
});

test('patterns, habit days: six days on each side', () => {
  const build = (on, off, onMin = 60, offMin = 30) => {
    const st = emptyState();
    addHabit(st, 'g', 'Gym', EVERY, at(2026, 10, 1, 8));
    for (let i = 0; i < on; i++) {
      const day = addDays('2026-10-20', i);
      addFocus(st, dayAt(day, 10), onMin);
      tick(st, 'g', day, dayAt(day, 19));
    }
    for (let i = 0; i < off; i++) addFocus(st, dayAt(addDays('2026-11-05', i), 10), offMin);
    return st;
  };
  assert.deepEqual(pat(build(6, 6), 'habit:'), {
    id: 'habit:g:up',
    kind: 'Habit days',
    text: 'On days with \'Gym\' checked you logged a median 1 h of focus. On other days: 30 min.',
    basis: '6 and 6 days',
    helpful: true,
    strength: 45,
  });
  assert.equal(pat(build(5, 6), 'habit:'), null);
  assert.equal(pat(build(6, 5), 'habit:'), null);
  const down = pat(build(6, 6, 30, 60), 'habit:');
  assert.equal(down.id, 'habit:g:down');
  assert.equal(down.helpful, false);
  assert.equal(down.text, 'On days without \'Gym\' you logged a median 1 h of focus. On days with it: 30 min.');
});

test('patterns, what ends a run: eight runs with a reason, the top one at 30% or more, and never "the work was done"', () => {
  const build = (reasons) => {
    const st = emptyState();
    reasons.forEach((why, i) => addFocus(st, nov(10, 6 + i), 10, { why }));
    return st;
  };
  const p = pat(build(['phone', 'phone', 'phone', 'tired', 'tired', 'stuck', 'person', 'done']), 'why:');
  assert.deepEqual(p, {
    id: 'why:phone',
    kind: 'What ends a run',
    text: 'Phone ended 3 of your last 8 focus runs that have a reason recorded.',
    basis: '8 runs',
    helpful: false,
    strength: 23,
  });
  assert.equal(pat(build(['phone', 'phone', 'phone', 'tired', 'tired', 'stuck', 'person']), 'why:'), null, 'seven runs');
  assert.equal(pat(build(['phone', 'phone', 'tired', 'tired', 'stuck', 'stuck', 'person', 'person']), 'why:'), null, '2 of 8 is 25%');
  assert.equal(pat(build(['done', 'done', 'done', 'done', 'phone', 'phone', 'phone', 'tired']), 'why:'), null, 'finishing the work is not something that "ends" runs');
  assert.equal(pat(build(['phone', 'phone', 'phone', '', '', '', '', '', '', '']), 'why:'), null, 'runs without a reason are not counted');
});

test('patterns, tasks by time of day: twelve tasks, kinds of four or more, five on each side', () => {
  const build = (morning, evening) => {
    const st = emptyState();
    for (let i = 0; i < morning; i++) addTask(st, dayAt(addDays('2026-11-01', i), 9, 30), 10, 'Reply to emails');
    for (let i = 0; i < evening; i++) addTask(st, dayAt(addDays('2026-11-01', i), 19, 30), 20, 'Reply to emails');
    return st;
  };
  const p = pat(build(6, 6), 'tasktod:');
  assert.equal(p.id, 'tasktod:morning:evening');
  assert.equal(p.text, 'Tasks go quickest when you start them in the morning. They run 33% under your usual time for their kind.');
  assert.equal(p.basis, '6 and 6 tasks');
  assert.equal(pat(build(6, 5), 'tasktod:'), null, 'eleven tasks');
  assert.equal(pat(build(8, 4), 'tasktod:'), null, 'four on one side');
});

test('patterns: strongest first, and the same list for the same day and log', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) {
    const day = addDays('2026-11-02', i);
    addFocus(st, dayAt(day, 9, 40), 40, { why: 'phone' });
    addFocus(st, dayAt(day, 19, 40), 30, { why: 'phone' });
  }
  const list = patterns(st, NOW);
  assert.ok(list.length >= 2);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].strength >= list[i].strength);
  assert.equal(patterns(st, NOW), list, 'reused, not rebuilt');
  addFocus(st, nov(17, 9, 40), 40);
  assert.notEqual(patterns(st, NOW), list, 'rebuilt when the log changes');
});

// ------------------------------------------------------------------ patternReady, shownPatterns

test('patternReady: nothing is shown when no pattern holds, however many timers have finished', () => {
  const st = emptyState();
  for (let i = 0; i < 12; i++) addFocus(st, dayAt(addDays('2026-11-01', i), 10), 30);
  assert.equal(patternReady(st, NOW), null);
  assert.equal(patternReady(emptyState(), NOW), null);
});

test('patternReady: the strongest unseen pattern, and not the same one again for 30 days', () => {
  const st = timeOfDay(5, 5);
  assert.equal(patternReady(st, NOW).id, 'tod:morning:evening');
  stampFlag(st, 'pat:tod:morning:evening', NOW - 10 * DAY);
  for (let i = 0; i < 10; i++) addTask(st, NOW - 9 * DAY + i * HOUR, 5, 'Chore');
  assert.equal(patternReady(st, NOW), null, 'the only pattern was shown ten days ago');
  const st2 = timeOfDay(5, 5);
  st2.flags = { 'pat:tod:morning:evening': NOW - 30 * DAY - 1 };
  st2.rev++;
  for (let i = 0; i < 10; i++) addTask(st2, NOW - 9 * DAY + i * HOUR, 5, 'Chore');
  assert.equal(patternReady(st2, NOW).id, 'tod:morning:evening');
});

test('patternReady: while eased, only patterns that name something going well', () => {
  const st = emptyState();
  ['phone', 'phone', 'phone', 'tired', 'tired', 'stuck', 'person', 'done'].forEach((why, i) => addFocus(st, nov(10, 6 + i), 10, { why }));
  assert.equal(patternReady(st, NOW).id, 'why:phone');
  assert.equal(patternReady(st, NOW, { eased: true }), null);
  const good = timeOfDay(5, 5);
  assert.equal(patternReady(good, NOW, { eased: true }).id, 'tod:morning:evening');
});

test('patternReady: the next one waits 3 to 7 finished timers (2 to 4 while eased), the same number on every device', () => {
  const counts = new Set();
  const easedCounts = new Set();
  for (let k = 0; k < 40; k++) {
    const shownAt = NOW - 5 * DAY + k * 1000;
    const need = (opts) => {
      // Two patterns hold; one was shown at `shownAt`.
      const st = emptyState();
      for (let i = 0; i < 6; i++) {
        const day = addDays('2026-11-02', i);
        addFocus(st, dayAt(day, 9, 40), 40);
        addFocus(st, dayAt(day, 19, 40), 20);
      }
      const shown = patterns(st, NOW)[0];
      st.flags = { [`pat:${shown.id}`]: shownAt };
      st.rev++;
      assert.equal(patternReady(st, NOW, opts), null, 'nothing straight after one was shown');
      for (let n = 1; n <= 12; n++) {
        addTask(st, shownAt + n * HOUR, n === 1 ? 1 : 5, 'Chore'); // the first is under two minutes and must not count
        const ready = patternReady(st, NOW, opts);
        if (ready) {
          assert.notEqual(ready.id, shown.id);
          return n - 1;
        }
      }
      return Infinity;
    };
    const n = need({});
    assert.equal(need({}), n, 'worked out again from the same log');
    counts.add(n);
    easedCounts.add(need({ eased: true }));
  }
  assert.deepEqual([...counts].sort(), [3, 4, 5, 6, 7]);
  assert.deepEqual([...easedCounts].sort(), [2, 3, 4]);
});

test('patternReady: a pattern shown before "erase everything" counts as unseen', () => {
  const st = timeOfDay(5, 5);
  st.flags = { 'pat:tod:morning:evening': 1000, wipedAt: 2000 };
  st.rev++;
  assert.equal(patternReady(st, NOW).id, 'tod:morning:evening');
});

test('shownPatterns: as they read when shown, newest first, one entry per pattern', () => {
  const st = emptyState();
  assert.deepEqual(shownPatterns(st), []);
  const a = { id: 'tod:morning:evening', kind: 'Time of day', text: 'old wording', basis: '5 and 5 runs' };
  const a2 = { ...a, text: 'new wording', basis: '9 and 7 runs' };
  const b = { id: 'restart', kind: 'Starting again', text: 'restart wording', basis: '5 short runs that were followed by another' };
  addFocus(st, nov(10, 10), 10, { pattern: a });
  addTask(st, nov(12, 10), 10, 'Essay', { pattern: b });
  addFocus(st, nov(14, 10), 10, { pattern: a2 });
  addFocus(st, nov(15, 10), 10);
  assert.deepEqual(shownPatterns(st), [{ ...a2, at: nov(14, 10) }, { ...b, at: nov(12, 10) }]);
});

// ------------------------------------------------------------------ result cards

const ghost = (ms, t) => ({ ms, basis: 'ghost', ghostId: t.id, ghostDesc: t.desc, ghostDay: dayKey(t.end) });

test('taskResult: nothing similar, then one or two similar tasks listed by name', () => {
  const st = emptyState();
  const first = addTask(st, nov(9, 10), 40, 'Stats problem set 1');
  let res = taskResult(st, first);
  assert.deepEqual([res.outcome, res.compare, res.rank, res.basis, res.range], ['first', 'Nothing similar logged before.', '', '', null]);
  const second = addTask(st, nov(10, 10), 50, 'Stats problem set 2');
  res = taskResult(st, second);
  assert.deepEqual([res.outcome, res.compare, res.rank, res.basis], ['few', '1 similar task so far: ‘Stats problem set 1’, 40 min on Mon 9 Nov.', '', '1 similar task since 9 Nov.']);
  const third = addTask(st, nov(11, 10), 90, 'Stats problem set 3');
  res = taskResult(st, third);
  assert.deepEqual([res.outcome, res.compare, res.rank, res.basis], [
    'few',
    '2 similar tasks so far: ‘Stats problem set 2’, 50 min on Tue 10 Nov; ‘Stats problem set 1’, 40 min on Mon 9 Nov.',
    '',
    '2 similar tasks since 9 Nov.',
  ]);
});

/** Four earlier problem sets at 40, 44, 48 and 52 minutes on 9 to 12 Nov. */
function fourSets() {
  const st = emptyState();
  const pool = [40, 44, 48, 52].map((m, i) => addTask(st, nov(9 + i, 10), m, `Stats problem set ${i + 1}`));
  return { st, pool };
}

test('taskResult: under the target, right on it, and the slack of 3%', () => {
  const { st, pool } = fourSets();
  const target = ghost(47 * MIN, pool[2]);
  let res = taskResult(st, addTask(st, nov(16, 10), 45, 'Stats problem set 5', { target }));
  assert.equal(res.outcome, 'beat');
  assert.equal(res.compare, '2:00 under the target (47:00, ‘Stats problem set 3’, Wed 11 Nov).');
  res = taskResult(st, addTask(st, nov(16, 12), 47, 'Stats problem set 6', { target }));
  assert.equal(res.compare, 'Right on the target (47:00, ‘Stats problem set 3’, Wed 11 Nov).');
  res = taskResult(st, addTask(st, nov(16, 14), 48, 'Stats problem set 7', { target })); // 47 * 1.03 = 48.41
  assert.equal(res.outcome, 'beat');
  assert.equal(res.compare, 'Right on the target (47:00, ‘Stats problem set 3’, Wed 11 Nov).');
  res = taskResult(st, addTask(st, nov(16, 16), 49, 'Stats problem set 8', { target }));
  assert.notEqual(res.outcome, 'beat');
});

test('taskResult: a slow task is stated once as the usual range, with no rank and no verdict', () => {
  const { st } = fourSets();
  const slow = addTask(st, nov(16, 10), 96, 'Stats problem set 5', { target: { ms: 47 * MIN, basis: 'scaled' } });
  const res = taskResult(st, slow);
  assert.deepEqual([res.outcome, res.compare, res.rank, res.basis], ['long', 'Logged. Tasks like this usually take you 43 to 49 min.', '', '4 similar tasks since 9 Nov.']);
  assert.deepEqual(res.range, { lo: 43 * MIN, hi: 49 * MIN });
  const bit = addTask(st, nov(16, 12), 55, 'Stats problem set 6');
  const res2 = taskResult(st, bit);
  assert.equal(res2.outcome, 'range', 'over the range but under 1.5 times the median');
  assert.match(res2.compare, /^Logged\. Tasks like this usually take you /);
});

test('taskResult: inside the usual range, with and without a target', () => {
  const a = fourSets();
  let res = taskResult(a.st, addTask(a.st, nov(16, 10), 46, 'Stats problem set 5'));
  assert.deepEqual([res.outcome, res.compare], ['range', 'Inside your usual range for this kind (43 to 49 min).']);
  const b = fourSets();
  res = taskResult(b.st, addTask(b.st, nov(16, 12), 48, 'Stats problem set 6', { target: { ms: 42 * MIN, basis: 'scaled' } }));
  assert.deepEqual([res.outcome, res.compare], ['range', 'Target was 42:00. Inside your usual range for this kind (43 to 49 min).']);
});

test('taskResult: the rank is given only in the faster half, and only with three or more to compare with', () => {
  const rankOf = (minutes) => {
    const { st } = fourSets();
    return taskResult(st, addTask(st, nov(16, 10), minutes, 'Stats problem set 5')).rank;
  };
  assert.equal(rankOf(39), 'Fastest of your 5 similar tasks.');
  assert.equal(rankOf(42), '2nd fastest of your 5 similar tasks.');
  assert.equal(rankOf(46), '3rd fastest of your 5 similar tasks.');
  assert.equal(rankOf(50), '');
  assert.equal(rankOf(60), '');
  const st = emptyState();
  addTask(st, nov(9, 10), 40, 'Stats problem set 1');
  addTask(st, nov(10, 10), 50, 'Stats problem set 2');
  assert.equal(taskResult(st, addTask(st, nov(11, 10), 30, 'Stats problem set 3')).rank, '', 'two to compare with is too few');
});

test('taskResult: for any pool and any time, the rank line never names the last place or the slower half', () => {
  const rand = rng(5);
  for (let round = 0; round < 300; round++) {
    const st = emptyState();
    const n = 3 + Math.floor(rand() * 12);
    for (let i = 0; i < n; i++) addTask(st, dayAt(addDays('2026-10-01', i), 10), 20 + Math.floor(rand() * 40), 'Stats problem set');
    const rec = addTask(st, nov(16, 10), 10 + Math.floor(rand() * 70), 'Stats problem set');
    const res = taskResult(st, rec);
    const slower = tasks(st).filter((t) => t.id !== rec.id && t.ms > rec.ms).length;
    const m = /^(?:(\d+)(?:st|nd|rd|th) fastest|Fastest) of your (\d+) similar tasks\.$/.exec(res.rank);
    if (res.rank) {
      assert.ok(m, res.rank);
      const place = m[1] ? Number(m[1]) : 1;
      assert.equal(Number(m[2]), n + 1);
      assert.ok(place <= Math.ceil((n + 1) / 2), `${res.rank}`);
      assert.ok(slower >= 1, `${res.rank} with nothing slower`);
    }
    assert.doesNotMatch(`${res.compare} ${res.rank} ${res.basis}`, /slow|last|behind|over\b|missed/i);
  }
});

test('taskResult: the fastest of its kind leaves the rank to the find when the card has one, and says it otherwise', () => {
  const st = emptyState();
  const pool = [50, 52, 54, 56, 58].map((m, i) => addTask(st, nov(9 + i, 10), m, 'Stats problem set'));
  const find = { type: 'record', tier: 3, text: 'Fastest of your 6 tasks of this kind.' };
  const rec = addTask(st, nov(16, 10), 45, 'Stats problem set', { target: ghost(52 * MIN, pool[1]), find });
  const res = taskResult(st, rec);
  assert.equal(res.outcome, 'beat');
  assert.equal(res.rank, '', 'the find already says it');
  assert.equal(res.basis, '5 similar tasks since 9 Nov.');
  // The same result with no find on the card (it was held back as a repeat).
  const bare = addTask(st, nov(16, 12), 44, 'Stats problem set', { target: ghost(52 * MIN, pool[1]) });
  assert.equal(taskResult(st, bare).rank, 'Fastest of your 7 similar tasks.');
  // With four of the kind the find is the smaller one, and it is still said once.
  const few = emptyState();
  [50, 52, 54].forEach((m, i) => addTask(few, nov(9 + i, 10), m, 'Essay outline'));
  const small = addTask(few, nov(16, 10), 45, 'Essay outline', { find: { type: 'record', tier: 2, text: 'Fastest of your 4 tasks of this kind.' } });
  assert.equal(taskResult(few, small).rank, '');
});

test('taskResult: partway, bigger and edited tasks, and tasks finished later, are left out of the comparison', () => {
  const { st } = fourSets();
  addTask(st, nov(13, 10), 5, 'Stats problem set 9', { why: 'partway' });
  addTask(st, nov(13, 12), 200, 'Stats problem set 10', { why: 'bigger' });
  addTask(st, nov(13, 14), 3, 'Stats problem set 11', { edited: 1 });
  const rec = addTask(st, nov(16, 10), 46, 'Stats problem set 5');
  addTask(st, nov(17, 10), 20, 'Stats problem set 12'); // later
  const res = taskResult(st, rec);
  assert.equal(res.cmp.n, 4);
  assert.equal(res.basis, '4 similar tasks since 9 Nov.');
  assert.equal(res.rank, '3rd fastest of your 5 similar tasks.');
  const partway = addTask(st, nov(17, 12), 10, 'Stats problem set 13', { why: 'partway' });
  const p = taskResult(st, partway);
  assert.deepEqual([p.outcome, p.compare, p.rank], ['plain', 'Stopped partway. Logged, and left out of comparisons.', '']);
});

test('taskResult: a task with steps is not raced', () => {
  const { st } = fourSets();
  const steps = [{ name: 'Read', ms: 10 * MIN }, { name: 'Solve', ms: 15 * MIN }, { name: 'Check', ms: 5 * MIN }];
  const rec = addTask(st, nov(16, 10), 30, 'Stats problem set 5', { steps, target: { ms: 0, basis: 'steps' } });
  const res = taskResult(st, rec);
  assert.deepEqual([res.outcome, res.compare, res.usual, res.rank], ['steps', 'All 3 steps done.', 'Tasks like this usually take you 43 to 49 min.', '']);
  const skipped = addTask(st, nov(16, 12), 30, 'Stats problem set 6', { steps: [steps[0], { name: 'Solve', ms: null, skip: 1 }, { name: 'Check', ms: null }] });
  assert.equal(taskResult(st, skipped).compare, '1 of 3 steps done, 1 skipped.');
});

test('taskResult: pairs marked "not the same kind" are kept apart', () => {
  const st = emptyState();
  for (let i = 0; i < 3; i++) addTask(st, nov(9 + i, 10), 30, 'History essay draft');
  const rec = addTask(st, nov(16, 10), 60, 'History essay edits');
  assert.equal(taskResult(st, rec).cmp.n, 3, 'matched by default');
  stampFlag(st, `unlike:${unlikeKey('History essay draft', 'History essay edits')}`, NOW);
  assert.deepEqual([...unlikeSet(st)], [unlikeKey('History essay draft', 'History essay edits')]);
  assert.equal(taskResult(st, rec).compare, 'Nothing similar logged before.');
  st.flags = { ...st.flags, wipedAt: NOW + 1 };
  assert.equal(unlikeSet(st).size, 0, 'a mark from before "erase everything" is gone');
});

test('taskResult: a result quicker than the usual range is not called "inside" it', () => {
  const st = emptyState();
  for (let i = 0; i < 6; i++) addTask(st, nov(1 + i, 10), 40 + i * 4, 'Stats problem set');
  const res = taskResult(st, addTask(st, nov(10, 10), 5, 'Stats problem set'));
  assert.equal(res.rank, 'Fastest of your 7 similar tasks.');
  assert.doesNotMatch(res.compare, /^Inside your usual range/, `5 min: "${res.compare}"`);
});

test('taskResult: the card of an old task does not change when newer ones are added', () => {
  const st = emptyState();
  const first = [];
  for (let i = 0; i < 6; i++) first.push(addTask(st, at(2026, 9, 1 + i, 10), 12 + (i % 4), 'Reply to emails'));
  const before = taskResult(st, first[5]);
  assert.equal(before.cmp.n, 5);
  for (let i = 6; i < 40; i++) addTask(st, at(2026, 9, 1 + i, 10), 12 + (i % 4), 'Reply to emails');
  const after = taskResult(st, first[5]);
  assert.equal(after.compare, before.compare, `was "${before.compare}", now "${after.compare}"`);
});

test('focusResult: the comparison sentence for no target, a target passed, and a target not reached', () => {
  const st = emptyState();
  const card = (minutes, target) => focusResult(st, addFocus(st, nov(16, 10), minutes, { target }));
  assert.deepEqual([card(10, null).outcome, card(10, null).compare], ['plain', 'Logged.']);
  const five = { ms: 5 * MIN, basis: 'start' };
  assert.deepEqual([card(6, five).outcome, card(6, five).compare], ['beat', 'Target 5:00 passed by 1:00.']);
  assert.equal(card(5.5, five).compare, 'Target 5:00 passed.');
  assert.equal(card(5, five).outcome, 'beat');
  const res = card(3, { ms: 25 * MIN, basis: 'ghost' });
  assert.deepEqual([res.outcome, res.compare], ['plain', 'Logged. Target was 25:00.']);
});

test('focusResult: a placing is given for the top three of a longer board, never for the last place or a board of one', () => {
  const st = emptyState();
  const a = addFocus(st, nov(16, 9), 30);
  assert.equal(focusResult(st, a).placing, '', 'first of one');
  const b = addFocus(st, nov(16, 10), 10);
  assert.equal(focusResult(st, b).placing, '', 'second of two is last');
  const c = addFocus(st, nov(16, 11), 40);
  assert.equal(focusResult(st, c).placing, 'Longest of 3 on record.');
  const d = addFocus(st, nov(16, 12), 20);
  assert.equal(focusResult(st, d).placing, '3rd longest of 4 on record.');
  const e = addFocus(st, nov(16, 13), 5);
  assert.equal(focusResult(st, e).placing, '', 'fifth of five');
  const f = addFocus(st, nov(16, 14), 30);
  assert.equal(focusResult(st, f).placing, '3rd longest of 6 on record.', 'a tie takes the lower place');
});

test('focusResult: the widest board the run places on is the one named', () => {
  const st = emptyState();
  for (let i = 0; i < 4; i++) addFocus(st, at(2026, 9, 1 + i, 10), 80); // long runs in September
  for (const d of [2, 3, 4, 5, 9, 10, 11, 12]) addFocus(st, nov(d, 10), 50); // the two weeks before this one
  addFocus(st, nov(16, 9), 20); // this week
  assert.equal(sinceDay(st, nov(17, 12)), null, 'no absence in the last two weeks');
  assert.equal(focusResult(st, addFocus(st, nov(17, 10), 60)).placing, 'Longest of 10 in the last 30 days.');
  assert.equal(focusResult(st, addFocus(st, nov(17, 12), 30)).placing, '2nd longest of 3 this week.');
  assert.equal(focusResult(st, addFocus(st, nov(17, 14), 10)).placing, '', 'last this week');
  assert.equal(focusResult(st, addFocus(st, nov(17, 16), 90)).placing, 'Longest of 17 on record.');
});

test('focusResult: for any log, a placing is true and is never the last place', () => {
  const rand = rng(9);
  for (let round = 0; round < 200; round++) {
    const st = emptyState();
    const n = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < n; i++) addFocus(st, dayAt(addDays(TODAY, -Math.floor(rand() * 45)), 8 + (i % 10)), 2 + Math.floor(rand() * 60));
    const rec = addFocus(st, NOW, 2 + Math.floor(rand() * 60));
    const { placing } = focusResult(st, rec, NOW);
    if (!placing) continue;
    const m = /^(?:(\d)(?:st|nd|rd) longest|Longest) of (\d+) (this week|in the last 30 days|on record|since \d+ \w+)\.$/.exec(placing);
    assert.ok(m, placing);
    const place = m[1] ? Number(m[1]) : 1;
    assert.ok(place <= 3 && place < Number(m[2]), placing);
    if (m[3] === 'on record') {
      assert.equal(Number(m[2]), n + 1);
      assert.equal(focusRuns(st).filter((r) => r.id !== rec.id && r.ms >= rec.ms).length, place - 1, placing);
    }
  }
});

test('nextTargetLine: the next target in words, or nothing', () => {
  assert.equal(nextTargetLine({ ms: 45 * MIN, basis: 'ghost' }, 'task'), 'Next target for this kind: 45:00.');
  assert.equal(nextTargetLine({ ms: 12 * MIN, basis: 'capped' }, 'focus'), 'Next target: 12 min.');
  assert.equal(nextTargetLine({ ms: 0, basis: 'first' }, 'task'), '');
  assert.equal(nextTargetLine(null, 'focus'), '');
});

// ------------------------------------------------------------------ clocks that change

test('day arithmetic holds across a clock change and a year end, in four time zones', () => {
  const script = `
    import { emptyState, putRec } from './src/core/model.js';
    import { daysAway, comeback, week, weekLine, statusLine, activeDays, gapTest } from './src/core/game.js';
    import { dayKey, addDays } from './src/core/time.js';
    const MIN = 60000;
    const dayAt = (day, h, mi = 0) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, h, mi).getTime(); };
    const out = [];
    for (const day of ['2026-11-01', '2026-10-25', '2027-03-14', '2027-03-28', '2027-04-04', '2026-09-27', '2026-12-31', '2027-01-01']) {
      const st = emptyState();
      let n = 0;
      for (let i = 8; i >= 4; i--) { const end = dayAt(addDays(day, -i), 23, 30); putRec(st, { id: 'f' + n++, kind: 'focus', start: end - 30 * MIN, end, ms: 30 * MIN }, end); }
      const now = dayAt(addDays(day, 1), 3, 30); // 03:30 the next morning: still 'day'
      const wk = week(st, now);
      out.push({ day, today: dayKey(now), away: daysAway(st, now), back: comeback(st, now), cells: wk.cells.map((c) => c.day), todays: wk.cells.filter((c) => c.today).length,
        status: statusLine(st, now, {}), last: activeDays(st).at(-1), gap: gapTest(st, dayAt(addDays(day, 5), 12))(addDays(day, 1)) });
    }
    console.log(JSON.stringify(out));
  `;
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  for (const TZ of ['America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'Pacific/Auckland']) {
    const rows = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env: { ...process.env, TZ }, encoding: 'utf8' }));
    for (const r of rows) {
      const where = `${TZ} ${r.day}`;
      assert.equal(r.today, r.day, where);
      assert.equal(r.last, addDays(r.day, -4), where);
      assert.equal(r.away, 3, where);
      assert.deepEqual(r.back, { away: 3, done: 0, since: r.day }, where);
      assert.equal(new Set(r.cells).size, 7, where);
      assert.equal(r.cells[0], weekStart(r.day), where);
      assert.equal(r.cells[6], addDays(weekStart(r.day), 6), where);
      assert.equal(r.todays, 1, where);
      assert.equal(r.status, 'First target: 5 min. Nothing to catch up on.', where);
      assert.equal(r.gap, true, where);
    }
  }
});

// ================================================================== PART B
// The bad-week copy test.
//
// Each history below is built the way the app would have built it: every
// timer goes through the target and find rules (the helpers at the top of
// this file), so targets, finds, patterns and the dip flag are all in the
// state they would really be in. Then the person opens the app on a bad
// day, and every string they could be shown is collected:
//
//   home         statusLine, weekLine, totalLine, withinReach, todayLine,
//                the line under the focus button and under the task box
//   a slow task  compare, usual, rank, basis, the find, the pattern, the
//                next target
//   a short run  compare, placing, the find, the pattern, the next target
//   a second, slightly longer run, and a tick of each habit
//   home again after each of those
//
// The result cards of the timers finished inside the bad stretch itself
// (the slow tasks and short runs of the bad week, the thin weeks) are
// collected as well.
//
// Each history is run for seven different weekdays, because the week line
// and the "since" wording depend on the day.

const KINDS = [['Stats problem set', 48], ['Read econ chapter', 34], ['Reply to emails', 13]];

/** Six good weeks ending on `lastDay`: Monday to Saturday, a task and two focus runs a day, two habits mostly ticked. */
function goodWeeks(lastDay, seed) {
  const st = emptyState();
  const rand = rng(seed);
  const first = addDays(lastDay, -41);
  const cls = addHabit(st, 'h_class', 'Stats lecture', MWF, dayAt(first, 8));
  const gym = addHabit(st, 'h_gym', 'Gym', TTS, dayAt(first, 8));
  let n = 0;
  for (let i = 0; i < 42; i++) {
    const day = addDays(first, i);
    const wd = weekdayOf(day);
    if (wd === 0) continue;
    let cursor = dayAt(day, 9, 10);
    const [desc, mean] = KINDS[n % KINDS.length];
    const took = mean * (0.8 + rand() * 0.4);
    cursor += took * MIN;
    doTask(st, cursor, took, `${desc} ${++n}`);
    for (let k = 0; k < 2; k++) {
      const len = 22 + rand() * 20;
      cursor += (len + 12) * MIN;
      doFocus(st, cursor, len, { why: ['phone', 'done', 'tired'][n % 3] });
    }
    for (const h of [cls, gym]) if (h.days[wd] && rand() < 0.85) doCheck(st, h, day, dayAt(day, 19));
  }
  return st;
}

/** The strings on the result card of a timer that has just been saved (`res` is what doTask or doFocus returned). */
function cardRows(st, res, tag) {
  const rows = [];
  const add = (where, text, extra = {}) => {
    if (text) rows.push({ where: `${tag}: ${where}`, text, day: dayKey(res.rec.end), ...extra });
  };
  if (res.rec.kind === 'task') {
    const card = taskResult(st, res.rec);
    add('compare', card.compare);
    add('usual', card.usual);
    add('rank', card.rank);
    add('basis', card.basis);
  } else {
    const card = focusResult(st, res.rec, res.rec.end);
    add('compare', card.compare);
    add('placing', card.placing, { rec: res.rec, placing: true });
  }
  add('find', res.find && res.find.text, { rec: res.rec, find: res.find });
  add('pattern', res.pattern && res.pattern.text, { eased: res.wasEased, pattern: true });
  return rows;
}

// name -> (lastGoodDay, seed) => { st, now, during }
// `during` holds the result cards of the timers finished inside the bad
// stretch itself.
const HISTORIES = {
  // Six good weeks, then four empty days.
  'four empty days': (last, seed) => ({ st: goodWeeks(last, seed), now: dayAt(addDays(last, 5), 14), during: [] }),
  // Six good weeks, then a week on four days of it: tasks at double time, runs at half length or less, no habit ticked.
  'a bad week': (last, seed) => {
    const st = goodWeeks(last, seed);
    const during = [];
    for (const i of [1, 3, 5, 7]) {
      let c = dayAt(addDays(last, i), 15);
      during.push(...cardRows(st, doTask(st, c, 96, `Stats problem set ${50 + i}`), 'during, slow task'));
      c += 20 * MIN;
      during.push(...cardRows(st, doFocus(st, c, 14), 'during, short run'));
      c += 20 * MIN;
      during.push(...cardRows(st, doFocus(st, c, 11), 'during, short run'));
    }
    return { st, now: dayAt(addDays(last, 8), 14), during };
  },
  // Six good weeks, then three weeks away.
  'three weeks away': (last, seed) => ({ st: goodWeeks(last, seed), now: dayAt(addDays(last, 22), 14), during: [] }),
  // A brand-new user with one two-minute run, the day before.
  'new, one two-minute run': (last) => {
    const st = emptyState();
    const during = cardRows(st, doFocus(st, dayAt(addDays(last, 1), 10), 2), 'during, short run');
    return { st, now: dayAt(addDays(last, 2), 14), during };
  },
  // Six good weeks, then three thin ones: a few runs of two to eight minutes, the odd slow task.
  'three thin weeks': (last, seed) => {
    const st = goodWeeks(last, seed);
    const rand = rng(seed + 100);
    const during = [];
    for (let i = 1; i <= 21; i++) {
      if (rand() < 0.6) continue;
      const c = dayAt(addDays(last, i), 16);
      during.push(...cardRows(st, doFocus(st, c, 2 + rand() * 6), 'during, short run'));
      if (rand() < 0.3) during.push(...cardRows(st, doTask(st, c + 100 * MIN, 80, `Read econ chapter ${60 + i}`), 'during, slow task'));
    }
    return { st, now: dayAt(addDays(last, 22), 14), during };
  },
  // Six good weeks, nine days away, one four-minute run, then four more empty days.
  'back once, then gone again': (last, seed) => {
    const st = goodWeeks(last, seed);
    const during = cardRows(st, doFocus(st, dayAt(addDays(last, 10), 15), 4), 'during, short run');
    return { st, now: dayAt(addDays(last, 15), 11), during };
  },
};

/** Open the app at `now` and collect every string, as described above. */
function collect(name, st, now) {
  const rows = [];
  const today = dayKey(now);
  const away = daysAway(st, now);
  const add = (where, text, extra = {}) => {
    if (text) rows.push({ where, text, day: today, ...extra });
  };
  const home = (tag, t) => {
    const isEased = eased(st, t);
    const offer = offerFocus(st, t);
    const ready = patternReady(st, t, { eased: isEased });
    add(`${tag}: status`, statusLine(st, t, { eased: isEased, focusTargetMs: offer.target.ms, patternReady: Boolean(ready) }));
    add(`${tag}: status`, statusLine(st, t, { eased: isEased, focusTargetMs: offer.target.ms, patternReady: false }));
    add(`${tag}: week`, weekLine(week(st, t)));
    add(`${tag}: total`, totalLine(st));
    const reach = withinReach(st, t, { eased: isEased });
    add(`${tag}: within reach`, reach && reach.text);
    add(`${tag}: today`, todayLine(st, t));
    add(`${tag}: focus target source`, targetSource(offer.target, dayKey(t)));
    if (offer.harder) add(`${tag}: focus target source`, targetSource(offer.harder, dayKey(t)));
    for (const [desc] of KINDS) {
      const o = offerTask(st, `${desc} 99`, t);
      add(`${tag}: task target source`, targetSource(o.target, dayKey(t)));
      if (o.harder) add(`${tag}: task target source`, targetSource(o.harder, dayKey(t)));
    }
    return { offer, isEased };
  };

  checkDip(st, now); // the app checks the dip flag when it opens
  const opened = home('home', now);

  // A slow task: twice the usual time for its kind.
  const t1 = now + 100 * MIN;
  rows.push(...cardRows(st, doTask(st, t1, 96, 'Stats problem set 77'), 'slow task'));
  add('slow task: next target', nextTargetLine(offerTask(st, 'Stats problem set 78', t1).target, 'task'));
  home('after the task', t1 + MIN);

  // A short focus run: three minutes.
  const t2 = t1 + 20 * MIN;
  rows.push(...cardRows(st, doFocus(st, t2, 3), 'short run'));
  add('short run: next target', nextTargetLine(offerFocus(st, t2).target, 'focus'));
  home('after the run', t2 + MIN);

  // A second run, six minutes.
  const t3 = t2 + 30 * MIN;
  rows.push(...cardRows(st, doFocus(st, t3, 6), 'second run'));

  for (const h of activeHabits(st)) add(`tick: ${h.name}`, doCheck(st, h, today, t3 + 5 * MIN).text);
  home('end of the visit', t3 + 10 * MIN);
  return { rows, away, firstTarget: opened.offer.target, easedAtOpen: opened.isEased, st };
}

let corpusCache = null;
/** Every history on seven weekdays. Built once. */
function corpus() {
  if (corpusCache) return corpusCache;
  const visits = [];
  for (const [name, build] of Object.entries(HISTORIES)) {
    for (let shift = 0; shift < 7; shift++) {
      const { st, now, during } = build(addDays('2026-11-07', shift), 7 + shift);
      const visit = collect(name, st, now);
      // Cards from inside the bad stretch come first; they were not shown after days away.
      const rows = [...during.map((r) => ({ ...r, away: 0 })), ...visit.rows.map((r) => ({ ...r, away: visit.away }))].map((r) => ({ ...r, history: name }));
      visits.push({ name, now, ...visit, rows });
    }
  }
  corpusCache = { visits, rows: visits.flatMap((v) => v.rows) };
  return corpusCache;
}
/** Fail with every distinct string that matches, and where it was shown. */
function assertNone(rows, test, what) {
  const hits = new Map();
  for (const r of rows) if (test(r) && !hits.has(r.text)) hits.set(r.text, `${r.history}, ${r.day}, ${r.where}`);
  assert.equal(hits.size, 0, `${what}:\n${[...hits].map(([text, where]) => `  "${text}"  (${where})`).join('\n')}`);
}

test('bad week: the histories are what they claim, and cover the strings they should', () => {
  const { visits, rows } = corpus();
  assert.equal(visits.length, 6 * 7);
  assert.ok(rows.length > 2000, `${rows.length} strings`);
  const of = (name) => visits.filter((v) => v.name === name);
  // Five when the six weeks end on a Sunday, which is a day off in them.
  for (const v of of('four empty days')) assert.equal(v.away, weekdayOf(dayKey(v.now)) === 5 ? 5 : 4);
  for (const v of of('three weeks away')) assert.ok(v.away >= 21 && v.away <= 22);
  for (const v of of('a bad week')) assert.equal(v.away, 0);
  for (const v of of('back once, then gone again')) assert.equal(v.away, 4);
  for (const v of of('new, one two-minute run')) assert.equal(v.rows.find((r) => r.where === 'home: total').text, '2 min of focus in total. 58 min to 1 hour.');
  // Every source of text on the list turned up at least once.
  const places = new Set(rows.map((r) => r.where.replace(/^(home|after the task|after the run|end of the visit)/, 'home')));
  for (const p of ['home: status', 'home: week', 'home: total', 'home: within reach', 'home: focus target source', 'home: task target source', 'slow task: compare', 'slow task: basis', 'slow task: find', 'slow task: next target', 'short run: compare', 'short run: placing', 'second run: placing', 'second run: find', 'tick: Gym', 'tick: Stats lecture']) {
    assert.ok(places.has(p), `no string collected for "${p}"`);
  }
  // The bad histories are recognised as such.
  for (const v of visits) if (v.name !== 'new, one two-minute run') assert.equal(v.easedAtOpen, true, `${v.name} on ${dayKey(v.now)} is not eased`);
});

test('bad week: after three or more days away the focus target is five minutes or less, and the home line says so and nothing else', () => {
  const { visits } = corpus();
  const away = visits.filter((v) => v.away >= 3);
  assert.ok(away.length >= 21);
  for (const v of away) {
    const where = `${v.name} on ${dayKey(v.now)}`;
    assert.ok(v.firstTarget.ms >= MIN_SAVED_MS && v.firstTarget.ms <= 5 * MIN, `${where}: ${v.firstTarget.ms / MIN} min`);
    const statuses = v.rows.filter((r) => r.where === 'home: status').map((r) => r.text);
    // With or without a pattern waiting, the line is the same.
    for (const status of statuses) assert.equal(status, `First target: ${words(v.firstTarget.ms)}. Nothing to catch up on.`, where);
    assert.equal(v.rows.find((r) => r.where === 'home: focus target source').text, 'A short one to get going', where);
  }
});

test('bad week: no string uses a word that reads as a verdict', () => {
  const verdict = /\b(missed|slower|slowest|shortest|worst|worse|behind|fail(ed|ure|s)?|overdue|streak|lagging|decline)\b/i;
  assertNone(corpus().rows, (r) => verdict.test(r.text), 'a verdict word');
});

test('bad week: no string renders a zero count', () => {
  const zero = /\b0 of \d|\b0 (active |more |similar |focus )?(days?|runs?|tasks?|habits?|timers?|checks?|weeks?|min|s|h)\b/i;
  assertNone(corpus().rows, (r) => zero.test(r.text), 'a zero count');
});

test('bad week: no string counts the days away or missed', () => {
  const { rows } = corpus();
  const counted = /\b\d+ (full |whole |empty )?days? (away|ago|off|missed|without|gone|since|absent)\b|\bdays? away\b|\bmissed days?\b/i;
  assertNone(rows, (r) => counted.test(r.text), 'a count of days away');
  // The actual number of days away must not appear as "N days" either ("3 active days" is a different count).
  assertNone(
    rows,
    (r) => r.away >= 3 && new RegExp(`\\b${r.away} days?\\b`).test(r.text.replace(/\b\d+ active days?\b|\blast (14|30) days\b/g, '')),
    'the number of days away',
  );
});

test('bad week: no string reports a last place', () => {
  const lastPlace = (text) => {
    const m = /\b(\d+)(?:st|nd|rd|th)(?: \w+)? of (?:your )?(\d+)\b/.exec(text);
    return Boolean(m) && m[1] === m[2];
  };
  assertNone(corpus().rows, (r) => lastPlace(r.text) || /\blast (place|of)\b|\bbottom\b/i.test(r.text), 'a last place');
  // And the placing of a short run, where there is one, is a real top-three place on a longer board.
  for (const r of corpus().rows.filter((x) => x.placing)) {
    const m = /^(?:(\d)(?:st|nd|rd) longest|Longest) of (\d+) /.exec(r.text);
    assert.ok(m && (m[1] ? Number(m[1]) : 1) < Number(m[2]), r.text);
  }
});

test('bad week: an all-time or record mark is only mentioned for a run that is one', () => {
  const { visits } = corpus();
  let mentions = 0;
  for (const v of visits) {
    const runs = focusRuns(v.st);
    for (const r of v.rows) {
      if (!/\ball[- ]time\b|\bon record\b|\brecord\b|\bever\b|\bbest\b/i.test(r.text)) continue;
      mentions++;
      const where = `"${r.text}" (${r.history}, ${r.day}, ${r.where})`;
      assert.ok(r.rec && r.rec.kind === 'focus', `a record is mentioned away from a run's own card: ${where}`);
      const longer = runs.filter((x) => x.id !== r.rec.id && x.end <= r.rec.end && x.ms >= r.rec.ms).length;
      const m = /^(?:(\d)(?:st|nd|rd) longest|Longest) of (\d+) on record\.$/.exec(r.text);
      if (m) assert.equal(longer, (m[1] ? Number(m[1]) : 1) - 1, where);
      else assert.equal(longer, 0, where);
    }
  }
  // Only the new user's second and third runs can honestly be records here.
  assert.ok(mentions > 0);
  assertNone(visits.filter((v) => v.name !== 'new, one two-minute run').flatMap((v) => v.rows), (r) => /\bon record\b/.test(r.text), 'a short run after six good weeks is not near any record');
});

test('bad week: nothing is said about the result against the usual as a deficit', () => {
  const deficit = /\b(longer|more) than usual\b|\bover the target\b|-\d+ ?%|\bdown \d+|\bshort of\b|\btoo (long|short|slow)\b/i;
  assertNone(corpus().rows.filter((r) => !r.pattern), (r) => deficit.test(r.text), 'a deficit');
  // The slow task is stated once, as a range.
  const slow = corpus().rows.filter((r) => /slow task: compare$/.test(r.where)).map((r) => r.text);
  const said = /^(Logged\. Tasks like this usually take you .+ to .+\.|Right on the target \(.+\)\.|[\d:]+ under the target \(.+\)\.|Target was .+\. (?:Inside|Quicker than) your usual range for this kind \(.+\)\.|Nothing similar logged before\.|\d+ similar tasks? so far: .+)$/;
  for (const text of slow) assert.match(text, said, text);
  assertNone(corpus().rows, (r) => /slow task: rank$/.test(r.where), 'a slow task was given a rank line');
});

test('bad week: target sources name a source, never a cause', () => {
  const sources = corpus().rows.filter((r) => /target source$/.test(r.where)).map((r) => r.text);
  const allowed = /^(From ‘.+’, .+|From your run .+|A little over ‘.+’, .+|A little over your time .+|Set from your last few times|A short one to get going|Set from your last 14 days|Set from your recent times|Set from your last few tasks, of any kind|Your usual time)$/;
  for (const text of new Set(sources)) {
    assert.match(text, allowed, text);
    assert.doesNotMatch(text, /because|since you|after you|fell short|you (missed|were|did not|didn’t)/i, text);
  }
});

test('bad week: no string names the absence', () => {
  const names = /since you (came back|left|returned|were away|went away)|while you were (away|gone)|\babsen(t|ce)\b|\bwelcome back\b/i;
  assertNone(corpus().rows, (r) => names.test(r.text), 'the absence is named');
});

test('bad week: a pattern revealed while targets are eased states no deficit', () => {
  const shown = corpus().rows.filter((r) => r.pattern && r.eased);
  assert.ok(shown.length > 0, 'at least one pattern was revealed in an eased visit');
  assertNone(shown, (r) => /\d+% over\b|\bover your usual\b/.test(r.text), 'a pattern shown while eased gives a percentage over the usual time');
});

test('bad week: the line under the focus button does not say "the last 14 days" when the runs it used are older', () => {
  // In a dip, never away (a task every day), with three focus runs from two and a half months ago.
  const st = emptyState();
  for (let d = 1; d <= 3; d++) addFocus(st, at(2026, 9, d, 10), 40);
  for (let i = 0; i < 60; i++) addTask(st, at(2026, 9, 20 + i, 10), 12, 'Reply to emails');
  stampFlag(st, 'dip:on', NOW - 2 * DAY);
  assert.equal(comeback(st, NOW), null);
  const offer = offerFocus(st, NOW);
  const newest = daysBetween(dayKey(focusRuns(st).at(-1).end), TODAY);
  assert.equal(newest, 76);
  assert.notEqual(targetSource(offer.target, TODAY), 'Set from your last 14 days', `target ${offer.target.ms / MIN} min (${offer.target.basis}); the newest focus run is ${newest} days old`);
});

// ------------------------------------------------------------------ a very short task is asked about, not celebrated

test('veryShort: under half the quickest of three or more comparable earlier tasks', () => {
  const st = emptyState();
  const sim = (list) => list.map((task) => ({ task, score: 1 }));
  const pool = [50, 52, 54].map((m, i) => addTask(st, nov(9 + i, 10), m));
  const quick = (m) => addTask(st, nov(16, 10), m);
  assert.equal(veryShort(quick(24), sim(pool)), true, '24 min against a quickest of 50');
  assert.equal(veryShort(quick(25), sim(pool)), false, 'exactly half is not under half');
  assert.equal(veryShort(quick(9), sim(pool.slice(0, 2))), false, 'two earlier tasks are too few to tell');
  // Entries that are not fit to compare do not set the bar.
  const odd = [addTask(st, nov(12, 12), 5, 'Stats problem set', { why: 'partway' }), addTask(st, nov(12, 14), 6, 'Stats problem set', { edited: 1 })];
  assert.equal(veryShort(quick(24), sim([...pool, ...odd])), true);
});

test('an abandoned task is saved, asked about, and earns no record until the answer', () => {
  const st = emptyState();
  for (let i = 0; i < 10; i++) addTask(st, nov(2 + i, 10), 48.5 + i, `Stats problem set ${i + 1}`);
  const res = doTask(st, nov(16, 10), 9, 'Stats problem set 11');
  assert.equal(res.rec.ask, 'short');
  assert.ok(!res.find || res.find.type !== 'record', `no speed record, got "${res.find && res.find.text}"`);
  const card = taskResult(st, res.rec);
  assert.deepEqual([card.outcome, card.compare, card.rank], ['ask', 'Well under your quickest of this kind so far (48:30).', '']);
  // Until it is answered it is left out of everything that compares or sets targets.
  const next = taskResult(st, addTask(st, nov(16, 14), 50, 'Stats problem set 12'));
  assert.equal(next.cmp.n, 10, 'the next card does not count it');
  assert.equal(next.fastest, 48.5 * MIN);
  const offer = offerTask(st, 'Stats problem set 13', nov(17, 10));
  assert.ok(offer.pool.every((t) => t.id !== res.rec.id));
  assert.ok(offer.target.ms > 40 * MIN, 'and the next target is not pulled down by it');
  assert.equal(recentRecord(tasks(st)).total, 0, 'nor does it count as a win');
});

test('a short result confirmed as finished gets its record; one marked partway does not', () => {
  const sim = (st, rec) => similarTo(rec.desc, tasks(st), { excludeId: rec.id, unlike: unlikeSet(st), limit: Infinity });
  const st = emptyState();
  for (let i = 0; i < 10; i++) addTask(st, nov(2 + i, 10), 48.5 + i, 'Stats problem set');
  const held = addTask(st, nov(16, 10), 9, 'Stats problem set', { ask: 'short' });
  assert.equal(bestSince(st, held, sim(st, held)), null);
  // "Finished": the mark comes off and the find is worked out then.
  const { ask, ...rest } = held;
  putRec(st, rest, nov(16, 11));
  const done = st.log.get(held.id);
  assert.deepEqual(bestSince(st, done, sim(st, done)), { type: 'record', tier: 3, text: 'Fastest of your 11 tasks of this kind.' });
  // "Stopped partway": no record, and the card says so.
  putRec(st, { ...rest, why: 'partway' }, nov(16, 12));
  const part = st.log.get(held.id);
  assert.equal(bestSince(st, part, sim(st, part)), null);
  assert.equal(taskResult(st, part).compare, 'Stopped partway. Logged, and left out of comparisons.');
});

test('taskResult: a task with steps that was finished early says how far it got', () => {
  const { st } = fourSets();
  const steps = [{ name: 'Read', ms: 10 * MIN }, { name: 'Solve', ms: 5 * MIN }, { name: 'Check', ms: null }, { name: 'Write up', ms: null }];
  const rec = addTask(st, nov(16, 10), 15, 'Stats problem set 5', { steps, why: 'partway', target: { ms: 0, basis: 'steps' } });
  const res = taskResult(st, rec);
  assert.deepEqual([res.outcome, res.compare, res.rank], ['plain', '2 of 4 steps done. Stopped before the rest, so it is left out of comparisons.', '']);
  const next = taskResult(st, addTask(st, nov(16, 14), 46, 'Stats problem set 6'));
  assert.equal(next.cmp.n, 4, 'and it is not one of the times the next card compares with');
});

test('the numbers on a comparison line add up as printed', () => {
  // A time with a fraction of a second: 10:00.6 against a target of 13:52.4.
  const { st, pool } = fourSets();
  const target = ghost(13 * MIN + 52_400, pool[0]);
  const rec = addTask(st, nov(16, 10), 0, 'Stats problem set 5', { target });
  putRec(st, { ...rec, ms: 10 * MIN + 600, start: rec.end - 10 * MIN - 600 }, NOW);
  const res = taskResult(st, st.log.get(rec.id));
  assert.equal(res.compare, '3:52 under the target (13:52, ‘Stats problem set 1’, Mon 9 Nov).', '13:52 minus 10:00');
  const f = emptyState();
  const run = addFocus(f, nov(16, 10), 0, { target: { ms: 27 * MIN + 55_400, basis: 'scaled' } });
  putRec(f, { ...run, ms: 31 * MIN + 600 }, NOW);
  assert.equal(focusResult(f, f.log.get(run.id)).compare, 'Target 27:55 passed by 3:05.', '31:00 minus 27:55');
});

test('taskResult: a usual range with one value reads "about"', () => {
  const st = emptyState();
  for (let i = 0; i < 4; i++) addTask(st, nov(9 + i, 10), 23, 'Reply to emails');
  const res = taskResult(st, addTask(st, nov(16, 10), 60, 'Reply to emails'));
  assert.equal(res.compare, 'Logged. Tasks like this usually take you about 23 min.');
});

test('focusResult: "longest on record" is said once, by the find', () => {
  const st = emptyState();
  for (let d = 1; d <= 6; d++) addFocus(st, nov(d, 10), 20 + d);
  const res = doFocus(st, nov(9, 10), 100);
  assert.equal(res.find.text, 'Your longest focus run on record.');
  assert.equal(focusResult(st, res.rec, res.rec.end).placing, '');
  // With no find on the card, the placing says it.
  const bare = addFocus(st, nov(10, 10), 110);
  assert.equal(focusResult(st, bare, bare.end).placing, 'Longest of 8 on record.');
});

// ------------------------------------------------------------------ making the week is said on the card

test('findFor: the timer that makes the week says so, once', () => {
  const st = emptyState();
  // Two weeks made earlier, then Monday and Tuesday of this week.
  for (const d of [2, 3, 4, 9, 10, 11, 16, 17]) addFocus(st, nov(d, 10), 30);
  assert.equal(statusLine(st, nov(18, 9), { focusTargetMs: 20 * MIN }), 'A 2 min timer today makes the week.');
  const res = doFocus(st, nov(18, 10), 3);
  assert.deepEqual(res.find, { type: 'week', tier: 2, text: 'Three active days this week. Weeks made so far: 3.' });
  // A second timer the same day does not say it again.
  const again = doFocus(st, nov(18, 11), 3);
  assert.ok(!again.find || again.find.type !== 'week');
  // A fourth active day does not either.
  const thursday = doFocus(st, nov(19, 10), 3);
  assert.ok(!thursday.find || thursday.find.type !== 'week');
});

test('findFor: no week line when a habit tick had already made the week today, and none for a timer under two minutes', () => {
  const st = emptyState();
  addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  for (const d of [16, 17]) addFocus(st, nov(d, 10), 30);
  tick(st, 'g', TODAY, nov(18, 9));
  const res = doFocus(st, nov(18, 10), 3);
  assert.ok(!res.find || res.find.type !== 'week', 'the tick made the week, not this timer');
  const st2 = emptyState();
  for (const d of [16, 17]) addFocus(st2, nov(d, 10), 30);
  assert.equal(doFocus(st2, nov(18, 10), 1.5).find, null, 'a run under two minutes is not an active day');
  const first = emptyState();
  for (const d of [16, 17]) addFocus(first, nov(d, 10), 30);
  assert.equal(doFocus(first, nov(18, 10), 3).find.text, 'Three active days this week.', 'the first week made has no count to give');
});

test('checkFeedback: the count is given when the tick raised it, and left out when it did not', () => {
  const st = emptyState();
  const gym = addHabit(st, 'g', 'Gym', EVERY, nov(1, 8));
  for (let d = 1; d <= 17; d++) addFocus(st, nov(d, 10), 10); // the app in use every day
  for (const d of [10, 12]) tick(st, 'g', key(d), nov(d, 19));
  // Before today's tick: the 10th to the 17th, two of eight. Today's tick
  // pushes the 10th out, so the count is still two.
  tick(st, 'g', TODAY, NOW);
  assert.doesNotMatch(checkFeedback(st, gym, TODAY, NOW).text, /of last/);
  // A box further back that is inside the window does raise it.
  tick(st, 'g', key(15), NOW);
  assert.match(checkFeedback(st, gym, key(15), NOW).text, /3 of last 8\.$/);
});

// ------------------------------------------------------------------ numbers of impossible size

test('milestonesCrossed answers at once for a total of any size, and agrees with stepping through the ladder', () => {
  // The same answers as walking nextHourMark from the earlier total.
  const walk = (beforeMs, afterMs) => {
    let mark = nextHourMark(beforeMs);
    let last = null;
    while (mark <= afterMs) {
      last = mark;
      mark = nextHourMark(mark);
    }
    return last;
  };
  const rand = rng(11);
  for (let i = 0; i < 3000; i++) {
    const before = Math.floor(rand() * 250 * HOUR);
    const after = before + Math.floor(rand() * 12 * HOUR);
    const got = milestonesCrossed({ focusMs: before, tasks: 0 }, { focusMs: after, tasks: 0 }).find((m) => m.kind === 'hours');
    assert.equal(got ? got.at : null, walk(before, after), `${before} to ${after}`);
  }
  const t0 = Date.now();
  const huge = milestonesCrossed({ focusMs: 0, tasks: 0 }, { focusMs: 1e300, tasks: 0 });
  assert.ok(Date.now() - t0 < 200, 'no stepping through 1e293 hours');
  assert.equal(huge.length, 1);
  assert.deepEqual(milestonesCrossed({ focusMs: 0, tasks: 0 }, { focusMs: Infinity, tasks: 0 }), []);
});

test('patterns leave out an entry whose start is no date at all, instead of failing', () => {
  const st = emptyState();
  addDemo(st, NOW);
  addFocus(st, NOW, 25, { start: 8.7e18 }); // a start in nanoseconds: not a date
  addTask(st, NOW, 25, 'Reply to emails', { start: NaN });
  assert.doesNotThrow(() => patterns(st, NOW));
});
