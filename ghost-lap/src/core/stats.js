// Numbers the screens show: how a task compares with similar ones, the focus
// leaderboards, habit consistency, and daily and weekly totals.
// Pure functions over the records described in core/model.js.

import { dayKey, dayOf, addDays, weekStart, lastDays, weekdayOf, daysBetween } from './time.js';

// Times are whole milliseconds, so a list of whole numbers gives a whole
// number back. Any other list gives the exact value.
const tidy = (value, nums) => (nums.every(Number.isInteger) ? Math.round(value) : value);

export function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : tidy((s[mid - 1] + s[mid]) / 2, s);
}

/** Value at quantile q (0..1) of an unsorted list, linear interpolation. */
export function quantile(nums, q) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const pos = (s.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return tidy(s[lo] + (s[hi] - s[lo]) * (pos - lo), s);
}

// ------------------------------------------------------------------ tasks

/**
 * Compare a finished task with similar past tasks.
 *   similar  [{ task, score }] from similarTo(), without the task itself.
 * Only similar tasks that finished before this one are used, so the result
 * for an old task does not change when newer ones are added.
 *
 * Returns {
 *   n            how many similar earlier tasks there are
 *   medianMs     their median time (0 when n = 0)
 *   fastestMs, slowestMs
 *   rank, of     this task's place among them plus itself, 1 = fastest
 *   deltaMs      task.ms - medianMs (negative = faster than usual)
 *   ratio        task.ms / medianMs (1 when n = 0)
 *   verdict      'first' | 'fastest' | 'faster' | 'typical' | 'slower' | 'slowest'
 *   previous     { task, deltaMs } for the most recent similar task, or null
 *   points       [{ id, desc, ms, end, day, isThis }] oldest first, this task last
 * }
 */
export function compareTask(task, similar) {
  const earlier = similar.map((s) => s.task).filter((t) => t.id !== task.id && t.end <= task.end);
  earlier.sort((a, b) => a.end - b.end);
  const times = earlier.map((t) => t.ms);
  const n = times.length;
  const points = earlier.map((t) => ({ id: t.id, desc: t.desc, ms: t.ms, end: t.end, day: dayOf(t), isThis: false }));
  points.push({ id: task.id, desc: task.desc, ms: task.ms, end: task.end, day: dayOf(task), isThis: true });
  if (!n) {
    return { n: 0, medianMs: 0, fastestMs: 0, slowestMs: 0, rank: 1, of: 1, deltaMs: 0, ratio: 1, verdict: 'first', previous: null, points };
  }
  const medianMs = median(times);
  const fastestMs = Math.min(...times);
  const slowestMs = Math.max(...times);
  const rank = 1 + times.filter((ms) => ms < task.ms).length;
  const of = n + 1;
  const ratio = medianMs > 0 ? task.ms / medianMs : 1;
  let verdict;
  if (n >= 2 && task.ms < fastestMs) verdict = 'fastest';
  else if (ratio <= 0.9) verdict = 'faster';
  else if (ratio < 1.1) verdict = 'typical';
  else if (n >= 2 && task.ms > slowestMs) verdict = 'slowest';
  else verdict = 'slower';
  const last = earlier[earlier.length - 1];
  return {
    n,
    medianMs,
    fastestMs,
    slowestMs,
    rank,
    of,
    deltaMs: task.ms - medianMs,
    ratio,
    verdict,
    previous: { task: last, deltaMs: task.ms - last.ms },
    points,
  };
}

// ------------------------------------------------------------------ focus boards
//
// Boards come in windows: this week (from Monday, so there is an open top
// spot every week), the last 30 days, and all time. After a gap of a week
// or more there is also a window from the day of the return, named by its
// date. This week is always the default; the others are one tap away and
// are never the first thing shown.

export const PERIODS = ['week', 'd30', 'all'];

// `d` is the day the entry belongs to (see time.js dayOf).
function inPeriod(d, period, refDay, sinceDay) {
  if (period === 'all') return true;
  if (period === 'week') return weekStart(d) === weekStart(refDay);
  if (period === 'd30') return daysBetween(d, refDay) < 30;
  if (period === 'since') return Boolean(sinceDay) && d >= sinceDay;
  return false;
}

const longestFirst = (a, b) => b.ms - a.ms || a.end - b.end;

/**
 * Longest single focus runs as of `now`.
 * Returns { week, d30, all, since }, each [{ run, rank }] longest first.
 * `since` is filled only when opts.sinceDay is given.
 */
export function boards(runs, now, opts = {}) {
  const { limit = 10, sinceDay = null } = opts;
  const refDay = dayKey(now);
  const out = {};
  for (const p of [...PERIODS, 'since']) {
    out[p] =
      p === 'since' && !sinceDay
        ? []
        : runs
            .filter((r) => inPeriod(dayOf(r), p, refDay, sinceDay))
            .sort(longestFirst)
            .slice(0, limit)
            .map((run, i) => ({ run, rank: i + 1 }));
  }
  return out;
}

/**
 * Days with the most focus time, as of `now`. Several short runs with
 * breaks between them can top this board, which a single-run board ignores.
 * Returns { week, d30, all, since }, each [{ day, ms, runs, rank }].
 */
export function dayBoards(runs, now, opts = {}) {
  const { limit = 10, sinceDay = null } = opts;
  const refDay = dayKey(now);
  const byDay = new Map();
  for (const r of runs) {
    const d = dayOf(r);
    const row = byDay.get(d) || { day: d, ms: 0, runs: 0, end: r.end };
    row.ms += r.ms;
    row.runs++;
    if (r.end > row.end) row.end = r.end;
    byDay.set(d, row);
  }
  const rows = [...byDay.values()];
  const out = {};
  for (const p of [...PERIODS, 'since']) {
    out[p] =
      p === 'since' && !sinceDay
        ? []
        : rows
            .filter((row) => inPeriod(row.day, p, refDay, sinceDay))
            .sort((a, b) => b.ms - a.ms || (a.day < b.day ? -1 : 1))
            .slice(0, limit)
            .map((row, i) => ({ ...row, rank: i + 1 }));
  }
  return out;
}

/**
 * Where one run stands in each window, judged on the day it ended.
 * Returns { week, d30, all, since }, each { rank, of }.
 */
export function placement(run, runs, sinceDay = null) {
  const refDay = dayOf(run);
  const out = {};
  for (const p of [...PERIODS, 'since']) {
    const pool = runs.filter((r) => r.id !== run.id && r.end <= run.end && inPeriod(dayOf(r), p, refDay, sinceDay));
    out[p] = { rank: 1 + pool.filter((r) => r.ms >= run.ms).length, of: pool.length + 1 };
  }
  return out;
}

/**
 * The placing worth reporting: the widest window in which the run is in
 * the top three of a board that has more entries than its rank. A last
 * place, or "#1 of 1", is not a placing and returns null.
 * Returns { period, rank, of } or null.
 */
export function bestPlacing(place, sinceDay = null) {
  for (const p of ['all', 'd30', 'since', 'week']) {
    if (p === 'since' && !sinceDay) continue;
    const x = place[p];
    if (x && x.rank <= 3 && x.of > x.rank) return { period: p, rank: x.rank, of: x.of };
  }
  return null;
}

/** The longest run in a window as of `now`, or null. */
export function bestRun(runs, period, now, sinceDay = null) {
  const refDay = dayKey(now);
  let best = null;
  for (const r of runs) {
    if (inPeriod(dayOf(r), period, refDay, sinceDay) && (!best || r.ms > best.ms)) best = r;
  }
  return best;
}

// ------------------------------------------------------------------ habits
//
// Consistency is shown as a rolling count ("6 of last 8"), never as a streak
// that resets to zero. One day is always worth exactly one cell, whether it
// follows ten good days or ten empty ones. A past due day with no entry is
// "none": the app does not know what happened and does not call it missed.
//
// A habit remembers its own history, so editing it never rewrites the past:
//   habit.sched   [{ from: day, days: [7] }] when the due days have ever
//                 changed: the due days in force from each day on
//   habit.pauses  [{ from: day, to: day | null }] stretches when it was
//                 paused; `to` is null while it still is

/** The habit with new due days from `day` on; earlier days keep theirs. */
export function withDueDays(habit, days, day) {
  const same = (a, b) => a.length === b.length && a.every((v, i) => Boolean(v) === Boolean(b[i]));
  if (same(habit.days || [], days)) return habit;
  const sched = habit.sched && habit.sched.length ? habit.sched.map((x) => ({ ...x })) : [{ from: dayKey(habit.created), days: habit.days }];
  const last = sched[sched.length - 1];
  if (last.from >= day) last.days = days;
  else sched.push({ from: day, days });
  return { ...habit, days, sched };
}

/** The habit paused or resumed on `day`. */
export function withPause(habit, paused, day) {
  const pauses = (habit.pauses || []).map((x) => ({ ...x }));
  const open = pauses.find((x) => !x.to);
  if (paused && !open) pauses.push({ from: day, to: null });
  if (!paused && open) {
    // Paused and resumed on the same day: nothing was skipped.
    if (open.from >= day) pauses.splice(pauses.indexOf(open), 1);
    else open.to = addDays(day, -1);
  }
  return { ...habit, archived: paused, pauses };
}

function dueDaysOn(habit, day) {
  const sched = habit.sched;
  if (!sched || !sched.length) return habit.days;
  let days = sched[0].days;
  for (const x of sched) if (x.from <= day) days = x.days;
  return days;
}

const pausedOn = (habit, day) => Boolean(habit.pauses) && habit.pauses.some((x) => x.from <= day && (!x.to || day <= x.to));

/** Was (or is) this habit meant to happen on this day? */
export function isDue(habit, day) {
  const days = dueDaysOn(habit, day);
  return Boolean(days && days[weekdayOf(day)]);
}

/**
 * What one grid cell shows.
 *   'done'     checked off (on a due day or not)
 *   'excused'  marked "didn't apply" (cancelled, sick, away)
 *   'open'     due today and not checked yet
 *   'none'     due on a past day, nothing entered
 *   'off'      not a due day
 *   'paused'   a due day while the habit was paused
 *   'before'   the day the habit was set up or earlier, nothing entered
 *   'gap'      part of a stretch of days with no entries at all, past its
 *              first two days
 *   'future'   a day that has not come yet
 * inGap(day) is optional; see core/game.js gapTest().
 */
export function cellState(habit, day, value, today, inGap = null) {
  if (value === 1) return 'done';
  if (value === 2) return 'excused';
  if (day > today) return 'future';
  if (!isDue(habit, day)) return 'off';
  if (pausedOn(habit, day)) return 'paused';
  if (day === today) return 'open';
  if (day <= dayKey(habit.created)) return 'before';
  if (inGap && inGap(day)) return 'gap';
  return 'none';
}

/**
 * Consistency of one habit.
 *   valueOf(habitId, day) -> 0 | 1 | 2
 *   opts.inGap   day -> boolean, days to leave out entirely
 *   opts.window  how many due occurrences the rolling count covers (8)
 * Returns {
 *   done, of     the rolling count over the last `window` occurrences that
 *                were done or had no entry. Excused days, paused days, gap
 *                days, days before the habit existed and today-still-open
 *                are left out.
 *   bestRun      the most occurrences ever done in a row (excused, paused
 *                and gap days skipped). It never goes down. There is no
 *                "current run": that would be a streak that resets.
 *   openToday    true when it is due today and not yet checked
 * }
 */
export function habitSummary(habit, valueOf, today, opts = {}) {
  const { inGap = null, window = 8 } = opts;
  const first = dayKey(habit.created);
  const span = Math.max(0, daysBetween(first, today)) + 60;
  let done = 0;
  let of = 0;
  let bestRun = 0;
  let streak = 0;
  for (let i = 0; i <= span; i++) {
    const day = addDays(today, -i);
    const st = cellState(habit, day, valueOf(habit.id, day), today, inGap);
    if (st === 'done') {
      if (of < window) {
        done++;
        of++;
      }
      streak++;
      if (streak > bestRun) bestRun = streak;
    } else if (st === 'none') {
      if (of < window) of++;
      streak = 0;
    }
  }
  const openToday = cellState(habit, today, valueOf(habit.id, today), today, inGap) === 'open';
  return { done, of, bestRun, openToday };
}

/**
 * True when checking this habit off on `day` follows one or more due days
 * with no entry: the return after a miss, which earns stronger feedback
 * than an ordinary check. Days that are left out of the count (excused,
 * paused, a gap) are looked past, so the first check after two weeks away
 * counts as a return too.
 */
export function backAfterMiss(habit, valueOf, day, today, inGap = null) {
  for (let i = 1; i <= 120; i++) {
    const d = addDays(day, -i);
    const st = cellState(habit, d, valueOf(habit.id, d), today, inGap);
    if (st === 'none') return true;
    if (st === 'done' || st === 'before') return false;
  }
  return false;
}

/**
 * Weeks of cells for the grid, oldest week first, each Monday to Sunday:
 * [{ start, cells: [{ day, state, value }] }].
 */
export function habitGrid(habit, valueOf, today, weeks = 12, inGap = null) {
  const out = [];
  const thisMonday = weekStart(today);
  for (let w = weeks - 1; w >= 0; w--) {
    const start = addDays(thisMonday, -7 * w);
    const cells = [];
    for (let i = 0; i < 7; i++) {
      const day = addDays(start, i);
      const value = valueOf(habit.id, day);
      cells.push({ day, value, state: cellState(habit, day, value, today, inGap) });
    }
    out.push({ start, cells });
  }
  return out;
}

// ------------------------------------------------------------------ totals

/**
 * Per-day totals for the n days ending at endDay, oldest first:
 * [{ day, focusMs, runCount, bestRunMs, taskMs, taskCount }].
 */
export function dailyTotals(taskList, runs, endDay, n) {
  const days = lastDays(endDay, n);
  const map = new Map(days.map((day) => [day, { day, focusMs: 0, runCount: 0, bestRunMs: 0, taskMs: 0, taskCount: 0 }]));
  for (const r of runs) {
    const row = map.get(dayOf(r));
    if (!row) continue;
    row.focusMs += r.ms;
    row.runCount++;
    if (r.ms > row.bestRunMs) row.bestRunMs = r.ms;
  }
  for (const t of taskList) {
    const row = map.get(dayOf(t));
    if (!row) continue;
    row.taskMs += t.ms;
    row.taskCount++;
  }
  return days.map((d) => map.get(d));
}

function sumRange(taskList, runs, fromDay, toDay) {
  const out = { focusMs: 0, runCount: 0, bestRunMs: 0, taskMs: 0, taskCount: 0, activeDays: 0 };
  const active = new Set();
  for (const r of runs) {
    const d = dayOf(r);
    if (d < fromDay || d > toDay) continue;
    out.focusMs += r.ms;
    out.runCount++;
    if (r.ms > out.bestRunMs) out.bestRunMs = r.ms;
    active.add(d);
  }
  for (const t of taskList) {
    const d = dayOf(t);
    if (d < fromDay || d > toDay) continue;
    out.taskMs += t.ms;
    out.taskCount++;
    active.add(d);
  }
  out.activeDays = active.size;
  return out;
}

/**
 * This week so far against last week.
 * Returns { thisWeek, lastWeekSameDays, lastWeek }, each
 * { focusMs, runCount, bestRunMs, taskMs, taskCount, activeDays }.
 * lastWeekSameDays covers last Monday up to the same weekday as today, so
 * a Wednesday is compared with a Wednesday.
 */
export function weekSummary(taskList, runs, today) {
  const start = weekStart(today);
  const lastStart = addDays(start, -7);
  const offset = daysBetween(start, today);
  return {
    thisWeek: sumRange(taskList, runs, start, today),
    lastWeekSameDays: sumRange(taskList, runs, lastStart, addDays(lastStart, offset)),
    lastWeek: sumRange(taskList, runs, lastStart, addDays(start, -1)),
  };
}

/** What ended focus runs since a day: [{ why, count }] most common first. */
export function whyBreakdown(runs, sinceDay) {
  const counts = new Map();
  for (const r of runs) {
    if (!r.why || dayOf(r) < sinceDay) continue;
    counts.set(r.why, (counts.get(r.why) || 0) + 1);
  }
  return [...counts].map(([why, count]) => ({ why, count })).sort((a, b) => b.count - a.count);
}
