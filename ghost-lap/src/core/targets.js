// Picking the time to aim for before a timer starts.
//
// The target is a real past entry of the person's own wherever possible:
// "47:00, from 'Stats problem set 4', Tuesday". It is an ordinary entry from
// about a week ago, never the personal best, and it is chosen so that it
// gets beaten about seven times in ten. A miss makes the next target easier
// by more than twice as much as a win makes it harder, and the target that
// follows a miss is never harder than the one just missed. After two misses
// in a row the target is set from what the last few timers actually took
// (for a task: a little over the slower of the last two of its kind, which
// the source line names), so in a bad stretch the targets come down to meet
// the person within two timers.
//
// A focus target is a whole number of minutes, rounded down, so the number
// on the Start button is exactly the one that is raced.
//
// Records store the target they were given (rec.target):
//   { ms, basis, ghostId, ghostDesc, ghostDay, harder, eased }
//   basis  'ghost'   a real past entry (ghostId names it)
//          'scaled'  a number worked out from past entries, not one of them
//          'capped'  held down to what recent runs actually reached, after
//                    two misses in a row or on the way back from days away
//          'start'   a fixed short target: the first run ever, the first
//                    run back after days away, or the "5-minute focus" button
//          'first'   nothing similar exists; ms is 0 and there is no target
//          'steps'   the task is broken into steps and is not raced; ms is 0
//                    (see core/steps.js)
//   harder true when the person swapped to the harder option themselves
//   eased  true when it was set while targets were being eased
//   days   14 when a worked-out target used only the last 14 days
//   usual  the usual time of the kind when the target was set, kept on a
//          target set during a slide across kinds (see slide())
//   wide   true when it was lifted by how far tasks of other kinds ran over
//   over   true when it is a little over one earlier time of the kind: the
//          only one there is, or the slower of the last two while the target
//          is held (ghostDesc and ghostDay then name that entry)
//
// 'ghost', 'scaled' and 'capped' targets move the difficulty. The fixed
// short ones do not: they are deliberately easy and must not make later
// targets harder.

import { dayKey, dayOf, daysBetween, weekdayOf, weekStart, relDay, MIN } from './time.js';
import { similarTo } from './similarity.js';
import { median, quantile } from './stats.js';
import { heldBack, comparable } from './rules.js';

export const P_START = 0.7;
export const P_MIN = 0.5;
export const P_MAX = 0.95;
export const P_EASED_FLOOR = 0.8;
export const TASK_WIN_SLACK = 1.03;
export const FOCUS_FLOOR = 5 * MIN;
export const FOCUS_CAP = 90 * MIN;
export const SHORT_START = 5 * MIN;
/** A timer shorter than this is not saved, so no target goes below it. */
export const MIN_SAVED_MS = 2 * MIN;

const COUNTED = new Set(['ghost', 'scaled', 'capped']);

// Does this record's outcome count towards difficulty? Not when the end
// time was set by hand, and not when the task was stopped partway (or may
// have been): a short time there is not a fast one.
const counts = (rec) => Boolean(rec.target) && COUNTED.has(rec.target.basis) && !rec.edited && !heldBack(rec);

/** Did this record beat its target? null when it had none to beat. */
export function beatTarget(rec) {
  const t = rec && rec.target;
  if (!t || !t.ms || t.basis === 'first') return null;
  return rec.kind === 'task' ? rec.ms <= t.ms * TASK_WIN_SLACK : rec.ms >= t.ms;
}

/**
 * Current difficulty for one stream (pass finished tasks, or finished focus
 * runs, oldest first). Higher = easier targets. Worked out by replaying the
 * outcomes of past targets:
 *   win    p -= 0.025         miss   p += 0.06   (settles near 7 wins in 10)
 * and while targets were eased:
 *   win    p -= 0.015         miss   p += 0.08   (settles near 5 in 6)
 * A second miss in a row adds a further 0.10, once per run of misses.
 * A miss on a harder target the person chose themselves does not count.
 */
export function difficulty(recs) {
  let p = P_START;
  let missRun = 0;
  for (const rec of recs) {
    if (!counts(rec)) continue;
    const t = rec.target;
    const win = beatTarget(rec);
    if (win === null) continue;
    if (win) {
      p -= t.eased ? 0.015 : 0.025;
      missRun = 0;
    } else {
      if (t.harder) continue;
      p += t.eased ? 0.08 : 0.06;
      missRun++;
      if (missRun === 2) p += 0.1;
    }
    p = Math.min(P_MAX, Math.max(P_MIN, p));
  }
  return p;
}

/**
 * Wins and misses over the last n counted targets: { wins, total, missRun }.
 * As in difficulty(), a miss on a harder target the person chose themselves
 * is left out.
 */
export function recentRecord(recs, n = 8) {
  const outcomes = [];
  for (const rec of recs) {
    if (!counts(rec)) continue;
    const win = beatTarget(rec);
    if (win === null || (!win && rec.target.harder)) continue;
    outcomes.push(win);
  }
  const last = outcomes.slice(-n);
  let missRun = 0;
  for (let i = outcomes.length - 1; i >= 0 && !outcomes[i]; i--) missRun++;
  return { wins: last.filter(Boolean).length, total: last.length, missRun };
}

// Entries with a hand-set end time, marked as a bigger job than usual, or
// stopped partway stay in the log but are not used to set targets.
const usable = comparable;

/**
 * A slide across every kind of task: the last few tasks, whatever their
 * kind, have run well over their usual times. It starts when the last three
 * counted tasks all missed their targets, and it lasts for as long as the
 * last five ran, in the middle, 1.4 times their usual length or more. It
 * does not end with one win: under an eased target a win says the easing
 * fits, not that the slide is over. It ends when the times come back, or
 * when each kind's own recent times have become its usual ones.
 * Returns null, or { by, days, since }:
 *   by     how far the last five ran over their usual times (the middle
 *          ratio, plus 15%, between 1.15 and 2.5)
 *   days   how many days the slow ones among them fall on
 *   since  when the earliest slow one among them ended
 * taskTarget then eases the next target of any kind: after one bad
 * afternoon to the slow end of that kind's own recent times, and once the
 * slow tasks run into a second day by more (see there). `recs` is oldest
 * first. The usual time of a task is stored with a target set during a
 * slide; for others it is taken as the target less 15%, which is about
 * where a target sits.
 */
export function slide(recs) {
  const last = [];
  for (let i = recs.length - 1; i >= 0 && last.length < 5; i--) {
    const rec = recs[i];
    if (!counts(rec)) continue;
    const win = beatTarget(rec);
    if (win === null || (!win && rec.target.harder)) continue;
    const usual = rec.target.usual > 0 ? rec.target.usual : rec.target.ms / 1.15;
    last.push({ win, over: rec.ms / usual, day: dayOf(rec), end: rec.end });
  }
  if (last.length < 3) return null;
  const over = median(last.map((x) => x.over));
  if (!last.slice(0, 3).every((x) => !x.win) && over < 1.4) return null;
  const slow = last.filter((x) => x.over >= 1.15);
  return {
    by: Math.min(2.5, Math.max(1.15, 1.15 * over)),
    days: new Set(slow.map((x) => x.day)).size,
    since: slow.length ? Math.min(...slow.map((x) => x.end)) : last[0].end,
  };
}

// The target of the most recent counted record, if that record missed it;
// otherwise 0. The next target must be no harder than this. `recs` is
// newest first.
function lastMissed(recs) {
  for (const rec of recs) {
    if (!counts(rec)) continue;
    const win = beatTarget(rec);
    if (win === null || (!win && rec.target.harder)) continue;
    return win ? 0 : rec.target.ms;
  }
  return 0;
}
const ageDays = (rec, today) => daysBetween(dayOf(rec), today);
const band = (ts) => {
  const h = new Date(ts).getHours();
  return h < 12 ? 0 : h < 18 ? 1 : 2;
};

// Prefer an entry from 5 to 9 days ago, then one from the same weekday,
// then the most recent.
function pickPreferred(cands, today, now, sameBand = false) {
  if (!cands.length) return null;
  const wd = weekdayOf(today);
  const score = (r) => {
    const age = ageDays(r, today);
    let s = 0;
    if (age >= 5 && age <= 9) s += 4;
    if (weekdayOf(dayOf(r)) === wd) s += 2;
    if (sameBand && band(r.start) === band(now)) s += 1;
    return s;
  };
  return [...cands].sort((a, b) => score(b) - score(a) || b.end - a.end)[0];
}

function ghostTarget(rec) {
  return {
    ms: rec.ms,
    basis: 'ghost',
    ghostId: rec.id,
    ghostDesc: rec.desc || '',
    ghostDay: dayOf(rec),
  };
}

// ------------------------------------------------------------------ tasks

function taskPool(similar, today, recentOnly) {
  const all = similar.map((s) => s.task).filter(usable);
  const within = (days) => all.filter((t) => ageDays(t, today) <= days);
  if (recentOnly) {
    const recent = within(14);
    if (recent.length >= 3) return recent;
  }
  const d28 = within(28);
  if (d28.length >= 5) return d28;
  const d90 = within(90);
  if (d90.length >= 3) return d90;
  return [...all].sort((a, b) => b.end - a.end).slice(0, 10);
}

/**
 * The target for a task about to start.
 *   desc        what was typed
 *   taskList    finished tasks
 *   opts.p      difficulty from difficulty(taskList)
 *   opts.eased  targets are being eased: draw from the last 14 days
 *   opts.missRun  misses in a row on targets for this kind of task. Worked
 *               out here from the similar tasks unless given. At two or
 *               more the target comes from the slow end of the last 14
 *               days. Misses on other kinds of task do not count: one slow
 *               afternoon must not loosen every target there is.
 *   opts.slide  from slide(taskList): the last few tasks, of any kind, have
 *               run well over. The target then comes from the slow end of
 *               this kind's recent times (a real entry where one sits
 *               there). Once the slow tasks run into a second day it is
 *               lifted further: to a little over this kind's own latest
 *               time if it has been done since the slide began (by name),
 *               else to its usual time times `slide.by`. By then the kind's
 *               earlier times are from a better stretch.
 *   opts.unlike pairs marked "not similar" (see similarity.js)
 *   opts.lastGhostId  the previous target's entry, to avoid repeating it
 * Returns { target, similar, pool, usualMs, harder, count, matches }:
 *   target   the target object (ms 0 and basis 'first' when nothing similar
 *            exists)
 *   similar  [{ task, score }] the 30 best matches, best first
 *   pool     the tasks the target was drawn from
 *   usualMs  median of the pool (0 if empty)
 *   harder   an alternative at the usual time of the kind (the median of
 *            every comparable one, the number Boards and the result card
 *            call "usual"), or null when that would not be harder
 *   count    how many earlier tasks this one will be compared with on its
 *            result card (every similar one that is fit to compare)
 *   matches  how many earlier tasks are similar at all, fit to compare or
 *            not
 */
export function taskTarget(desc, taskList, now, opts = {}) {
  const today = dayKey(now);
  // Every match is used, not the 30 best-worded: the newest tasks of a kind
  // must count even when their wording drifts from the older ones.
  const every = similarTo(desc, taskList, { unlike: opts.unlike, limit: Infinity });
  const similar = every.slice(0, 30);
  const fit = every.filter((x) => comparable(x.task)).map((x) => x.task);
  const count = fit.length;
  const matches = every.length;
  const oldestFirst = every.map((x) => x.task).sort((a, b) => a.end - b.end);
  const missRun = opts.missRun ?? recentRecord(oldestFirst).missRun;
  const held = missRun >= 2;
  const sliding = opts.slide || null;
  const eased = Boolean(opts.eased) || held || Boolean(sliding);
  const pool = taskPool(every, today, eased);
  const n = pool.length;
  if (!n) {
    return { target: { ms: 0, basis: 'first' }, similar, pool, usualMs: 0, harder: null, count, matches };
  }
  const times = pool.map((t) => t.ms);
  const usualMs = median(times);
  const fastest = Math.min(...times);
  // Never the personal best: the fastest entry is out unless it is tied.
  const eligible = pool.filter((t) => t.ms > fastest || times.filter((ms) => ms === fastest).length > 1);
  let target;
  if (n === 1) {
    // One earlier time is both the slowest and the best of its kind. Aim a
    // little over it, so the second go is not a race against a record.
    target = { ms: Math.round((1.15 * pool[0].ms) / 1000) * 1000, basis: 'scaled', over: true, ghostDesc: pool[0].desc || '', ghostDay: dayOf(pool[0]) };
  } else if (n === 2) {
    // Too few to speak of a usual time: aim at the slower of them.
    target = ghostTarget(pool[0].ms >= pool[1].ms ? pool[0] : pool[1]);
  } else {
    let p = opts.p ?? P_START;
    if (eased) p = Math.max(p, P_EASED_FLOOR);
    if (held) p = Math.max(p, 0.85);
    if (sliding) p = P_MAX;
    const q = quantile(times, p);
    let near = eligible.filter((t) => Math.abs(t.ms - q) <= q * 0.1);
    if (near.length > 1 && opts.lastGhostId) near = near.filter((t) => t.id !== opts.lastGhostId);
    let pick = pickPreferred(near, today, now);
    if (!pick) {
      // No entry sits near the quantile: take the next slower one, unless
      // that is a long way off (one freak long task among ordinary ones).
      const slower = eligible.filter((t) => t.ms >= q).sort((a, b) => a.ms - b.ms);
      pick = slower[0] || [...eligible].sort((a, b) => b.ms - a.ms)[0] || pool[0];
    }
    if (pick.ms > q * 1.25) {
      target = { ms: q, basis: 'scaled' };
      if (pool.every((t) => ageDays(t, today) <= 14)) target.days = 14;
    } else {
      target = ghostTarget(pick);
    }
  }
  if (eased) target.eased = true;
  const recent = [...oldestFirst].reverse();
  // A target is never much quicker than both of the last two times of the
  // kind. When it would be, the person's times have moved and the pool has
  // not caught up: the quicker of those two is then the target, a real
  // entry and one they have just matched. Without this, a win on a held
  // target would be followed by a target from the old, faster stretch.
  const lastTwo = recent.filter(usable).slice(0, 2);
  if (lastTwo.length === 2) {
    const quick = lastTwo[0].ms <= lastTwo[1].ms ? lastTwo[0] : lastTwo[1];
    if (target.ms < 0.75 * quick.ms) target = { ...ghostTarget(quick), eased: true };
  }
  // After two misses in a row, hold the target to what the last tasks of
  // this kind actually took: a little over the slower of the last two, and
  // after a third miss over the slowest of the last three. The pool may
  // still be full of faster times from a better stretch; this anchors on
  // what the person is doing now. One freak long task does not set the
  // target by itself: the slower time counts for at most twice the quicker.
  if (held) {
    const lastRecs = recent.filter(usable).slice(0, missRun >= 3 ? 3 : 2);
    const last = lastRecs.map((t) => t.ms);
    if (last.length >= 2) {
      const slowest = lastRecs.reduce((a, b) => (b.ms > a.ms ? b : a));
      const slow = Math.min(slowest.ms, 2 * (last.length === 3 ? median(last) : Math.min(...last)));
      const cap = Math.round((last.length === 3 ? 1.2 : 1.15) * slow);
      if (cap > target.ms) {
        target = { ms: cap, basis: 'capped', eased: true };
        // The source line names the entry the time is taken from, unless it
        // was a freak long one that had to be cut down.
        if (slow === slowest.ms) Object.assign(target, { over: true, ghostDesc: slowest.desc || '', ghostDay: dayOf(slowest) });
      }
    }
  }
  // A slide that has run into a second day: a kind that has not itself
  // been missed twice yet is lifted too. If it has been done since the
  // slide began, to a little over that time, by name; else to its usual
  // time times how far the recent tasks of other kinds overran.
  if (sliding && sliding.days >= 2) {
    const own = recent.filter(usable)[0];
    // Done since the slide began: after its first slow task, or itself
    // started under a slide not long ago.
    const during = own && (own.end >= sliding.since || (own.target && own.target.usual > 0 && ageDays(own, today) <= 14));
    if (during) {
      const ms = Math.round(1.15 * own.ms);
      if (ms > target.ms) target = { ms, basis: 'capped', eased: true, over: true, ghostDesc: own.desc || '', ghostDay: dayOf(own) };
    } else {
      const ms = Math.round((usualMs * sliding.by) / 1000) * 1000;
      if (ms > target.ms) target = { ms, basis: 'scaled', eased: true, wide: true };
    }
  }
  // The usual time goes with a target set during a slide, so that the next
  // look at the slide measures the task against it and not against a
  // target that was itself lifted.
  if (sliding) target = { ...target, usual: usualMs };
  // The target after a miss is never harder than the one just missed: the
  // next slower real entry, or failing that the same time again.
  const missed = lastMissed(recent);
  if (missed && target.ms < missed) {
    let slower = eligible.filter((t) => t.ms >= missed).sort((a, b) => a.ms - b.ms);
    if (slower.length > 1 && opts.lastGhostId) slower = slower.filter((t) => t.id !== opts.lastGhostId);
    target = slower.length ? ghostTarget(slower[0]) : { ms: missed, basis: 'scaled' };
    if (eased) target.eased = true;
  }
  const usualAll = fit.length >= 3 ? median(fit.map((t) => t.ms)) : 0;
  const harder = usualAll && usualAll < target.ms * 0.97 ? { ms: usualAll, basis: 'scaled', harder: true } : null;
  return { target, similar, pool, usualMs, harder, count, matches };
}

/** The target stored on a task that is broken into steps: none to race. */
export function stepsTarget() {
  return { ms: 0, basis: 'steps' };
}

/**
 * Marks for a running task, shortest first: the target, then the slow end
 * of the usual range for this kind. Past that the screen shows the time and
 * nothing else; a task that is running long is never told so in words (the
 * bar just stops filling once the target has passed).
 * Each is { ms, kind:'target'|'range', label }.
 */
export function taskMarks(target, pool) {
  const marks = [];
  if (target && target.ms) marks.push({ ms: target.ms, kind: 'target', label: 'your target' });
  if (pool.length >= 3) {
    const hi = quantile(pool.map((t) => t.ms), 0.75);
    if (!target || !target.ms || hi > target.ms * 1.05) marks.push({ ms: hi, kind: 'range', label: 'the end of your usual range' });
  }
  return marks;
}

/** The usual range for a pool of similar tasks: { lo, hi } or null under 3. */
export function usualRange(pool) {
  if (pool.length < 3) return null;
  const times = pool.map((t) => t.ms);
  return { lo: quantile(times, 0.25), hi: quantile(times, 0.75) };
}

// ------------------------------------------------------------------ focus

function focusPool(runs, today) {
  const all = runs.filter((r) => usable(r) && r.ms >= MIN);
  const within = (days) => all.filter((r) => ageDays(r, today) <= days);
  const d14 = within(14);
  if (d14.length >= 5) return d14;
  const d28 = within(28);
  if (d28.length >= 5) return d28;
  return [...all].sort((a, b) => b.end - a.end).slice(0, 10);
}

/**
 * The target for a focus run about to start.
 *   runs         finished focus runs, oldest first
 *   opts.p       difficulty from difficulty(runs)
 *   opts.eased   targets are being eased
 *   opts.missRun misses in a row on focus targets (from recentRecord)
 *   opts.back    coming back after days away (see game.js comeback):
 *                { away, done } = days away and focus runs finished since
 *   opts.hover   the app has been opened several times lately without
 *                anything being started: offer the smallest target
 *   opts.lastGhostId  the previous target's entry, to avoid repeating it
 * Returns { target, pool, usualMs, harder }.
 */
export function focusTarget(runs, now, opts = {}) {
  const today = dayKey(now);
  const eased = Boolean(opts.eased);
  const all = runs.filter((r) => usable(r) && r.ms >= MIN);
  const pool = focusPool(runs, today);
  const usualMs = pool.length ? median(pool.map((r) => r.ms)) : 0;
  if (!all.length) return { target: { ms: SHORT_START, basis: 'start' }, pool, usualMs, harder: null };

  // No target goes under five minutes, except for someone whose runs are
  // shorter than that: there the floor comes down to meet them, as far as
  // the two minutes from which a run is saved.
  const floor = Math.max(MIN_SAVED_MS, Math.min(FOCUS_FLOOR, Math.round(0.8 * median(all.slice(-5).map((r) => r.ms)))));
  const clamp = (ms, cap = FOCUS_CAP) => Math.min(cap, Math.max(floor, Math.round(ms)));
  // The target after a miss is never longer than the one just missed.
  const missed = lastMissed([...runs].reverse());
  // Whole minutes, rounded down: what the button says is what is raced.
  const whole = (t) => (t.ms % MIN ? { ...t, ms: Math.max(MIN_SAVED_MS, Math.floor(t.ms / MIN) * MIN) } : t);
  const result = (given, alt = null) => {
    const target = whole(given);
    const harder = alt ? whole(alt) : null;
    return { target, pool, usualMs, harder: harder && harder.ms > target.ms ? harder : null };
  };
  const fixed = (ms) => result({ ms: missed ? Math.min(ms, missed) : ms, basis: 'start', eased: true });

  // The first run back after days away must not be a miss: a small fixed
  // target, smaller the longer the gap, and never above what was normal.
  if (opts.back && opts.back.done === 0) {
    const away = opts.back.away;
    const ms = away >= 21 ? 2 * MIN : away >= 7 ? 3 * MIN : 5 * MIN;
    return fixed(Math.min(ms, Math.max(MIN_SAVED_MS, quantile(all.slice(-20).map((r) => r.ms), 0.25))));
  }
  if (opts.hover) return fixed(MIN_SAVED_MS);

  // The real run nearest to `q` from below, within 15%.
  const ghostNear = (q) => {
    let near = pool.filter((r) => r.ms <= q && r.ms >= q * 0.85 && r.ms >= floor);
    if (near.length > 1 && opts.lastGhostId) near = near.filter((r) => r.id !== opts.lastGhostId);
    const pick = pickPreferred(near, today, now, true);
    return pick ? ghostTarget(pick) : null;
  };

  let regular;
  if (all.length < 4) {
    regular = { ms: clamp(0.8 * median(all.map((r) => r.ms)), 25 * MIN), basis: 'scaled' };
  } else {
    let p = opts.p ?? P_START;
    if (eased) p = Math.max(p, P_EASED_FLOOR);
    const q = clamp(quantile(pool.map((r) => r.ms), 1 - p));
    regular = ghostNear(q) || { ms: q, basis: 'scaled' };
    if (regular.basis === 'scaled' && pool.every((r) => ageDays(r, today) <= 14)) regular.days = 14;
  }
  if (missed && regular.ms > missed) regular = ghostNear(missed) || { ms: missed, basis: 'scaled' };
  if (eased) regular.eased = true;

  // Hold the target to what recent runs actually reached when things are
  // going badly: after two misses in a row, after a run that just ended
  // well short, and for the first few runs back after days away. A
  // percentile of the last few weeks still contains the good days; this
  // anchors on what the person is doing now. After two misses the target
  // drops to three quarters of the shorter of the last two runs, and after
  // three to the floor, so a third and fourth miss are unlikely.
  const last = all[all.length - 1];
  const missRun = opts.missRun || 0;
  const justShort = last.target && last.target.ms && now - last.end <= 60 * MIN && last.ms < last.target.ms * 0.7;
  const backRecently = opts.back && opts.back.done < 4;
  if (missRun >= 2 || justShort || backRecently) {
    // In a hold the floor also gives way to the run that just ended.
    const low = Math.max(MIN_SAVED_MS, Math.min(floor, Math.round(1.2 * last.ms)));
    let cap = Math.min(0.9 * median(all.slice(-5).map((r) => r.ms)), 1.2 * last.ms);
    if (missRun >= 2) cap = Math.min(cap, 0.75 * Math.min(...all.slice(-2).map((r) => r.ms)));
    if (missRun >= 3) cap = low;
    if (backRecently) cap = Math.min(cap, [5, 8, 12, 15][opts.back.done] * MIN);
    cap = Math.min(FOCUS_CAP, Math.max(low, Math.round(cap)));
    if (cap < regular.ms) return result({ ms: cap, basis: 'capped', eased: true });
  }

  const h = clamp(usualMs);
  return result(regular, h > regular.ms * 1.05 ? { ms: h, basis: 'scaled', harder: true } : null);
}

/** The fixed target behind the "5-minute focus" button. */
export function shortStartTarget() {
  return { ms: SHORT_START, basis: 'start' };
}

/**
 * Marks to pass during a focus run, shortest first. After the target come
 * the places on this week's board, then this month's best, and the all-time
 * top three once they are within reach. Where the next mark would be more
 * than six minutes off, a round five-minute mark is put in between.
 * Each is { ms, kind, label }.
 *   opts.eased  marks from this week only
 */
export function focusMarks(runs, now, target, opts = {}) {
  const today = dayKey(now);
  const ranked = runs;
  const week = ranked.filter((r) => weekStart(dayOf(r)) === weekStart(today)).sort((a, b) => b.ms - a.ms);
  const month = ranked.filter((r) => ageDays(r, today) < 30).sort((a, b) => b.ms - a.ms);
  const all = [...ranked].sort((a, b) => b.ms - a.ms);
  const ord = ['1st', '2nd', '3rd'];
  const raw = [];
  if (target && target.ms) raw.push({ ms: target.ms, kind: 'target', label: 'your target' });
  week.slice(0, 3).forEach((r, i) => raw.push({ ms: r.ms + 1000, kind: 'week', label: `${ord[i]} this week` }));
  // An empty week: the top spot opens at the shortest run that is saved.
  if (!week.length) raw.push({ ms: MIN_SAVED_MS, kind: 'week', label: '1st this week' });
  if (!opts.eased) {
    if (month.length >= 3) raw.push({ ms: month[0].ms + 1000, kind: 'month', label: 'longest in 30 days' });
    if (all.length >= 5) all.slice(0, 3).forEach((r, i) => raw.push({ ms: r.ms + 1000, kind: 'all', label: `${ord[i]} of all time` }));
  }
  raw.sort((a, b) => a.ms - b.ms || rankOf(b.kind) - rankOf(a.kind));

  // Where two marks crowd each other, one is kept: the target always; of
  // two places on the same board the higher (the later one); otherwise the
  // more notable.
  const marks = [];
  for (const m of raw) {
    if (m.ms > FOCUS_CAP && m.kind !== 'all') continue;
    const prev = marks[marks.length - 1];
    // Beside the target two minutes is room enough; elsewhere a tenth of
    // the time so far, so the late marks do not pile up.
    const room = prev && (prev.kind === 'target' || m.kind === 'target') ? 2 * MIN : prev ? Math.max(2 * MIN, prev.ms * 0.1) : 0;
    if (prev && m.ms - prev.ms < room) {
      const keepNew = m.kind === 'target' || (prev.kind !== 'target' && rankOf(m.kind) >= rankOf(prev.kind));
      if (keepNew) marks[marks.length - 1] = m;
      continue;
    }
    marks.push(m);
  }

  // Fill gaps of more than six minutes with round marks, none of them
  // within two minutes of a real one.
  const roundAfter = (ms) => Math.ceil((ms + 2 * MIN) / (5 * MIN)) * 5 * MIN;
  const out = [];
  let at = 0;
  for (const m of marks) {
    let next = at ? roundAfter(at) : 5 * MIN;
    while (m.ms - at > 6 * MIN && next < m.ms - 2 * MIN && next <= FOCUS_CAP) {
      out.push({ ms: next, kind: 'round', label: `${next / MIN} minutes` });
      at = next;
      next += 5 * MIN;
    }
    out.push(m);
    at = m.ms;
  }
  // Beyond the last real mark, round marks carry on to the cap.
  let next = at ? roundAfter(at) : 5 * MIN;
  while (next <= FOCUS_CAP) {
    out.push({ ms: next, kind: 'round', label: `${next / MIN} minutes` });
    next += next >= 30 * MIN ? 10 * MIN : 5 * MIN;
  }
  return out;
}

const rankOf = (kind) => ({ round: 0, target: 1, week: 2, month: 3, all: 4 }[kind] || 0);

/**
 * The last mark passed and the next one ahead for an elapsed time.
 * The 30-day and all-time marks only appear once the run is at 80% of them:
 * shown earlier they are just a list of peaks a long way off.
 */
export function markStatus(marks, elapsedMs) {
  let passed = null;
  let next = null;
  for (const m of marks) {
    if (m.ms <= elapsedMs) passed = m;
    else if ((m.kind === 'month' || m.kind === 'all') && elapsedMs < m.ms * 0.8) continue;
    else {
      next = m;
      break;
    }
  }
  return { passed, next };
}

/** Marks passed between two elapsed times (for "passed while you were away"). */
export function marksBetween(marks, fromMs, toMs) {
  return marks.filter((m) => m.ms > fromMs && m.ms <= toMs && m.kind !== 'round');
}

/**
 * One line saying where a target came from. It names a source, never a
 * cause: "Set from your last few runs", not "because you fell short".
 */
export function targetSource(target, today) {
  if (!target || target.basis === 'first') return '';
  switch (target.basis) {
    case 'ghost': {
      const when = relDay(target.ghostDay, today);
      return target.ghostDesc ? `From \u2018${target.ghostDesc}\u2019, ${when}` : `From your run ${when === 'today' ? 'earlier today' : when}`;
    }
    case 'capped':
      if (target.over && target.ghostDay) {
        const when = relDay(target.ghostDay, today);
        return target.ghostDesc ? `A little over \u2018${target.ghostDesc}\u2019, ${when}` : `A little over your time ${when}`;
      }
      return 'Set from your last few times';
    case 'start':
      return 'A short one to get going';
    case 'steps':
      return 'Timed step by step, with no target to race';
    default:
      if (target.harder) return 'Your usual time';
      if (target.over && target.ghostDay) {
        const when = relDay(target.ghostDay, today);
        return target.ghostDesc ? `A little over \u2018${target.ghostDesc}\u2019, ${when}` : `A little over your time ${when}`;
      }
      if (target.wide) return 'Set from your last few tasks, of any kind';
      return target.eased && target.days === 14 ? 'Set from your last 14 days' : 'Set from your recent times';
  }
}
