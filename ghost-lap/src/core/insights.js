// Patterns in the person's own log, stated as plain counts.
//
// Every few finished timers, when a pattern the person has not seen yet
// holds, the next result includes it. The home screen says when one is
// waiting. They are also the point of tracking: they say when focus goes
// well and what tends to end it.
//
// Rules: at least 5 observations on each side of a comparison (6 days for
// habit links), a difference of at least 15%, sample sizes always shown,
// and wording that describes ("on days when") and never explains ("because").

import { dayKey, dayOf, weekdayOf, weekdayName, words, MIN, DAY } from './time.js';
import { tasks, focusRuns, activeHabits, checkValue } from './model.js';
import { comparable } from './rules.js';
import { median } from './stats.js';
import { makeIndex } from './similarity.js';

const BUCKETS = [
  { key: 'morning', label: 'in the morning', from: 5, to: 12 },
  { key: 'afternoon', label: 'in the afternoon', from: 12, to: 17 },
  { key: 'evening', label: 'in the evening', from: 17, to: 22 },
  { key: 'night', label: 'late at night', from: 22, to: 29 },
];
// The part of the day a time falls in, or undefined for a time that is no
// date at all (a damaged record); callers leave such an entry out.
const bucketOf = (ts) => {
  let h = new Date(ts).getHours();
  if (h < 5) h += 24;
  return BUCKETS.find((b) => h >= b.from && h < b.to);
};

export const WHY_LABEL = {
  phone: 'Phone',
  person: 'Someone interrupted',
  tired: 'Hungry or tired',
  stuck: 'Got stuck',
  done: 'The work was done',
};

const pct = (a, b) => Math.round((Math.abs(a - b) / Math.max(a, b)) * 100);
const mins = (ms) => `${Math.round(ms / MIN)} min`;

/**
 * Every pattern that currently holds, strongest first.
 * Each: { id, kind, text, basis, helpful, strength }
 *   id       stable for the same pattern, whatever its current numbers
 *   basis    the sample sizes, e.g. "14 and 11 runs"
 *   helpful  true when it names a condition that goes well (the only kind
 *            shown when things are going badly)
 */
export function patterns(state, now = Date.now()) {
  // Worked out once per change to the data and per day, then reused: the
  // home screen asks for this on every refresh.
  const stamp = `${state.rev}:${dayKey(now)}`;
  if (state._patterns && state._patterns.stamp === stamp) return state._patterns.list;
  const list = findPatterns(state, now);
  state._patterns = { stamp, list };
  return list;
}

function findPatterns(state, now) {
  const out = [];
  const runs = focusRuns(state).filter((r) => !r.edited && r.ms >= 2 * MIN && now - r.end < 120 * DAY);
  const add = (p) => out.push(p);

  // Time of day for focus.
  const byBucket = new Map();
  for (const r of runs) {
    const b = bucketOf(r.start);
    if (!b) continue;
    if (!byBucket.has(b.key)) byBucket.set(b.key, { b, ms: [] });
    byBucket.get(b.key).ms.push(r.ms);
  }
  const groups = [...byBucket.values()].filter((g) => g.ms.length >= 5).map((g) => ({ ...g, med: median(g.ms) }));
  if (groups.length >= 2) {
    groups.sort((x, y) => y.med - x.med);
    const best = groups[0];
    const worst = groups[groups.length - 1];
    const d = pct(best.med, worst.med);
    if (d >= 15) {
      add({
        id: `tod:${best.b.key}:${worst.b.key}`,
        kind: 'Time of day',
        text: `Focus runs started ${best.b.label} last a median ${mins(best.med)}. Started ${worst.b.label}: ${mins(worst.med)}.`,
        basis: `${best.ms.length} and ${worst.ms.length} runs`,
        helpful: true,
        strength: d,
      });
    }
  }

  // First run of a day against later ones.
  const byDay = new Map();
  for (const r of runs) {
    const d = dayOf(r);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(r);
  }
  const firsts = [];
  const laters = [];
  for (const list of byDay.values()) {
    list.sort((a, b) => a.start - b.start);
    firsts.push(list[0].ms);
    for (const r of list.slice(1)) laters.push(r.ms);
  }
  if (firsts.length >= 5 && laters.length >= 5) {
    const f = median(firsts);
    const l = median(laters);
    const d = pct(f, l);
    if (d >= 15) {
      add({
        id: `first:${f > l ? 'first' : 'later'}`,
        kind: 'Order in the day',
        text:
          f > l
            ? `Your first focus run of a day lasts a median ${mins(f)}. Later runs: ${mins(l)}.`
            : `Your later focus runs last a median ${mins(l)}. The first of the day: ${mins(f)}.`,
        basis: `${firsts.length} and ${laters.length} runs`,
        helpful: true,
        strength: d,
      });
    }
  }

  // What happens after a short run.
  let after = 0;
  let longer = 0;
  for (const list of byDay.values()) {
    for (let i = 0; i < list.length - 1; i++) {
      if (list[i].ms < 10 * MIN) {
        after++;
        if (list[i + 1].ms > list[i].ms) longer++;
      }
    }
  }
  if (after >= 5 && longer / after >= 0.6) {
    add({
      id: 'restart',
      kind: 'Starting again',
      text: `After a focus run under 10 minutes, your next run that day was longer ${longer} times out of ${after}.`,
      basis: `${after} short runs that were followed by another`,
      helpful: true,
      strength: Math.round((longer / after) * 100) - 40,
    });
  }

  // Best weekday.
  const byWd = new Map();
  for (const r of runs) {
    const wd = weekdayOf(dayOf(r));
    if (!byWd.has(wd)) byWd.set(wd, []);
    byWd.get(wd).push(r.ms);
  }
  const wds = [...byWd].filter(([, ms]) => ms.length >= 5).map(([wd, ms]) => ({ wd, n: ms.length, med: median(ms) }));
  if (wds.length >= 3) {
    wds.sort((a, b) => b.med - a.med);
    const best = wds[0];
    const rest = runs.filter((r) => weekdayOf(dayOf(r)) !== best.wd).map((r) => r.ms);
    const restMed = median(rest);
    const d = pct(best.med, restMed);
    if (rest.length >= 5 && d >= 15 && best.med > restMed) {
      add({
        id: `wd:${best.wd}`,
        kind: 'Weekday',
        text: `${weekdayName(best.wd)} is your longest-focus weekday: median ${mins(best.med)} a run. Other days: ${mins(restMed)}.`,
        basis: `${best.n} and ${rest.length} runs`,
        helpful: true,
        strength: d - 5,
      });
    }
  }

  // Habit days against other days, by total focus time.
  const focusByDay = new Map();
  for (const [d, list] of byDay) focusByDay.set(d, list.reduce((s, r) => s + r.ms, 0));
  for (const h of activeHabits(state)) {
    const on = [];
    const off = [];
    for (const [d, ms] of focusByDay) (checkValue(state, h.id, d) === 1 ? on : off).push(ms);
    if (on.length < 6 || off.length < 6) continue;
    const a = median(on);
    const b = median(off);
    const d = pct(a, b);
    if (d < 15) continue;
    add({
      id: `habit:${h.id}:${a > b ? 'up' : 'down'}`,
      kind: 'Habit days',
      text:
        a > b
          ? `On days with '${h.name}' checked you logged a median ${words(a)} of focus. On other days: ${words(b)}.`
          : `On days without '${h.name}' you logged a median ${words(b)} of focus. On days with it: ${words(a)}.`,
      basis: `${on.length} and ${off.length} days`,
      helpful: a > b,
      strength: d - 5,
    });
  }

  // What ends focus runs.
  const recent = runs.filter((r) => r.why).slice(-20);
  if (recent.length >= 8) {
    const counts = new Map();
    for (const r of recent) counts.set(r.why, (counts.get(r.why) || 0) + 1);
    const [why, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (why !== 'done' && n / recent.length >= 0.3) {
      add({
        id: `why:${why}`,
        kind: 'What ends a run',
        text: `${WHY_LABEL[why] || why} ended ${n} of your last ${recent.length} focus runs that have a reason recorded.`,
        basis: `${recent.length} runs`,
        helpful: false,
        strength: Math.round((n / recent.length) * 60),
      });
    }
  }

  // Tasks: morning against evening, each measured against its own kind.
  const ts = tasks(state).filter((t) => comparable(t) && now - t.end < 120 * DAY);
  if (ts.length >= 12) {
    // Each task is measured against the others worded the same way (the same
    // stems). Grouping by stems is one pass over the log; scoring every
    // task against every other would grow with the square of its length.
    const groups = new Map();
    const entries = makeIndex(ts).entries;
    for (const e of entries) {
      const key = e.key || e.norm;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e.task.ms);
    }
    const ratios = new Map();
    for (const e of entries) {
      const group = groups.get(e.key || e.norm);
      if (group.length < 4) continue;
      const t = e.task;
      const ratio = t.ms / median(group);
      const b = bucketOf(t.start);
      if (!b) continue;
      if (!ratios.has(b.key)) ratios.set(b.key, { b, r: [] });
      ratios.get(b.key).r.push(ratio);
    }
    const g = [...ratios.values()].filter((x) => x.r.length >= 5).map((x) => ({ ...x, med: median(x.r.map((v) => Math.round(v * 1000))) / 1000 }));
    if (g.length >= 2) {
      g.sort((x, y) => x.med - y.med);
      const quick = g[0];
      const slow = g[g.length - 1];
      const d = Math.round((slow.med - quick.med) * 100);
      if (d >= 15) {
        // Only the good side is put into words: a pattern names what works,
        // and "81% over" in a bad week would be a verdict.
        const rel = (m) => (m < 0.98 ? `${Math.round((1 - m) * 100)}% under` : m > 1.02 ? `${Math.round((m - 1) * 100)}% over` : 'right at');
        const best = quick.med <= 1.02 ? `They run ${rel(quick.med)} your usual time for their kind.` : `That is ${d} percentage points closer to your usual time than tasks started ${slow.b.label}.`;
        add({
          id: `tasktod:${quick.b.key}:${slow.b.key}`,
          kind: 'Tasks by time of day',
          text: `Tasks go quickest when you start them ${quick.b.label}. ${best}`,
          basis: `${quick.r.length} and ${slow.r.length} tasks`,
          helpful: true,
          strength: d,
        });
      }
    }
  }

  out.sort((a, b) => b.strength - a.strength);
  return out;
}

const seenAt = (flags, id) => {
  const ts = flags[`pat:${id}`] || 0;
  return ts > (flags.wipedAt || 0) ? ts : 0;
};

/**
 * The pattern waiting to be shown with the next finished timer, or null.
 * One becomes ready a few finished timers after the last one was shown
 * (between 3 and 7; between 2 and 4 while targets are eased), provided a
 * pattern holds that has not been shown in the last 30 days. If none does,
 * nothing is shown: the slot is never filled with something made up.
 *   opts.eased  only patterns that name something that goes well
 */
export function patternReady(state, now, opts = {}) {
  const flags = state.flags || {};
  let last = 0;
  for (const [k, ts] of Object.entries(flags)) {
    if (k.startsWith('pat:') && ts > (flags.wipedAt || 0) && ts > last) last = ts;
  }
  const finished = [...tasks(state), ...focusRuns(state)].filter((r) => r.end > last && r.ms >= 2 * MIN).length;
  // The interval is fixed by when the last one was shown, so every device
  // agrees on it without storing anything more.
  const seed = Math.floor(last / 1000) % 97;
  const interval = opts.eased ? 2 + (seed % 3) : 3 + (seed % 5);
  if (finished < interval) return null;
  const fresh = patterns(state, now).filter((p) => now - seenAt(flags, p.id) > 30 * DAY && (!opts.eased || p.helpful));
  return fresh[0] || null;
}

/**
 * Patterns that have been shown, newest first, as they read when shown.
 * They are kept on the record whose result card revealed them.
 * Returns [{ id, kind, text, basis, at }].
 */
export function shownPatterns(state) {
  const byId = new Map();
  for (const r of [...tasks(state), ...focusRuns(state)]) {
    if (!r.pattern) continue;
    const prev = byId.get(r.pattern.id);
    if (!prev || r.end > prev.at) byId.set(r.pattern.id, { ...r.pattern, at: r.end });
  }
  return [...byId.values()].sort((a, b) => b.at - a.at);
}
