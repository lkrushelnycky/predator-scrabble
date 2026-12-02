// What keeps the app worth opening, especially in a bad week.
//
// Rules this file follows:
//   - Nothing earned is ever taken away. Totals only go up; nothing decays
//     while the person is away.
//   - No points, levels or prizes. Every number is a real quantity: minutes,
//     counts, places on a board.
//   - No streaks that reset to zero. Consistency is a rolling count (see
//     core/stats.js) and a weekly target that is simply quiet in a week
//     that does not reach it.
//   - Only Start, Stop and a habit check are rewarded. Opening the app is
//     not. Every finished timer of two minutes or more counts in full.
//   - The reward that varies is a true fact about the person's own log (a
//     "find"), never dice.
//   - When activity drops, or after days away, targets get easier and the
//     boards default to this week. The app never names this as a state and
//     never counts the days missed; it only says where each target came
//     from.
//
// Everything here is computed from the log. The only stored pieces are a
// few timestamps in state.flags.

import { dayKey, dayOf, addDays, daysBetween, weekStart, weekdayOf, weekdayName, shortDate, MIN, HOUR, DAY, words, clock } from './time.js';
import { tasks, focusRuns, checks, activeHabits, checkValue, hasFlag } from './model.js';
import { median, isDue, cellState, backAfterMiss, habitSummary } from './stats.js';
import { recentRecord, MIN_SAVED_MS } from './targets.js';
import { heldBack, comparable } from './rules.js';

// ------------------------------------------------------------------ activity

/** A timer shorter than this is not saved unless the person asks. */
export { MIN_SAVED_MS };

function cached(state, key, build) {
  const c = state._game && state._game.rev === state.rev ? state._game : (state._game = { rev: state.rev });
  if (!(key in c)) c[key] = build();
  return c[key];
}

/**
 * Days on which the person did something: finished a timer of two minutes
 * or more, or ticked a habit. A tick counts on the day it was made.
 * Returns a sorted array of day keys.
 */
export function activeDays(state) {
  return cached(state, 'activeDays', () => {
    const set = new Set();
    for (const t of tasks(state)) if (t.ms >= MIN_SAVED_MS) set.add(dayOf(t));
    for (const r of focusRuns(state)) if (r.ms >= MIN_SAVED_MS) set.add(dayOf(r));
    for (const c of checks(state)) if (c.v === 1) set.add(checkDay(c));
    return [...set].sort();
  });
}

// The day a tick was made on (not the day it is for). Stored with the tick
// by the device that made it; older ticks fall back to their time read on
// this device's clock.
const checkDay = (c) => (typeof c.on === 'string' && c.on.length === 10 ? c.on : dayKey(c.at || c.u));

// An absence is measured against the person's own rhythm. Someone who works
// every Tuesday and Thursday has four empty days every week, and that is
// their schedule, not time away. `usualGap` is the second-longest run of
// empty days between active days in the four weeks up to an active day:
// the second-longest, so that one real absence does not become "usual".
function usualGap(days, lastIdx) {
  const from = addDays(days[lastIdx], -28);
  const gaps = [];
  for (let i = lastIdx; i >= 1 && days[i - 1] >= from; i--) gaps.push(daysBetween(days[i - 1], days[i]) - 1);
  if (gaps.length < 2) return 0;
  gaps.sort((x, y) => y - x);
  return gaps[1];
}

// Empty days after the active day at `lastIdx` count as time away once
// there are `min` of them and more than is usual for this person.
const isAway = (empty, days, lastIdx, min = 3) => empty >= min && empty > usualGap(days, lastIdx);

/**
 * Days away: full days with nothing entered since the last active day, when
 * that is three or more and longer than the person's usual gap. Otherwise 0
 * (the last entry was recent, this is their normal rhythm, or there are no
 * entries).
 */
export function daysAway(state, now) {
  const days = activeDays(state);
  if (!days.length) return 0;
  const empty = Math.max(0, daysBetween(days[days.length - 1], dayKey(now)) - 1);
  return isAway(empty, days, days.length - 1) ? empty : 0;
}

/** True once a timer of two minutes or more, or a habit tick, is entered today. */
export function activeToday(state, now) {
  const days = activeDays(state);
  return days.length > 0 && days[days.length - 1] === dayKey(now);
}

/** True once anything at all is dated today: any saved timer, any tick made. */
export function anyToday(state, now) {
  const today = dayKey(now);
  return (
    activeToday(state, now) ||
    tasks(state).some((t) => dayOf(t) === today) ||
    focusRuns(state).some((r) => dayOf(r) === today)
  );
}

/**
 * Coming back. After three or more days with nothing entered (and more
 * than the person's usual gap), the first few focus runs get small targets
 * (see targets.js focusTarget). A weekend off is two days and triggers
 * nothing; nor does the regular gap in a two-days-a-week schedule.
 * Returns null, or { away, done, since }:
 *   away   days that were skipped
 *   done   focus runs finished since coming back
 *   since  the day of the first entry back (today, if nothing yet)
 * It stops applying after four focus runs or three active days back.
 */
export function comeback(state, now) {
  return cached(state, `comeback:${dayKey(now)}`, () => {
    const days = activeDays(state);
    const today = dayKey(now);
    if (!days.length) return null;
    const trailing = daysBetween(days[days.length - 1], today) - 1;
    if (isAway(trailing, days, days.length - 1)) return { away: trailing, done: 0, since: today };
    for (let i = days.length - 1; i >= 1; i--) {
      const gap = daysBetween(days[i - 1], days[i]) - 1;
      if (!isAway(gap, days, i - 1)) continue;
      const since = days[i];
      const activeSince = days.length - i;
      const done = focusRuns(state).filter((r) => dayOf(r) >= since).length;
      if (daysBetween(since, today) > 10 || activeSince > 3 || done >= 4) return null;
      return { away: gap, done, since };
    }
    return null;
  });
}

/**
 * Days with nothing entered at all, which habit counts leave out. The app
 * does not know what happened on a day it was not opened, so a long absence
 * is not drawn as a row of empty boxes. The first two days of any such
 * stretch still count, and can be filled in afterwards. So the cost of
 * being away never goes down as the absence gets longer, and it stops at
 * two boxes a habit. Days before the first entry ever are left out too.
 * Returns a function day -> boolean.
 */
export const GAP_COUNTED = 2;
export function gapTest(state, now) {
  return cached(state, `gapTest:${dayKey(now)}`, () => {
    const days = activeDays(state);
    const ranges = [];
    const add = (lastActive, nextActive) => {
      const from = addDays(lastActive, 1 + GAP_COUNTED);
      const to = addDays(nextActive, -1);
      if (from <= to) ranges.push([from, to]);
    };
    for (let i = 1; i < days.length; i++) add(days[i - 1], days[i]);
    const today = dayKey(now);
    if (days.length && days[days.length - 1] < today) add(days[days.length - 1], today);
    // Before the first entry ever there is nothing to go by at all: a habit
    // set up and then left for two weeks does not start with empty boxes.
    const first = days.length ? days[0] : today;
    return (day) => day < first || ranges.some(([a, b]) => day >= a && day <= b);
  });
}

/**
 * The day the person came back, if that followed a gap of a week or more
 * and was within the last 14 days. Boards then offer a "since" window, so a
 * modest run can place without being measured against the weeks before.
 * Returns a day key or null.
 */
export function sinceDay(state, now) {
  const days = activeDays(state);
  const today = dayKey(now);
  for (let i = days.length - 1; i >= 1; i--) {
    if (daysBetween(days[i], today) > 14) return null;
    if (isAway(daysBetween(days[i - 1], days[i]) - 1, days, i - 1, 7)) return days[i];
  }
  return null;
}

// ------------------------------------------------------------------ easing

const countIn = (days, from, to) => days.filter((d) => d >= from && d <= to).length;

/**
 * Signs that things have dropped off. R is the 7 days ending yesterday, B
 * the 28 days before R. Most signals need at least 8 active days in B, so a
 * new user is never flagged. All of it comes from the synced log, so every
 * device reaches the same answer.
 * Returns { activeDays, minutes, habits, targets, focusLength, count }.
 */
export function signals(state, now) {
  return cached(state, `signals:${dayKey(now)}`, () => {
    const today = dayKey(now);
    const rTo = addDays(today, -1);
    const rFrom = addDays(today, -7);
    const bTo = addDays(today, -8);
    const bFrom = addDays(today, -35);
    const days = activeDays(state);
    const aR = countIn(days, rFrom, rTo);
    const aB = countIn(days, bFrom, bTo);
    const all = [...tasks(state), ...focusRuns(state)];
    const msIn = (from, to) => all.reduce((sum, r) => (dayOf(r) >= from && dayOf(r) <= to ? sum + r.ms : sum), 0);
    const runsIn = (from, to) => focusRuns(state).filter((r) => !r.edited && dayOf(r) >= from && dayOf(r) <= to).map((r) => r.ms);
    const out = { activeDays: false, minutes: false, habits: false, targets: false, focusLength: false };
    if (aB >= 8) {
      out.activeDays = aR <= 0.5 * (aB / 4) && aB / 4 - aR >= 2;
      out.minutes = msIn(rFrom, rTo) < 0.6 * (msIn(bFrom, bTo) / 4);
      const fR = runsIn(rFrom, rTo);
      const fB = runsIn(bFrom, bTo);
      out.focusLength = fR.length >= 3 && fB.length >= 3 && median(fR) < 0.6 * median(fB);
      const inGap = gapTest(state, now);
      const rate = (from, to) => {
        let done = 0;
        let due = 0;
        for (const h of activeHabits(state)) {
          for (let d = from; d <= to; d = addDays(d, 1)) {
            // Only due days with a tick or an empty box count: not days
            // excused, paused, before the habit existed or left out as a gap.
            const st = cellState(h, d, checkValue(state, h.id, d), today, inGap);
            if (!isDue(h, d) || (st !== 'done' && st !== 'none')) continue;
            due++;
            if (st === 'done') done++;
          }
        }
        return { due, rate: due ? done / due : null };
      };
      const hR = rate(rFrom, rTo);
      const hB = rate(bFrom, bTo);
      out.habits = hR.due >= 3 && hB.rate !== null && hR.rate <= hB.rate - 0.3;
    }
    const rec = [recentRecord(tasks(state)), recentRecord(focusRuns(state))];
    out.targets = rec.some((r) => r.missRun >= 3 || (r.total >= 8 && r.wins <= 3));
    out.count = ['activeDays', 'minutes', 'habits', 'targets', 'focusLength'].filter((k) => out[k]).length;
    return out;
  });
}

/** Has a drop-off been detected and not yet cleared? */
export function inDip(state) {
  const on = state.flags['dip:on'] || 0;
  const off = Math.max(state.flags['dip:off'] || 0, state.flags.wipedAt || 0);
  return on > off;
}

/**
 * Should the dip flag change now? Checked when the app opens and after each
 * entry. Returns 'on', 'off' or null.
 *   on   two signals are true (and it has been off for three days)
 *   off  three days after it came on, once at most one signal is true and
 *        the last seven days are close to an ordinary week for this person
 *        (one active day fewer than their weekly average is enough, and
 *        never more than three are asked for)
 * Because the baseline trails by four weeks, a long low period becomes the
 * new normal and the signals clear by themselves.
 */
export function dipChange(state, now) {
  const on = state.flags['dip:on'] || 0;
  const off = Math.max(state.flags['dip:off'] || 0, state.flags.wipedAt || 0);
  const sig = signals(state, now);
  if (on <= off) {
    return now - off >= 3 * DAY && sig.count >= 2 ? 'on' : null;
  }
  if (now - on < 3 * DAY) return null;
  const today = dayKey(now);
  const days = activeDays(state);
  const recent = countIn(days, addDays(today, -6), today);
  const weekly = countIn(days, addDays(today, -34), addDays(today, -7)) / 4;
  const need = Math.max(1, Math.min(3, Math.round(weekly) - 1));
  return recent >= need && sig.count <= 1 ? 'off' : null;
}

/** Are targets being eased right now (a dip, or the first days back)? */
export function eased(state, now) {
  return inDip(state) || comeback(state, now) !== null;
}

// ------------------------------------------------------------------ totals and milestones
//
// Lifetime totals only ever go up, and they are the same after an absence
// as before it. The time total counts focus runs only: a task timer and a
// focus run can overlap, and for tasks shorter is better, so task time is
// not something to pile up. Tasks are counted, not summed.

/**
 * Returns { focusMs, runs, tasks, timers, checks, activeDays }.
 */
export function totals(state) {
  return cached(state, 'totals', () => {
    const ts = tasks(state);
    const rs = focusRuns(state);
    return {
      focusMs: rs.reduce((s, r) => s + r.ms, 0),
      runs: rs.length,
      tasks: ts.length,
      timers: ts.length + rs.length,
      checks: checks(state).filter((c) => c.v === 1).length,
      activeDays: activeDays(state).length,
    };
  });
}

/** The next hour milestone above a total: every hour to 10, every 2 to 30, every 5 to 100, then every 10. */
export function nextHourMark(ms) {
  const h = ms / HOUR;
  let step = 1;
  let base = 0;
  if (h >= 100) [step, base] = [10, 100];
  else if (h >= 30) [step, base] = [5, 30];
  else if (h >= 10) [step, base] = [2, 10];
  return (base + (Math.floor((h - base) / step + 1e-9) + 1) * step) * HOUR;
}

const COUNT_MARKS = [1, 5, 10, 25, 50, 75, 100];
/** The next count milestone above n: 1, 5, 10, 25, 50, 75, 100, then every 50. */
export function nextCountMark(n) {
  for (const m of COUNT_MARKS) if (n < m) return m;
  return (Math.floor(n / 50) + 1) * 50;
}

// The highest hour milestone at or under a total, on the same ladder as
// nextHourMark, in hours (0 under one hour). Worked out directly, not by
// stepping, so a total of any size is answered at once.
function hourMarkAtOrUnder(ms) {
  const h = ms / HOUR;
  if (!Number.isFinite(h) || h < 1) return 0;
  if (h >= 100) return Math.floor(h / 10) * 10;
  if (h >= 30) return 30 + Math.floor((h - 30) / 5) * 5;
  if (h >= 10) return 10 + Math.floor((h - 10) / 2) * 2;
  return Math.floor(h);
}

/** Milestones crossed going from one totals object to a later one. */
export function milestonesCrossed(before, after) {
  const out = [];
  const last = hourMarkAtOrUnder(after.focusMs) * HOUR;
  if (last > 0 && last >= nextHourMark(before.focusMs)) out.push({ kind: 'hours', at: last, big: (last / HOUR) % 10 === 0 });
  const tm = nextCountMark(before.tasks);
  if (tm <= after.tasks) out.push({ kind: 'tasks', at: tm, big: tm >= 100 && tm % 100 === 0 });
  return out;
}

// A cost is rounded up to the whole minute and a total down, so doing what
// a line names is always enough to get there. The smallest cost named is
// two minutes: the shortest timer that is saved.
const upMin = (ms) => Math.max(MIN_SAVED_MS, Math.ceil(ms / MIN) * MIN);
const downMin = (ms) => Math.floor(ms / MIN) * MIN;

/** "37 h 42 min of focus in total. 2 h 18 min to 40 hours." or null before the first run. */
export function totalLine(state) {
  const t = totals(state);
  if (!t.runs) return t.tasks ? `${t.tasks} ${t.tasks === 1 ? 'task' : 'tasks'} finished in total.` : null;
  const at = nextHourMark(t.focusMs);
  const hours = at / HOUR;
  return `${words(downMin(t.focusMs))} of focus in total. ${words(upMin(at - t.focusMs))} to ${hours} ${hours === 1 ? 'hour' : 'hours'}.`;
}

// ------------------------------------------------------------------ finds
//
// A find is one true, notable fact about the timer that just finished, that
// the running clock did not already show. The person cannot know which will
// appear, or how big it will be, until they tap Stop, which is what makes
// the Stop tap worth reaching. Every find can be checked against their own
// log. If nothing notable is true, nothing is shown: roughly half of all
// timers end with no find, so one that appears means something.
//
// Most finds are "best since" lines: how far back you have to go to find a
// better one. That is true at any level of performance, so in a bad stretch
// a modest run can honestly be the longest in a week.
//
// Tiers set the strength of the feedback:
//   3  rare: best in a month or more, an all-time record, a 10-hour mark
//   2  best in a week or more, a milestone, the first timer back after
//      days away
//   1  a smaller true fact (best in a few days, a new kind of task)

const ordinal = (n) => {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
};

function sinceWhen(day, today) {
  const n = daysBetween(day, today);
  if (n < 7) return weekdayName(weekdayOf(day));
  return shortDate(day).replace(/^\w+ /, '');
}

/**
 * "Best since" for a finished record, or null.
 *   similar  for a task: [{ task, score }]
 * Returns { type, tier, text }.
 */
export function bestSince(state, rec, similar = []) {
  const today = dayOf(rec);
  if (rec.edited) return null;
  if (rec.kind === 'focus') {
    // Edited runs stay on the boards, so they count here too: the find and
    // the place on the board must agree.
    const earlier = focusRuns(state)
      .filter((r) => r.id !== rec.id && r.end <= rec.end)
      .sort((a, b) => b.end - a.end);
    const at = earlier.findIndex((r) => r.ms >= rec.ms);
    if (at === -1) {
      if (earlier.length >= 5) return { type: 'record', tier: 3, text: 'Your longest focus run on record.' };
      if (earlier.length >= 2) return { type: 'record', tier: 2, text: `Longest of your ${earlier.length + 1} focus runs so far.` };
      return null;
    }
    const n = daysBetween(dayOf(earlier[at]), today);
    if (n >= 3 && at >= 3) {
      return { type: 'since', tier: n >= 30 ? 3 : n >= 7 ? 2 : 1, text: `Longest focus run since ${sinceWhen(dayOf(earlier[at]), today)}.` };
    }
    return null;
  }
  if (heldBack(rec)) return null;
  // The same entries the card compares with, so "fastest of your 5" and
  // "4 similar tasks" on one card agree.
  const earlier = similar
    .map((x) => x.task)
    .filter((t) => t.id !== rec.id && comparable(t) && t.end <= rec.end)
    .sort((a, b) => b.end - a.end);
  const at = earlier.findIndex((t) => t.ms <= rec.ms);
  if (at === -1) {
    if (earlier.length >= 5) return { type: 'record', tier: 3, text: `Fastest of your ${earlier.length + 1} tasks of this kind.` };
    if (earlier.length >= 3) return { type: 'record', tier: 2, text: `Fastest of your ${earlier.length + 1} tasks of this kind.` };
    return null;
  }
  if (at >= 3) return { type: 'since', tier: 2, text: `Fastest of your last ${at + 1} similar tasks.` };
  return null;
}

/**
 * Is this task so much quicker than every earlier one of its kind that it
 * may have been stopped early? True at under half the quickest of three or
 * more comparable earlier tasks. Such a result is not ranked until the
 * person says whether it was finished.
 *   similar  [{ task, score }]
 */
export function veryShort(rec, similar = []) {
  const earlier = similar.map((x) => x.task).filter((t) => t.id !== rec.id && t.end <= rec.end && comparable(t));
  return earlier.length >= 3 && rec.ms < 0.5 * Math.min(...earlier.map((t) => t.ms));
}

/**
 * The find for a record that has just been added to the state.
 *   ctx  { before: totals before it was added, away: days away before it,
 *          firstToday: nothing else finished today yet, similar:
 *          [{task,score}] for a task, eased: targets are being eased }
 * Returns { type, tier, text } or null. The find is stored on the record,
 * so the same kind is not repeated within three timers.
 */
export function findFor(state, rec, ctx) {
  if (rec.ms < MIN_SAVED_MS) return null;
  const c = [];
  const add = (type, tier, text) => c.push({ type, tier, text });
  const today = dayOf(rec);
  const after = totals(state);
  const timers = [...tasks(state), ...focusRuns(state)];

  // The week was made by this timer: it is the first thing entered today,
  // and today is the third active day. This is the one goal the home screen
  // names every week, so the card says when it is reached.
  const wk = week(state, rec.end);
  const elseToday =
    timers.some((r) => r.id !== rec.id && r.ms >= MIN_SAVED_MS && dayOf(r) === today) || checks(state).some((x) => x.v === 1 && checkDay(x) === today);
  if (wk.made && wk.active === WEEK_TARGET && !elseToday && wk.cells.some((x) => x.day === today && x.active)) {
    add('week', 2, wk.weeksMade > 1 ? `Three active days this week. Weeks made so far: ${wk.weeksMade}.` : 'Three active days this week.');
  }

  for (const m of milestonesCrossed(ctx.before, after)) {
    if (m.kind === 'hours') add('hours', m.big ? 3 : 2, `${m.at / HOUR} ${m.at === HOUR ? 'hour' : 'hours'} of focus in total.`);
    if (m.kind === 'tasks') add('tasks', m.big ? 3 : m.at >= 25 ? 2 : 1, m.at === 1 ? 'First task finished.' : `${ordinal(m.at)} task finished.`);
  }
  const prior = activeDays(state).filter((d) => d < today);
  const lastDay = prior[prior.length - 1];
  const timerOn = (day) => timers.some((r) => r.id !== rec.id && r.ms >= MIN_SAVED_MS && dayOf(r) === day);
  if (ctx.away >= 3 && ctx.firstToday) {
    add('back', 2, lastDay ? `First timer since ${sinceWhen(lastDay, today)}.` : 'First timer back.');
  } else if (ctx.eased && ctx.firstToday && timerOn(addDays(today, -1)) && !timerOn(addDays(today, -2))) {
    add('second', 2, 'Second day in a row with a timer.');
  }
  // A task broken into steps is not raced, so it earns no speed records.
  const stepped = rec.kind === 'task' && Array.isArray(rec.steps) && rec.steps.length > 0;
  const best = stepped ? null : bestSince(state, rec, ctx.similar || []);
  if (best) c.push(best);

  if (rec.kind === 'focus' && !rec.edited) {
    const runs = focusRuns(state);
    const wd = weekdayOf(today);
    const sameWd = runs.filter((r) => r.id !== rec.id && r.end <= rec.end && weekdayOf(dayOf(r)) === wd);
    if (!ctx.eased && sameWd.length >= 3 && sameWd.every((r) => r.ms < rec.ms)) add('weekday', 2, `Your longest run on a ${weekdayName(wd)}.`);
    // Most focus in one day since some earlier day.
    const sums = new Map();
    for (const r of runs) if (r.end <= rec.end) sums.set(dayOf(r), (sums.get(dayOf(r)) || 0) + r.ms);
    const mine = sums.get(today) || 0;
    const days = [...sums.keys()].filter((d) => d < today).sort().reverse();
    const beaten = days.findIndex((d) => sums.get(d) >= mine);
    const reach = beaten === -1 ? days.length : beaten;
    const crossedNow = days.slice(0, reach).some((d) => sums.get(d) >= mine - rec.ms);
    if (reach >= 5 && crossedNow) {
      add('daytotal', 2, beaten === -1 ? 'Most focus time in one day on record.' : `Most focus time in a day since ${sinceWhen(days[beaten], today)}.`);
    }
    const then = sums.get(addDays(today, -7)) || 0;
    if (then >= 5 * MIN && mine > then && mine - rec.ms <= then) add('weekago', 1, `More focus time today than last ${weekdayName(wd)}.`);
  }

  if (rec.kind === 'task' && !rec.edited) {
    const earlier = (ctx.similar || []).map((x) => x.task).filter((t) => t.id !== rec.id && t.end <= rec.end);
    const n = earlier.length;
    if (stepped) {
      if (!earlier.some((t) => Array.isArray(t.steps) && t.steps.length)) {
        add('stepsfirst', 1, 'First run with its steps timed. Next time each step shows its usual time.');
      }
    } else if (n === 0) add('baseline', 1, `First of its kind. ${clock(rec.ms)} is now the time to beat.`);
    if ([10, 25, 50, 100].includes(n + 1)) add('nth', 1, `${ordinal(n + 1)} task of this kind.`);
  }

  // No repeat of the same kind of find within the last three timers, except
  // the rare ones, and except the week: it can only come once a week, and
  // someone with one timer on each of three days must hear it every week.
  const others = timers.filter((r) => r.id !== rec.id && r.end <= rec.end);
  const recentTypes = others
    .sort((a, b) => b.end - a.end)
    .slice(0, 3)
    .map((r) => r.find && r.find.type);
  const fresh = c.filter((f) => f.tier >= 3 || f.type === 'week' || !recentTypes.includes(f.type));
  if (!fresh.length) return null;
  // Highest tier wins; among equals the first listed wins (the week, then
  // milestones, the return, then records).
  let pick = fresh[0];
  for (const f of fresh) if (f.tier > pick.tier) pick = f;
  // The full celebration happens at most once a day.
  if (pick.tier >= 3 && others.some((r) => dayOf(r) === today && r.find && r.find.tier >= 3)) pick = { ...pick, tier: 2 };
  return pick;
}

/**
 * Feedback for a habit check: { tier, text }.
 *   1  the first check after one or more due days with no entry, with the
 *      date of the last one ("First since Tue 24 Nov."), or the last of
 *      today's due habits
 *   0  an ordinary check
 * The text ends with the rolling count ("6 of last 8.") once there are two
 * boxes to count, the ticked one is among them, and the tick raised it.
 */
export function checkFeedback(state, habit, day, now) {
  const today = dayKey(now);
  const inGap = gapTest(state, now);
  const valueOf = (id, d) => checkValue(state, id, d);
  const sum = habitSummary(habit, valueOf, today, { inGap });
  // A box ticked further back than the count reaches: plain, with no count.
  if (!sum.done) return { tier: 0, text: `${habit.name} checked.` };
  // The count is given only when this tick raised it. The window is a fixed
  // number of boxes, so a new tick can push an older one out and leave the
  // number where it was; printing it then would read as "no progress".
  const was = habitSummary(habit, (id, d) => (id === habit.id && d === day ? 0 : valueOf(id, d)), today, { inGap });
  // Nor on a habit's only tick so far: "1 of last 8" reads as a score.
  const count = sum.of >= 2 && sum.done >= 2 && sum.done > was.done ? ` ${sum.done} of last ${sum.of}.` : '';
  if (day <= today && isDue(habit, day) && backAfterMiss(habit, valueOf, day, today, inGap)) {
    let last = null;
    for (let i = 1; i <= 120 && !last; i++) {
      const d = addDays(day, -i);
      if (checkValue(state, habit.id, d) === 1) last = d;
    }
    return { tier: 1, text: `${habit.name} checked.${last ? ` First since ${shortDate(last)}.` : ''}${count}` };
  }
  if (day === today) {
    const due = activeHabits(state).filter((h) => isDue(h, today));
    if (due.length > 1 && due.every((h) => checkValue(state, h.id, today) >= 1)) {
      return { tier: 1, text: `${habit.name} checked. That is all of today’s.${count}` };
    }
  }
  return { tier: 0, text: `${habit.name} checked.${count}` };
}

/**
 * Due habit days in the last week with nothing entered, to offer as chips
 * ("tap any that happened, leave the rest"). Offered only after something
 * has been done today, never as the first thing on screen.
 * Returns [{ habit, day }] oldest first.
 */
export function openBoxes(state, now) {
  const today = dayKey(now);
  const inGap = gapTest(state, now);
  const out = [];
  for (let i = 7; i >= 1; i--) {
    const day = addDays(today, -i);
    for (const h of activeHabits(state)) {
      if (cellState(h, day, checkValue(state, h.id, day), today, inGap) === 'none') out.push({ habit: h, day });
    }
  }
  return out;
}

// ------------------------------------------------------------------ the week
//
// In place of a daily streak there is a weekly target: three active days,
// Monday to Sunday. A day counts once anything is entered on it, or once a
// running timer passes two minutes. The target never moves, so it never
// visibly shrinks in a bad month, and it is never seven, so a week survives
// bad days. A week that reaches it is "made" and joins a lifetime count
// that only goes up. A week that can no longer reach it just shows its
// days, with no target and no verdict.

export const WEEK_TARGET = 3;

/**
 * This week's progress.
 *   opts.liveToday  a running timer has passed two minutes today
 * Returns {
 *   active      active days so far this week
 *   cells       [{ day, active, today, future }] Monday to Sunday
 *   made        the week has reached three active days
 *   reachable   three is still possible this week
 *   weeksMade   weeks made in total, this one included
 * }
 */
export function week(state, now, opts = {}) {
  return cached(state, `week:${dayKey(now)}:${opts.liveToday ? 1 : 0}`, () => {
    const today = dayKey(now);
    const set = new Set(activeDays(state));
    if (opts.liveToday) set.add(today);
    const thisMonday = weekStart(today);
    const counts = new Map();
    for (const d of set) counts.set(weekStart(d), (counts.get(weekStart(d)) || 0) + 1);
    let weeksMade = 0;
    for (const n of counts.values()) if (n >= WEEK_TARGET) weeksMade++;
    const cells = [];
    let active = 0;
    let left = 0;
    for (let i = 0; i < 7; i++) {
      const day = addDays(thisMonday, i);
      const isActive = set.has(day);
      if (isActive) active++;
      else if (day >= today) left++;
      cells.push({ day, active: isActive, today: day === today, future: day > today });
    }
    return { active, cells, made: active >= WEEK_TARGET, reachable: active + left >= WEEK_TARGET, weeksMade };
  });
}

/** One line describing the week. Never renders a zero count or a deficit. */
export function weekLine(wk) {
  const todayActive = wk.cells.some((c) => c.today && c.active);
  if (wk.made) return wk.active > WEEK_TARGET ? `Week made, and ${wk.active} active days so far.` : 'Week made: 3 active days.';
  if (!wk.reachable) {
    if (wk.active === 0) return 'Today would be the first active day this week.';
    return todayActive ? `${wk.active} active ${wk.active === 1 ? 'day' : 'days'} this week.` : `Today would be active day ${wk.active + 1} this week.`;
  }
  if (wk.active === 0) return 'Three active days make the week. Today would be the first.';
  const more = WEEK_TARGET - wk.active;
  if (todayActive) return `${wk.active} of 3 active days this week. ${more === 1 ? 'One more makes the week.' : `${more} more make the week.`}`;
  return more === 1 ? '2 of 3 active days this week. Today would make the week.' : '1 of 3 active days this week. Today would be the second.';
}

/**
 * Last week in totals, to show once after the first finished timer of a new
 * week. Not produced for a week with fewer than two active days: there is
 * no recap of a bad week.
 * Returns { focusMs, tasks, checks, activeDays, bestRunMs, monday } or null.
 */
export function lastWeekRecap(state, now) {
  const monday = weekStart(dayKey(now));
  const from = addDays(monday, -7);
  const to = addDays(monday, -1);
  const active = countIn(activeDays(state), from, to);
  if (active < 2) return null;
  const inRange = (r) => dayOf(r) >= from && dayOf(r) <= to;
  const runs = focusRuns(state).filter(inRange);
  return {
    monday,
    activeDays: active,
    focusMs: runs.reduce((s, r) => s + r.ms, 0),
    bestRunMs: runs.reduce((m, r) => Math.max(m, r.ms), 0),
    tasks: tasks(state).filter(inRange).length,
    checks: checks(state).filter((c) => c.v === 1 && c.day >= from && c.day <= to).length,
  };
}

// ------------------------------------------------------------------ what is within reach

function focusByDay(state) {
  return cached(state, 'focusByDay', () => {
    const m = new Map();
    for (const r of focusRuns(state)) m.set(dayOf(r), (m.get(dayOf(r)) || 0) + r.ms);
    return m;
  });
}

/**
 * Has the person been at it for a long unbroken stretch? After four timers
 * back to back, or two hours of them, the app stops naming a next goal and
 * just states the total. A loop that always has one more goal a few minutes
 * away produces a five-hour day followed by four empty ones.
 */
export function longStretch(state, now) {
  const all = [...tasks(state), ...focusRuns(state)].filter((r) => now - r.end < 12 * HOUR).sort((a, b) => b.end - a.end);
  let chain = 0;
  let total = 0;
  let from = now; // the start of the stretch so far, walking backwards
  for (const r of all) {
    if (from - r.end > 15 * MIN) break;
    chain++;
    // A task and a focus run can overlap: count the time once.
    if (r.start < from) {
      total += Math.min(from, r.end) - r.start;
      from = r.start;
    }
  }
  return chain >= 4 || total >= 2 * HOUR;
}

/**
 * The closest thing within reach, as one line with its cost in minutes, or
 * null. Only things reachable in `cap` minutes qualify (30 normally, 15
 * when targets are eased), so a strong past week never shows up here as a
 * deficit. The candidates are a lifetime hour mark, passing yesterday's
 * focus total, a place on this week's board, and making the week.
 */
export function withinReach(state, now, opts = {}) {
  const cap = opts.eased ? 15 : 30;
  const today = dayKey(now);
  const sums = focusByDay(state);
  const mine = sums.get(today) || 0;
  const cands = [];
  const t = totals(state);
  if (!t.timers) return null;
  if (t.runs) {
    const hourAt = nextHourMark(t.focusMs);
    const hours = hourAt / HOUR;
    const need = upMin(hourAt - t.focusMs);
    cands.push({ minutes: need / MIN, order: 1, text: `${words(need)} more focus reaches ${hours} ${hours === 1 ? 'hour' : 'hours'} in total.` });
  }
  const wk = week(state, now, opts);
  if (!wk.made && wk.active === WEEK_TARGET - 1 && !wk.cells.some((c) => c.today && c.active)) {
    cands.push({ minutes: 2, order: 0, text: 'A 2 min timer today makes the week.' });
  }
  const yesterday = sums.get(addDays(today, -1)) || 0;
  if (yesterday > mine) {
    const need = upMin(yesterday - mine + 1000);
    cands.push({ minutes: need / MIN, order: 2, text: `${words(need)} more focus today passes yesterday’s ${words(downMin(yesterday))}.` });
  }
  const runs = focusRuns(state)
    .filter((r) => weekStart(dayOf(r)) === weekStart(today))
    .sort((a, b) => b.ms - a.ms);
  if (runs.length >= 3) {
    const need = upMin(runs[2].ms + 1000);
    cands.push({ minutes: need / MIN, order: 3, text: `A ${words(need)} focus run takes 3rd this week.` });
  } else if (runs.length === 0) {
    cands.push({ minutes: 2, order: 3, text: 'The top spot on this week’s board is open. The next focus run takes it.' });
  }
  const ok = cands.filter((c) => c.minutes >= 2 && c.minutes <= cap).sort((a, b) => a.minutes - b.minutes || a.order - b.order);
  return ok[0] || null;
}

/** Today so far, as a plain total: "Today: 1 h 52 min of focus, 2 tasks." */
export function todayLine(state, now) {
  const today = dayKey(now);
  const focusMs = focusByDay(state).get(today) || 0;
  const nRuns = focusRuns(state).filter((r) => dayOf(r) === today).length;
  const nTasks = tasks(state).filter((x) => dayOf(x) === today).length;
  const due = activeHabits(state).filter((h) => isDue(h, today) || checkValue(state, h.id, today) === 1);
  const done = due.filter((h) => checkValue(state, h.id, today) === 1).length;
  const parts = [];
  if (focusMs) parts.push(`${words(focusMs)} of focus${nRuns > 1 ? ` across ${nRuns} runs` : ''}`);
  if (nTasks) parts.push(`${nTasks} ${nTasks === 1 ? 'task' : 'tasks'}`);
  if (done) parts.push(`${done} of ${due.length} ${due.length === 1 ? 'habit' : 'habits'}`);
  return parts.length ? `Today: ${parts.join(', ')}.` : '';
}

/**
 * The one status line at the top of the home screen. It names the next
 * small thing, never what was missed. First match wins:
 *   1. back after three or more days: the first target, nothing else
 *   2. after a long unbroken stretch: today's total, no prompt
 *   3. something within reach
 *   4. nothing logged today: the first target
 *   5. today's totals
 *   opts.focusTargetMs  the focus target that would be offered now
 *   opts.patternReady   a pattern is waiting for the next finished timer
 */
export function statusLine(state, now, opts = {}) {
  const isActive = activeToday(state, now);
  const t = totals(state);
  const target = opts.focusTargetMs ? words(opts.focusTargetMs) : '';
  const todays = todayLine(state, now) || 'Today has its first entry.';
  if (!t.timers && !t.checks) return 'Nothing logged yet. Your first timer sets the first time to beat.';
  if (daysAway(state, now) >= 3 && !isActive) return `First target: ${target || '5 min'}. Nothing to catch up on.`;
  if (isActive && longStretch(state, now)) return todays;
  if (opts.patternReady) return 'A pattern from your log is ready. It shows after your next finished timer.';
  const reach = withinReach(state, now, opts);
  if (reach) return reach.text;
  if (!anyToday(state, now)) return target ? `Nothing logged today yet. First target: ${target}.` : 'Nothing logged today yet.';
  return todays;
}

/**
 * The one task queued for next time, or null. It is dropped without comment
 * after three days, or at once after three or more days away: by then it may
 * be the very task being avoided, and it is never shown as overdue.
 */
export function queued(state, now) {
  const plan = state.plan;
  if (!plan || !plan.desc || !state.planU) return null;
  if (now - state.planU > 3 * DAY) return null;
  if (daysAway(state, now) >= 3) return null;
  return plan.desc;
}

export { hasFlag };
