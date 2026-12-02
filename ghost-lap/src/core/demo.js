// Example data, for looking around before there is any real history.
// Every record it makes carries demo:1 so "Remove example data" can delete
// exactly these and nothing else. Generated from a fixed seed, so it is the
// same every time.

import { dayKey, addDays, weekdayOf, MIN } from './time.js';
import { putRec, putHabit, setCheck, removeRec, removeHabit, checkId, checkBucket } from './model.js';
import { taskTarget, focusTarget, stepsTarget, difficulty, recentRecord } from './targets.js';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = [
  { names: ['Stats problem set', 'Stats pset', 'Statistics problem set'], numbered: true, mean: 48, spread: 0.22, weight: 3 },
  { names: ['Read econ chapter', 'Econ reading ch', 'Econ chapter reading'], numbered: true, mean: 34, spread: 0.25, weight: 3 },
  { names: ['Chem lab report', 'Write chem lab report'], numbered: false, mean: 72, spread: 0.2, weight: 1.5 },
  { names: ['Reply to emails', 'Email inbox', 'Clear inbox'], numbered: false, mean: 13, spread: 0.35, weight: 2.5 },
  { names: ['History essay draft', 'Essay draft history', 'History essay edits'], numbered: false, mean: 58, spread: 0.3, weight: 1.5 },
  { names: ['Spanish vocab flashcards', 'Spanish vocab'], numbered: false, mean: 16, spread: 0.25, weight: 2 },
  { names: ['Laundry', 'Laundry and fold'], numbered: false, mean: 24, spread: 0.2, weight: 1 },
];

// One kind of task is a bench protocol, run step by step.
const PROTOCOL = {
  names: ['PCR setup'],
  weight: 1.6,
  steps: [
    ['Thaw reagents on ice', 6],
    ['Label tubes', 3],
    ['Master mix, no primers', 7],
    ['Aliquot master mix', 5],
    ['Add primers', 4],
    ['Add polymerase last', 2],
    ['Load thermocycler and start', 3],
  ],
};

const WHY = ['phone', 'phone', 'phone', 'person', 'tired', 'stuck', 'done', 'done'];

/**
 * Add about six weeks of example history ending yesterday. The fourth week
 * back is a thin one, so the dashboards show what a dip and a recovery look
 * like. Returns the ids of the documents that changed.
 */
export function addDemo(state, now = Date.now()) {
  const rand = rng(20261201);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const dirty = new Set();
  const today = dayKey(now);
  const mark = (ids) => ids.forEach((id) => dirty.add(id));
  const at = (day, hour, minute) => {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d, hour, minute, 0, 0).getTime();
  };

  // A check is stamped with the time it would have been ticked, so the day
  // counts as active then. If example data was added and removed before,
  // the stamp must still be later than the removal, or the next sync would
  // take the example data away again.
  const putCheck = (habitId, day, v, ts) => {
    const id = checkId(habitId, day);
    const prev = state.checks.get(id);
    const rec = { id, habit: habitId, day, v, at: ts, u: Math.max(ts, prev ? (prev.u || 0) + 1 : 0, (state.flags.wipedAt || 0) + 1), demo: 1 };
    state.checks.set(id, rec);
    dirty.add(checkBucket(rec));
  };

  const created = at(addDays(today, -44), 9, 0);
  const habitDefs = [
    { id: 'h_demo_class', name: 'Stats lecture', days: [false, true, false, true, false, true, false], rate: 0.82 },
    { id: 'h_demo_gym', name: 'Gym', days: [false, false, true, false, true, false, true], rate: 0.7 },
  ];
  habitDefs.forEach((h, i) => {
    mark(putHabit(state, { id: h.id, name: h.name, days: h.days, created, order: i, archived: false, demo: 1 }, created));
  });

  const counters = new Map();
  let seq = 0;
  const all = [];
  for (let back = 42; back >= 1; back--) {
    const day = addDays(today, -back);
    const wd = weekdayOf(day);
    const week = Math.floor((back - 1) / 7); // 0 = the last 7 days
    const thin = week === 3;
    const weekend = wd === 0 || wd === 6;
    const form = thin ? 0.55 : 1 + (5 - week) * 0.03;

    for (const h of habitDefs) {
      if (!h.days[wd]) continue;
      const r = rand();
      if (r < (thin ? h.rate * 0.45 : h.rate)) {
        const ts = at(day, 18 + Math.floor(rand() * 3), Math.floor(rand() * 60));
        putCheck(h.id, day, 1, ts);
      } else if (r > 0.97) {
        const ts = at(day, 20, 0);
        putCheck(h.id, day, 2, ts);
      }
    }

    if (rand() < (thin ? 0.55 : weekend ? 0.3 : 0.1)) continue; // a day off

    let cursor = at(day, weekend ? 11 : 9 + Math.floor(rand() * 3), Math.floor(rand() * 50));
    const nTasks = thin ? Math.floor(rand() * 2) : 1 + Math.floor(rand() * 3);
    for (let i = 0; i < nTasks; i++) {
      const total = KINDS.reduce((s, k) => s + k.weight, 0) + PROTOCOL.weight;
      let roll = rand() * total;
      if ((roll -= PROTOCOL.weight) <= 0) {
        // A task with steps is timed step by step and has no target.
        const slow = thin ? 1.25 : 1;
        const steps = PROTOCOL.steps.map(([name, mean]) => ({ name, ms: Math.max(30_000, Math.round(mean * MIN * slow * (1 + (rand() * 2 - 1) * 0.3))) }));
        if (rand() < 0.15) steps[1] = { name: steps[1].name, ms: null, skip: 1 };
        const ms = steps.reduce((sum, x) => sum + (x.ms || 0), 0);
        all.push({ id: `t_demo_${String(seq++).padStart(3, '0')}`, kind: 'task', desc: PROTOCOL.names[0], start: cursor, end: cursor + ms, ms, pausedMs: 0, target: stepsTarget(), steps, demo: 1 });
        cursor += ms + (8 + Math.floor(rand() * 40)) * MIN;
        continue;
      }
      const kind = KINDS.find((k) => (roll -= k.weight) <= 0) || KINDS[0];
      const n = (counters.get(kind) || 0) + 1;
      counters.set(kind, n);
      const desc = pick(kind.names) + (kind.numbered ? ` ${n}` : '');
      const drift = 1 - Math.min(0.18, n * 0.015); // practice makes these a little faster
      const slow = thin ? 1.35 : 1;
      const ms = Math.max(3 * MIN, Math.round(kind.mean * MIN * drift * slow * (1 + (rand() * 2 - 1) * kind.spread)));
      const finished = all.filter((r) => r.kind === 'task');
      const { target } = taskTarget(desc, finished, cursor, { p: difficulty(finished), missRun: recentRecord(finished).missRun });
      const rec = { id: `t_demo_${String(seq++).padStart(3, '0')}`, kind: 'task', desc, start: cursor, end: cursor + ms, ms, pausedMs: 0, target, demo: 1 };
      all.push(rec);
      cursor += ms + (8 + Math.floor(rand() * 40)) * MIN;
    }

    // Focus runs. One before lunch on most days and the rest later; the
    // example person focuses longer in the morning, which is the kind of
    // thing the Patterns list picks up.
    const nRuns = thin ? Math.floor(rand() * 2) : 1 + Math.floor(rand() * 3);
    for (let i = 0; i < nRuns; i++) {
      if (i === 0 && rand() < 0.7) cursor = at(day, weekend ? 10 : 8 + Math.floor(rand() * 3), Math.floor(rand() * 50));
      else if (i === nRuns - 1 && nRuns > 1 && rand() < 0.5) cursor = Math.max(cursor, at(day, 19 + Math.floor(rand() * 2), Math.floor(rand() * 50)));
      const hour = new Date(cursor).getHours();
      const tod = hour < 12 ? 1.3 : hour >= 17 ? 0.7 : 1;
      const base = (14 + rand() * 22) * form * tod;
      const long = rand() < 0.12 ? 1.8 : 1;
      const ms = Math.max(2 * MIN, Math.round(base * long * MIN + rand() * MIN));
      const runs = all.filter((r) => r.kind === 'focus');
      const { target } = focusTarget(runs, cursor, { p: difficulty(runs), missRun: recentRecord(runs).missRun });
      const rec = { id: `f_demo_${String(seq++).padStart(3, '0')}`, kind: 'focus', start: cursor, end: cursor + ms, ms, note: '', why: pick(WHY), target, demo: 1 };
      all.push(rec);
      cursor += ms + (10 + Math.floor(rand() * 60)) * MIN;
      if (new Date(cursor).getHours() >= 23) break;
    }
  }
  for (const rec of all) mark(putRec(state, rec, rec.end));
  state.rev++;
  return [...dirty];
}

/** True if any example data is present. */
export function hasDemo(state) {
  for (const r of state.log.values()) if (r.demo && !r.del) return true;
  for (const h of state.habits.values()) if (h.demo && !h.del) return true;
  return false;
}

/** Delete the example data, and what was said about other entries because of it. */
export function removeDemo(state, now = Date.now()) {
  const dirty = new Set();
  for (const r of [...state.log.values()]) {
    if (r.demo && !r.del) removeRec(state, r.id, now).forEach((d) => dirty.add(d));
  }
  for (const c of [...state.checks.values()]) {
    if (c.demo && c.v) setCheck(state, c.habit, c.day, 0, now).forEach((d) => dirty.add(d));
  }
  for (const h of [...state.habits.values()]) {
    if (h.demo && !h.del) removeHabit(state, h.id, now).forEach((d) => dirty.add(d));
  }
  // A find or a pattern on one of the person's own entries was worked out
  // against a log that held the example data ("fastest of your 7", "30 hours
  // in total"). It would no longer be true, so it goes with the examples.
  // The same goes for a card still asking "finished, or stopped partway?":
  // what it was measured against is gone.
  for (const r of [...state.log.values()]) {
    if (r.demo || r.del || (!r.find && !r.pattern && !r.ask)) continue;
    const { find, pattern, ask, ...rest } = r;
    putRec(state, rest, now).forEach((d) => dirty.add(d));
  }
  return [...dirty];
}


