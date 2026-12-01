// Picking the time to aim for before a timer starts.
//
// The target is a real past entry of the person's own wherever possible:
// "47:00, from 'Stats problem set 4', Tuesday". It is an ordinary entry from
// about a week ago, never the personal best, and it is chosen so that it
// gets beaten about seven times in ten. A miss makes the next target easier
// by more than twice as much as a win makes it harder, and after two misses
// in a row the target is held to what recent runs actually reached, so in a
// bad stretch the targets come down to meet the person within two timers.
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
//
// 'ghost', 'scaled' and 'capped' targets move the difficulty. The fixed
// short ones do not: they are deliberately easy and must not make later
// targets harder.

import { dayKey, daysBetween, weekdayOf, weekStart, relDay, MIN } from './time.js';
import { similarTo } from './similarity.js';
import { median, quantile } from './stats.js';

export const P_START = 0.7;
export const P_MIN = 0.5;
export const P_MAX = 0.95;
export const P_EASED_FLOOR = 0.8;
export const TASK_WIN_SLACK = 1.03;
export const FOCUS_FLOOR = 5 * MIN;
export const FOCUS_CAP = 90 * MIN;
export const SHORT_START = 5 * MIN;

const COUNTED = new Set(['ghost', 'scaled', 'capped']);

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
    const t = rec.target;
    if (!t || !COUNTED.has(t.basis) || rec.edited) continue;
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

/** Wins and misses over the last n counted targets: { wins, total, missRun }. */
export function recentRecord(recs, n = 8) {
  const outcomes = [];
  for (const rec of recs) {
    const t = rec.target;
    if (!t || !COUNTED.has(t.basis) || rec.edited) continue;
    const win = beatTarget(rec);
    if (win === null) continue;
    outcomes.push(win);
  }
  const last = outcomes.slice(-n);
  let missRun = 0;
  for (let i = outcomes.length - 1; i >= 0 && !outcomes[i]; i--) missRun++;
  return { wins: last.filter(Boolean).length, total: last.length, missRun };
}

// Entries with a hand-set end time, or marked as a bigger job than usual,
// stay in the log but are not used to set targets.
const usable = (rec) => !rec.edited && rec.why !== 'bigger';
const ageDays = (rec, today) => daysBetween(dayKey(rec.end), today);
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
    if (weekdayOf(dayKey(r.end)) === wd) s += 2;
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
    ghostDay: dayKey(rec.end),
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
 *   opts.missRun  misses in a row on task targets (from recentRecord); at
 *               two or more the target comes from the slow end of the
 *               last 14 days
 *   opts.unlike pairs marked "not similar" (see similarity.js)
 *   opts.lastGhostId  the previous target's entry, to avoid repeating it
 * Returns { target, similar, pool, usualMs, harder }:
 *   target   the target object (ms 0 and basis 'first' when nothing similar
 *            exists)
 *   similar  [{ task, score }] everything similar, best match first
 *   pool     the tasks the target was drawn from
 *   usualMs  median of the pool (0 if empty)
 *   harder   an alternative at the usual time, or null when that would not
 *            be harder
 */
export function taskTarget(desc, taskList, now, opts = {}) {
  const today = dayKey(now);
  const held = (opts.missRun || 0) >= 2;
  const eased = Boolean(opts.eased) || held;
  const similar = similarTo(desc, taskList, { unlike: opts.unlike });
  const pool = taskPool(similar, today, eased);
  const n = pool.length;
  if (!n) {
    return { target: { ms: 0, basis: 'first' }, similar, pool, usualMs: 0, harder: null };
  }
  const times = pool.map((t) => t.ms);
  const usualMs = median(times);
  let target;
  if (n <= 2) {
    // Too few to speak of a usual time: aim at the slower of them.
    target = ghostTarget(n === 1 || pool[0].ms >= pool[1].ms ? pool[0] : pool[1]);
  } else {
    let p = opts.p ?? P_START;
    if (eased) p = Math.max(p, P_EASED_FLOOR);
    if (held) p = Math.max(p, 0.85);
    const q = quantile(times, p);
    const fastest = Math.min(...times);
    const eligible = pool.filter((t) => t.ms > fastest || times.filter((ms) => ms === fastest).length > 1);
    let near = eligible.filter((t) => Math.abs(t.ms - q) <= q * 0.1);
    if (near.length > 1 && opts.lastGhostId) near = near.filter((t) => t.id !== opts.lastGhostId);
    let pick = pickPreferred(near, today, now);
    if (!pick) {
      // No entry sits near the quantile: take the next slower one.
      const slower = eligible.filter((t) => t.ms >= q).sort((a, b) => a.ms - b.ms);
      pick = slower[0] || [...eligible].sort((a, b) => b.ms - a.ms)[0] || pool[0];
    }
    target = ghostTarget(pick);
  }
  if (eased) target.eased = true;
  // After two misses in a row, hold the target to what the last two tasks
  // of this kind actually took: a little over the quicker of them. The pool
  // may still be full of faster times from a better stretch; this anchors
  // on what the person is doing now. Taking the quicker of two means one
  // unusually long task does not set the target by itself.
  if (held) {
    const lastTwo = similar
      .map((x) => x.task)
      .filter(usable)
      .sort((a, b) => b.end - a.end)
      .slice(0, 2);
    // After a third miss, the slower of the two: a fourth should not happen.
    const times2 = lastTwo.map((t) => t.ms);
    const cap = Math.round(1.05 * ((opts.missRun || 0) >= 3 ? Math.max(...times2) : Math.min(...times2)));
    if (lastTwo.length === 2 && cap > target.ms) target = { ms: cap, basis: 'capped', eased: true };
  }
  const harder = n >= 3 && usualMs < target.ms * 0.97 ? { ms: usualMs, basis: 'scaled', harder: true } : null;
  return { target, similar, pool, usualMs, harder };
}

/** The target stored on a task that is broken into steps: none to race. */
export function stepsTarget() {
  return { ms: 0, basis: 'steps' };
}

/**
 * Marks for a running task, shortest first: the target, then the slow end
 * of the usual range for this kind. Past that the screen shows the time and
 * nothing else; a task that is running long is never told so mid-run.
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
  const clamp = (ms, cap = FOCUS_CAP) => Math.min(cap, Math.max(FOCUS_FLOOR, Math.round(ms)));
  const fixed = (ms) => ({ target: { ms, basis: 'start', eased: true }, pool, usualMs, harder: null });

  if (!all.length) return { target: { ms: SHORT_START, basis: 'start' }, pool, usualMs, harder: null };

  // The first run back after days away must not be a miss: a small fixed
  // target, smaller the longer the gap, and never above what was normal.
  if (opts.back && opts.back.done === 0) {
    const away = opts.back.away;
    const ms = away >= 21 ? 2 * MIN : away >= 7 ? 3 * MIN : 5 * MIN;
    return fixed(Math.min(ms, Math.max(2 * MIN, quantile(all.slice(-20).map((r) => r.ms), 0.25))));
  }
  if (opts.hover) return fixed(2 * MIN);

  let regular;
  if (all.length < 4) {
    regular = { ms: clamp(0.8 * median(all.map((r) => r.ms)), 25 * MIN), basis: 'scaled' };
  } else {
    let p = opts.p ?? P_START;
    if (eased) p = Math.max(p, P_EASED_FLOOR);
    const q = clamp(quantile(pool.map((r) => r.ms), 1 - p));
    // The real run nearest to q from below, within 15%.
    let near = pool.filter((r) => r.ms <= q && r.ms >= q * 0.85 && r.ms >= FOCUS_FLOOR);
    if (near.length > 1 && opts.lastGhostId) near = near.filter((r) => r.id !== opts.lastGhostId);
    const pick = pickPreferred(near, today, now, true);
    regular = pick ? ghostTarget(pick) : { ms: q, basis: 'scaled' };
  }
  if (eased) regular.eased = true;

  // Hold the target to what recent runs actually reached when things are
  // going badly: after two misses in a row, after a run that just ended
  // well short, and for the first few runs back after days away. A
  // percentile of the last few weeks still contains the good days; this
  // anchors on what the person is doing now. After two misses the target
  // drops to three quarters of the shorter of the last two runs, and after
  // three to the five-minute floor, so a third and fourth miss are unlikely.
  const last = runs[runs.length - 1];
  const missRun = opts.missRun || 0;
  const justShort = last && last.target && last.target.ms && now - last.end <= 60 * MIN && last.ms < last.target.ms * 0.7;
  const backRecently = opts.back && opts.back.done < 4;
  if (missRun >= 2 || justShort || backRecently) {
    const recent = all.slice(-5).map((r) => r.ms);
    let cap = Math.min(0.9 * median(recent), 1.2 * (last ? last.ms : Infinity));
    if (justShort) cap = Math.min(cap, 1.5 * last.ms);
    if (missRun >= 2) cap = Math.min(cap, 0.75 * Math.min(...all.slice(-2).map((r) => r.ms)));
    if (missRun >= 3) cap = FOCUS_FLOOR;
    if (backRecently) cap = Math.min(cap, [5, 8, 12, 15][opts.back.done] * MIN);
    cap = clamp(cap);
    if (cap < regular.ms) return { target: { ms: cap, basis: 'capped', eased: true }, pool, usualMs, harder: null };
  }

  const harder = usualMs > regular.ms * 1.05 ? { ms: clamp(usualMs), basis: 'scaled', harder: true } : null;
  return { target: regular, pool, usualMs, harder };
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
  const week = ranked.filter((r) => weekStart(dayKey(r.end)) === weekStart(today)).sort((a, b) => b.ms - a.ms);
  const month = ranked.filter((r) => ageDays(r, today) < 30).sort((a, b) => b.ms - a.ms);
  const all = [...ranked].sort((a, b) => b.ms - a.ms);
  const ord = ['1st', '2nd', '3rd'];
  const raw = [];
  if (target && target.ms) raw.push({ ms: target.ms, kind: 'target', label: 'your target' });
  week.slice(0, 3).forEach((r, i) => raw.push({ ms: r.ms + 1000, kind: 'week', label: `${ord[i]} this week` }));
  if (!week.length) raw.push({ ms: MIN, kind: 'week', label: '1st this week' });
  if (!opts.eased) {
    if (month.length >= 3) raw.push({ ms: month[0].ms + 1000, kind: 'month', label: 'longest in 30 days' });
    if (all.length >= 5) all.slice(0, 3).forEach((r, i) => raw.push({ ms: r.ms + 1000, kind: 'all', label: `${ord[i]} of all time` }));
  }
  raw.sort((a, b) => a.ms - b.ms || rankOf(b.kind) - rankOf(a.kind));

  // Drop marks that crowd the one before; keep the more notable of a pair.
  const marks = [];
  for (const m of raw) {
    if (m.ms > FOCUS_CAP && m.kind !== 'all') continue;
    const prev = marks[marks.length - 1];
    if (prev && m.ms - prev.ms < Math.max(2 * MIN, prev.ms * 0.1)) {
      if (prev.kind !== 'target' && rankOf(m.kind) > rankOf(prev.kind)) marks[marks.length - 1] = m;
      continue;
    }
    marks.push(m);
  }

  // Fill gaps of more than six minutes with round marks.
  const out = [];
  let at = 0;
  for (const m of marks) {
    let next = Math.ceil((at + MIN) / (5 * MIN)) * 5 * MIN;
    while (m.ms - at > 6 * MIN && next < m.ms - 2 * MIN && next <= FOCUS_CAP) {
      out.push({ ms: next, kind: 'round', label: `${next / MIN} minutes` });
      at = next;
      next += 5 * MIN;
    }
    out.push(m);
    at = m.ms;
  }
  // Beyond the last real mark, round marks carry on to the cap.
  let next = Math.ceil((at + MIN) / (5 * MIN)) * 5 * MIN;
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
      return 'Set from your last few times';
    case 'start':
      return 'A short one to get going';
    case 'steps':
      return 'Timed step by step, with no target to race';
    default:
      return target.harder ? 'Your usual time' : target.eased ? 'Set from your last 14 days' : 'Set from your recent times';
  }
}
