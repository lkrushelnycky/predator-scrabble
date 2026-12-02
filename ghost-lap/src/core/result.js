// The words on a result card.
//
// Every outcome uses the same layout, colours and order; only the words
// differ, and every task card carries the same optional "anything
// different?" row, so that row is not a mark of a slow result. A slow
// result is stated once as a range and then the card moves on to what is
// next. Nothing here computes a deficit, a percentage down or
// a last-place rank, and none of it uses the words "missed", "slower" or
// "over". The dot strip under the card shows the true position, so nothing
// is concealed.

import { dayKey, dayOf, clock, words, shortDate, relDay, MIN } from './time.js';
import { tasks, focusRuns } from './model.js';
import { compareTask, placement, bestPlacing } from './stats.js';
import { similarTo } from './similarity.js';
import { beatTarget, usualRange, TASK_WIN_SLACK } from './targets.js';
import { sinceDay, bestSince } from './game.js';
import { stepCounts, stepUsuals } from './steps.js';
import { comparable } from './rules.js';

const ord = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);

/** Pairs marked "not similar", from the flags. */
export function unlikeSet(state) {
  const out = new Set();
  const wiped = state.flags.wipedAt || 0;
  for (const [k, ts] of Object.entries(state.flags)) {
    if (k.startsWith('unlike:') && ts > wiped) out.add(k.slice(7));
  }
  return out;
}

// The numbers on one line must add up as printed: a time is shown in whole
// seconds, so differences are taken between whole seconds.
const sec = (ms) => Math.floor(ms / 1000) * 1000;

// "35 to 58 min", "50 min to 1 h 10 min", "about 23 min".
function rangeWords(lo, hi) {
  const a = words(lo);
  const b = words(hi);
  if (a === b) return `about ${a}`;
  const plainMin = (w) => /^\d+ min$/.test(w);
  return plainMin(a) && plainMin(b) ? `${a.slice(0, -4)} to ${b}` : `${a} to ${b}`;
}

/**
 * Everything a task result card says.
 * A task broken into steps is not raced: its card says how many steps were
 * done and gives the usual range for the whole task as information, with
 * no "under the target" and no rank.
 * Returns {
 *   outcome   'first' | 'few' | 'beat' | 'range' | 'long' | 'plain' | 'steps'
 *             | 'ask' (very short: the card asks whether it was finished,
 *             and says nothing else about it until that is answered)
 *   compare   the one comparison sentence
 *   usual     for a task with steps: a second sentence with the usual range
 *   steps     for a task with steps: { counts, usuals } (see core/steps.js)
 *   rank      "3rd fastest of your 9 similar tasks." or '' (only in the
 *             faster half, only with 3 or more to compare against, and not
 *             when the card's find already says it is the fastest)
 *   basis     "9 similar tasks since 20 Oct." or ''
 *   cmp       the compareTask() result, for the dot strip
 *   similar   [{ task, score }] used for the comparison
 *   range     { lo, hi } or null
 *   fastest   the quickest comparable earlier time, or 0
 *   find      the find to show: the stored one, except that a speed find
 *             is read again against the log as it is now (null if it no
 *             longer holds)
 *   findStale true when the stored speed find no longer reads as stored
 * }
 */
export function taskResult(state, rec) {
  const today = dayOf(rec);
  // The tasks that had ended when this one did, without this one: the list
  // the start screen matched against. Matching against anything more would
  // change the word statistics, and with them which tasks count as similar,
  // so the card could disagree with the target line shown before Start.
  // Every match is kept, so "fastest of your 41" is true of all 41.
  const before = tasks(state).filter((t) => t.id !== rec.id && t.end <= rec.end);
  const matched = similarTo(rec.desc, before, { unlike: unlikeSet(state), limit: Infinity });
  const similar = matched.filter((x) => comparable(x.task));
  const cmp = compareTask(rec, similar);
  const pool = similar.map((x) => x.task);
  const range = usualRange(pool);
  const t = rec.target;
  const hasTarget = Boolean(t && t.ms && t.basis !== 'first');
  // A time whose end was set by hand was not raced: it is placed in the
  // usual range like any other, with no "under the target" and no rank.
  const won = !rec.edited && beatTarget(rec);
  const targetWhere = hasTarget && t.basis === 'ghost' && t.ghostDesc ? `, ‘${t.ghostDesc}’, ${shortDate(t.ghostDay)}` : '';
  const rangeText = range ? rangeWords(range.lo, range.hi) : '';
  const fastest = pool.length ? Math.min(...pool.map((p) => p.ms)) : 0;

  const stepped = Array.isArray(rec.steps) && rec.steps.length > 0;
  const fewList = () =>
    pool
      .slice(0, 2)
      .map((p) => `‘${p.desc}’, ${words(p.ms)} on ${shortDate(dayOf(p))}`)
      .join('; ');
  let outcome;
  let compare;
  let usual = '';
  let steps = null;
  if (stepped) steps = { counts: stepCounts(rec.steps), usuals: stepUsuals(rec.steps, pool) };
  if (rec.why === 'partway') {
    outcome = 'plain';
    if (stepped && steps.counts.done > 0) {
      compare = `${steps.counts.done} of ${steps.counts.total} steps done. Stopped before the rest, so it is left out of comparisons.`;
    } else compare = 'Stopped partway. Logged, and left out of comparisons.';
  } else if (rec.ask === 'short') {
    outcome = 'ask';
    compare = fastest ? `Well under your quickest of this kind so far (${clock(fastest)}).` : 'Logged.';
  } else if (stepped) {
    const c = steps.counts;
    outcome = 'steps';
    if (c.done === 0) compare = 'Finished. No step was timed.';
    else if (c.done === c.total) compare = c.total === 1 ? 'The one step is done.' : `All ${c.total} steps done.`;
    else compare = `${c.done} of ${c.total} steps done${c.skipped ? `, ${c.skipped} skipped` : ''}.`;
    if (cmp.n >= 3) usual = `Tasks like this usually take you ${rangeText}.`;
    else if (cmp.n >= 1) usual = `${cmp.n} similar ${cmp.n === 1 ? 'task' : 'tasks'} so far: ${fewList()}.`;
  } else if (cmp.n === 0) {
    outcome = 'first';
    // Earlier ones of the kind may exist and all be left out (stopped
    // partway, edited): then "nothing similar" would not be true.
    compare = matched.length ? 'No finished one of this kind to compare with yet.' : 'Nothing similar logged before.';
  } else if (won) {
    outcome = 'beat';
    const under = sec(t.ms) - sec(rec.ms);
    compare = under >= 1000 ? `${clock(under)} under the target (${clock(t.ms)}${targetWhere}).` : `Right on the target (${clock(t.ms)}${targetWhere}).`;
  } else if (cmp.n < 3) {
    outcome = 'few';
    compare = `${cmp.n} similar ${cmp.n === 1 ? 'task' : 'tasks'} so far: ${fewList()}.`;
  } else {
    const hi = range ? range.hi : 0;
    const longCut = Math.max(cmp.medianMs * 1.5, hi);
    if (rec.ms <= Math.max(hi, hasTarget ? t.ms * TASK_WIN_SLACK : 0)) {
      outcome = 'range';
      const where = range && rec.ms < range.lo ? 'Quicker than your usual range' : 'Inside your usual range';
      compare = hasTarget ? `Target was ${clock(t.ms)}. ${where} for this kind (${rangeText}).` : `${where} for this kind (${rangeText}).`;
    } else {
      outcome = rec.ms > longCut ? 'long' : 'range';
      compare = `Logged. Tasks like this usually take you ${rangeText}.`;
    }
  }

  let rank = '';
  const findSaysIt = Boolean(rec.find) && rec.find.type === 'record' && !rec.edited;
  if (!stepped && cmp.n >= 3 && comparable(rec) && cmp.rank <= Math.ceil(cmp.of / 2) && !(cmp.rank === 1 && findSaysIt)) {
    rank = cmp.rank === 1 ? `Fastest of your ${cmp.of} similar tasks.` : `${ord(cmp.rank)} fastest of your ${cmp.of} similar tasks.`;
  }
  const earliest = pool.length ? pool.reduce((a, b) => (b.end < a.end ? b : a)) : null;
  const basis = cmp.n >= 1 ? `${cmp.n} similar ${cmp.n === 1 ? 'task' : 'tasks'} since ${shortDate(dayOf(earliest)).replace(/^\w+ /, '')}.` : '';
  // A stored speed find ("fastest of your 7", "fastest of your last 4")
  // stops being true when the log changes under it: an earlier, quicker
  // task joins the comparison (one that was waiting to be confirmed as
  // finished), or one of the seven is deleted or set aside. The card shows
  // the find as it reads against the log now, or none.
  let find = rec.find || null;
  let findStale = false;
  if (find && (find.type === 'record' || find.type === 'since')) {
    const fresh = bestSince(state, rec, similar);
    findStale = !fresh || fresh.text !== find.text;
    find = fresh ? { ...find, type: fresh.type, text: fresh.text } : null;
  }
  return { outcome, compare, usual, steps, rank, basis, cmp, similar, range, fastest, find, findStale, today };
}

// The "since" board is named by its date. The card does not say that the
// person was away.
const periodText = (period, since) =>
  ({ week: 'this week', d30: 'in the last 30 days', all: 'on record', since: since ? `since ${shortDate(since).replace(/^\w+ /, '')}` : 'lately' })[period];

/**
 * Everything a focus result card says.
 * Returns {
 *   outcome   'beat' | 'plain'
 *   compare   the one comparison sentence
 *   placing   "2nd longest of 6 this week." or '' (top three only, only on
 *             a board with more entries than the rank, and not when the
 *             card's find already says it is the longest on record)
 *   place     the raw placement, for the boards
 * }
 */
export function focusResult(state, rec, now = rec.end) {
  const t = rec.target;
  const won = beatTarget(rec);
  let compare;
  if (!t || !t.ms) compare = 'Logged.';
  else if (won) {
    const by = sec(rec.ms) - sec(t.ms);
    compare = by >= MIN ? `Target ${clock(t.ms)} passed by ${clock(by)}.` : `Target ${clock(t.ms)} passed.`;
  } else compare = `Logged. Target was ${clock(t.ms)}.`;
  const since = sinceDay(state, now);
  const runs = focusRuns(state);
  const place = placement(rec, runs, since);
  const best = bestPlacing(place, since);
  let placing = '';
  if (best) {
    const when = periodText(best.period, since);
    placing = best.rank === 1 ? `Longest of ${best.of} ${when}.` : `${ord(best.rank)} longest of ${best.of} ${when}.`;
    if (best.rank === 1 && best.period === 'all' && rec.find && rec.find.type === 'record') placing = '';
  }
  return { outcome: won ? 'beat' : 'plain', compare, placing, place, best };
}

/** "Next target for this kind: 45 min." needs the caller's target; this formats it. */
export function nextTargetLine(target, kind) {
  if (!target || !target.ms) return '';
  // A task target is raced to the second, so it is given to the second.
  return kind === 'task' ? `Next target for this kind: ${clock(target.ms)}.` : `Next target: ${words(target.ms)}.`;
}

/** How a record's day reads in a list: "today 14:05", "Tue 24 Nov". */
export function whenText(rec, today) {
  const d = dayOf(rec);
  return d === today ? 'today' : relDay(d, today);
}
