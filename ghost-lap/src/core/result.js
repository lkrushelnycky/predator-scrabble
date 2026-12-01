// The words on a result card.
//
// Every outcome uses the same layout, colours and order; only the words
// differ. A slow result is stated once as a range and then the card moves
// on to what is next. Nothing here computes a deficit, a percentage down or
// a last-place rank, and none of it uses the words "missed", "slower" or
// "over". The dot strip under the card shows the true position, so nothing
// is concealed.

import { dayKey, clock, words, shortDate, relDay, MIN } from './time.js';
import { tasks, focusRuns } from './model.js';
import { compareTask, placement, bestPlacing } from './stats.js';
import { similarTo } from './similarity.js';
import { beatTarget, usualRange, TASK_WIN_SLACK } from './targets.js';
import { sinceDay } from './game.js';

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

const comparable = (t) => !t.edited && t.why !== 'bigger' && t.why !== 'partway';

/**
 * Everything a task result card says.
 * Returns {
 *   outcome   'first' | 'few' | 'beat' | 'range' | 'long' | 'plain'
 *   compare   the one comparison sentence
 *   rank      "3rd fastest of your 9 similar tasks." or '' (only in the
 *             faster half, and only with 3 or more to compare against)
 *   basis     "9 similar tasks since 20 Oct." or ''
 *   cmp       the compareTask() result, for the dot strip
 *   similar   [{ task, score }] used for the comparison
 *   range     { lo, hi } or null
 *   askWhy    true when the optional "anything different?" row is offered
 * }
 */
export function taskResult(state, rec) {
  const today = dayKey(rec.end);
  const all = tasks(state);
  const similar = similarTo(rec.desc, all, { excludeId: rec.id, unlike: unlikeSet(state) }).filter(
    (x) => x.task.end <= rec.end && comparable(x.task),
  );
  const cmp = compareTask(rec, similar);
  const pool = similar.map((x) => x.task);
  const range = usualRange(pool);
  const t = rec.target;
  const hasTarget = Boolean(t && t.ms && t.basis !== 'first');
  const won = beatTarget(rec);
  const targetWhere = hasTarget && t.basis === 'ghost' && t.ghostDesc ? `, ‘${t.ghostDesc}’, ${shortDate(t.ghostDay)}` : '';
  const rangeText = range ? `${words(range.lo)} to ${words(range.hi)}` : '';

  let outcome;
  let compare;
  if (rec.why === 'partway') {
    outcome = 'plain';
    compare = 'Stopped partway. Logged, and left out of comparisons.';
  } else if (cmp.n === 0) {
    outcome = 'first';
    compare = 'Nothing similar logged before. This is now the time to beat.';
  } else if (won) {
    outcome = 'beat';
    const under = t.ms - rec.ms;
    compare = under >= 1000 ? `${clock(under)} under the target (${clock(t.ms)}${targetWhere}).` : `Right on the target (${clock(t.ms)}${targetWhere}).`;
  } else if (cmp.n < 3) {
    outcome = 'few';
    const list = pool
      .slice(0, 2)
      .map((p) => `‘${p.desc}’, ${words(p.ms)} on ${shortDate(dayKey(p.end))}`)
      .join('; ');
    compare = `${cmp.n} similar ${cmp.n === 1 ? 'task' : 'tasks'} so far: ${list}.`;
  } else {
    const hi = range ? range.hi : 0;
    const longCut = Math.max(cmp.medianMs * 1.5, hi);
    if (rec.ms <= Math.max(hi, hasTarget ? t.ms * TASK_WIN_SLACK : 0)) {
      outcome = 'range';
      compare = hasTarget ? `Target was ${clock(t.ms)}. Inside your usual range for this kind (${rangeText}).` : `Inside your usual range for this kind (${rangeText}).`;
    } else {
      outcome = rec.ms > longCut ? 'long' : 'range';
      compare = `Logged. Tasks like this usually take you ${rangeText}.`;
    }
  }

  let rank = '';
  if (cmp.n >= 3 && rec.why !== 'partway' && cmp.rank <= Math.ceil(cmp.of / 2) && !(outcome === 'beat' && cmp.rank === 1 && cmp.n >= 5)) {
    rank = cmp.rank === 1 ? `Fastest of your ${cmp.of} similar tasks.` : `${ord(cmp.rank)} fastest of your ${cmp.of} similar tasks.`;
  }
  const earliest = pool.length ? pool.reduce((a, b) => (b.end < a.end ? b : a)) : null;
  const basis = cmp.n >= 1 ? `${cmp.n} similar ${cmp.n === 1 ? 'task' : 'tasks'} since ${shortDate(dayKey(earliest.end)).replace(/^\w+ /, '')}.` : '';
  const askWhy = !rec.why && cmp.n >= 3 && (outcome === 'long' || (range && rec.ms > range.hi));
  return { outcome, compare, rank, basis, cmp, similar, range, askWhy, today };
}

const PERIOD_TEXT = { week: 'this week', d30: 'in the last 30 days', all: 'on record', since: 'since you came back' };

/**
 * Everything a focus result card says.
 * Returns {
 *   outcome   'beat' | 'plain'
 *   compare   the one comparison sentence
 *   placing   "2nd longest of 6 this week." or '' (top three only, and only
 *             on a board with more entries than the rank)
 *   place     the raw placement, for the boards
 * }
 */
export function focusResult(state, rec, now = rec.end) {
  const t = rec.target;
  const won = beatTarget(rec);
  let compare;
  if (!t || !t.ms) compare = 'Logged.';
  else if (won) {
    const by = rec.ms - t.ms;
    compare = by >= MIN ? `Target ${clock(t.ms)} passed by ${clock(by)}.` : `Target ${clock(t.ms)} passed.`;
  } else compare = `Logged. Target was ${clock(t.ms)}.`;
  const since = sinceDay(state, now);
  const runs = focusRuns(state);
  const place = placement(rec, runs, since);
  const best = bestPlacing(place, since);
  let placing = '';
  if (best) {
    placing = best.rank === 1 ? `Longest of ${best.of} ${PERIOD_TEXT[best.period]}.` : `${ord(best.rank)} longest of ${best.of} ${PERIOD_TEXT[best.period]}.`;
  }
  return { outcome: won ? 'beat' : 'plain', compare, placing, place, best };
}

/** "Next target for this kind: 45 min." needs the caller's target; this formats it. */
export function nextTargetLine(target, kind) {
  if (!target || !target.ms) return '';
  return kind === 'task' ? `Next target for this kind: ${words(target.ms)}.` : `Next target: ${words(target.ms)}.`;
}

/** How a record's day reads in a list: "today 14:05", "Tue 24 Nov". */
export function whenText(rec, today) {
  const d = dayKey(rec.end);
  return d === today ? 'today' : relDay(d, today);
}
