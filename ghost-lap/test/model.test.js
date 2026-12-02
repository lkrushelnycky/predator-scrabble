// Tests for src/core/time.js and src/core/model.js.
//
// A test marked `todo: 'BUG: ...'` would assert behaviour the README or the
// comments in the code promise and that currently fails. There are none at
// the moment.
//
// The other rule modules are imported for one suite only ("malformed fields
// inside a usable record"): it runs the rules the screens call over what
// the model let through.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../src/core/time.js';
import * as M from '../src/core/model.js';
import * as Sim from '../src/core/similarity.js';
import * as Steps from '../src/core/steps.js';
import * as Stats from '../src/core/stats.js';
import * as Targets from '../src/core/targets.js';
import * as Game from '../src/core/game.js';
import * as Insights from '../src/core/insights.js';
import * as Result from '../src/core/result.js';

const { MIN, HOUR, DAY } = T;

// Wednesday 18 November 2026, 14:00 local time.
const NOW = new Date(2026, 10, 18, 14, 0).getTime();
const TODAY = '2026-11-18';

/** Local timestamp with a 1-based month. */
const local = (y, m, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, mi, s, ms).getTime();
const json = (x) => JSON.parse(JSON.stringify(x));

// ---------------------------------------------------------------- helpers

/** Run fn with the process in another time zone, then put the zone back. */
function withTZ(zone, fn) {
  const prev = process.env.TZ;
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

// Minutes behind UTC on 15 January 2026, used to check the runtime really
// knows the zone before a test relies on it.
const ZONES = {
  'America/New_York': 300,
  'Europe/Berlin': -60,
  'Australia/Sydney': -660,
  'America/Santiago': 180,
  'Australia/Lord_Howe': -660,
  'Africa/Cairo': -120,
  'Asia/Kolkata': -330,
  'Pacific/Auckland': -780,
  'Pacific/Kiritimati': -840,
  'Pacific/Pago_Pago': 660,
  UTC: 0,
};
const zoneWorks = (zone) => withTZ(zone, () => new Date(Date.UTC(2026, 0, 15, 12)).getTimezoneOffset() === ZONES[zone]);

const task = (id, start, extra = {}) => ({
  id, kind: 'task', desc: 'Stats problem set 4', start, end: start + 30 * MIN, ms: 30 * MIN, pausedMs: 0, target: null, ...extra,
});
const focus = (id, start, extra = {}) => ({
  id, kind: 'focus', start, end: start + 20 * MIN, ms: 20 * MIN, note: '', why: '', target: null, ...extra,
});
const habit = (id, extra = {}) => ({
  id, name: 'Gym', days: [false, true, false, true, false, true, false], created: NOW - 30 * DAY, order: 0, archived: false, ...extra,
});

/** A state with one of everything, including tombstones and a running timer. */
function populated() {
  const s = M.emptyState();
  M.putRec(s, task('t_1', NOW - 9 * DAY), NOW - 9 * DAY + HOUR);
  M.putRec(s, task('t_2', NOW - 2 * DAY, { desc: 'Read econ chapter 3' }), NOW - 2 * DAY + HOUR);
  M.putRec(s, focus('f_1', NOW - 3 * DAY), NOW - 3 * DAY + HOUR);
  M.putRec(s, task('t_gone', NOW - 5 * DAY), NOW - 5 * DAY + HOUR);
  M.removeRec(s, 't_gone', NOW - 4 * DAY);
  M.putHabit(s, habit('h_gym'), NOW - 30 * DAY);
  M.putHabit(s, habit('h_class', { name: 'Stats lecture', order: 1 }), NOW - 30 * DAY + 1);
  M.putHabit(s, habit('h_old', { name: 'Old', order: 2, archived: true }), NOW - 29 * DAY);
  M.putHabit(s, habit('h_gone', { order: 3 }), NOW - 28 * DAY);
  M.removeHabit(s, 'h_gone', NOW - 27 * DAY);
  M.setCheck(s, 'h_gym', '2026-11-16', 1, NOW - 2 * DAY);
  M.setCheck(s, 'h_gym', '2026-11-17', 2, NOW - DAY);
  M.setCheck(s, 'h_class', '2026-11-17', 1, NOW - DAY + 1);
  M.setCheck(s, 'h_class', '2026-11-18', 1, NOW - HOUR);
  M.setCheck(s, 'h_class', '2026-11-18', 0, NOW - HOUR + 1);
  M.setCheck(s, 'h_gym', '2025-12-31', 1, NOW - 300 * DAY);
  M.setSettings(s, { sound: false }, NOW - 8 * DAY);
  M.setFlag(s, 'tip:home', NOW - 7 * DAY);
  M.setPlan(s, { desc: 'History essay draft' }, NOW - HOUR);
  M.setActive(s, 'task', { id: 't_run', desc: 'Chem lab report', start: NOW - 10 * MIN, pausedAt: null, pausedMs: 0, target: null }, NOW - 10 * MIN);
  return s;
}

const sortKeys = (v) =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : v;

/** Everything a state holds, in a form that does not depend on insertion order. */
function snapshot(state) {
  const docs = json(M.exportAll(state, 0).docs);
  for (const body of Object.values(docs)) {
    for (const key of ['items', 'habits']) {
      if (Array.isArray(body[key])) body[key].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
  }
  return sortKeys(docs);
}

/** Merge every document of `src` into `dst`. */
function pull(dst, src) {
  const docs = json(M.exportAll(src, 0).docs);
  const out = { changed: false, ahead: false };
  for (const id of new Set([...Object.keys(docs), ...M.docIds(dst)])) {
    const r = M.mergeDoc(dst, id, id in docs ? docs[id] : null);
    if (r.changed) out.changed = true;
    if (r.ahead) out.ahead = true;
  }
  return out;
}

/**
 * One round trip with a document store, done the way src/platform/persist.js
 * does it: merge each stored document, then write back every document the
 * state is ahead of. `store` is a plain object { docId: body }.
 */
function syncWithStore(state, store) {
  const dirty = new Set();
  let changed = false;
  for (const [id, body] of Object.entries(store)) {
    const r = M.mergeDoc(state, id, json(body));
    if (r.changed) changed = true;
    if (r.ahead) dirty.add(id);
  }
  for (const id of M.docIds(state)) {
    if (!(id in store) && M.mergeDoc(state, id, null).ahead) dirty.add(id);
  }
  for (const id of dirty) store[id] = json(M.docBody(state, id));
  return { changed, wrote: [...dirty] };
}

/** Sync all devices until nothing moves. Returns the number of rounds, or -1. */
function settle(devices, store, maxRounds = 8) {
  for (let round = 1; round <= maxRounds; round++) {
    let quiet = true;
    for (const d of devices) {
      const r = syncWithStore(d, store);
      if (r.changed || r.wrote.length) quiet = false;
    }
    if (quiet) return round;
  }
  return -1;
}

/** Small seeded generator so the randomised tests are the same every run. */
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

/**
 * A burst of random edits on one device, at most `max` + 1 of them.
 * `slots: false` leaves out the settings, the queued task and the running
 * timers.
 */
function randomEdits(state, rand, clock, tag, { wipes = true, slots = true, max = 12 } = {}) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const n = 2 + Math.floor(rand() * max);
  for (let i = 0; i < n; i++) {
    const t = clock();
    const r = rand();
    const recId = 'r_' + pick(['a', 'b', 'c', 'd', 'e', 'f']);
    const habitId = 'h_' + pick(['a', 'b', 'c']);
    if (r < 0.3) {
      const start = NOW - Math.floor(rand() * 40) * DAY;
      M.putRec(state, rand() < 0.5 ? task(recId, start, { desc: `${tag}-${i}` }) : focus(recId, start, { note: `${tag}-${i}` }), t);
    } else if (r < 0.4) M.removeRec(state, recId, t);
    else if (r < 0.5) M.putHabit(state, habit(habitId, { name: `${tag}-${i}` }), t);
    else if (r < 0.55) M.removeHabit(state, habitId, t);
    else if (r < 0.7) M.setCheck(state, habitId, T.addDays('2026-12-30', Math.floor(rand() * 4)), Math.floor(rand() * 3), t);
    else if (r < 0.75) {
      if (slots) M.setSettings(state, { sound: rand() < 0.5, motion: rand() < 0.5 }, t);
    } else if (r < 0.8) M.setFlag(state, 'flag' + Math.floor(rand() * 3), t);
    else if (r < 0.85) M.stampFlag(state, 'flag' + Math.floor(rand() * 3), t);
    else if (r < 0.9) {
      if (slots) M.setPlan(state, rand() < 0.5 ? { desc: `${tag}-${i}` } : null, t);
    } else if (r < 0.97 || !wipes) {
      if (slots) M.setActive(state, rand() < 0.5 ? 'task' : 'focus', rand() < 0.6 ? { id: `${tag}-${i}`, start: t } : null, t);
    } else M.wipeAll(state, t);
  }
}

/** A record without its change time, to compare a restored copy with the original. */
const strip = ({ u, ...rest }) => rest;
const byId = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Run fn on the state; return what it returned and the ids of the documents whose stored body it changed. */
function docsChangedBy(state, fn) {
  const ids = M.docIds(state);
  const before = new Map(ids.map((id) => [id, JSON.stringify(M.docBody(state, id))]));
  const blank = M.emptyState();
  const result = fn();
  const changed = [...new Set([...ids, ...M.docIds(state)])]
    .filter((id) => JSON.stringify(M.docBody(state, id)) !== (before.get(id) ?? JSON.stringify(M.docBody(blank, id))))
    .sort();
  return { result, changed };
}

/** The live records, habits and ticked boxes of a state, by id. */
function liveParts(state) {
  return {
    log: new Map([...state.log.values()].filter((r) => !r.del).map((r) => [r.id, r])),
    habits: new Map([...state.habits.values()].filter((h) => !h.del).map((h) => [h.id, h])),
    checks: new Map([...state.checks.values()].filter((c) => c.v).map((c) => [c.id, c])),
  };
}

/**
 * Every stored value has the shape the rest of the app reads without
 * checking: this is what mergeDoc's validation is for.
 */
function assertSound(state, label = '') {
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  for (const [key, r] of state.log) {
    const at = `${label} log ${key}`;
    assert.equal(r.id, key, at);
    assert.equal(typeof r.id, 'string', at);
    assert.ok(num(r.start), `${at}: start ${r.start}`);
    if (!r.del) {
      assert.ok(r.kind === 'task' || r.kind === 'focus', `${at}: kind ${r.kind}`);
      assert.ok(num(r.end) && num(r.ms), `${at}: end ${r.end}, ms ${r.ms}`);
    }
  }
  for (const [key, c] of state.checks) {
    const at = `${label} check ${key}`;
    assert.equal(c.id, key, at);
    assert.equal(typeof c.habit, 'string', at);
    assert.match(String(c.day), /^\d{4}-\d{2}-\d{2}$/, at);
    assert.equal(typeof c.day, 'string', at);
    assert.ok([0, 1, 2].includes(c.v), `${at}: v ${c.v}`);
  }
  for (const [key, h] of state.habits) {
    const at = `${label} habit ${key}`;
    assert.equal(h.id, key, at);
    assert.equal(typeof h.id, 'string', at);
    if (!h.del) assert.ok(typeof h.name === 'string' && Array.isArray(h.days), at);
  }
  for (const slot of ['task', 'focus']) {
    const t = state.active[slot];
    assert.ok(t === null || (typeof t === 'object' && typeof t.id === 'string' && num(t.start)), `${label} active.${slot} = ${JSON.stringify(t)}`);
    assert.ok(num(state.active[slot + 'U']), `${label} active.${slot}U`);
  }
  assert.ok(num(M.taskElapsed(state.active.task, NOW)) && num(M.focusElapsed(state.active.focus, NOW)), `${label} elapsed`);
  assert.ok(state.plan === null || typeof state.plan.desc === 'string', `${label} plan`);
  assert.ok(num(state.settingsU) && num(state.planU), `${label} settingsU / planU`);
  assert.ok(state.settings && typeof state.settings === 'object', `${label} settings`);
  for (const [name, ts] of Object.entries(state.flags)) assert.ok(num(ts), `${label} flag ${name} = ${ts}`);
  const wiped = state.flags.wipedAt || 0;
  if (wiped) {
    for (const map of [state.log, state.habits, state.checks]) {
      for (const r of map.values()) assert.ok(r.u > wiped, `${label} ${r.id} is at or before the watermark`);
    }
  }
}

// ======================================================================
// time.js
// ======================================================================

describe('time: constants', () => {
  test('the units are what their names say', () => {
    assert.equal(T.ROLLOVER_HOUR, 4);
    assert.equal(T.MIN, 60 * 1000);
    assert.equal(T.HOUR, 60 * 60 * 1000);
    assert.equal(T.DAY, 24 * 60 * 60 * 1000);
  });
});

describe('time: dayKey and the 04:00 rollover', () => {
  test('an afternoon belongs to its own date', () => {
    assert.equal(T.dayKey(NOW), TODAY);
  });

  test('the day changes at 04:00, not at midnight', () => {
    assert.equal(T.dayKey(local(2026, 11, 18, 23, 59, 59, 999)), '2026-11-18');
    assert.equal(T.dayKey(local(2026, 11, 19, 0, 0)), '2026-11-18');
    assert.equal(T.dayKey(local(2026, 11, 19, 1, 30)), '2026-11-18');
    assert.equal(T.dayKey(local(2026, 11, 19, 3, 59, 59, 999)), '2026-11-18');
    assert.equal(T.dayKey(local(2026, 11, 19, 4, 0, 0, 0)), '2026-11-19');
    assert.equal(T.dayKey(local(2026, 11, 19, 4, 0, 0, 1)), '2026-11-19');
  });

  test('the small hours of the 1st belong to the previous month', () => {
    assert.equal(T.dayKey(local(2026, 12, 1, 2, 0)), '2026-11-30');
    assert.equal(T.dayKey(local(2026, 12, 1, 4, 0)), '2026-12-01');
    assert.equal(T.dayKey(local(2026, 5, 1, 3, 59)), '2026-04-30');
  });

  test('the small hours of 1 January belong to the previous year', () => {
    assert.equal(T.dayKey(local(2027, 1, 1, 0, 0)), '2026-12-31');
    assert.equal(T.dayKey(local(2027, 1, 1, 3, 59)), '2026-12-31');
    assert.equal(T.dayKey(local(2027, 1, 1, 4, 0)), '2027-01-01');
  });

  test('the small hours of 1 March land on 28 or 29 February', () => {
    assert.equal(T.dayKey(local(2027, 3, 1, 3, 0)), '2027-02-28');
    assert.equal(T.dayKey(local(2028, 3, 1, 3, 0)), '2028-02-29');
    assert.equal(T.dayKey(local(2028, 2, 29, 12, 0)), '2028-02-29');
  });

  test('month and day are zero-padded', () => {
    assert.equal(T.dayKey(local(2026, 1, 5, 12, 0)), '2026-01-05');
    assert.match(T.dayKey(local(2026, 9, 9, 9, 9)), /^\d{4}-\d{2}-\d{2}$/);
  });

  test('dayStartTs is 04:00 local on that date', () => {
    assert.equal(T.dayStartTs('2026-11-18'), local(2026, 11, 18, 4, 0));
    assert.equal(T.dayStartTs('2027-01-01'), local(2027, 1, 1, 4, 0));
  });

  test('dayDate is local noon of the key', () => {
    const d = T.dayDate('2028-02-29');
    assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2028, 1, 29, 12, 0]);
  });

  test('dayStartTs and dayKey agree on every day of three years (no daylight saving)', () => {
    withTZ('UTC', () => {
      let k = '2026-01-01';
      for (let i = 0; i < 1096; i++) {
        const start = T.dayStartTs(k);
        assert.equal(T.dayKey(start), k, `first instant of ${k}`);
        assert.equal(T.dayKey(start - 1), T.addDays(k, -1), `last instant before ${k}`);
        assert.equal(T.dayKey(start + DAY - 1), k, `last instant of ${k}`);
        k = T.addDays(k, 1);
      }
      assert.equal(k, '2029-01-01');
    });
  });

  test('monthOf is the first seven characters', () => {
    assert.equal(T.monthOf('2026-11-18'), '2026-11');
    assert.equal(T.monthOf('2027-01-01'), '2027-01');
  });
});

describe('time: addDays, daysBetween, weekStart, lastDays', () => {
  test('addDays crosses month ends', () => {
    assert.equal(T.addDays('2026-01-31', 1), '2026-02-01');
    assert.equal(T.addDays('2026-11-30', 1), '2026-12-01');
    assert.equal(T.addDays('2026-12-01', -1), '2026-11-30');
    assert.equal(T.addDays('2026-04-30', 1), '2026-05-01');
  });

  test('addDays crosses year ends', () => {
    assert.equal(T.addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(T.addDays('2027-01-01', -1), '2026-12-31');
    assert.equal(T.addDays('2026-11-18', 365), '2027-11-18');
    assert.equal(T.addDays('2026-12-25', 14), '2027-01-08');
  });

  test('addDays handles 28 and 29 February', () => {
    assert.equal(T.addDays('2027-02-28', 1), '2027-03-01');
    assert.equal(T.addDays('2028-02-28', 1), '2028-02-29');
    assert.equal(T.addDays('2028-02-29', 1), '2028-03-01');
    assert.equal(T.addDays('2028-03-01', -1), '2028-02-29');
    assert.equal(T.addDays('2027-03-01', -1), '2027-02-28');
    assert.equal(T.addDays('2100-02-28', 1), '2100-03-01'); // 2100 is not a leap year
    assert.equal(T.addDays('2000-02-28', 1), '2000-02-29'); // 2000 was
  });

  test('addDays by zero is the same day, and large steps undo cleanly', () => {
    assert.equal(T.addDays('2026-11-18', 0), '2026-11-18');
    for (const n of [1, 7, 30, 31, 365, 366, 1000, 10000]) {
      assert.equal(T.addDays(T.addDays('2026-11-18', n), -n), '2026-11-18', `n=${n}`);
      assert.equal(T.addDays(T.addDays('2028-02-29', -n), n), '2028-02-29', `n=-${n}`);
    }
  });

  test('daysBetween is signed and counts whole days', () => {
    assert.equal(T.daysBetween('2026-11-18', '2026-11-18'), 0);
    assert.equal(T.daysBetween('2026-11-17', '2026-11-18'), 1);
    assert.equal(T.daysBetween('2026-11-18', '2026-11-17'), -1);
    assert.equal(T.daysBetween('2026-12-31', '2027-01-01'), 1);
    assert.equal(T.daysBetween('2026-01-01', '2027-01-01'), 365);
    assert.equal(T.daysBetween('2028-01-01', '2029-01-01'), 366);
    assert.equal(T.daysBetween('2028-02-28', '2028-03-01'), 2);
    assert.equal(T.daysBetween('2027-02-28', '2027-03-01'), 1);
    assert.equal(T.daysBetween('2027-01-01', '2026-01-01'), -365);
  });

  test('daysBetween and addDays are inverses over a wide range', () => {
    for (let n = -800; n <= 800; n += 1) {
      assert.equal(T.daysBetween('2026-11-18', T.addDays('2026-11-18', n)), n, `n=${n}`);
    }
  });

  test('weekdayOf: 0 is Sunday', () => {
    assert.equal(T.weekdayOf('2026-11-18'), 3); // Wednesday
    assert.equal(T.weekdayOf('2026-11-22'), 0); // Sunday
    assert.equal(T.weekdayOf('2026-11-16'), 1); // Monday
    assert.equal(T.weekdayOf('2027-01-01'), 5); // Friday
    assert.equal(T.weekdayOf('2028-02-29'), 2); // Tuesday
  });

  test('weekStart is the Monday of the week, and a Sunday belongs to the week before it ends', () => {
    assert.equal(T.weekStart('2026-11-16'), '2026-11-16'); // Monday is its own start
    assert.equal(T.weekStart('2026-11-18'), '2026-11-16');
    assert.equal(T.weekStart('2026-11-22'), '2026-11-16'); // Sunday
    assert.equal(T.weekStart('2026-11-23'), '2026-11-23'); // next Monday
  });

  test('weekStart crosses month and year boundaries', () => {
    assert.equal(T.weekStart('2026-12-01'), '2026-11-30'); // Tuesday
    assert.equal(T.weekStart('2027-01-01'), '2026-12-28'); // Friday
    assert.equal(T.weekStart('2027-01-03'), '2026-12-28'); // Sunday
    assert.equal(T.weekStart('2027-01-04'), '2027-01-04'); // Monday
    assert.equal(T.weekStart('2028-03-01'), '2028-02-28'); // Wednesday after a leap day
    assert.equal(T.weekStart('2028-02-29'), '2028-02-28');
  });

  test('weekStart is always a Monday, zero to six days back, on every day of three years', () => {
    let k = '2026-01-01';
    for (let i = 0; i < 1096; i++) {
      const ws = T.weekStart(k);
      assert.equal(T.weekdayOf(ws), 1, `weekStart(${k}) = ${ws}`);
      const back = T.daysBetween(ws, k);
      assert.ok(back >= 0 && back <= 6, `weekStart(${k}) = ${ws}`);
      assert.equal(T.weekStart(ws), ws);
      k = T.addDays(k, 1);
    }
  });

  test('lastDays lists n days ending at the key, oldest first', () => {
    assert.deepEqual(T.lastDays('2027-01-02', 5), ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
    assert.deepEqual(T.lastDays('2028-03-01', 3), ['2028-02-28', '2028-02-29', '2028-03-01']);
    assert.deepEqual(T.lastDays('2026-11-18', 1), ['2026-11-18']);
    assert.deepEqual(T.lastDays('2026-11-18', 0), []);
    assert.equal(T.lastDays('2026-11-18', 400).length, 400);
    assert.equal(new Set(T.lastDays('2026-11-18', 400)).size, 400);
  });
});

describe('time: daylight saving', () => {
  test('day arithmetic is right across both changes in New York', (t) => {
    if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
    withTZ('America/New_York', () => {
      // Clocks go forward on Sunday 8 March 2026 and back on Sunday 1 November 2026.
      assert.equal(T.addDays('2026-03-07', 1), '2026-03-08');
      assert.equal(T.addDays('2026-03-08', 1), '2026-03-09');
      assert.equal(T.addDays('2026-03-09', -1), '2026-03-08');
      assert.equal(T.daysBetween('2026-03-07', '2026-03-09'), 2);
      assert.equal(T.daysBetween('2026-03-01', '2026-03-31'), 30);
      assert.equal(T.addDays('2026-10-31', 1), '2026-11-01');
      assert.equal(T.addDays('2026-11-01', 1), '2026-11-02');
      assert.equal(T.daysBetween('2026-10-31', '2026-11-02'), 2);
      assert.equal(T.daysBetween('2026-01-01', '2026-12-31'), 364);
      assert.equal(T.weekStart('2026-03-08'), '2026-03-02');
      assert.equal(T.weekStart('2026-03-09'), '2026-03-09');
      assert.equal(T.weekStart('2026-11-01'), '2026-10-26');
      assert.equal(T.weekStart('2026-11-02'), '2026-11-02');
      assert.deepEqual(T.lastDays('2026-03-09', 3), ['2026-03-07', '2026-03-08', '2026-03-09']);
      assert.deepEqual(T.lastDays('2026-11-02', 3), ['2026-10-31', '2026-11-01', '2026-11-02']);
    });
  });

  test('dayKey is right on the changeover days away from the 04:00 edge', (t) => {
    if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
    withTZ('America/New_York', () => {
      assert.equal(T.dayKey(local(2026, 3, 8, 1, 30)), '2026-03-07');
      assert.equal(T.dayKey(local(2026, 3, 8, 3, 30)), '2026-03-07');
      assert.equal(T.dayKey(local(2026, 3, 8, 5, 0)), '2026-03-08');
      assert.equal(T.dayKey(local(2026, 3, 8, 12, 0)), '2026-03-08');
      assert.equal(T.dayKey(local(2026, 3, 9, 3, 59)), '2026-03-08');
      assert.equal(T.dayKey(local(2026, 3, 9, 4, 0)), '2026-03-09');
      assert.equal(T.dayKey(local(2026, 11, 1, 0, 30)), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 4, 0)), '2026-11-01');
      assert.equal(T.dayKey(local(2026, 11, 1, 12, 0)), '2026-11-01');
      assert.equal(T.dayKey(local(2026, 11, 2, 3, 59)), '2026-11-01');
    });
  });

  test('a walk of 400 days is consistent in zones with every kind of clock change', (t) => {
    for (const zone of Object.keys(ZONES)) {
      if (!zoneWorks(zone)) {
        t.diagnostic(`skipped ${zone}: no time zone data`);
        continue;
      }
      withTZ(zone, () => {
        let k = '2025-12-25';
        const seen = new Set();
        for (let i = 0; i < 400; i++) {
          const next = T.addDays(k, 1);
          assert.equal(T.daysBetween(k, next), 1, `${zone} ${k}`);
          assert.equal(T.addDays(next, -1), k, `${zone} ${k}`);
          assert.equal(T.dayKey(T.dayDate(k).getTime()), k, `${zone} noon of ${k}`);
          assert.equal(T.weekdayOf(next), (T.weekdayOf(k) + 1) % 7, `${zone} ${k}`);
          assert.equal(T.weekdayOf(T.weekStart(k)), 1, `${zone} ${k}`);
          seen.add(k);
          k = next;
        }
        assert.equal(k, '2027-01-29', zone);
        assert.equal(seen.size, 400, zone);
      });
    }
  });

  test('04:00 to 04:59 on the morning the clocks go forward belongs to that day', (t) => {
    if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
    withTZ('America/New_York', () => {
      // README / time.js: "A day rolls over at 04:00 local time".
      assert.equal(T.dayKey(local(2026, 3, 8, 3, 59, 59, 999)), '2026-03-07');
      assert.equal(T.dayKey(local(2026, 3, 8, 4, 0)), '2026-03-08');
      assert.equal(T.dayKey(local(2026, 3, 8, 4, 30)), '2026-03-08');
      assert.equal(T.dayKey(local(2026, 3, 8, 4, 59)), '2026-03-08');
      // 02:00 to 02:59 does not exist that night; the hour either side of the gap is still the 7th.
      assert.equal(T.dayKey(local(2026, 3, 8, 1, 59, 59, 999)), '2026-03-07');
      assert.equal(T.dayKey(local(2026, 3, 8, 1, 59, 59, 999) + 1), '2026-03-07');
      // So the 7th lasts 23 hours.
      assert.equal(T.dayStartTs('2026-03-08') - T.dayStartTs('2026-03-07'), 23 * HOUR);
    });
  });

  test('03:00 to 03:59 on the morning the clocks go back still belongs to the day before', (t) => {
    if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
    withTZ('America/New_York', () => {
      assert.equal(T.dayKey(local(2026, 11, 1, 3, 0)), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 3, 30)), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 3, 59)), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 3, 59, 59, 999)), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 3, 59, 59, 999) + 1), '2026-11-01');
      // 01:30 happens twice that night; both belong to the 31st.
      assert.equal(T.dayKey(local(2026, 11, 1, 0, 30) + HOUR), '2026-10-31');
      assert.equal(T.dayKey(local(2026, 11, 1, 0, 30) + 2 * HOUR), '2026-10-31');
      // So the 31st lasts 25 hours.
      assert.equal(T.dayStartTs('2026-11-01') - T.dayStartTs('2026-10-31'), 25 * HOUR);
    });
  });

  test('dayStartTs(k) is the first instant dayKey calls k, on every day of 2026 in every zone', (t) => {
    const bad = [];
    for (const zone of Object.keys(ZONES)) {
      if (!zoneWorks(zone)) {
        t.diagnostic(`skipped ${zone}: no time zone data`);
        continue;
      }
      withTZ(zone, () => {
        let k = '2026-01-01';
        for (let i = 0; i < 365; i++) {
          const next = T.addDays(k, 1);
          const start = T.dayStartTs(k);
          const end = T.dayStartTs(next);
          if (T.dayKey(start) !== k) bad.push(`${zone}: dayKey(dayStartTs(${k})) = ${T.dayKey(start)}`);
          if (T.dayKey(start - 1) !== T.addDays(k, -1)) bad.push(`${zone}: 1 ms before ${k} starts is ${T.dayKey(start - 1)}`);
          // Every half hour from one 04:00 to the next belongs to the day, however long the day is.
          if (end - start < 23 * HOUR || end - start > 25 * HOUR) bad.push(`${zone}: ${k} lasts ${(end - start) / HOUR} h`);
          for (let ts = start; ts < end; ts += 30 * MIN) {
            if (T.dayKey(ts) !== k) bad.push(`${zone}: ${new Date(ts).toString()} is ${T.dayKey(ts)}, not ${k}`);
          }
          k = next;
        }
      });
    }
    assert.deepEqual(bad.slice(0, 10), []);
  });
});

describe('time: clock, words, signedClock', () => {
  test('clock shows the documented examples', () => {
    assert.equal(T.clock(7_000), '0:07');
    assert.equal(T.clock(18 * MIN + 42_000), '18:42');
    assert.equal(T.clock(HOUR + 2 * MIN + 33_000), '1:02:33');
  });

  test('clock counts whole seconds that have passed', () => {
    assert.equal(T.clock(0), '0:00');
    assert.equal(T.clock(999), '0:00');
    assert.equal(T.clock(1_000), '0:01');
    assert.equal(T.clock(59_999), '0:59');
    assert.equal(T.clock(60_000), '1:00');
    assert.equal(T.clock(HOUR - 1), '59:59');
    assert.equal(T.clock(HOUR), '1:00:00');
    assert.equal(T.clock(10 * HOUR + 5 * MIN + 9_000), '10:05:09');
  });

  test('clock never goes negative and copes with very long times', () => {
    assert.equal(T.clock(-1), '0:00');
    assert.equal(T.clock(-5 * HOUR), '0:00');
    assert.equal(T.clock(100 * HOUR), '100:00:00');
    assert.equal(T.clock(1000 * DAY + 59 * MIN + 59_000), '24000:59:59');
  });

  test('words shows the documented examples', () => {
    assert.equal(T.words(45_000), '45 s');
    assert.equal(T.words(18 * MIN), '18 min');
    assert.equal(T.words(65 * MIN), '1 h 5 min');
  });

  test('words at its edges', () => {
    assert.equal(T.words(0), '0 s');
    assert.equal(T.words(-30_000), '0 s');
    assert.equal(T.words(499), '0 s');
    assert.equal(T.words(500), '1 s');
    assert.equal(T.words(59_499), '59 s');
    assert.equal(T.words(59_500), '1 min');
    assert.equal(T.words(60_000), '1 min');
    assert.equal(T.words(59 * MIN), '59 min');
    assert.equal(T.words(59 * MIN + 30_000), '1 h');
    assert.equal(T.words(HOUR), '1 h');
    assert.equal(T.words(2 * HOUR), '2 h');
    assert.equal(T.words(89 * MIN + 30_000), '1 h 30 min');
    assert.equal(T.words(24 * HOUR), '24 h');
    assert.equal(T.words(100 * HOUR + MIN), '100 h 1 min');
  });

  test('words never says "60 s", "60 min" or "0 min"', () => {
    for (let ms = 0; ms < 3 * HOUR; ms += 487) {
      const w = T.words(ms);
      assert.doesNotMatch(w, /\b60 (s|min)\b/, `${ms} -> ${w}`);
      assert.doesNotMatch(w, /\b0 min\b/, `${ms} -> ${w}`);
      assert.match(w, /^(\d+ s|\d+ min|\d+ h( \d+ min)?)$/, `${ms} -> ${w}`);
    }
  });

  test('words rounds to the nearest minute', () => {
    assert.equal(T.words(89_500), '1 min'); // 1 min 29.5 s
    assert.equal(T.words(89_999), '1 min');
    assert.equal(T.words(90_000), '2 min');
    assert.equal(T.words(59 * MIN + 29_500), '59 min'); // 59 min 29.5 s is not an hour
    assert.equal(T.words(59 * MIN + 29_999), '59 min');
    assert.equal(T.words(HOUR + 29_999), '1 h');
    assert.equal(T.words(HOUR + 30_000), '1 h 1 min');
    assert.equal(T.words(2 * HOUR - 30_001), '1 h 59 min');
    assert.equal(T.words(2 * HOUR - 30_000), '2 h');
  });

  test('from a minute up, words is never more than half a minute from the true time', () => {
    const minutes = (w) => {
      const m = /^(?:(\d+) h)?(?: ?(\d+) min)?$/.exec(w);
      assert.ok(m && (m[1] || m[2]), w);
      return Number(m[1] || 0) * 60 + Number(m[2] || 0);
    };
    let last = 0;
    for (let ms = 60_000; ms < 4 * HOUR; ms += 211) {
      const shown = minutes(T.words(ms));
      assert.ok(Math.abs(shown * MIN - ms) <= 30_000, `${ms} ms reads "${T.words(ms)}"`);
      assert.ok(shown >= last, `${ms} ms reads less than a shorter time did`);
      last = shown;
    }
  });

  test('signedClock shows the documented examples with a true minus sign', () => {
    assert.equal(T.signedClock(130_000), '+2:10');
    assert.equal(T.signedClock(-45_000), '−0:45');
    assert.equal(T.signedClock(0), '+0:00');
    assert.equal(T.signedClock(-HOUR - 1_000), '−1:00:01');
  });

  test('a difference that displays as zero carries no minus sign', () => {
    // clock() drops the part of a second, so these all display 0:00.
    for (const ms of [-1, -500, -999]) {
      assert.match(T.signedClock(ms), /0:00$/);
      assert.doesNotMatch(T.signedClock(ms), /^−/, `signedClock(${ms}) = ${T.signedClock(ms)}`);
    }
  });

  test('anything under one second either way reads +0:00, and the sign starts at a full second', () => {
    for (const ms of [-999, -500, -1, -0, 0, 1, 500, 999]) assert.equal(T.signedClock(ms), '+0:00', `signedClock(${ms})`);
    assert.equal(T.signedClock(-1_000), '−0:01');
    assert.equal(T.signedClock(1_000), '+0:01');
    assert.equal(T.signedClock(-1_999), '−0:01');
    assert.equal(T.signedClock(-59_999), '−0:59');
    assert.equal(T.signedClock(-60_000), '−1:00');
    // Whatever is shown after the sign is what clock() shows for the size of the difference.
    for (let ms = -5 * MIN; ms <= 5 * MIN; ms += 137) {
      assert.equal(T.signedClock(ms).slice(1), T.clock(Math.abs(ms)), `signedClock(${ms})`);
    }
  });
});

describe('time: names and relative days', () => {
  test('weekday names start on Sunday', () => {
    assert.equal(T.weekdayName(0), 'Sunday');
    assert.equal(T.weekdayName(6), 'Saturday');
    assert.equal(T.weekdayShort(1), 'Mon');
    assert.equal(T.weekdayName(T.weekdayOf(TODAY)), 'Wednesday');
  });

  test('relDay reads today, yesterday, a weekday, last weekday, then a date', () => {
    const rel = (back) => T.relDay(T.addDays(TODAY, -back), TODAY);
    assert.equal(rel(0), 'today');
    assert.equal(rel(1), 'yesterday');
    assert.equal(rel(2), 'Monday');
    assert.equal(rel(3), 'Sunday');
    assert.equal(rel(6), 'Thursday');
    assert.equal(rel(7), 'last Wednesday');
    assert.equal(rel(13), 'last Thursday');
    assert.equal(rel(14), '4 Nov');
    assert.equal(rel(40), '9 Oct');
  });

  test('relDay adds the year only when it differs', () => {
    assert.equal(T.relDay('2025-12-15', '2026-01-02'), '15 Dec 2025');
    assert.equal(T.relDay('2026-01-02', '2026-11-18'), '2 Jan');
    assert.equal(T.relDay('2025-11-18', '2026-11-18'), '18 Nov 2025');
    // Inside two weeks the weekday wording is used even across New Year.
    assert.equal(T.relDay('2025-12-30', '2026-01-02'), 'Tuesday');
    assert.equal(T.relDay('2026-01-01', '2026-01-02'), 'yesterday');
  });

  test('relDay of a day after today is a plain date, never "today" or "yesterday"', () => {
    assert.equal(T.relDay('2026-11-19', TODAY), '19 Nov');
    assert.equal(T.relDay('2027-01-01', TODAY), '1 Jan 2027');
  });

  test('shortDate and timeOfDay', () => {
    assert.equal(T.shortDate('2026-11-12'), 'Thu 12 Nov');
    assert.equal(T.shortDate('2027-01-01'), 'Fri 1 Jan');
    assert.equal(T.shortDate('2028-02-29'), 'Tue 29 Feb');
    assert.equal(T.timeOfDay(local(2026, 11, 18, 14, 5)), '14:05');
    assert.equal(T.timeOfDay(local(2026, 11, 18, 4, 5)), '04:05');
    assert.equal(T.timeOfDay(local(2026, 11, 18, 0, 0)), '00:00');
    assert.equal(T.timeOfDay(local(2026, 11, 18, 23, 59, 59)), '23:59');
  });
});

// ======================================================================
// model.js
// ======================================================================

describe('model: emptyState and newId', () => {
  test('an empty state has nothing in it and default settings', () => {
    const s = M.emptyState();
    assert.equal(s.log.size, 0);
    assert.equal(s.habits.size, 0);
    assert.equal(s.checks.size, 0);
    assert.deepEqual(s.settings, { sound: true, haptics: true, motion: true });
    assert.deepEqual(s.flags, {});
    assert.equal(s.plan, null);
    assert.deepEqual(s.active, { task: null, taskU: 0, focus: null, focusU: 0 });
    assert.deepEqual(M.tasks(s), []);
    assert.deepEqual(M.focusRuns(s), []);
    assert.deepEqual(M.habits(s), []);
    assert.deepEqual(M.activeHabits(s), []);
    assert.deepEqual(M.checks(s), []);
    assert.equal(M.checkValue(s, 'h_x', TODAY), 0);
    assert.equal(M.hasFlag(s, 'anything'), false);
  });

  test('two empty states share nothing, and the defaults cannot be edited', () => {
    const a = M.emptyState();
    const b = M.emptyState();
    M.setSettings(a, { sound: false }, NOW);
    M.putRec(a, task('t_1', NOW), NOW);
    M.setFlag(a, 'x', NOW);
    M.setActive(a, 'task', { id: 't', start: NOW }, NOW);
    assert.equal(b.settings.sound, true);
    assert.equal(b.log.size, 0);
    assert.deepEqual(b.flags, {});
    assert.equal(b.active.task, null);
    assert.equal(M.DEFAULT_SETTINGS.sound, true);
    assert.ok(Object.isFrozen(M.DEFAULT_SETTINGS));
    assert.equal(M.emptyState().settings.sound, true);
  });

  test('newId carries the prefix and is unique within one millisecond', () => {
    const ids = new Set();
    for (let i = 0; i < 1296; i++) ids.add(M.newId('t', NOW));
    assert.equal(ids.size, 1296);
    for (const id of ids) assert.match(id, /^t_[0-9a-z]+$/);
    assert.match(M.newId('h', NOW), /^h_/);
  });

  test('ids made later sort later', () => {
    const times = [NOW - 400 * DAY, NOW - DAY, NOW - 1, NOW, NOW + 1, NOW + 1000, NOW + 400 * DAY];
    const ids = times.map((t) => M.newId('t', t));
    assert.deepEqual([...ids].sort(), ids);
  });
});

describe('model: record buckets', () => {
  const MONDAY = Date.UTC(2026, 10, 16); // Monday 16 November 2026, 00:00 UTC
  const weekNo = (id) => Number(/^log-w(-?\d+)$/.exec(id)[1]);

  test('a log bucket is one week, Monday 00:00 UTC to the next', () => {
    const b = M.logBucket({ start: MONDAY });
    assert.match(b, /^log-w\d+$/);
    for (let d = 0; d < 7; d++) {
      assert.equal(M.logBucket({ start: MONDAY + d * DAY }), b, `day ${d}`);
      assert.equal(M.logBucket({ start: MONDAY + d * DAY + DAY - 1 }), b, `end of day ${d}`);
    }
    assert.equal(weekNo(M.logBucket({ start: MONDAY - 1 })), weekNo(b) - 1);
    assert.equal(weekNo(M.logBucket({ start: MONDAY + 7 * DAY })), weekNo(b) + 1);
    assert.equal(weekNo(M.logBucket({ start: MONDAY + 52 * 7 * DAY })), weekNo(b) + 52);
  });

  test('a week that spans New Year is one bucket', () => {
    // Monday 28 December 2026 to Sunday 3 January 2027.
    const a = M.logBucket({ start: Date.UTC(2026, 11, 28, 0, 0) });
    assert.equal(M.logBucket({ start: Date.UTC(2026, 11, 31, 23, 59) }), a);
    assert.equal(M.logBucket({ start: Date.UTC(2027, 0, 1, 0, 1) }), a);
    assert.equal(M.logBucket({ start: Date.UTC(2027, 0, 3, 23, 59) }), a);
    assert.notEqual(M.logBucket({ start: Date.UTC(2027, 0, 4, 0, 0) }), a);
  });

  test('every device files a record in the same bucket whatever its time zone', (t) => {
    const stamps = [MONDAY - 1, MONDAY, MONDAY + 3 * DAY + 5 * HOUR, Date.UTC(2027, 0, 1), Date.UTC(2028, 1, 29, 23, 59)];
    const expected = stamps.map((start) => M.logBucket({ start }));
    for (const zone of Object.keys(ZONES)) {
      if (!zoneWorks(zone)) {
        t.diagnostic(`skipped ${zone}`);
        continue;
      }
      withTZ(zone, () => assert.deepEqual(stamps.map((start) => M.logBucket({ start })), expected, zone));
    }
  });

  test('a bucket depends only on the start, so a tombstone stays in its record\'s bucket', () => {
    const s = M.emptyState();
    const rec = task('t_1', NOW);
    const [bucket] = M.putRec(s, rec, NOW);
    assert.equal(M.logBucket(rec), bucket);
    assert.equal(M.logBucket({ ...rec, end: NOW + 30 * DAY, u: NOW + 30 * DAY }), bucket);
    M.removeRec(s, 't_1', NOW + 40 * DAY);
    assert.equal(M.logBucket(s.log.get('t_1')), bucket);
  });

  test('checks are bucketed by the month of the day they are for', () => {
    assert.equal(M.checkBucket({ day: '2026-11-01' }), 'checks-2026-11');
    assert.equal(M.checkBucket({ day: '2026-11-18' }), 'checks-2026-11');
    assert.equal(M.checkBucket({ day: '2026-11-30' }), 'checks-2026-11');
    assert.equal(M.checkBucket({ day: '2026-12-01' }), 'checks-2026-12');
    assert.equal(M.checkBucket({ day: '2026-12-31' }), 'checks-2026-12');
    assert.equal(M.checkBucket({ day: '2027-01-01' }), 'checks-2027-01');
    assert.equal(M.checkBucket({ day: '2028-02-29' }), 'checks-2028-02');
    assert.equal(M.checkId('h_gym', '2026-11-18'), 'h_gym@2026-11-18');
    // On every day of two years it is the month of the day key, and a name mergeDoc takes for a checks document.
    let k = '2026-01-01';
    for (let i = 0; i < 731; i++) {
      assert.equal(M.checkBucket({ day: k }), 'checks-' + T.monthOf(k));
      assert.match(M.checkBucket({ day: k }), /^checks-\d{4}-(0[1-9]|1[0-2])$/);
      k = T.addDays(k, 1);
    }
  });

  test('a week with forty timers a day stays under the 256 KiB document limit', () => {
    const s = M.emptyState();
    const desc = 'Statistics problem set 7, questions 1 to 12';
    for (let d = 0; d < 7; d++) {
      for (let i = 0; i < 40; i++) {
        const start = MONDAY + d * DAY + i * 30 * MIN;
        const id = M.newId('t', start);
        M.putRec(s, task(id, start, {
          desc,
          target: { ms: 31 * MIN, basis: 'ghost', ghostId: id, ghostDay: '2026-11-11', ghostDesc: desc, eased: false },
          find: { type: 'since', tier: 2, text: 'Fastest of your last 6 similar tasks.' },
        }), start + 30 * MIN);
      }
    }
    const ids = M.docIds(s).filter((id) => id.startsWith('log-'));
    assert.equal(ids.length, 1);
    const bytes = Buffer.byteLength(JSON.stringify(M.docBody(s, ids[0])));
    assert.ok(bytes < 256 * 1024, `${bytes} bytes`);
  });

  test('a year of daily use makes one document a week and one a month: under 70 in all', () => {
    // model.js still says "about 55 a year", which was the count with one
    // checks document a year. With one a month it is 53 + 12 + 2.
    const s = M.emptyState();
    for (let d = 0; d < 365; d++) {
      const day = T.addDays('2026-01-01', d);
      const start = T.dayStartTs(day) + 10 * HOUR;
      M.putRec(s, task(`t_${d}`, start), start + 30 * MIN);
      M.setCheck(s, 'h_gym', day, 1, start);
    }
    const ids = M.docIds(s);
    const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
    assert.deepEqual(ids.filter((id) => id.startsWith('checks-')), months.map((m) => `checks-2026-${m}`));
    // 1 January and 31 December 2026 are both Thursdays: 53 weeks are touched.
    assert.equal(ids.filter((id) => id.startsWith('log-')).length, 53);
    assert.equal(ids.length, 53 + 12 + 2);
  });

  test('a year of checks for seven daily habits: every monthly document stays under the 256 KiB limit', () => {
    const s = M.emptyState();
    const habitIds = [];
    for (let i = 0; i < 7; i++) habitIds.push(M.newId('h', NOW + i));
    for (let d = 0; d < 365; d++) {
      const day = T.addDays('2026-01-01', d);
      for (const h of habitIds) M.setCheck(s, h, day, 1, NOW + d);
    }
    const docs = M.docIds(s).filter((id) => id.startsWith('checks-'));
    assert.equal(docs.length, 12);
    let stored = 0;
    for (const id of docs) {
      const body = M.docBody(s, id);
      stored += body.items.length;
      const bytes = Buffer.byteLength(JSON.stringify(body));
      assert.ok(bytes < 256 * 1024, `${id}: ${bytes} bytes for ${body.items.length} checks`);
    }
    assert.equal(stored, 7 * 365, 'every check is in one of the twelve');
    // The old yearly document, which went over the limit, is no longer written to.
    assert.deepEqual(M.docBody(s, 'checks-2026').items, []);
  });

  test('a 31-day month of checks for thirty daily habits still fits in one document', () => {
    const s = M.emptyState();
    for (let i = 0; i < 30; i++) {
      const h = M.newId('h', NOW + i);
      for (let d = 1; d <= 31; d++) M.setCheck(s, h, `2026-12-${String(d).padStart(2, '0')}`, 1 + (d % 2), NOW + d);
    }
    assert.deepEqual(M.docIds(s).filter((id) => id.startsWith('checks-')), ['checks-2026-12']);
    const bytes = Buffer.byteLength(JSON.stringify(M.docBody(s, 'checks-2026-12')));
    assert.ok(bytes < 256 * 1024, `${bytes} bytes for ${s.checks.size} checks`);
  });
});

describe('model: reads', () => {
  test('tasks and focusRuns are split by kind, oldest finish first, without deleted ones', () => {
    const s = M.emptyState();
    M.putRec(s, task('t_late', NOW - HOUR), NOW);
    M.putRec(s, focus('f_mid', NOW - 5 * HOUR), NOW);
    M.putRec(s, task('t_early', NOW - 3 * DAY), NOW);
    M.putRec(s, focus('f_early', NOW - 4 * DAY), NOW);
    M.putRec(s, task('t_deleted', NOW - 2 * DAY), NOW);
    M.removeRec(s, 't_deleted', NOW + 1);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_early', 't_late']);
    assert.deepEqual(M.focusRuns(s).map((r) => r.id), ['f_early', 'f_mid']);
  });

  test('order is by end time, not by start or insertion', () => {
    const s = M.emptyState();
    // Started first but finished last.
    M.putRec(s, task('t_long', NOW - 5 * HOUR, { end: NOW, ms: 5 * HOUR }), NOW);
    M.putRec(s, task('t_short', NOW - 2 * HOUR, { end: NOW - HOUR, ms: HOUR }), NOW);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_short', 't_long']);
  });

  test('habits come in display order; archived ones are kept, deleted ones are not', () => {
    const s = M.emptyState();
    M.putHabit(s, habit('h_c', { order: 2 }), NOW);
    M.putHabit(s, habit('h_a', { order: 0 }), NOW);
    M.putHabit(s, habit('h_b', { order: 1, archived: true }), NOW);
    M.putHabit(s, habit('h_gone', { order: 0 }), NOW);
    M.removeHabit(s, 'h_gone', NOW + 1);
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_a', 'h_b', 'h_c']);
    assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_a', 'h_c']);
  });

  test('habits with the same order fall back to creation time', () => {
    const s = M.emptyState();
    M.putHabit(s, habit('h_new', { order: 1, created: NOW }), NOW);
    M.putHabit(s, habit('h_old', { order: 1, created: NOW - DAY }), NOW);
    M.putHabit(s, habit('h_noorder', { order: undefined, created: NOW - 2 * DAY }), NOW);
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_noorder', 'h_old', 'h_new']);
  });

  test('checkValue is 0, 1 or 2, and checks() leaves out cleared boxes', () => {
    const s = M.emptyState();
    M.setCheck(s, 'h_gym', '2026-11-16', 1, NOW);
    M.setCheck(s, 'h_gym', '2026-11-17', 2, NOW);
    M.setCheck(s, 'h_gym', '2026-11-18', 1, NOW);
    M.setCheck(s, 'h_gym', '2026-11-18', 0, NOW + 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 2);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-18'), 0);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-19'), 0);
    assert.equal(M.checkValue(s, 'h_other', '2026-11-16'), 0);
    assert.deepEqual(M.checks(s).map((c) => c.id).sort(), ['h_gym@2026-11-16', 'h_gym@2026-11-17']);
  });

  test('the read lists follow every change (the per-revision cache is dropped)', () => {
    const s = M.emptyState();
    assert.equal(M.tasks(s).length, 0);
    M.putRec(s, task('t_1', NOW), NOW);
    assert.equal(M.tasks(s).length, 1);
    M.putRec(s, focus('f_1', NOW), NOW);
    assert.equal(M.focusRuns(s).length, 1);
    M.removeRec(s, 't_1', NOW + 1);
    assert.equal(M.tasks(s).length, 0);
    M.putHabit(s, habit('h_1'), NOW);
    assert.equal(M.habits(s).length, 1);
    M.putHabit(s, habit('h_1', { archived: true }), NOW + 1);
    assert.equal(M.activeHabits(s).length, 0);
    M.removeHabit(s, 'h_1', NOW + 2);
    assert.equal(M.habits(s).length, 0);
    M.setCheck(s, 'h_1', TODAY, 1, NOW);
    assert.equal(M.checks(s).length, 1);
    M.setCheck(s, 'h_1', TODAY, 0, NOW + 1);
    assert.equal(M.checks(s).length, 0);
    // A merge that brings something in is also seen.
    const other = M.emptyState();
    M.putRec(other, task('t_2', NOW), NOW + 5);
    const bucket = M.logBucket({ start: NOW });
    M.mergeDoc(s, bucket, json(M.docBody(other, bucket)));
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_2']);
    M.wipeAll(s, NOW + 10);
    assert.deepEqual(M.tasks(s), []);
    assert.deepEqual(M.focusRuns(s), []);
  });
});

describe('model: mutators', () => {
  test('putRec stores a stamped copy and names the document to save', () => {
    const s = M.emptyState();
    const rec = task('t_1', NOW - HOUR);
    const before = json(rec);
    const rev = s.rev;
    const ids = M.putRec(s, rec, NOW);
    assert.deepEqual(ids, [M.logBucket(rec)]);
    assert.deepEqual(rec, before, 'the caller\'s object is not changed');
    assert.deepEqual(s.log.get('t_1'), { ...rec, u: NOW });
    assert.ok(s.rev > rev);
  });

  test('putRec over an existing record replaces it and refreshes u', () => {
    const s = M.emptyState();
    M.putRec(s, task('t_1', NOW - HOUR), NOW);
    const ids = M.putRec(s, task('t_1', NOW - HOUR, { desc: 'Renamed', why: 'bigger' }), NOW + 5);
    assert.deepEqual(ids, [M.logBucket({ start: NOW - HOUR })]);
    assert.equal(s.log.size, 1);
    assert.equal(s.log.get('t_1').desc, 'Renamed');
    assert.equal(s.log.get('t_1').u, NOW + 5);
  });

  test('putRec that moves the start to another week names both documents', () => {
    const monday = Date.UTC(2026, 10, 16);
    const s = M.emptyState();
    const [oldBucket] = M.putRec(s, task('t_1', monday - HOUR), NOW);
    const ids = M.putRec(s, task('t_1', monday + HOUR), NOW + 1);
    const newBucket = M.logBucket({ start: monday + HOUR });
    assert.notEqual(oldBucket, newBucket);
    assert.deepEqual([...ids].sort(), [oldBucket, newBucket].sort());
    assert.deepEqual(M.docBody(s, oldBucket).items, []);
    assert.deepEqual(M.docBody(s, newBucket).items.map((r) => r.id), ['t_1']);
  });

  test('removeRec leaves a tombstone of exactly the documented shape', () => {
    const s = M.emptyState();
    const rec = task('t_1', NOW - HOUR, { desc: 'Private words that must not be kept' });
    M.putRec(s, rec, NOW);
    const ids = M.removeRec(s, 't_1', NOW + 9);
    assert.deepEqual(ids, [M.logBucket(rec)]);
    assert.deepEqual(s.log.get('t_1'), { id: 't_1', kind: 'task', start: rec.start, u: NOW + 9, del: 1 });
    assert.deepEqual(M.tasks(s), []);
    assert.deepEqual(M.docBody(s, ids[0]).items, [{ id: 't_1', kind: 'task', start: rec.start, u: NOW + 9, del: 1 }]);
  });

  test('removeRec of an unknown id does nothing', () => {
    const s = M.emptyState();
    const rev = s.rev;
    assert.deepEqual(M.removeRec(s, 'nope', NOW), []);
    assert.equal(s.rev, rev);
    assert.equal(s.log.size, 0);
  });

  test('putRec over a tombstone brings the record back (undo of a delete)', () => {
    const s = M.emptyState();
    const rec = task('t_1', NOW - HOUR);
    M.putRec(s, rec, NOW);
    M.removeRec(s, 't_1', NOW + 1);
    M.putRec(s, rec, NOW + 2);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1']);
    assert.equal(s.log.get('t_1').del, undefined);
    assert.equal(s.log.get('t_1').u, NOW + 2);
  });

  test('putHabit and removeHabit save to meta', () => {
    const s = M.emptyState();
    const h = habit('h_gym');
    assert.deepEqual(M.putHabit(s, h, NOW), ['meta']);
    assert.deepEqual(s.habits.get('h_gym'), { ...h, u: NOW });
    assert.equal(h.u, undefined, 'the caller\'s object is not changed');
    assert.deepEqual(M.removeHabit(s, 'h_gym', NOW + 3), ['meta']);
    assert.deepEqual(s.habits.get('h_gym'), { id: 'h_gym', u: NOW + 3, del: 1 });
    assert.deepEqual(M.habits(s), []);
    assert.deepEqual(M.removeHabit(s, 'h_never', NOW), []);
    // Undo of the delete.
    M.putHabit(s, h, NOW + 4);
    assert.deepEqual(M.habits(s).map((x) => x.id), ['h_gym']);
  });

  test('setCheck writes one record per habit and day, in the month of the day', () => {
    const s = M.emptyState();
    assert.deepEqual(M.setCheck(s, 'h_gym', '2026-11-18', 1, NOW), ['checks-2026-11']);
    assert.deepEqual(s.checks.get('h_gym@2026-11-18'), { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 1, at: NOW, on: TODAY, u: NOW });
    // Ticking 31 December after midnight on 1 January still saves to December.
    const jan1 = local(2027, 1, 1, 1, 0);
    assert.deepEqual(M.setCheck(s, 'h_gym', T.dayKey(jan1), 1, jan1), ['checks-2026-12']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-12-31'), 1);
    assert.deepEqual(M.setCheck(s, 'h_gym', '2027-01-01', 2, jan1 + DAY), ['checks-2027-01']);
    assert.equal(s.checks.size, 3);
    // Setting the same box again rewrites its one record.
    assert.deepEqual(M.setCheck(s, 'h_gym', '2026-11-18', 2, NOW + 1), ['checks-2026-11']);
    assert.equal(s.checks.size, 3);
  });

  test('a check records when its box was ticked, apart from the day it is for and its change time', () => {
    const s = M.emptyState();
    // Ticked now, for a day last week: `at` is now.
    M.setCheck(s, 'h_gym', '2026-11-11', 1, NOW);
    assert.equal(s.checks.get('h_gym@2026-11-11').at, NOW);
    // `at` is kept as given (a restored backup passes the original time).
    M.setCheck(s, 'h_gym', '2026-11-12', 1, NOW, NOW - 6 * DAY);
    assert.deepEqual(s.checks.get('h_gym@2026-11-12'), { id: 'h_gym@2026-11-12', habit: 'h_gym', day: '2026-11-12', v: 1, at: NOW - 6 * DAY, on: '2026-11-12', u: NOW });
    // Changing the value later moves `at` to that moment.
    M.setCheck(s, 'h_gym', '2026-11-11', 2, NOW + HOUR);
    assert.deepEqual(s.checks.get('h_gym@2026-11-11'), { id: 'h_gym@2026-11-11', habit: 'h_gym', day: '2026-11-11', v: 2, at: NOW + HOUR, on: TODAY, u: NOW + HOUR });
    // It is stored, so it travels with the document.
    assert.deepEqual(json(M.docBody(s, 'checks-2026-11')).items.map((c) => c.at).sort(), [NOW - 6 * DAY, NOW + HOUR].sort());
  });

  test('a tick records the day it was made on, where it was made; the day travels with it and is not worked out again elsewhere', () => {
    assert.equal(ZONES['America/New_York'], 300);
    let doc;
    let file;
    let at;
    withTZ('America/New_York', () => {
      // 23:30 on Tuesday 17 November in New York, for Tuesday's box.
      at = local(2026, 11, 17, 23, 30);
      if (new Date(at).getTimezoneOffset() !== 300) return; // the runtime does not know the zone
      const s = M.emptyState();
      M.setCheck(s, 'h_gym', '2026-11-17', 1, at);
      assert.deepEqual(s.checks.get('h_gym@2026-11-17'), { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, at, on: '2026-11-17', u: at });
      // A box for an earlier day, ticked now: `on` is the day of the tick, not of the box.
      M.setCheck(s, 'h_gym', '2026-11-10', 1, at);
      assert.equal(s.checks.get('h_gym@2026-11-10').on, '2026-11-17');
      // Before 04:00 the day has not rolled over yet.
      M.setCheck(s, 'h_gym', '2026-11-16', 1, at + 3 * HOUR);
      assert.equal(s.checks.get('h_gym@2026-11-16').on, '2026-11-17');
      M.setCheck(s, 'h_gym', '2026-11-15', 1, at + 5 * HOUR);
      assert.equal(s.checks.get('h_gym@2026-11-15').on, '2026-11-18');
      // The moment of the tick given apart from the change time: `on` follows the tick.
      M.setCheck(s, 'h_gym', '2026-11-14', 1, at, at - 3 * DAY);
      assert.equal(s.checks.get('h_gym@2026-11-14').on, '2026-11-14');
      // Cleared or changed later, it is that later moment's day.
      M.setCheck(s, 'h_gym', '2026-11-14', 0, at + 5 * HOUR);
      assert.equal(s.checks.get('h_gym@2026-11-14').on, '2026-11-18');
      doc = json(M.docBody(s, 'checks-2026-11'));
      file = json(M.exportAll(s, at));
    });
    if (!doc) return;
    // Read in Berlin, where that moment is 05:30 on Wednesday.
    withTZ('Europe/Berlin', () => {
      assert.equal(T.dayKey(at), '2026-11-18', 'the same moment read on this device');
      const tick = { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, at, on: '2026-11-17', u: at };
      // Merged from the account's document.
      const b = M.emptyState();
      assert.deepEqual(M.mergeDoc(b, 'checks-2026-11', doc), { changed: true, ahead: false });
      assert.deepEqual(b.checks.get(tick.id), tick);
      assert.deepEqual(M.mergeDoc(b, 'checks-2026-11', doc), { changed: false, ahead: false }, 'and nothing to send back');
      assert.deepEqual(json(M.docBody(b, 'checks-2026-11')).items.find((c) => c.id === tick.id), tick, 'saved again as it came');
      // Loaded from a saved copy.
      const c = M.emptyState();
      M.loadAll(c, json(file));
      assert.deepEqual(c.checks.get(tick.id), tick);
      // Restored from a backup file: a new change time, the same tick.
      const d = M.emptyState();
      M.importAll(d, json(file), at + DAY);
      assert.deepEqual(d.checks.get(tick.id), { ...tick, u: at + DAY });
      assert.deepEqual(M.importAll(d, json(file), at + 2 * DAY), [], 'the second import');
      // Restored over a box that was cleared here: the file's tick comes back with its own day.
      const e = M.emptyState();
      M.setCheck(e, 'h_gym', '2026-11-17', 0, at + HOUR);
      M.importAll(e, json(file), at + DAY);
      assert.deepEqual(e.checks.get(tick.id), { ...tick, u: at + DAY });
      // Ticked on this device, it is this device's day.
      M.setCheck(b, 'h_gym', '2026-11-17', 2, at + MIN);
      assert.equal(b.checks.get(tick.id).on, '2026-11-18');
    });
    // A tick from before this was stored has no `on`; none is made up for it on the way in.
    const old = { id: 'h_gym@2026-11-16', habit: 'h_gym', day: '2026-11-16', v: 1, at: NOW - 2 * DAY, u: NOW - 2 * DAY };
    const s = M.emptyState();
    M.mergeDoc(s, 'checks-2026-11', { v: 1, items: [json(old)] });
    assert.deepEqual(s.checks.get(old.id), old);
    const t = M.emptyState();
    M.importAll(t, { app: 'ghost-lap', v: 1, docs: { 'checks-2026-11': { v: 1, items: [json(old)] } } }, NOW);
    assert.equal('on' in t.checks.get(old.id), false);
    // A moment that is no time gives no day.
    for (const at of [NaN, Infinity, 1e300, 'noon', null]) {
      const u = M.emptyState();
      M.setCheck(u, 'h_gym', TODAY, 1, NOW, at);
      assert.equal('on' in u.checks.get('h_gym@' + TODAY), false, String(at));
    }
  });

  test('clearing a check keeps a record so the clear can reach other devices', () => {
    const s = M.emptyState();
    M.setCheck(s, 'h_gym', TODAY, 1, NOW);
    M.setCheck(s, 'h_gym', TODAY, 0, NOW + 1);
    assert.equal(M.checkValue(s, 'h_gym', TODAY), 0);
    assert.deepEqual(s.checks.get('h_gym@' + TODAY), { id: 'h_gym@' + TODAY, habit: 'h_gym', day: TODAY, v: 0, at: NOW + 1, on: TODAY, u: NOW + 1 });
    assert.equal(s.checks.size, 1);
  });

  test('setSettings patches, stamps, and leaves the other settings alone', () => {
    const s = M.emptyState();
    assert.deepEqual(M.setSettings(s, { sound: false }, NOW), ['meta']);
    assert.deepEqual(s.settings, { sound: false, haptics: true, motion: true });
    assert.equal(s.settingsU, NOW);
    M.setSettings(s, { motion: false }, NOW + 1);
    assert.deepEqual(s.settings, { sound: false, haptics: true, motion: false });
    assert.equal(s.settingsU, NOW + 1);
  });

  test('setPlan keeps a copy, and null clears it', () => {
    const s = M.emptyState();
    const plan = { desc: 'History essay draft' };
    assert.deepEqual(M.setPlan(s, plan, NOW), ['meta']);
    assert.deepEqual(s.plan, plan);
    assert.notEqual(s.plan, plan);
    assert.equal(s.planU, NOW);
    assert.deepEqual(M.setPlan(s, null, NOW + 1), ['meta']);
    assert.equal(s.plan, null);
    assert.equal(s.planU, NOW + 1);
  });

  test('setActive changes one slot and its stamp only', () => {
    const s = M.emptyState();
    const timer = { id: 't_run', desc: 'Essay', start: NOW, pausedAt: null, pausedMs: 0, target: null };
    assert.deepEqual(M.setActive(s, 'task', timer, NOW), ['active']);
    assert.deepEqual(s.active, { task: timer, taskU: NOW, focus: null, focusU: 0 });
    M.setActive(s, 'focus', { id: 'f_run', start: NOW + 1, target: null }, NOW + 1);
    assert.equal(s.active.task, timer);
    assert.equal(s.active.focusU, NOW + 1);
    M.setActive(s, 'task', null, NOW + 2);
    assert.equal(s.active.task, null);
    assert.equal(s.active.taskU, NOW + 2);
    assert.equal(s.active.focus.id, 'f_run');
  });

  test('every mutator bumps the revision exactly when it changes something', () => {
    const s = M.emptyState();
    const steps = [
      () => M.putRec(s, task('t_1', NOW), NOW),
      () => M.removeRec(s, 't_1', NOW + 1),
      () => M.putHabit(s, habit('h_1'), NOW),
      () => M.removeHabit(s, 'h_1', NOW + 1),
      () => M.setCheck(s, 'h_1', TODAY, 1, NOW),
      () => M.setSettings(s, { sound: false }, NOW),
      () => M.setFlag(s, 'f', NOW),
      () => M.stampFlag(s, 'f', NOW + 1),
      () => M.setPlan(s, { desc: 'x' }, NOW),
      () => M.setActive(s, 'focus', { id: 'f', start: NOW }, NOW),
      () => M.wipeAll(s, NOW + 5),
    ];
    for (const [i, step] of steps.entries()) {
      const rev = s.rev;
      const ids = step();
      assert.ok(Array.isArray(ids) && ids.length > 0, `step ${i} names documents`);
      assert.ok(s.rev > rev, `step ${i} bumps rev`);
    }
    const rev = s.rev;
    assert.deepEqual(M.removeRec(s, 'unknown', NOW), []);
    assert.deepEqual(M.removeHabit(s, 'unknown', NOW), []);
    assert.equal(s.rev, rev);
  });

  test('taskElapsed counts active time only', () => {
    assert.equal(M.taskElapsed(null, NOW), 0);
    assert.equal(M.taskElapsed(undefined, NOW), 0);
    const a = { id: 't', start: NOW - 30 * MIN, pausedAt: null, pausedMs: 0 };
    assert.equal(M.taskElapsed(a, NOW), 30 * MIN);
    assert.equal(M.taskElapsed({ ...a, pausedMs: 10 * MIN }, NOW), 20 * MIN);
    // While paused the clock stands still.
    const paused = { ...a, pausedAt: NOW - 5 * MIN, pausedMs: 10 * MIN };
    assert.equal(M.taskElapsed(paused, NOW), 15 * MIN);
    assert.equal(M.taskElapsed(paused, NOW + 3 * HOUR), 15 * MIN);
    // A start in the future (clock set back) is never negative.
    assert.equal(M.taskElapsed({ id: 't', start: NOW + MIN }, NOW), 0);
    assert.equal(M.taskElapsed({ id: 't', start: NOW }, NOW), 0);
  });

  test('focusElapsed is the time since the start, never negative', () => {
    assert.equal(M.focusElapsed(null, NOW), 0);
    assert.equal(M.focusElapsed({ id: 'f', start: NOW - 42 * MIN }, NOW), 42 * MIN);
    assert.equal(M.focusElapsed({ id: 'f', start: NOW + MIN }, NOW), 0);
  });

  test('taskElapsed and focusElapsed give 0, never NaN, for a timer they cannot read', () => {
    const unreadable = [
      'garbage', 7, true, [], {}, { id: 't' }, { id: 't', start: 'now' }, { id: 't', start: NaN }, { id: 't', start: {} },
      { id: 't', start: NOW, pausedMs: 'long' }, { id: 't', start: NOW, pausedAt: 'then' },
    ];
    for (const timer of unreadable) {
      assert.equal(M.taskElapsed(timer, NOW + MIN), 0, `taskElapsed(${JSON.stringify(timer)})`);
    }
    for (const timer of unreadable.slice(0, 9)) {
      assert.equal(M.focusElapsed(timer, NOW + MIN), 0, `focusElapsed(${JSON.stringify(timer)})`);
    }
    for (const nothing of [null, undefined, 0, '', false]) {
      assert.equal(M.taskElapsed(nothing, NOW), 0);
      assert.equal(M.focusElapsed(nothing, NOW), 0);
    }
    // A timer that can be read still counts.
    assert.equal(M.taskElapsed({ id: 't', start: NOW }, NOW + MIN), MIN);
    assert.equal(M.focusElapsed({ id: 'f', start: NOW }, NOW + MIN), MIN);
  });
});

// model.js: "A change always gets a `u` later than the copy it replaces,
// even if this device's clock is behind the one that wrote that copy."
describe('model: change times', () => {
  const FAST = 90_000; // how far ahead of the true time the other device's clock is

  /** One of everything, all stamped by a device whose clock is 90 s fast. */
  function fromFastDevice() {
    const s = M.emptyState();
    const t = NOW + FAST;
    M.putRec(s, task('t_1', NOW - HOUR), t);
    M.putRec(s, focus('f_1', NOW - 2 * HOUR), t);
    M.putHabit(s, habit('h_gym'), t);
    M.putHabit(s, habit('h_class', { name: 'Stats lecture', order: 1 }), t);
    M.setCheck(s, 'h_gym', TODAY, 1, t);
    M.setSettings(s, { sound: false }, t);
    M.setPlan(s, { desc: 'History essay draft' }, t);
    M.setActive(s, 'task', { id: 't_run', desc: 'Chem lab report', start: t }, t);
    M.setActive(s, 'focus', { id: 'f_run', start: t }, t);
    M.stampFlag(s, 'dip:on', t);
    return s;
  }

  test('with nothing newer in the way, the change time is the time given', () => {
    const s = fromFastDevice();
    const later = NOW + FAST + HOUR;
    M.putRec(s, task('t_1', NOW - HOUR, { desc: 'Renamed' }), later);
    M.removeRec(s, 'f_1', later);
    M.putHabit(s, habit('h_gym', { name: 'Pool' }), later);
    M.removeHabit(s, 'h_class', later);
    M.setCheck(s, 'h_gym', TODAY, 2, later);
    M.setSettings(s, { motion: false }, later);
    M.setPlan(s, null, later);
    M.setActive(s, 'task', null, later);
    M.stampFlag(s, 'dip:on', later);
    M.putRec(s, task('t_new', NOW), later);
    const stamps = {
      t_1: s.log.get('t_1').u, f_1: s.log.get('f_1').u, t_new: s.log.get('t_new').u, h_gym: s.habits.get('h_gym').u, h_class: s.habits.get('h_class').u,
      check: s.checks.get('h_gym@' + TODAY).u, settings: s.settingsU, plan: s.planU, task: s.active.taskU, flag: s.flags['dip:on'],
    };
    for (const [what, u] of Object.entries(stamps)) assert.equal(u, later, what);
    assert.equal(s.active.focusU, NOW + FAST, 'the slot that was not touched keeps its time');
  });

  test('on a clock that is behind, every mutator stamps just after the copy it replaces', () => {
    const s = fromFastDevice();
    const prev = NOW + FAST;
    // This device's clock says NOW, 90 s before those stamps.
    M.putRec(s, task('t_1', NOW - HOUR, { desc: 'Renamed' }), NOW);
    assert.deepEqual(s.log.get('t_1'), { ...task('t_1', NOW - HOUR, { desc: 'Renamed' }), u: prev + 1 });
    M.removeRec(s, 'f_1', NOW);
    assert.deepEqual(s.log.get('f_1'), { id: 'f_1', kind: 'focus', start: NOW - 2 * HOUR, u: prev + 1, del: 1 });
    M.putHabit(s, habit('h_gym', { name: 'Pool' }), NOW);
    assert.deepEqual(s.habits.get('h_gym'), { ...habit('h_gym', { name: 'Pool' }), u: prev + 1 });
    M.removeHabit(s, 'h_class', NOW);
    assert.deepEqual(s.habits.get('h_class'), { id: 'h_class', u: prev + 1, del: 1 });
    // The box was ticked at NOW by this clock; only the change time is pushed on.
    M.setCheck(s, 'h_gym', TODAY, 2, NOW);
    assert.deepEqual(s.checks.get('h_gym@' + TODAY), { id: 'h_gym@' + TODAY, habit: 'h_gym', day: TODAY, v: 2, at: NOW, on: TODAY, u: prev + 1 });
    M.setSettings(s, { motion: false }, NOW);
    assert.equal(s.settingsU, prev + 1);
    M.setPlan(s, null, NOW);
    assert.equal(s.planU, prev + 1);
    M.setActive(s, 'task', null, NOW);
    assert.deepEqual(s.active, { task: null, taskU: prev + 1, focus: { id: 'f_run', start: prev }, focusU: prev });
    M.stampFlag(s, 'dip:on', NOW);
    assert.equal(s.flags['dip:on'], prev + 1);
    // A second change on the slow clock goes one further again.
    M.putRec(s, task('t_1', NOW - HOUR, { desc: 'Renamed twice' }), NOW + 1000);
    assert.equal(s.log.get('t_1').u, prev + 2);
    // Something with no earlier copy is stamped with this clock.
    M.putRec(s, task('t_new', NOW), NOW);
    assert.equal(s.log.get('t_new').u, NOW);
    M.setCheck(s, 'h_gym', '2026-11-17', 1, NOW);
    assert.equal(s.checks.get('h_gym@2026-11-17').u, NOW);
  });

  test('changes made in the same millisecond get rising change times', () => {
    const s = M.emptyState();
    const rec = task('t_1', NOW - HOUR);
    M.putRec(s, rec, NOW);
    M.putRec(s, { ...rec, desc: 'Renamed' }, NOW);
    assert.equal(s.log.get('t_1').u, NOW + 1);
    M.removeRec(s, 't_1', NOW);
    assert.equal(s.log.get('t_1').u, NOW + 2);
    M.putRec(s, rec, NOW); // undo of the delete
    assert.equal(s.log.get('t_1').u, NOW + 3);
    assert.equal(s.log.get('t_1').del, undefined);
    M.putHabit(s, habit('h_1'), NOW);
    M.putHabit(s, habit('h_1', { archived: true }), NOW);
    M.removeHabit(s, 'h_1', NOW);
    assert.equal(s.habits.get('h_1').u, NOW + 2);
    M.setCheck(s, 'h_1', TODAY, 1, NOW);
    M.setCheck(s, 'h_1', TODAY, 0, NOW);
    M.setCheck(s, 'h_1', TODAY, 1, NOW);
    assert.deepEqual(s.checks.get('h_1@' + TODAY), { id: 'h_1@' + TODAY, habit: 'h_1', day: TODAY, v: 1, at: NOW, on: TODAY, u: NOW + 2 });
    M.setSettings(s, { sound: false }, NOW);
    M.setSettings(s, { sound: true }, NOW);
    assert.equal(s.settingsU, NOW + 1);
    M.setPlan(s, { desc: 'a' }, NOW);
    M.setPlan(s, { desc: 'b' }, NOW);
    assert.equal(s.planU, NOW + 1);
    M.setActive(s, 'focus', { id: 'f', start: NOW }, NOW);
    M.setActive(s, 'focus', null, NOW);
    assert.equal(s.active.focusU, NOW + 1);
    assert.equal(s.active.taskU, 0);
    M.stampFlag(s, 'dip:on', NOW);
    M.stampFlag(s, 'dip:on', NOW);
    assert.equal(s.flags['dip:on'], NOW + 1);
  });

  test('a clock that is set back does not make new changes look older than the old ones', () => {
    const s = M.emptyState();
    M.putRec(s, task('t_1', NOW - HOUR), NOW);
    M.setActive(s, 'task', { id: 't_run', start: NOW }, NOW);
    // The clock is corrected by a day, backwards.
    M.putRec(s, task('t_1', NOW - HOUR, { desc: 'Renamed' }), NOW - DAY);
    M.setActive(s, 'task', null, NOW - DAY);
    assert.equal(s.log.get('t_1').u, NOW + 1);
    assert.equal(s.active.taskU, NOW + 1);
    // The copy saved before the correction cannot undo either change.
    const before = M.emptyState();
    M.putRec(before, task('t_1', NOW - HOUR), NOW);
    M.setActive(before, 'task', { id: 't_run', start: NOW }, NOW);
    assert.deepEqual(pull(s, before), { changed: false, ahead: true });
    assert.equal(s.log.get('t_1').desc, 'Renamed');
    assert.equal(s.active.task, null);
  });

  test('a change made here is not undone by the very copy it replaced', () => {
    const start = NOW - 3 * DAY;
    const bucket = M.logBucket({ start });
    const tomb = { id: 't_demo_000', kind: 'task', start, u: NOW, del: 1 };
    const s = M.emptyState();
    M.mergeDoc(s, bucket, { items: [json(tomb)] }); // deleted an hour ago, as the store knows
    // Put the record back with a stamp from the past, as demo.js addDemo does (u = rec.end).
    M.putRec(s, task('t_demo_000', start), start + 30 * MIN);
    assert.equal(M.tasks(s).length, 1);
    assert.equal(s.log.get('t_demo_000').u, NOW + 1);
    // The store still holds the tombstone and delivers it again.
    const res = M.mergeDoc(s, bucket, { items: [json(tomb)] });
    assert.equal(M.tasks(s).length, 1, 'the record that was just put back is still there');
    assert.deepEqual(res, { changed: false, ahead: true }, 'and it is sent to the store');
  });

  test('an edit, a delete and a cleared box made on the slower clock outlive the copies they replaced', () => {
    const store = {};
    const phone = fromFastDevice();
    const laptop = M.emptyState();
    assert.notEqual(settle([phone, laptop], store), -1);
    // Thirty real seconds later, on the laptop, whose clock is right:
    const t = NOW + 30_000;
    M.putRec(laptop, task('t_1', NOW - HOUR, { desc: 'Renamed on the laptop' }), t);
    M.removeRec(laptop, 'f_1', t);
    M.putHabit(laptop, habit('h_gym', { name: 'Pool' }), t);
    M.removeHabit(laptop, 'h_class', t);
    M.setCheck(laptop, 'h_gym', TODAY, 0, t);
    M.setSettings(laptop, { sound: true, motion: false }, t);
    M.setPlan(laptop, { desc: 'Lab report' }, t);
    M.setActive(laptop, 'focus', null, t);
    const mine = snapshot(laptop);
    // The store still holds the phone's copies and delivers them again.
    const r = syncWithStore(laptop, store);
    assert.equal(r.changed, false, 'nothing here is replaced by the older copy');
    assert.deepEqual(snapshot(laptop), mine);
    assert.deepEqual([...r.wrote].sort(), ['active', 'checks-2026-11', M.logBucket({ start: NOW - HOUR }), 'meta'].sort());
    // And the phone takes every one of the changes.
    assert.notEqual(settle([phone, laptop], store), -1);
    assert.deepEqual(snapshot(phone), mine);
    assert.equal(phone.log.get('t_1').desc, 'Renamed on the laptop');
    assert.deepEqual(M.focusRuns(phone), []);
    assert.deepEqual(M.habits(phone).map((h) => h.name), ['Pool']);
    assert.equal(M.checkValue(phone, 'h_gym', TODAY), 0);
    assert.deepEqual(phone.settings, { sound: true, haptics: true, motion: false });
    assert.deepEqual(phone.plan, { desc: 'Lab report' });
    assert.equal(phone.active.focus, null);
    assert.equal(phone.active.task.id, 't_run', 'the timer nobody touched is still running');
  });

  test('a timer stopped here stays stopped even if the device that started it has a fast clock', () => {
    const store = {};
    const phone = M.emptyState();
    const laptop = M.emptyState();
    M.setActive(phone, 'task', { id: 't_1', desc: 'Essay', start: NOW + FAST }, NOW + FAST);
    syncWithStore(phone, store);
    syncWithStore(laptop, store);
    assert.equal(laptop.active.task.id, 't_1');
    // 30 real seconds later the laptop finishes the task.
    M.putRec(laptop, task('t_1', NOW), NOW + 30_000);
    M.setActive(laptop, 'task', null, NOW + 30_000);
    assert.equal(laptop.active.taskU, NOW + FAST + 1);
    syncWithStore(laptop, store);
    assert.equal(laptop.active.task, null);
    // The phone, which started it, sees it stopped and the finished task saved.
    syncWithStore(phone, store);
    assert.equal(phone.active.task, null);
    assert.deepEqual(M.tasks(phone).map((r) => r.id), ['t_1']);
    assert.notEqual(settle([phone, laptop], store), -1);
    assert.equal(laptop.active.task, null);
    assert.equal(store.active.task, null);
  });

  test('a timer started here replaces one from a device with a fast clock', () => {
    const store = {};
    const phone = M.emptyState();
    const laptop = M.emptyState();
    M.setActive(phone, 'focus', { id: 'f_phone', start: NOW + FAST }, NOW + FAST);
    settle([phone, laptop], store);
    M.setActive(laptop, 'focus', null, NOW + 10_000);
    M.setActive(laptop, 'focus', { id: 'f_laptop', start: NOW + 20_000 }, NOW + 20_000);
    assert.equal(laptop.active.focusU, NOW + FAST + 2);
    assert.notEqual(settle([phone, laptop], store), -1);
    assert.equal(phone.active.focus.id, 'f_laptop');
    assert.equal(laptop.active.focus.id, 'f_laptop');
  });

  test('randomised: whatever the clocks say, a change made after syncing is still there after the next sync', () => {
    for (let seed = 1; seed <= 120; seed++) {
      const rand = rng(seed * 104729);
      let tick = NOW;
      const offsets = [0, -3 * MIN, 7 * MIN]; // one clock right, one slow, one fast
      const devices = [M.emptyState(), M.emptyState(), M.emptyState()];
      const store = {};
      for (let step = 0; step < 20; step++) {
        const i = Math.floor(rand() * 3);
        const label = `seed ${seed}, step ${step}, device ${i}`;
        syncWithStore(devices[i], store);
        randomEdits(devices[i], rand, () => (tick += 1 + Math.floor(rand() * 5)) + offsets[i], `d${i}s${step}`, { max: 3 });
        const mine = snapshot(devices[i]);
        // Nobody else has written since this device read the store, so the store can only hold older copies.
        assert.equal(syncWithStore(devices[i], store).changed, false, `${label}: the store undid a change`);
        assert.deepEqual(snapshot(devices[i]), mine, label);
        assert.deepEqual(syncWithStore(devices[i], store), { changed: false, wrote: [] }, `${label}: not quiet after saving`);
        assertSound(devices[i], label);
      }
      assert.notEqual(settle(devices, store), -1, `seed ${seed}: never went quiet`);
      assert.deepEqual(snapshot(devices[1]), snapshot(devices[0]), `seed ${seed}`);
      assert.deepEqual(snapshot(devices[2]), snapshot(devices[0]), `seed ${seed}`);
    }
  });
});

describe('model: documents', () => {
  test('meta and active always exist; ids are sorted and one per bucket', () => {
    assert.deepEqual(M.docIds(M.emptyState()), ['active', 'meta']);
    const s = populated();
    const ids = M.docIds(s);
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes('meta') && ids.includes('active'));
    assert.deepEqual(ids.filter((id) => id.startsWith('checks-')), ['checks-2025-12', 'checks-2026-11']);
    const expectedLog = new Set([...s.log.values()].map((r) => M.logBucket(r)));
    assert.deepEqual(ids.filter((id) => id.startsWith('log-')), [...expectedLog].sort());
  });

  test('docBody has the documented shape for each kind of document', () => {
    const s = populated();
    const meta = M.docBody(s, 'meta');
    assert.deepEqual(Object.keys(meta).sort(), ['flags', 'habits', 'plan', 'planU', 'settings', 'settingsU', 'v']);
    assert.equal(meta.v, M.SCHEMA);
    assert.equal(meta.habits.length, 4, 'deleted habits are stored as tombstones');
    assert.deepEqual(meta.settings, { sound: false, haptics: true, motion: true });
    assert.deepEqual(meta.plan, { desc: 'History essay draft' });
    const active = M.docBody(s, 'active');
    assert.deepEqual(Object.keys(active).sort(), ['focus', 'focusU', 'task', 'taskU', 'v']);
    assert.equal(active.task.id, 't_run');
    assert.deepEqual(M.docBody(s, 'checks-2025-12').items.map((c) => c.id), ['h_gym@2025-12-31']);
    const november = M.docBody(s, 'checks-2026-11');
    assert.deepEqual(Object.keys(november).sort(), ['items', 'v']);
    assert.equal(november.items.length, 4, 'cleared checks are stored too');
    for (const c of november.items) assert.deepEqual(Object.keys(c).sort(), ['at', 'day', 'habit', 'id', 'on', 'u', 'v']);
    // Nothing is filed under the old yearly names any more.
    assert.deepEqual(M.docBody(s, 'checks-2025').items, []);
    assert.deepEqual(M.docBody(s, 'checks-2026').items, []);
    assert.equal(M.docBody(s, 'something-else'), null);
  });

  test('every record is in exactly one document, tombstones included', () => {
    const s = populated();
    const seen = [];
    for (const id of M.docIds(s)) {
      const body = M.docBody(s, id);
      for (const item of body.items || []) seen.push(item.id);
    }
    assert.deepEqual(seen.sort(), [...s.log.keys(), ...s.checks.keys()].sort());
    assert.ok(seen.includes('t_gone'));
  });

  test('a document for a bucket with nothing in it is an empty list, not null', () => {
    const s = M.emptyState();
    assert.deepEqual(M.docBody(s, 'log-w1'), { v: M.SCHEMA, items: [] });
    assert.deepEqual(M.docBody(s, 'checks-1999-01'), { v: M.SCHEMA, items: [] });
    assert.deepEqual(M.docBody(s, 'checks-1999'), { v: M.SCHEMA, items: [] });
  });
});

describe('model: mergeDoc', () => {
  const bucketOf = (start) => M.logBucket({ start });

  test('into an empty state: everything is taken, nothing is ahead', () => {
    const src = populated();
    const dst = M.emptyState();
    for (const id of M.docIds(src)) {
      const rev = dst.rev;
      assert.deepEqual(M.mergeDoc(dst, id, json(M.docBody(src, id))), { changed: true, ahead: false }, id);
      assert.ok(dst.rev > rev, id);
    }
    assert.deepEqual(snapshot(dst), snapshot(src));
    assert.deepEqual(M.tasks(dst).map((r) => r.id), ['t_1', 't_2']);
    assert.deepEqual(M.activeHabits(dst).map((h) => h.id), ['h_gym', 'h_class']);
    assert.equal(M.hasFlag(dst, 'tip:home'), true);
    assert.equal(dst.active.task.id, 't_run');
  });

  test('merging the same document twice changes nothing', () => {
    const src = populated();
    const dst = M.emptyState();
    for (const id of M.docIds(src)) M.mergeDoc(dst, id, json(M.docBody(src, id)));
    const before = snapshot(dst);
    const rev = dst.rev;
    for (let round = 0; round < 2; round++) {
      for (const id of M.docIds(src)) {
        assert.deepEqual(M.mergeDoc(dst, id, json(M.docBody(src, id))), { changed: false, ahead: false }, id);
      }
    }
    assert.equal(dst.rev, rev);
    assert.deepEqual(snapshot(dst), before);
  });

  test('merging a state\'s own documents back into it changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    for (const id of M.docIds(s)) {
      assert.deepEqual(M.mergeDoc(s, id, json(M.docBody(s, id))), { changed: false, ahead: false }, id);
    }
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('the document is not modified by a merge', () => {
    const src = populated();
    const dst = populated();
    M.putRec(dst, task('t_extra', NOW - DAY), NOW);
    M.setFlag(dst, 'more', NOW);
    for (const id of M.docIds(src)) {
      const body = json(M.docBody(src, id));
      const copy = json(body);
      M.mergeDoc(dst, id, body);
      assert.deepEqual(body, copy, id);
    }
  });

  test('log: the newer copy of a record wins, in both directions', () => {
    const start = NOW - HOUR;
    const older = { ...task('t_1', start, { desc: 'old words' }), u: NOW };
    const newer = { ...task('t_1', start, { desc: 'new words' }), u: NOW + 1 };
    const bucket = bucketOf(start);

    const a = M.emptyState();
    a.log.set('t_1', older);
    assert.deepEqual(M.mergeDoc(a, bucket, { items: [json(newer)] }), { changed: true, ahead: false });
    assert.equal(a.log.get('t_1').desc, 'new words');

    const b = M.emptyState();
    b.log.set('t_1', newer);
    const rev = b.rev;
    assert.deepEqual(M.mergeDoc(b, bucket, { items: [json(older)] }), { changed: false, ahead: true });
    assert.equal(b.log.get('t_1').desc, 'new words');
    assert.equal(b.rev, rev);
  });

  test('log: ahead means this state has something the document lacks, in that bucket only', () => {
    const start = NOW - HOUR;
    const bucket = bucketOf(start);
    const otherBucket = bucketOf(start - 21 * DAY);
    const s = M.emptyState();
    M.putRec(s, task('t_mine', start), NOW);
    // The document has a record this state lacks, and lacks one this state has.
    const res = M.mergeDoc(s, bucket, { items: [{ ...task('t_theirs', start), u: NOW }] });
    assert.deepEqual(res, { changed: true, ahead: true });
    assert.deepEqual(M.tasks(s).map((r) => r.id).sort(), ['t_mine', 't_theirs']);
    // A document for another week is not "behind" because of records that are not its own.
    assert.deepEqual(M.mergeDoc(s, otherBucket, { items: [] }), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [] }), { changed: false, ahead: false });
  });

  test('log: a tombstone newer than the live copy deletes it', () => {
    const start = NOW - HOUR;
    const s = M.emptyState();
    M.putRec(s, task('t_1', start), NOW);
    const tomb = { id: 't_1', kind: 'task', start, u: NOW + 1, del: 1 };
    assert.deepEqual(M.mergeDoc(s, bucketOf(start), { items: [tomb] }), { changed: true, ahead: false });
    assert.deepEqual(M.tasks(s), []);
    assert.equal(s.log.get('t_1').del, 1);
  });

  test('log: a tombstone stays deleted when an older live copy arrives', () => {
    const start = NOW - HOUR;
    const s = M.emptyState();
    M.putRec(s, task('t_1', start), NOW);
    M.removeRec(s, 't_1', NOW + 10);
    const stale = { ...task('t_1', start), u: NOW };
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(M.mergeDoc(s, bucketOf(start), { items: [json(stale)] }), { changed: false, ahead: true });
      assert.deepEqual(M.tasks(s), []);
    }
    assert.deepEqual(s.log.get('t_1'), { id: 't_1', kind: 'task', start, u: NOW + 10, del: 1 });
  });

  test('log: an edit made after a delete elsewhere wins over the older tombstone', () => {
    const start = NOW - HOUR;
    const s = M.emptyState();
    M.putRec(s, task('t_1', start), NOW);
    M.removeRec(s, 't_1', NOW + 10);
    const edited = { ...task('t_1', start, { desc: 'edited later' }), u: NOW + 20 };
    assert.deepEqual(M.mergeDoc(s, bucketOf(start), { items: [edited] }), { changed: true, ahead: false });
    assert.deepEqual(M.tasks(s).map((r) => r.desc), ['edited later']);
  });

  test('log: a tombstone for a record this state never had is kept, so it can be passed on', () => {
    const start = NOW - HOUR;
    const s = M.emptyState();
    const tomb = { id: 't_1', kind: 'task', start, u: NOW, del: 1 };
    assert.deepEqual(M.mergeDoc(s, bucketOf(start), { items: [tomb] }), { changed: true, ahead: false });
    assert.deepEqual(M.tasks(s), []);
    assert.deepEqual(M.docBody(s, bucketOf(start)).items, [tomb]);
  });

  test('a missing document: ahead exactly when this state has content for it', () => {
    const empty = M.emptyState();
    for (const id of ['meta', 'active', 'log-w2968', 'checks-2026-11', 'checks-2026', 'unknown']) {
      for (const body of [null, undefined]) {
        assert.deepEqual(M.mergeDoc(empty, id, body), { changed: false, ahead: false }, id);
      }
    }
    assert.equal(empty.rev, 0);
    const s = populated();
    for (const id of M.docIds(s)) {
      assert.deepEqual(M.mergeDoc(s, id, null), { changed: false, ahead: true }, id);
    }
    assert.deepEqual(M.mergeDoc(s, 'log-w1', null), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(s, 'checks-1999-01', null), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-10', null), { changed: false, ahead: false }, 'a month with no checks');
    // Nothing here belongs in a yearly checks document, so a missing one is not something to write.
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', null), { changed: false, ahead: false });
  });

  test('missing document, meta: each kind of content on its own makes the state ahead', () => {
    const cases = [
      (s) => M.putHabit(s, habit('h'), NOW),
      (s) => M.setSettings(s, { sound: false }, NOW),
      (s) => M.setPlan(s, { desc: 'x' }, NOW),
      (s) => M.setFlag(s, 'f', NOW),
    ];
    for (const [i, make] of cases.entries()) {
      const s = M.emptyState();
      make(s);
      assert.equal(M.mergeDoc(s, 'meta', null).ahead, true, `case ${i}`);
      assert.equal(M.mergeDoc(s, 'meta', {}).ahead, true, `case ${i} against an empty object`);
      assert.equal(M.mergeDoc(s, 'active', null).ahead, false, `case ${i}`);
    }
    const t = M.emptyState();
    M.setActive(t, 'focus', { id: 'f', start: NOW }, NOW);
    assert.equal(M.mergeDoc(t, 'active', null).ahead, true);
    assert.equal(M.mergeDoc(t, 'meta', null).ahead, false);
  });

  test('meta: habits merge per habit, tombstones included', () => {
    const s = M.emptyState();
    M.putHabit(s, habit('h_keep', { name: 'Mine, newer' }), NOW + 5);
    M.putHabit(s, habit('h_del'), NOW);
    M.putHabit(s, habit('h_local'), NOW);
    const body = {
      habits: [
        { ...habit('h_keep', { name: 'Theirs, older' }), u: NOW },
        { id: 'h_del', u: NOW + 1, del: 1 },
        { ...habit('h_new', { name: 'Theirs only' }), u: NOW },
      ],
    };
    assert.deepEqual(M.mergeDoc(s, 'meta', body), { changed: true, ahead: true });
    assert.equal(s.habits.get('h_keep').name, 'Mine, newer');
    assert.deepEqual(M.habits(s).map((h) => h.id).sort(), ['h_keep', 'h_local', 'h_new']);
  });

  test('meta: newer settings replace the whole settings object, filled in with defaults', () => {
    const s = M.emptyState();
    M.setSettings(s, { sound: false, haptics: false }, NOW);
    assert.deepEqual(M.mergeDoc(s, 'meta', { settings: { motion: false }, settingsU: NOW + 1 }), { changed: true, ahead: false });
    assert.deepEqual(s.settings, { sound: true, haptics: true, motion: false });
    assert.equal(s.settingsU, NOW + 1);
    // Older settings are ignored and reported as behind.
    assert.deepEqual(M.mergeDoc(s, 'meta', { settings: { sound: false }, settingsU: NOW }), { changed: false, ahead: true });
    assert.equal(s.settings.sound, true);
    // Same stamp: nothing either way.
    assert.deepEqual(M.mergeDoc(s, 'meta', { settings: json(s.settings), settingsU: NOW + 1 }), { changed: false, ahead: false });
  });

  test('meta: the newer plan wins, including "no plan"', () => {
    const s = M.emptyState();
    M.setPlan(s, { desc: 'mine' }, NOW);
    assert.deepEqual(M.mergeDoc(s, 'meta', { plan: { desc: 'theirs' }, planU: NOW + 1 }), { changed: true, ahead: false });
    assert.deepEqual(s.plan, { desc: 'theirs' });
    assert.deepEqual(M.mergeDoc(s, 'meta', { plan: null, planU: NOW + 2 }), { changed: true, ahead: false });
    assert.equal(s.plan, null);
    assert.deepEqual(M.mergeDoc(s, 'meta', { plan: { desc: 'stale' }, planU: NOW }), { changed: false, ahead: true });
    assert.equal(s.plan, null);
  });

  test('meta: flags are the union, with the later time for each name', () => {
    const s = M.emptyState();
    M.setFlag(s, 'both-mine-later', NOW + 5);
    M.setFlag(s, 'both-theirs-later', NOW);
    M.setFlag(s, 'mine-only', NOW);
    const body = { flags: { 'both-mine-later': NOW, 'both-theirs-later': NOW + 5, 'theirs-only': NOW } };
    assert.deepEqual(M.mergeDoc(s, 'meta', body), { changed: true, ahead: true });
    assert.deepEqual(s.flags, { 'both-mine-later': NOW + 5, 'both-theirs-later': NOW + 5, 'mine-only': NOW, 'theirs-only': NOW });
    // Once the document has everything, nothing is ahead.
    assert.deepEqual(M.mergeDoc(s, 'meta', { flags: json(s.flags) }), { changed: false, ahead: false });
    // The document has more: changed, not ahead.
    assert.deepEqual(M.mergeDoc(s, 'meta', { flags: { ...s.flags, extra: NOW } }), { changed: true, ahead: false });
  });

  test('active: each timer slot is merged on its own stamp', () => {
    const s = M.emptyState();
    M.setActive(s, 'task', { id: 't_mine', start: NOW }, NOW + 5);
    M.setActive(s, 'focus', { id: 'f_mine', start: NOW }, NOW);
    const body = { task: { id: 't_theirs', start: NOW }, taskU: NOW, focus: { id: 'f_theirs', start: NOW + 1 }, focusU: NOW + 1 };
    assert.deepEqual(M.mergeDoc(s, 'active', body), { changed: true, ahead: true });
    assert.equal(s.active.task.id, 't_mine');
    assert.equal(s.active.taskU, NOW + 5);
    assert.equal(s.active.focus.id, 'f_theirs');
    assert.equal(s.active.focusU, NOW + 1);
  });

  test('active: a timer stopped on another device stops here, and does not come back', () => {
    const phone = M.emptyState();
    M.setActive(phone, 'task', { id: 't_1', desc: 'Essay', start: NOW }, NOW);
    // The laptop stopped it a minute later.
    const stopped = { task: null, taskU: NOW + MIN, focus: null, focusU: 0 };
    assert.deepEqual(M.mergeDoc(phone, 'active', stopped), { changed: true, ahead: false });
    assert.equal(phone.active.task, null);
    // An old copy of the document, still showing it running, is ignored.
    const stale = { task: { id: 't_1', desc: 'Essay', start: NOW }, taskU: NOW, focus: null, focusU: 0 };
    assert.deepEqual(M.mergeDoc(phone, 'active', stale), { changed: false, ahead: true });
    assert.equal(phone.active.task, null);
  });

  test('checks: the newer value for a habit and day wins', () => {
    const s = M.emptyState();
    M.setCheck(s, 'h_gym', '2026-11-16', 1, NOW);
    M.setCheck(s, 'h_gym', '2026-11-17', 1, NOW + 5);
    const body = {
      items: [
        { id: 'h_gym@2026-11-16', habit: 'h_gym', day: '2026-11-16', v: 0, u: NOW + 1 }, // cleared later elsewhere
        { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 2, u: NOW }, // older
        { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 2, u: NOW },
      ],
    };
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', body), { changed: true, ahead: true });
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 0);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-18'), 2);
    // Another month's document is not behind because of these.
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-12', { items: [] }), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(s, 'checks-2027-11', { items: [] }), { changed: false, ahead: false });
    // This month's is, if it lacks them.
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [] }), { changed: false, ahead: true });
  });

  test('checks: an old yearly document is still read, and its records are filed by month', () => {
    const nov = { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, u: NOW - DAY };
    const jan = { id: 'h_gym@2026-01-05', habit: 'h_gym', day: '2026-01-05', v: 2, u: NOW - 300 * DAY };
    const cleared = { id: 'h_gym@2026-01-06', habit: 'h_gym', day: '2026-01-06', v: 0, u: NOW - 299 * DAY };
    const s = M.emptyState();
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', { v: 1, items: [nov, jan, cleared] }), { changed: true, ahead: false });
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-01-05'), 2);
    assert.deepEqual(s.checks.get('h_gym@2026-01-06'), cleared, 'a record written before `at` existed is kept as it is');
    assert.deepEqual(M.docIds(s), ['active', 'checks-2026-01', 'checks-2026-11', 'meta']);
    // The same document again brings nothing, and is not something to rewrite.
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', { v: 1, items: [nov, jan, cleared] }), { changed: false, ahead: false });
    // The monthly documents do not exist in the store yet, so they are to be written.
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', null), { changed: false, ahead: true });
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-01', null), { changed: false, ahead: true });
    // Once a box in it has been changed here, the yearly copy is stale and is rewritten (as an empty list).
    M.setCheck(s, 'h_gym', '2026-11-17', 0, NOW);
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', { v: 1, items: [nov, jan, cleared] }), { changed: false, ahead: true });
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 0);
    assert.deepEqual(M.docBody(s, 'checks-2026').items, []);
  });

  test('a store still in the old layout (monthly log documents, yearly check documents) is taken over by two devices', () => {
    const rec = { ...task('t_1', NOW - DAY), u: NOW - DAY + HOUR };
    const nov = { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, u: NOW - DAY };
    const jan = { id: 'h_gym@2026-01-05', habit: 'h_gym', day: '2026-01-05', v: 2, u: NOW - 300 * DAY };
    const store = { 'log-2026-11': { v: 1, items: [rec] }, 'checks-2026': { v: 1, items: [nov, jan] } };
    const a = M.emptyState();
    const b = M.emptyState();
    assert.notEqual(settle([a, b], store), -1);
    assert.deepEqual(snapshot(a), snapshot(b));
    assert.deepEqual(M.tasks(b).map((r) => r.id), ['t_1']);
    assert.equal(M.checkValue(b, 'h_gym', '2026-01-05'), 2);
    // The data now also lives under the present names.
    for (const id of [M.logBucket(rec), 'checks-2026-01', 'checks-2026-11']) assert.equal(store[id].items.length, 1, id);
    // A delete and a cleared box made now are not undone by the copies in the old documents.
    M.removeRec(a, 't_1', NOW);
    M.setCheck(a, 'h_gym', '2026-11-17', 0, NOW);
    assert.notEqual(settle([a, b], store), -1);
    assert.deepEqual(M.tasks(b), []);
    assert.equal(M.checkValue(b, 'h_gym', '2026-11-17'), 0);
    const fresh = M.emptyState();
    syncWithStore(fresh, store);
    assert.deepEqual(snapshot(fresh), snapshot(a));
    assert.deepEqual(M.tasks(fresh), []);
    assert.equal(M.checkValue(fresh, 'h_gym', '2026-11-17'), 0);
    assert.equal(M.checkValue(fresh, 'h_gym', '2026-01-05'), 2);
  });

  test('a document id the model does not know is ignored', () => {
    const s = populated();
    const before = snapshot(s);
    assert.deepEqual(M.mergeDoc(s, 'something-else', { items: [{ id: 'x', u: NOW }] }), { changed: false, ahead: false });
    assert.deepEqual(snapshot(s), before);
  });

  test('a record whose start moved to another week ends up in one document only', () => {
    const monday = Date.UTC(2026, 10, 16);
    const a = M.emptyState();
    const b = M.emptyState();
    const store = {};
    M.putRec(a, task('t_1', monday - HOUR), NOW);
    assert.equal(settle([a, b], store), 2);
    M.putRec(a, task('t_1', monday + HOUR, { edited: 1 }), NOW + 1);
    assert.notEqual(settle([a, b], store), -1);
    assert.deepEqual(snapshot(a), snapshot(b));
    assert.equal(b.log.get('t_1').start, monday + HOUR);
    const holders = Object.entries(store).filter(([, body]) => (body.items || []).some((r) => r.id === 't_1')).map(([id]) => id);
    assert.deepEqual(holders, [M.logBucket({ start: monday + HOUR })]);
  });

  test('two copies of one record with the same change time but different contents are reconciled', () => {
    const start = NOW - HOUR;
    const a = M.emptyState();
    const b = M.emptyState();
    M.putRec(a, task('t_1', start, { desc: 'written on the phone' }), NOW);
    M.putRec(b, task('t_1', start, { desc: 'written on the laptop' }), NOW);
    const first = pull(a, b);
    const second = pull(b, a);
    assert.ok(first.changed || first.ahead || second.changed || second.ahead, 'somebody notices the difference');
    assert.equal(a.log.get('t_1').desc, b.log.get('t_1').desc);
    assert.deepEqual(snapshot(a), snapshot(b));
    // And then it is settled.
    assert.deepEqual(pull(a, b), { changed: false, ahead: false });
    assert.deepEqual(pull(b, a), { changed: false, ahead: false });
  });

  test('equal change times: one side gives way and the other is told to send its copy', () => {
    const start = NOW - HOUR;
    const bucket = bucketOf(start);
    // A target as the app writes it: one that names a past entry carries that entry's day.
    const target = { ms: 31 * MIN, basis: 'ghost', ghostId: 't_0', ghostDay: '2026-11-11', eased: false };
    const x = { ...task('t_1', start, { desc: 'one wording', target }), u: NOW };
    const y = { ...task('t_1', start, { desc: 'another wording', target }), u: NOW };
    const holdsX = M.emptyState();
    holdsX.log.set('t_1', json(x));
    const holdsY = M.emptyState();
    holdsY.log.set('t_1', json(y));
    const rx = M.mergeDoc(holdsX, bucket, { items: [json(y)] });
    const ry = M.mergeDoc(holdsY, bucket, { items: [json(x)] });
    assert.deepEqual([rx, ry].map((r) => `changed ${r.changed}, ahead ${r.ahead}`).sort(), ['changed false, ahead true', 'changed true, ahead false']);
    assert.deepEqual(holdsX.log.get('t_1'), holdsY.log.get('t_1'));
    const winner = json(holdsX.log.get('t_1'));
    const loser = winner.desc === x.desc ? y : x;
    // A store may hand the fields back in another order, at any depth. That changes nothing.
    const reversed = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse().map(([k, val]) => [k, reversed(val)])) : v);
    assert.notEqual(JSON.stringify(reversed(winner)), JSON.stringify(winner));
    const rev = holdsX.rev;
    assert.deepEqual(M.mergeDoc(holdsX, bucket, { items: [reversed(winner)] }), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(holdsX, bucket, { items: [reversed(loser)] }), { changed: false, ahead: true });
    assert.equal(holdsX.rev, rev);
    const other = M.emptyState();
    other.log.set('t_1', json(loser));
    assert.deepEqual(M.mergeDoc(other, bucket, { items: [reversed(winner)] }), { changed: true, ahead: false });
    assert.deepEqual(json(other.log.get('t_1')), winner);
  });

  test('equal change times: both devices keep the same version whichever merges first', () => {
    const start = NOW - HOUR;
    const make = (who) => {
      const s = M.emptyState();
      M.putRec(s, task('t_words', start, { desc: `written on the ${who}` }), NOW);
      M.putRec(s, who === 'phone' ? task('t_kind', start) : focus('t_kind', start), NOW);
      M.putRec(s, task('t_steps', start, { steps: [{ name: 'Weigh', ms: who === 'phone' ? 60_000 : 61_000, skip: false, note: '' }] }), NOW);
      // The phone deleted this one in the same millisecond the laptop edited it.
      M.putRec(s, task('t_gone', start, { desc: who }), NOW - 1);
      if (who === 'phone') M.removeRec(s, 't_gone', NOW);
      else M.putRec(s, task('t_gone', start, { desc: 'edited' }), NOW);
      M.putHabit(s, habit('h_1', { name: `Gym (${who})` }), NOW);
      M.putHabit(s, habit('h_2', { days: who === 'phone' ? [true] : [false] }), NOW);
      M.setCheck(s, 'h_1', TODAY, who === 'phone' ? 1 : 2, NOW);
      M.setCheck(s, 'h_2', TODAY, who === 'phone' ? 0 : 1, NOW);
      return s;
    };
    const [a1, b1] = [make('phone'), make('laptop')];
    pull(a1, b1);
    pull(b1, a1);
    const [a2, b2] = [make('phone'), make('laptop')];
    pull(b2, a2);
    pull(a2, b2);
    assert.deepEqual(snapshot(a1), snapshot(b1));
    assert.deepEqual(snapshot(a2), snapshot(b2));
    assert.deepEqual(snapshot(a1), snapshot(a2));
    assert.deepEqual(pull(a1, b1), { changed: false, ahead: false });
    assert.deepEqual(pull(b1, a1), { changed: false, ahead: false });
    // Through a store, with a third device that starts empty.
    const [a3, b3, c3] = [make('phone'), make('laptop'), M.emptyState()];
    const store = {};
    assert.notEqual(settle([b3, c3, a3], store), -1);
    assert.deepEqual(snapshot(a3), snapshot(a1));
    assert.deepEqual(snapshot(b3), snapshot(a1));
    assert.deepEqual(snapshot(c3), snapshot(a1));
  });
});

describe('model: two devices', () => {
  function twoDevices() {
    const a = populated();
    const b = M.emptyState();
    pull(b, a); // both start from the same data
    // Then each works on its own.
    M.putRec(a, task('t_a1', NOW + HOUR), NOW + 2 * HOUR);
    M.putRec(a, focus('f_a1', NOW + 3 * HOUR), NOW + 4 * HOUR);
    M.putRec(a, task('t_old_a', NOW - 60 * DAY), NOW + 4 * HOUR + 1);
    M.setCheck(a, 'h_gym', '2026-11-18', 1, NOW + 2 * HOUR);
    M.putHabit(a, habit('h_a', { name: 'Seminar', order: 5 }), NOW + 2 * HOUR);
    M.setFlag(a, 'flag-a', NOW + 2 * HOUR);
    M.removeRec(a, 't_1', NOW + 5 * HOUR);
    M.putRec(b, task('t_b1', NOW + HOUR + 1), NOW + 2 * HOUR + 1);
    M.putRec(b, task('t_old_b', NOW - 90 * DAY), NOW + 3 * HOUR);
    M.setCheck(b, 'h_class', '2026-11-19', 1, NOW + DAY);
    M.setCheck(b, 'h_class', '2027-01-04', 2, NOW + DAY + 1);
    M.putHabit(b, habit('h_b', { name: 'Run', order: 6 }), NOW + 3 * HOUR);
    M.setFlag(b, 'flag-b', NOW + 3 * HOUR);
    M.setSettings(b, { motion: false }, NOW + 3 * HOUR);
    M.setActive(b, 'task', null, NOW + 3 * HOUR);
    return [a, b];
  }

  const UNION_TASKS = ['t_2', 't_a1', 't_b1', 't_old_a', 't_old_b'];

  test('each added different records: both end with the union', () => {
    const [a, b] = twoDevices();
    pull(a, b);
    pull(b, a);
    assert.deepEqual(M.tasks(a).map((r) => r.id).sort(), UNION_TASKS);
    assert.deepEqual(M.tasks(b).map((r) => r.id).sort(), UNION_TASKS);
    assert.deepEqual(M.focusRuns(a).map((r) => r.id).sort(), ['f_1', 'f_a1']);
    assert.deepEqual(M.habits(b).map((h) => h.id), ['h_gym', 'h_class', 'h_old', 'h_a', 'h_b']);
    assert.equal(M.checkValue(b, 'h_gym', '2026-11-18'), 1);
    assert.equal(M.checkValue(a, 'h_class', '2026-11-19'), 1);
    assert.equal(M.checkValue(a, 'h_class', '2027-01-04'), 2);
    assert.ok(M.hasFlag(a, 'flag-b') && M.hasFlag(b, 'flag-a'));
    assert.equal(a.settings.motion, false);
    assert.equal(a.active.task, null);
    assert.deepEqual(snapshot(a), snapshot(b));
  });

  test('the result is the same whichever device merges first', () => {
    const [a1, b1] = twoDevices();
    pull(a1, b1);
    pull(b1, a1);
    const [a2, b2] = twoDevices();
    pull(b2, a2);
    pull(a2, b2);
    assert.deepEqual(snapshot(a1), snapshot(a2));
    assert.deepEqual(snapshot(b1), snapshot(b2));
    assert.deepEqual(snapshot(a1), snapshot(b1));
  });

  test('the flags are right at each step of the exchange', () => {
    const [a, b] = twoDevices();
    assert.deepEqual(pull(a, b), { changed: true, ahead: true }, 'a takes b\'s work and still has its own');
    assert.deepEqual(pull(b, a), { changed: true, ahead: false }, 'b takes the rest and has nothing more');
    assert.deepEqual(pull(a, b), { changed: false, ahead: false });
    assert.deepEqual(pull(b, a), { changed: false, ahead: false });
  });

  test('through a store, written only when ahead: both converge and then go quiet', () => {
    const [a, b] = twoDevices();
    const store = {};
    const rounds = settle([a, b], store);
    assert.ok(rounds > 0 && rounds <= 3, `settled in ${rounds} rounds`);
    assert.deepEqual(snapshot(a), snapshot(b));
    assert.deepEqual(M.tasks(a).map((r) => r.id).sort(), UNION_TASKS);
    // A third, new device reading the store gets exactly the same data.
    const c = M.emptyState();
    assert.deepEqual(syncWithStore(c, store), { changed: true, wrote: [] });
    assert.deepEqual(snapshot(c), snapshot(a));
    // And the store holds each record once.
    const stored = Object.values(store).flatMap((body) => (body.items || []).map((r) => r.id));
    assert.equal(new Set(stored).size, stored.length);
  });

  test('a delete on one device removes the record on the other, and it cannot come back', () => {
    const [a, b] = twoDevices(); // a deleted t_1; b still has it
    assert.ok(M.tasks(b).some((r) => r.id === 't_1'));
    const staleCopyOfB = json(M.exportAll(b, 0));
    pull(b, a);
    assert.ok(!M.tasks(b).some((r) => r.id === 't_1'));
    // An old copy of b's data (another tab, an old cache) does not bring it back.
    assert.notEqual(M.loadAll(a, json(staleCopyOfB)), null);
    assert.notEqual(M.loadAll(b, json(staleCopyOfB)), null);
    assert.ok(!M.tasks(a).some((r) => r.id === 't_1'));
    assert.ok(!M.tasks(b).some((r) => r.id === 't_1'));
    assert.equal(a.log.get('t_1').del, 1);
    assert.equal(b.log.get('t_1').del, 1);
  });

  test('randomised: three copies loaded in any order give the same result, and loading again changes nothing', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = rng(seed);
      let tick = NOW;
      const clock = () => (tick += 1 + Math.floor(rand() * 5));
      const devices = [M.emptyState(), M.emptyState(), M.emptyState()];
      devices.forEach((d, i) => randomEdits(d, rand, clock, `d${i}`));
      if (rand() < 0.5) {
        pull(devices[0], devices[1]);
        randomEdits(devices[0], rand, clock, 'd0b');
      }
      const exports = devices.map((d) => json(M.exportAll(d, 0)));
      const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
      const results = orders.map((order) => {
        const s = M.emptyState();
        for (const i of order) assert.notEqual(M.loadAll(s, json(exports[i])), null);
        return s;
      });
      const first = snapshot(results[0]);
      for (const [i, s] of results.entries()) assert.deepEqual(snapshot(s), first, `seed ${seed}, order ${orders[i]}`);
      const rev = results[0].rev;
      for (const e of exports) assert.deepEqual(M.loadAll(results[0], json(e)), [], `seed ${seed}`);
      assert.equal(results[0].rev, rev, `seed ${seed}`);
      assert.deepEqual(snapshot(results[0]), first, `seed ${seed}`);
      assertSound(results[0], `seed ${seed}`);
    }
  });

  test('randomised: three devices editing and syncing through a store end identical and quiet', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = rng(seed * 7919);
      let tick = NOW;
      const clock = () => (tick += 1 + Math.floor(rand() * 5));
      const devices = [M.emptyState(), M.emptyState(), M.emptyState()];
      const store = {};
      for (let step = 0; step < 10; step++) {
        const i = Math.floor(rand() * 3);
        randomEdits(devices[i], rand, clock, `d${i}s${step}`);
        if (rand() < 0.5) syncWithStore(devices[Math.floor(rand() * 3)], store);
      }
      const rounds = settle(devices, store);
      assert.notEqual(rounds, -1, `seed ${seed}: never went quiet`);
      const first = snapshot(devices[0]);
      assert.deepEqual(snapshot(devices[1]), first, `seed ${seed}`);
      assert.deepEqual(snapshot(devices[2]), first, `seed ${seed}`);
      const fresh = M.emptyState();
      syncWithStore(fresh, store);
      assert.deepEqual(snapshot(fresh), first, `seed ${seed}: a new device reads the same data from the store`);
      const stored = Object.values(store).flatMap((body) => (body.items || []).map((r) => r.id));
      assert.equal(new Set(stored).size, stored.length, `seed ${seed}: a record is stored twice`);
      assertSound(devices[0], `seed ${seed}`);
    }
  });

  /**
   * Three devices edit and sync at random, then sync until quiet. They must
   * end identical, and a new device must read the same from the store.
   * `clockOf(i, rand)` gives device i its clock.
   */
  function convergence(seeds, clockOf, options) {
    for (let seed = 1; seed <= seeds; seed++) {
      const rand = rng(seed * 6007);
      const clocks = [0, 1, 2].map((i) => clockOf(i, rand));
      const devices = [M.emptyState(), M.emptyState(), M.emptyState()];
      const store = {};
      for (let step = 0; step < 10; step++) {
        const i = Math.floor(rand() * 3);
        randomEdits(devices[i], rand, clocks[i], `d${i}s${step}`, options);
        if (rand() < 0.5) syncWithStore(devices[Math.floor(rand() * 3)], store);
      }
      assert.notEqual(settle(devices, store), -1, `seed ${seed}: never went quiet`);
      const first = snapshot(devices[0]);
      assert.deepEqual(snapshot(devices[1]), first, `seed ${seed}`);
      assert.deepEqual(snapshot(devices[2]), first, `seed ${seed}`);
      const fresh = M.emptyState();
      syncWithStore(fresh, store);
      assert.deepEqual(snapshot(fresh), first, `seed ${seed}: a new device reads the same data from the store`);
      for (const d of devices) assertSound(d, `seed ${seed}`);
    }
  }

  test('randomised: devices whose clocks are minutes apart end identical and quiet (records, habits, checks, flags, wipes)', () => {
    let tick = NOW;
    const offsets = [0, -3 * MIN, 7 * MIN];
    convergence(150, (i, rand) => () => (tick += 1 + Math.floor(rand() * 5)) + offsets[i]);
  });

  test('randomised: edits that share a handful of change times still end identical and quiet (records, habits, checks, flags, wipes)', () => {
    convergence(150, (i, rand) => () => NOW + Math.floor(rand() * 3));
  });

  test('two devices that change the same timer, queued task or settings with the same change time end up agreeing',
    () => {
      const store = {};
      const phone = M.emptyState(); // its clock is seven minutes fast
      const laptop = M.emptyState();
      const tablet = M.emptyState();
      const fast = NOW + 7 * MIN;
      M.setActive(phone, 'task', { id: 't_1', desc: 'Essay', start: fast, pausedAt: null, pausedMs: 0 }, fast);
      M.setPlan(phone, { desc: 'Lab report' }, fast);
      M.setSettings(phone, { sound: false }, fast);
      settle([phone, laptop, tablet], store);
      // Inside those seven minutes, before they sync again, the laptop and the tablet each change all three.
      M.setActive(laptop, 'task', null, NOW + MIN);
      M.setPlan(laptop, null, NOW + MIN);
      M.setSettings(laptop, { motion: false }, NOW + MIN);
      M.setActive(tablet, 'task', { id: 't_1', desc: 'Essay', start: fast, pausedAt: NOW + 2 * MIN, pausedMs: 0 }, NOW + 2 * MIN);
      M.setPlan(tablet, { desc: 'Reading' }, NOW + 2 * MIN);
      M.setSettings(tablet, { haptics: false }, NOW + 2 * MIN);
      // Each stamped its changes "the phone's time + 1", so the two sets of changes carry the same times.
      assert.notEqual(settle([phone, laptop, tablet], store), -1);
      assert.deepEqual(json(tablet.active), json(laptop.active), 'the task timer');
      assert.deepEqual(tablet.plan, laptop.plan, 'the queued task');
      assert.deepEqual(tablet.settings, laptop.settings, 'the settings');
      assert.deepEqual(snapshot(phone), snapshot(laptop));
    });
});

describe('model: flags and wipeAll', () => {
  test('setFlag sets once; a second call changes nothing', () => {
    const s = M.emptyState();
    assert.equal(M.hasFlag(s, 'intro'), false);
    assert.deepEqual(M.setFlag(s, 'intro', NOW), ['meta']);
    assert.equal(M.hasFlag(s, 'intro'), true);
    const rev = s.rev;
    assert.deepEqual(M.setFlag(s, 'intro', NOW + HOUR), []);
    assert.equal(s.flags.intro, NOW);
    assert.equal(s.rev, rev);
    assert.equal(M.hasFlag(s, 'other'), false);
  });

  test('stampFlag moves the time whether or not the flag is set', () => {
    const s = M.emptyState();
    assert.deepEqual(M.stampFlag(s, 'dip:on', NOW), ['meta']);
    assert.equal(s.flags['dip:on'], NOW);
    assert.deepEqual(M.stampFlag(s, 'dip:on', NOW + HOUR), ['meta']);
    assert.equal(s.flags['dip:on'], NOW + HOUR);
    assert.equal(M.hasFlag(s, 'dip:on'), true);
  });

  test('flag changes replace the flags object instead of editing it', () => {
    const s = M.emptyState();
    const before = s.flags;
    M.setFlag(s, 'a', NOW);
    assert.notEqual(s.flags, before);
    assert.deepEqual(before, {});
  });

  test('wipeAll removes everything but the settings', () => {
    const s = populated();
    M.wipeAll(s, NOW);
    assert.deepEqual(M.tasks(s), []);
    assert.deepEqual(M.focusRuns(s), []);
    assert.deepEqual(M.habits(s), []);
    assert.deepEqual(M.activeHabits(s), []);
    assert.deepEqual(M.checks(s), []);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 0);
    assert.equal(s.plan, null);
    assert.equal(s.planU, NOW);
    assert.deepEqual(s.active, { task: null, taskU: NOW, focus: null, focusU: NOW });
    assert.deepEqual(s.settings, { sound: false, haptics: true, motion: true }, 'settings are kept');
    assert.equal(s.settingsU, NOW - 8 * DAY);
    assert.equal(s.flags.wipedAt, NOW);
    assertSound(s);
  });

  test('wipeAll removes the records outright: no tombstones, and no task or habit words', () => {
    const s = populated();
    M.wipeAll(s, NOW);
    // The watermark says they are gone; nothing has to stay behind to say it.
    assert.equal(s.log.size, 0);
    assert.equal(s.habits.size, 0);
    assert.equal(s.checks.size, 0);
    assert.deepEqual(M.docIds(s), ['active', 'meta']);
    assert.deepEqual(M.docBody(s, 'meta').habits, []);
    const text = JSON.stringify(M.exportAll(s, 0));
    for (const word of ['Stats problem set', 'Read econ', 'Gym', 'Stats lecture', 'History essay', 'Chem lab']) {
      assert.ok(!text.includes(word), `"${word}" is still stored`);
    }
    for (const id of ['t_1', 't_2', 'f_1', 't_gone', 'h_gym', 'h_gone', 't_run']) {
      assert.ok(!text.includes(id), `"${id}" is still stored`);
    }
  });

  test('the watermark is later than everything that existed, whatever this clock says', () => {
    // Each of these was last changed by a device whose clock is a day fast, and then synced here.
    const ahead = NOW + DAY;
    const cases = {
      'a record': (s) => M.putRec(s, task('t_fast', NOW - HOUR), ahead),
      'a deleted record': (s) => M.removeRec(s, 't_1', ahead),
      'a habit': (s) => M.putHabit(s, habit('h_fast'), ahead),
      'a deleted habit': (s) => M.removeHabit(s, 'h_gym', ahead),
      'a ticked box': (s) => M.setCheck(s, 'h_gym', TODAY, 1, ahead),
      'a cleared box': (s) => M.setCheck(s, 'h_gym', '2026-11-16', 0, ahead),
      'the task timer': (s) => M.setActive(s, 'task', { id: 't_fast', start: NOW }, ahead),
      'the focus timer': (s) => M.setActive(s, 'focus', { id: 'f_fast', start: NOW }, ahead),
      'the queued task': (s) => M.setPlan(s, { desc: 'Fast' }, ahead),
    };
    for (const [what, make] of Object.entries(cases)) {
      const s = populated();
      make(s);
      const other = M.emptyState();
      pull(other, s); // another device holds the same
      M.wipeAll(s, NOW);
      assert.equal(s.flags.wipedAt, ahead + 1, what);
      assert.equal(s.log.size + s.habits.size + s.checks.size, 0, what);
      assert.deepEqual(s.active, { task: null, taskU: ahead + 1, focus: null, focusU: ahead + 1 }, what);
      assert.deepEqual([s.plan, s.planU], [null, ahead + 1], what);
      // The other device loses it too, and cannot hand it back.
      pull(other, s);
      assert.equal(other.log.size + other.habits.size + other.checks.size, 0, what);
      assert.deepEqual([other.active.task, other.active.focus, other.plan], [null, null, null], what);
      assert.equal(pull(s, other).changed, false, what);
      assert.equal(s.log.size + s.habits.size + s.checks.size, 0, what);
    }
    // A second wipe always moves the watermark on, even in the same millisecond or on a clock set back.
    const s = populated();
    M.setActive(s, 'focus', { id: 'f_fast', start: NOW }, NOW + 2 * DAY);
    M.wipeAll(s, NOW);
    assert.equal(s.flags.wipedAt, NOW + 2 * DAY + 1);
    M.wipeAll(s, NOW);
    assert.equal(s.flags.wipedAt, NOW + 2 * DAY + 2);
    const t = M.emptyState();
    M.wipeAll(t, NOW);
    M.wipeAll(t, NOW);
    assert.equal(t.flags.wipedAt, NOW + 1);
    M.wipeAll(t, NOW - DAY);
    assert.equal(t.flags.wipedAt, NOW + 2);
  });

  test('wipeAll names every document it changed, and saving those is enough', () => {
    const s = populated();
    const store = {};
    settle([s], store);
    const idsBefore = M.docIds(s);
    const { result: dirty, changed } = docsChangedBy(s, () => M.wipeAll(s, NOW));
    assert.deepEqual([...dirty].sort(), idsBefore, 'every document that held something is to be rewritten');
    assert.deepEqual(changed, idsBefore);
    for (const id of dirty) store[id] = json(M.docBody(s, id));
    assert.deepEqual(syncWithStore(s, store), { changed: false, wrote: [] });
    for (const [id, body] of Object.entries(store)) assert.deepEqual(body.items || [], [], id);
    assert.deepEqual(store.meta.habits, []);
  });

  test('wipeAll on an empty state is harmless', () => {
    const s = M.emptyState();
    assert.deepEqual(M.wipeAll(s, NOW).sort(), ['active', 'meta']);
    assert.deepEqual(M.tasks(s), []);
    assert.equal(s.flags.wipedAt, NOW);
    assert.deepEqual(M.docIds(s), ['active', 'meta']);
  });

  test('after a wipe every new change is stamped after the watermark, even on a clock that is behind it', () => {
    const s = populated();
    M.wipeAll(s, NOW + 10 * MIN); // wiped by a device whose clock is ten minutes fast
    const W = s.flags.wipedAt;
    assert.equal(W, NOW + 10 * MIN);
    // One real minute later, on a clock that is right:
    const t = NOW + MIN;
    M.putRec(s, task('t_after', t - 30 * MIN), t);
    M.putHabit(s, habit('h_after'), t);
    M.setCheck(s, 'h_after', TODAY, 1, t);
    M.setPlan(s, { desc: 'Next' }, t);
    M.setActive(s, 'focus', { id: 'f_after', start: t }, t);
    assert.deepEqual(M.setFlag(s, 'intro', t), ['meta']);
    assert.equal(s.log.get('t_after').u, W + 1);
    assert.equal(s.habits.get('h_after').u, W + 1);
    assert.deepEqual(s.checks.get('h_after@' + TODAY), { id: 'h_after@' + TODAY, habit: 'h_after', day: TODAY, v: 1, at: t, on: T.dayKey(t), u: W + 1 });
    assert.equal(s.planU, W + 1);
    assert.equal(s.active.focusU, W + 1);
    assert.equal(M.hasFlag(s, 'intro'), true);
    assert.deepEqual(M.setFlag(s, 'intro', t + MIN), [], 'and it holds');
    assertSound(s);
    // None of it is swept when the watermark comes round again from the store.
    const before = snapshot(s);
    const wiper = M.emptyState();
    M.wipeAll(wiper, W);
    assert.equal(pull(s, wiper).changed, false);
    assert.deepEqual(snapshot(s), before);
    // And a device that has only the watermark takes all of it.
    pull(wiper, s);
    assert.deepEqual(M.tasks(wiper).map((r) => r.id), ['t_after']);
    assert.deepEqual(M.habits(wiper).map((h) => h.id), ['h_after']);
    assert.equal(M.checkValue(wiper, 'h_after', TODAY), 1);
    assert.deepEqual(wiper.plan, { desc: 'Next' });
    assert.equal(wiper.active.focus.id, 'f_after');
    assert.equal(M.hasFlag(wiper, 'intro'), true);
  });

  test('a flag set before a wipe counts as unset; one set after counts', () => {
    const s = M.emptyState();
    M.setFlag(s, 'intro', NOW - DAY);
    M.stampFlag(s, 'dip:on', NOW - HOUR);
    assert.ok(M.hasFlag(s, 'intro') && M.hasFlag(s, 'dip:on'));
    M.wipeAll(s, NOW);
    assert.equal(M.hasFlag(s, 'intro'), false);
    assert.equal(M.hasFlag(s, 'dip:on'), false);
    assert.equal(M.hasFlag(s, 'wipedAt'), false, 'the wipe marker is not itself a flag');
    // It can be set again, and then it holds.
    assert.deepEqual(M.setFlag(s, 'intro', NOW + MIN), ['meta']);
    assert.equal(M.hasFlag(s, 'intro'), true);
    assert.deepEqual(M.setFlag(s, 'intro', NOW + 2 * MIN), []);
    assert.equal(M.hasFlag(s, 'dip:on'), false);
  });

  test('a second wipe unsets flags set since the first', () => {
    const s = M.emptyState();
    M.wipeAll(s, NOW);
    M.setFlag(s, 'intro', NOW + MIN);
    M.wipeAll(s, NOW + HOUR);
    assert.equal(M.hasFlag(s, 'intro'), false);
    assert.equal(s.flags.wipedAt, NOW + HOUR);
  });

  test('a wipe on one device removes the records on another after a merge', () => {
    const a = populated();
    const b = M.emptyState();
    pull(b, a);
    M.setSettings(b, { haptics: false }, NOW - 6 * DAY); // b's own, newer setting
    assert.ok(M.tasks(b).length > 0 && M.habits(b).length > 0 && M.checks(b).length > 0 && b.active.task && b.plan);
    M.wipeAll(a, NOW);
    assert.deepEqual(pull(b, a), { changed: true, ahead: true });
    assert.deepEqual(M.tasks(b), []);
    assert.deepEqual(M.focusRuns(b), []);
    assert.deepEqual(M.habits(b), []);
    assert.deepEqual(M.checks(b), []);
    assert.equal(b.active.task, null);
    assert.equal(b.plan, null);
    assert.equal(M.hasFlag(b, 'tip:home'), false);
    assert.equal(b.settings.haptics, false, 'the other device keeps its settings');
    // And b cannot bring anything back to a.
    pull(a, b);
    assert.deepEqual(M.tasks(a), []);
    assert.deepEqual(M.habits(a), []);
    assert.deepEqual(M.checks(a), []);
  });

  test('a wipe reaches the other device through the store too, and stays wiped', () => {
    const a = populated();
    const b = M.emptyState();
    const store = {};
    settle([a, b], store);
    M.wipeAll(a, NOW);
    assert.notEqual(settle([a, b], store), -1);
    assert.deepEqual(M.tasks(b), []);
    assert.deepEqual(M.habits(b), []);
    assert.deepEqual(M.checks(b), []);
    assert.equal(b.log.size + b.habits.size + b.checks.size, 0, 'the other device holds no tombstones either');
    assert.equal(b.flags.wipedAt, NOW);
    assert.deepEqual(snapshot(b), snapshot(a));
    const fresh = M.emptyState();
    syncWithStore(fresh, store);
    assert.deepEqual(M.tasks(fresh), []);
    assert.deepEqual(M.habits(fresh), []);
    assert.equal(M.hasFlag(fresh, 'tip:home'), false);
    // A device that was away the whole time and comes back with its old copy does not undo it.
    const away = M.emptyState();
    M.loadAll(away, json(M.exportAll(populated(), 0)));
    assert.equal(M.tasks(away).length, 2);
    assert.notEqual(settle([away, a, b], store), -1);
    for (const s of [away, a, b]) assert.equal(s.log.size + s.habits.size + s.checks.size, 0);
    for (const [id, body] of Object.entries(store)) assert.deepEqual(body.items || [], [], id);
  });

  test('flags across devices: set before the other device\'s wipe is unset, set after it is kept', () => {
    const a = M.emptyState();
    const b = M.emptyState();
    M.setFlag(b, 'early', NOW - HOUR); // b never synced this before the wipe
    M.wipeAll(a, NOW);
    M.setFlag(b, 'late', NOW + HOUR); // b had not heard of the wipe yet
    pull(a, b);
    pull(b, a);
    for (const s of [a, b]) {
      assert.equal(M.hasFlag(s, 'early'), false);
      assert.equal(M.hasFlag(s, 'late'), true);
    }
  });

  test('work done on another device after the wipe is kept', () => {
    const a = populated();
    const b = M.emptyState();
    pull(b, a);
    M.wipeAll(a, NOW);
    M.putRec(b, task('t_after', NOW + HOUR), NOW + 2 * HOUR);
    M.setCheck(b, 'h_gym', '2026-11-18', 1, NOW + 2 * HOUR);
    pull(a, b);
    pull(b, a);
    assert.deepEqual(M.tasks(a).map((r) => r.id), ['t_after']);
    assert.deepEqual(M.tasks(b).map((r) => r.id), ['t_after']);
    assert.equal(M.checkValue(a, 'h_gym', '2026-11-18'), 1);
  });

  test('a wipe also removes what another device made before it and had not synced yet', () => {
    const a = populated();
    const b = M.emptyState();
    const store = {};
    settle([a, b], store);
    // Offline on b, an hour before the wipe:
    M.putRec(b, task('t_offline', NOW - 2 * HOUR), NOW - HOUR);
    M.putRec(b, focus('f_offline', NOW - 20 * DAY), NOW - HOUR); // in a week the store has no document for
    M.putHabit(b, habit('h_offline', { name: 'Seminar' }), NOW - HOUR);
    M.setCheck(b, 'h_offline', '2026-11-18', 1, NOW - HOUR);
    M.setCheck(b, 'h_offline', '2026-10-05', 1, NOW - HOUR); // in a month the store has no document for
    M.setPlan(b, { desc: 'Offline plan' }, NOW - HOUR);
    M.setActive(b, 'focus', { id: 'f_running', start: NOW - HOUR }, NOW - HOUR);
    // "Delete everything, on every device" on a:
    M.wipeAll(a, NOW);
    assert.notEqual(settle([a, b], store), -1);
    for (const [name, s] of [['the device that wiped', a], ['the other device', b]]) {
      assert.deepEqual(M.tasks(s).map((r) => r.id), [], `tasks on ${name}`);
      assert.deepEqual(M.focusRuns(s).map((r) => r.id), [], `focus runs on ${name}`);
      assert.deepEqual(M.habits(s).map((h) => h.id), [], `habits on ${name}`);
      assert.deepEqual(M.checks(s).map((c) => c.id), [], `checks on ${name}`);
      assert.equal(s.log.size + s.habits.size + s.checks.size, 0, `nothing is held on ${name}, not even tombstones`);
      assert.equal(s.plan, null, `queued task on ${name}`);
      assert.deepEqual([s.active.task, s.active.focus], [null, null], `timers on ${name}`);
      assert.deepEqual(M.docIds(s), ['active', 'meta'], name);
    }
    assert.deepEqual(snapshot(a), snapshot(b));
    // Nothing is left in the store, and a device that signs in later starts empty.
    for (const [id, body] of Object.entries(store)) assert.deepEqual(body.items || [], [], id);
    assert.deepEqual(store.meta.habits, []);
    assert.equal(store.meta.plan, null);
    assert.deepEqual([store.active.task, store.active.focus], [null, null]);
    const fresh = M.emptyState();
    syncWithStore(fresh, store);
    assert.equal(fresh.log.size + fresh.habits.size + fresh.checks.size, 0);
    assert.deepEqual(snapshot(fresh), snapshot(a));
  });

  test('a wipe keeps deleted what was already deleted, even if another device edited it in between', () => {
    const a = M.emptyState();
    const b = M.emptyState();
    const store = {};
    M.putRec(a, task('t_1', NOW - DAY), NOW - DAY + HOUR);
    M.setCheck(a, 'h_gym', '2026-11-17', 1, NOW - DAY);
    settle([a, b], store);
    M.removeRec(a, 't_1', NOW - 3 * HOUR);
    M.setCheck(a, 'h_gym', '2026-11-17', 0, NOW - 3 * HOUR);
    // b, offline, touched both two hours before the wipe.
    M.putRec(b, task('t_1', NOW - DAY, { desc: 'renamed' }), NOW - 2 * HOUR);
    M.setCheck(b, 'h_gym', '2026-11-17', 1, NOW - 2 * HOUR);
    M.wipeAll(a, NOW);
    assert.notEqual(settle([a, b], store), -1);
    for (const s of [a, b]) {
      assert.deepEqual(M.tasks(s).map((r) => r.id), []);
      assert.deepEqual(M.checks(s).map((c) => c.id), []);
    }
    assert.deepEqual(snapshot(a), snapshot(b));
  });

  test('a record changed at or before the watermark is dead wherever it turns up, and its document is to be rewritten', () => {
    const s = M.emptyState();
    M.wipeAll(s, NOW);
    const start = NOW - DAY;
    const bucket = M.logBucket({ start });
    const atTheMark = { ...task('t_at', start), u: NOW };
    const before = { ...focus('f_before', start), u: NOW - HOUR };
    const tomb = { id: 't_tomb', kind: 'task', start, u: NOW - 1, del: 1 };
    const noStamp = task('t_nostamp', start);
    const after = { ...task('t_after', start), u: NOW + 1 };
    const rev = s.rev;
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [atTheMark, before, tomb, noStamp] }), { changed: false, ahead: true });
    assert.equal(s.log.size, 0);
    assert.equal(s.rev, rev);
    assert.deepEqual(M.docBody(s, bucket).items, [], 'what is written back has none of them');
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [atTheMark, after] }), { changed: true, ahead: true });
    assert.deepEqual([...s.log.keys()], ['t_after']);
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [after] }), { changed: false, ahead: false });

    // Habits, with the watermark arriving in the same document: the flags are read first.
    const h = M.emptyState();
    const dead = [{ ...habit('h_at'), u: NOW }, { id: 'h_tomb', u: NOW - 5, del: 1 }];
    const metaWith = (habits) => ({ flags: { wipedAt: NOW }, habits, plan: null, planU: NOW });
    assert.deepEqual(M.mergeDoc(h, 'meta', json(metaWith(dead))), { changed: true, ahead: true }, 'the document lists dead habits, so it is to be rewritten');
    assert.equal(h.habits.size, 0);
    assert.deepEqual(M.mergeDoc(h, 'meta', json(metaWith([]))), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(h, 'meta', json(metaWith([...dead, { ...habit('h_after'), u: NOW + 1 }]))), { changed: true, ahead: true });
    assert.deepEqual([...h.habits.keys()], ['h_after']);
    assert.deepEqual(M.mergeDoc(h, 'meta', json(M.docBody(h, 'meta'))), { changed: false, ahead: false });

    // Checks.
    const tick = (day, u) => ({ id: `h_gym@${day}`, habit: 'h_gym', day, v: 1, at: u, u });
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [tick('2026-11-16', NOW), tick('2026-11-17', NOW - DAY)] }), { changed: false, ahead: true });
    assert.equal(s.checks.size, 0);
    assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [tick('2026-11-16', NOW), tick('2026-11-18', NOW + 1)] }), { changed: true, ahead: true });
    assert.deepEqual([...s.checks.keys()], ['h_gym@2026-11-18']);

    // Running timers and the queued task.
    const t = M.emptyState();
    M.wipeAll(t, NOW);
    const stale = { task: { id: 't_old', start: NOW - HOUR }, taskU: NOW - 1, focus: { id: 'f_new', start: NOW + 5 }, focusU: NOW + 5 };
    assert.deepEqual(M.mergeDoc(t, 'active', stale), { changed: true, ahead: true });
    assert.equal(t.active.task, null);
    assert.equal(t.active.focus.id, 'f_new');
    assert.deepEqual(M.mergeDoc(t, 'meta', { flags: { wipedAt: NOW }, plan: { desc: 'old' }, planU: NOW - 1 }), { changed: false, ahead: true });
    assert.equal(t.plan, null);
    assert.deepEqual(M.mergeDoc(t, 'meta', { flags: { wipedAt: NOW }, plan: { desc: 'new' }, planU: NOW + 1 }), { changed: true, ahead: false });
    assert.deepEqual(t.plan, { desc: 'new' });
  });

  test('merging a meta document that carries a newer watermark sweeps this device', () => {
    const b = populated(); // everything in it was last changed before NOW
    M.putRec(b, task('t_late', NOW + HOUR), NOW + 2 * HOUR); // made after the wipe
    M.setCheck(b, 'h_gym', '2026-11-18', 1, NOW + 2 * HOUR);
    const rev = b.rev;
    const wiper = M.emptyState();
    M.wipeAll(wiper, NOW);
    const res = M.mergeDoc(b, 'meta', json(M.docBody(wiper, 'meta')));
    assert.deepEqual(res, { changed: true, ahead: true });
    assert.ok(b.rev > rev);
    assert.deepEqual([...b.log.keys()], ['t_late'], 'older records are gone, tombstones too');
    assert.equal(b.habits.size, 0);
    assert.deepEqual([...b.checks.keys()], ['h_gym@2026-11-18']);
    assert.deepEqual(M.tasks(b).map((r) => r.id), ['t_late'], 'the read lists follow');
    assert.deepEqual(b.active, { task: null, taskU: NOW, focus: null, focusU: NOW });
    assert.equal(b.plan, null);
    assert.equal(b.planU, NOW);
    assert.equal(M.hasFlag(b, 'tip:home'), false);
    assert.deepEqual(b.settings, { sound: false, haptics: true, motion: true }, 'settings are kept');
    assert.equal(b.settingsU, NOW - 8 * DAY);
    assertSound(b);
    // The same document again does nothing more.
    const snap = snapshot(b);
    assert.equal(M.mergeDoc(b, 'meta', json(M.docBody(wiper, 'meta'))).changed, false);
    assert.deepEqual(snapshot(b), snap);
    // An older watermark than the one held sweeps nothing.
    const early = M.emptyState();
    M.wipeAll(early, NOW - DAY);
    assert.equal(M.mergeDoc(b, 'meta', json(M.docBody(early, 'meta'))).changed, false);
    assert.equal(b.flags.wipedAt, NOW);
    assert.deepEqual(snapshot(b), snap);
  });

  test('the outcome of a wipe does not depend on which document a device reads first', () => {
    const a = populated();
    const docs = {}; // the store
    settle([a], docs);
    const stale = json(M.exportAll(a, 0)); // what another device still holds
    M.wipeAll(a, NOW);
    M.putRec(a, task('t_a_after', NOW + HOUR), NOW + 2 * HOUR);
    settle([a], docs);
    const ids = Object.keys(docs);
    const make = () => {
      const b = M.emptyState();
      M.loadAll(b, json(stale));
      M.putRec(b, task('t_offline', NOW - 2 * HOUR), NOW - HOUR); // before the wipe, never synced
      M.setActive(b, 'focus', { id: 'f_offline', start: NOW - HOUR }, NOW - HOUR);
      M.putRec(b, task('t_b_after', NOW + HOUR), NOW + 3 * HOUR); // after it
      M.setPlan(b, { desc: 'Made after the wipe' }, NOW + 3 * HOUR);
      return b;
    };
    const permutations = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));
    // Rotations of the full list, and every order of meta, active, one log and one checks document.
    const core = ['meta', 'active', ids.find((id) => id.startsWith('log-')), ids.find((id) => id.startsWith('checks-'))];
    const orders = [
      ...ids.map((_, i) => [...ids.slice(i), ...ids.slice(0, i)]),
      ...permutations(core).map((firstFour) => [...firstFour, ...ids.filter((id) => !core.includes(id))]),
    ];
    let expected = null;
    for (const order of orders) {
      const b = make();
      for (const id of order) M.mergeDoc(b, id, json(docs[id]));
      assert.deepEqual(M.tasks(b).map((r) => r.id).sort(), ['t_a_after', 't_b_after'], order.join(' '));
      assert.equal(b.habits.size + b.checks.size, 0, order.join(' '));
      assert.deepEqual([b.active.task, b.active.focus], [null, null], order.join(' '));
      assert.deepEqual(b.plan, { desc: 'Made after the wipe' }, order.join(' '));
      assertSound(b, order.join(' '));
      expected = expected || snapshot(b);
      assert.deepEqual(snapshot(b), expected, order.join(' '));
    }
    assert.ok(orders.length >= 24);
  });

  test('a flag stamped by a faster clock is still unset by a wipe on this device',
    () => {
      const s = M.emptyState();
      M.setFlag(s, 'intro', NOW + 10 * MIN); // set on a device whose clock is ten minutes fast, then synced here
      M.wipeAll(s, NOW);
      assert.equal(M.hasFlag(s, 'intro'), false, `wipedAt = NOW + ${s.flags.wipedAt - NOW}, intro = NOW + ${s.flags.intro - NOW}`);
    });
});

// ---------------------------------------------------------------- saved copies and backups
//
// The same export object is read in two ways:
//   loadAll    a saved copy (this device's cache, another tab): a faithful
//              merge, deletions, running timers and the watermark included.
//   importAll  a backup file: it only ever adds.

/** Things that are not a Ghost Lap export. */
const NOT_EXPORTS = [
  null, undefined, 0, 5, '', 'ghost-lap', true, [], [1, 2], {}, { app: 'ghost-lap' }, { app: 'ghost-lap', docs: null },
  { app: 'ghost-lap', docs: 'x' }, { app: 'ghost-lap', docs: 7 }, { app: 'other-app', docs: {} }, { docs: { meta: {} } },
];

/** An export whose documents hold usable records under names the model does not use. */
function misnamedExport() {
  const rec = { ...task('t_1', NOW - HOUR), u: NOW };
  const h = { ...habit('h_gym'), u: NOW };
  const c = { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 1, at: NOW, u: NOW };
  const meta = { habits: [h], settings: { sound: false }, settingsU: NOW, flags: { intro: NOW, wipedAt: NOW + DAY }, plan: { desc: 'x' }, planU: NOW };
  const active = { task: { id: 't_run', start: NOW }, taskU: NOW, focus: { id: 'f_run', start: NOW }, focusU: NOW };
  return {
    app: 'ghost-lap',
    v: 1,
    docs: {
      bogus: { items: [rec] },
      'meta ': meta,
      Meta: meta,
      'meta-2': meta,
      active2: active,
      ' active': active,
      logs: { items: [rec] },
      log: { items: [rec] },
      'log-': { items: [rec] },
      'log-w1 ': { items: [rec] },
      'log-w1/x': { items: [rec] },
      'log-w1.bak': { items: [rec] },
      checks: { items: [c] },
      'checks-26': { items: [c] },
      'checks-2026-1': { items: [c] },
      'checks-202611': { items: [c] },
      'checks-2026-11-18': { items: [c] },
      'checks-2026-11 ': { items: [c] },
    },
  };
}

/** An export as the first layout wrote it: a log document a month, a checks document a year, no `at`. */
function oldLayoutExport() {
  const rec = { ...task('t_1', NOW - DAY), u: NOW - DAY + HOUR };
  const run = { ...focus('f_1', NOW - 40 * DAY), u: NOW - 40 * DAY + HOUR };
  const gone = { id: 't_gone', kind: 'task', start: NOW - 5 * DAY, u: NOW - 4 * DAY, del: 1 };
  const nov = { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, u: NOW - DAY };
  const jan = { id: 'h_gym@2026-01-05', habit: 'h_gym', day: '2026-01-05', v: 2, u: NOW - 300 * DAY };
  const lastYear = { id: 'h_gym@2025-12-31', habit: 'h_gym', day: '2025-12-31', v: 1, u: NOW - 320 * DAY };
  return {
    app: 'ghost-lap',
    v: 1,
    exportedAt: NOW,
    docs: {
      active: { v: 1, task: null, taskU: 0, focus: null, focusU: 0 },
      'checks-2025': { v: 1, items: [lastYear] },
      'checks-2026': { v: 1, items: [jan, nov] },
      'log-2026-10': { v: 1, items: [run] },
      'log-2026-11': { v: 1, items: [rec, gone] },
      meta: { v: 1, habits: [{ ...habit('h_gym'), u: NOW - 30 * DAY }], settings: { sound: true, haptics: true, motion: true }, settingsU: 0, flags: {}, plan: null, planU: 0 },
    },
  };
}

describe('model: exportAll', () => {
  test('an export is a labelled set of every document', () => {
    const s = populated();
    const backup = M.exportAll(s, NOW);
    assert.equal(backup.app, 'ghost-lap');
    assert.equal(backup.v, M.SCHEMA);
    assert.equal(backup.exportedAt, NOW);
    assert.deepEqual(Object.keys(backup.docs).sort(), M.docIds(s));
    for (const id of M.docIds(s)) assert.deepEqual(json(backup.docs[id]), json(M.docBody(s, id)), id);
    // The cache is not part of a backup.
    M.tasks(s);
    assert.ok(!JSON.stringify(M.exportAll(s, NOW)).includes('_cache'));
  });

  test('an empty state exports, loads and imports as nothing', () => {
    const backup = json(M.exportAll(M.emptyState(), NOW));
    assert.deepEqual(Object.keys(backup.docs).sort(), ['active', 'meta']);
    const s = M.emptyState();
    assert.deepEqual(M.loadAll(s, json(backup)), []);
    assert.deepEqual(M.importAll(s, json(backup), NOW), []);
    assert.equal(s.rev, 0);
  });
});

describe('model: loadAll (a saved copy: the cache, another tab)', () => {
  test('round trip through JSON into an empty state gives back the same data', () => {
    const src = populated();
    const copy = JSON.parse(JSON.stringify(M.exportAll(src, NOW)));
    const dst = M.emptyState();
    const changed = M.loadAll(dst, copy);
    assert.deepEqual([...changed].sort(), M.docIds(src));
    assert.deepEqual(snapshot(dst), snapshot(src));
    assert.deepEqual(M.tasks(dst), M.tasks(src));
    assert.deepEqual(M.focusRuns(dst), M.focusRuns(src));
    assert.deepEqual(M.habits(dst), M.habits(src));
    assert.deepEqual(json(byId(M.checks(dst))), json(byId(M.checks(src))));
    assert.deepEqual(dst.settings, src.settings);
    assert.equal(dst.settingsU, src.settingsU);
    assert.deepEqual(dst.plan, src.plan);
    assert.deepEqual(dst.active, src.active);
    assert.equal(M.hasFlag(dst, 'tip:home'), true);
    assert.equal(dst.log.get('t_gone').del, 1, 'tombstones travel in the copy');
    assert.equal(dst.habits.get('h_gone').del, 1);
    assert.equal(dst.checks.get('h_class@2026-11-18').v, 0, 'so do cleared checks');
    // A copy of the copy is the same copy, and loads to the same data again.
    const second = M.emptyState();
    M.loadAll(second, JSON.parse(JSON.stringify(M.exportAll(dst, NOW))));
    assert.deepEqual(snapshot(second), snapshot(src));
  });

  test('loading the same copy twice changes nothing', () => {
    const copy = json(M.exportAll(populated(), NOW));
    const s = M.emptyState();
    M.loadAll(s, json(copy));
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.loadAll(s, json(copy)), []);
    assert.deepEqual(M.loadAll(s, json(copy)), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('loading a state\'s own copy changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.loadAll(s, json(M.exportAll(s, NOW))), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('loading is a merge: what is only here stays, what is newer here stays', () => {
    const src = populated();
    const copy = json(M.exportAll(src, NOW));
    const s = M.emptyState();
    M.putRec(s, task('t_local', NOW - HOUR), NOW);
    M.putRec(s, task('t_2', NOW - 2 * DAY, { desc: 'edited here, later' }), NOW + HOUR);
    M.putHabit(s, habit('h_local', { order: 9 }), NOW);
    M.setCheck(s, 'h_local', TODAY, 1, NOW);
    M.setSettings(s, { haptics: false }, NOW + HOUR);
    const changed = M.loadAll(s, copy);
    assert.ok(changed.length > 0);
    assert.deepEqual(M.tasks(s).map((r) => r.id).sort(), ['t_1', 't_2', 't_local']);
    assert.equal(s.log.get('t_2').desc, 'edited here, later');
    assert.ok(M.habits(s).some((h) => h.id === 'h_local') && M.habits(s).some((h) => h.id === 'h_gym'));
    assert.equal(M.checkValue(s, 'h_local', TODAY), 1);
    assert.deepEqual(s.settings, { sound: true, haptics: false, motion: true }, 'newer local settings win');
    // Unlike a restored backup, the copy's running timer, queued task, deletions and flags are all taken.
    assert.equal(s.active.task.id, 't_run');
    assert.deepEqual(s.plan, { desc: 'History essay draft' });
    assert.equal(s.log.get('t_gone').del, 1);
    assert.equal(M.hasFlag(s, 'tip:home'), true);
  });

  test('another tab: its delete, cleared box, removed habit, stopped and started timers and queued task all arrive', () => {
    const other = populated();
    const s = M.emptyState();
    M.loadAll(s, json(M.exportAll(other, 0)));
    M.removeRec(other, 't_2', NOW);
    M.setCheck(other, 'h_gym', '2026-11-16', 0, NOW);
    M.removeHabit(other, 'h_class', NOW);
    M.setActive(other, 'task', null, NOW);
    M.setActive(other, 'focus', { id: 'f_run', start: NOW, target: null }, NOW);
    M.setPlan(other, null, NOW);
    M.setFlag(other, 'intro', NOW);
    const changed = M.loadAll(s, json(M.exportAll(other, NOW)));
    assert.deepEqual([...changed].sort(), ['active', 'checks-2026-11', M.logBucket({ start: NOW - 2 * DAY }), 'meta'].sort());
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1']);
    assert.equal(s.log.get('t_2').del, 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 0);
    assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_gym']);
    assert.equal(s.active.task, null);
    assert.equal(s.active.focus.id, 'f_run');
    assert.equal(s.plan, null);
    assert.equal(M.hasFlag(s, 'intro'), true);
    assert.deepEqual(snapshot(s), snapshot(other));
  });

  test('only the documents that changed the state are reported', () => {
    const src = populated();
    const dst = M.emptyState();
    M.loadAll(dst, json(M.exportAll(src, NOW)));
    M.putRec(src, task('t_new', NOW + HOUR), NOW + 2 * HOUR);
    assert.deepEqual(M.loadAll(dst, json(M.exportAll(src, NOW))), [M.logBucket({ start: NOW + HOUR })]);
    // A copy that is behind this state changes nothing, so nothing is reported.
    M.removeRec(dst, 't_new', NOW + 3 * HOUR);
    M.setCheck(dst, 'h_gym', TODAY, 1, NOW + 3 * HOUR);
    assert.deepEqual(M.loadAll(dst, json(M.exportAll(src, NOW))), []);
  });

  test('a copy saved before "erase everything" (an old cache, a tab left open) brings nothing back', () => {
    const s = populated();
    const old = json(M.exportAll(s, NOW - HOUR));
    M.wipeAll(s, NOW);
    const snap = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.loadAll(s, json(old)), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), snap);
    assert.equal(s.log.size + s.habits.size + s.checks.size, 0);
    assert.deepEqual([s.active.task, s.plan], [null, null]);
  });

  test('a copy that carries a newer watermark sweeps this state (the other tab erased everything)', () => {
    const s = populated();
    const other = M.emptyState();
    M.loadAll(other, json(M.exportAll(s, 0)));
    M.wipeAll(other, NOW);
    M.putRec(other, task('t_after', NOW + MIN), NOW + HOUR);
    const changed = M.loadAll(s, json(M.exportAll(other, NOW + HOUR)));
    assert.ok(changed.includes('meta'));
    assert.deepEqual([...s.log.keys()], ['t_after']);
    assert.equal(s.habits.size + s.checks.size, 0);
    assert.deepEqual([s.active.task, s.plan], [null, null]);
    assert.deepEqual(snapshot(s), snapshot(other));
  });

  test('the watermark in a copy applies to the records in it, wherever meta comes in the file', () => {
    // Put together by hand: it says everything up to NOW was erased, and still lists an older record.
    const start = NOW - DAY;
    const bucket = M.logBucket({ start });
    const log = { v: 1, items: [{ ...task('t_dead', start), u: NOW - HOUR }, { ...task('t_alive', start), u: NOW + HOUR }] };
    const checks = { v: 1, items: [{ id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, at: NOW - DAY, u: NOW - DAY }] };
    const active = { v: 1, task: { id: 't_run', start: NOW - HOUR }, taskU: NOW - HOUR, focus: null, focusU: 0 };
    const meta = { v: 1, habits: [], settings: { sound: true, haptics: true, motion: true }, settingsU: 0, flags: { wipedAt: NOW }, plan: null, planU: NOW };
    const orders = [
      { meta, active, 'checks-2026-11': checks, [bucket]: log },
      { active, 'checks-2026-11': checks, [bucket]: log, meta },
      { [bucket]: log, meta, 'checks-2026-11': checks, active },
    ];
    for (const docs of orders) {
      const s = M.emptyState();
      const changed = M.loadAll(s, json({ app: 'ghost-lap', v: 1, docs }));
      // The documents that hold only dead things did not change the state, so they are not reported.
      assert.deepEqual([...changed].sort(), [bucket, 'meta'].sort(), Object.keys(docs).join(' '));
      assert.deepEqual([...s.log.keys()], ['t_alive']);
      assert.equal(s.checks.size, 0);
      assert.deepEqual(s.active, { task: null, taskU: NOW, focus: null, focusU: NOW });
      assert.equal(s.flags.wipedAt, NOW);
      assertSound(s);
    }
  });

  test('a copy in the old layout (monthly log documents, yearly check documents) is still read', () => {
    const old = oldLayoutExport();
    const [rec, gone] = old.docs['log-2026-11'].items;
    const [run] = old.docs['log-2026-10'].items;
    const s = M.emptyState();
    const changed = M.loadAll(s, json(old));
    assert.deepEqual([...changed].sort(), ['checks-2025', 'checks-2026', 'log-2026-10', 'log-2026-11', 'meta']);
    assert.deepEqual(M.tasks(s), [rec]);
    assert.deepEqual(M.focusRuns(s), [run]);
    assert.deepEqual(s.log.get('t_gone'), gone, 'faithfully: the deletion too');
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_gym']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-01-05'), 2);
    assert.equal(M.checkValue(s, 'h_gym', '2025-12-31'), 1);
    // It is filed under the present names from then on.
    const present = ['active', 'checks-2025-12', 'checks-2026-01', 'checks-2026-11', M.logBucket(rec), M.logBucket(run), M.logBucket(gone), 'meta'];
    assert.deepEqual(M.docIds(s), [...new Set(present)].sort());
    assert.deepEqual(M.loadAll(s, json(old)), []);
    assertSound(s);
  });

  test('anything that is not a Ghost Lap export is refused with null and changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    for (const data of NOT_EXPORTS) assert.equal(M.loadAll(s, data), null, JSON.stringify(data));
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('documents with unknown names in a copy are skipped', () => {
    const s = M.emptyState();
    assert.deepEqual(M.loadAll(s, misnamedExport()), []);
    assert.deepEqual(snapshot(s), snapshot(M.emptyState()));
    assert.equal(s.rev, 0);
  });

  test('loadAll survives a copy whose documents are junk', () => {
    const s = populated();
    const before = snapshot(s);
    const data = {
      app: 'ghost-lap',
      docs: {
        meta: null, active: 5, 'log-w2968': [], 'log-w1': 'x', 'checks-2026-11': { items: 'x' }, 'checks-2027-01': { items: [null, {}, { id: 3 }] },
        'log-w2': { items: [[], [[]], 'x'] },
      },
    };
    assert.deepEqual(M.loadAll(s, data), []);
    assert.deepEqual(snapshot(s), before);
  });
});

// model.js: "Bring a backup file back in. This only ever adds ... Deletions
// recorded in the file, its running timers and its queued task are ignored,
// so importing never removes anything. Importing the same file twice changes
// nothing the second time. Returns the ids of the documents to save."
describe('model: importAll (restoring a backup file)', () => {
  const LATER = NOW + DAY; // when the file is brought back in

  test('into an empty state: every live task, focus run, habit and ticked box comes back, with a fresh change time', () => {
    const src = populated();
    const backup = json(M.exportAll(src, NOW));
    const dst = M.emptyState();
    const { result: dirty, changed } = docsChangedBy(dst, () => M.importAll(dst, json(backup), LATER));
    // What is restored is what the file holds, apart from the change time.
    assert.deepEqual(M.tasks(dst).map(strip), M.tasks(src).map(strip));
    assert.deepEqual(M.focusRuns(dst).map(strip), M.focusRuns(src).map(strip));
    assert.deepEqual(M.habits(dst).map(strip), M.habits(src).map(strip));
    assert.deepEqual(byId(M.checks(dst)).map(strip), byId(M.checks(src)).map(strip), 'a ticked box keeps the time it was ticked');
    assert.deepEqual(M.tasks(dst).map((r) => r.id), ['t_1', 't_2']);
    assert.deepEqual(M.focusRuns(dst).map((r) => r.id), ['f_1']);
    assert.deepEqual(M.habits(dst).map((h) => h.id), ['h_gym', 'h_class', 'h_old'], 'archived habits included');
    assert.equal(M.checks(dst).length, 4);
    for (const map of [dst.log, dst.habits, dst.checks]) for (const r of map.values()) assert.equal(r.u, LATER, r.id);
    // Deletions, cleared boxes, the running timer and the queued task are not part of a restore.
    assert.equal(dst.log.has('t_gone'), false);
    assert.equal(dst.habits.has('h_gone'), false);
    assert.equal(dst.checks.has('h_class@2026-11-18'), false);
    assert.deepEqual(dst.active, { task: null, taskU: 0, focus: null, focusU: 0 });
    assert.equal(dst.plan, null);
    assert.equal(dst.planU, 0);
    assert.equal(dst.flags.wipedAt, undefined);
    // Settings come with it, because none were ever set here.
    assert.deepEqual(dst.settings, src.settings);
    assert.equal(dst.settingsU, LATER);
    // The documents to save are exactly the ones that now hold something.
    assert.deepEqual([...dirty].sort(), M.docIds(dst).filter((id) => id !== 'active'));
    assert.deepEqual([...dirty].sort(), changed);
    assertSound(dst);
    // A backup of the restored copy restores to the same data again.
    const second = M.emptyState();
    M.importAll(second, json(M.exportAll(dst, LATER)), LATER + DAY);
    assert.deepEqual(M.tasks(second).map(strip), M.tasks(src).map(strip));
    assert.deepEqual(M.habits(second).map(strip), M.habits(src).map(strip));
    assert.deepEqual(byId(M.checks(second)).map(strip), byId(M.checks(src)).map(strip));
  });

  test('importing the same file twice adds nothing the second time', () => {
    const backup = json(M.exportAll(populated(), NOW));
    const s = M.emptyState();
    assert.ok(M.importAll(s, json(backup), LATER).length > 0);
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.importAll(s, json(backup), LATER), []);
    assert.deepEqual(M.importAll(s, json(backup), LATER + HOUR), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('importing a state\'s own backup adds nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.importAll(s, json(M.exportAll(s, NOW)), LATER), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('the file is not modified by an import', () => {
    const backup = json(M.exportAll(populated(), NOW));
    const copy = json(backup);
    const s = M.emptyState();
    M.putRec(s, task('t_local', NOW - HOUR), NOW);
    M.importAll(s, backup, LATER);
    assert.deepEqual(backup, copy);
  });

  test('what is only here stays, and of what is in both the newer version is kept', () => {
    const src = populated();
    const backup = json(M.exportAll(src, NOW));
    const s = M.emptyState();
    M.putRec(s, task('t_local', NOW - HOUR), NOW);
    M.putRec(s, task('t_2', NOW - 2 * DAY, { desc: 'edited here, later' }), NOW + HOUR);
    M.putRec(s, task('t_1', NOW - 9 * DAY, { desc: 'an older wording' }), NOW - 9 * DAY + MIN);
    M.putHabit(s, habit('h_local', { order: 9 }), NOW);
    M.putHabit(s, habit('h_class', { name: 'Renamed here, later', order: 1 }), NOW + HOUR);
    M.putHabit(s, habit('h_gym', { name: 'An older name' }), NOW - 31 * DAY);
    M.setCheck(s, 'h_local', TODAY, 1, NOW);
    M.setCheck(s, 'h_gym', '2026-11-16', 2, NOW + HOUR); // here: excused, later than the file's "done"
    M.setCheck(s, 'h_gym', '2026-11-17', 1, NOW - 2 * DAY); // here: done, earlier than the file's "excused"
    M.setCheck(s, 'h_class', '2026-11-17', 1, NOW - 5 * DAY); // the same value as the file, ticked earlier
    M.setSettings(s, { haptics: false }, NOW - 20 * DAY); // set here, before the file's settings were
    M.setPlan(s, { desc: 'Mine' }, NOW);
    const keptCheck = json(s.checks.get('h_class@2026-11-17'));
    const { result: dirty, changed } = docsChangedBy(s, () => M.importAll(s, json(backup), LATER));
    assert.deepEqual(M.tasks(s).map((r) => r.id).sort(), ['t_1', 't_2', 't_local']);
    assert.equal(s.log.get('t_2').desc, 'edited here, later');
    assert.equal(s.log.get('t_2').u, NOW + HOUR);
    assert.deepEqual(s.log.get('t_1'), { ...src.log.get('t_1'), u: LATER }, 'the newer version in the file replaces the older one here');
    assert.deepEqual(M.focusRuns(s).map((r) => r.id), ['f_1']);
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_gym', 'h_class', 'h_old', 'h_local']);
    assert.equal(s.habits.get('h_class').name, 'Renamed here, later');
    assert.equal(s.habits.get('h_gym').name, 'Gym');
    assert.equal(M.checkValue(s, 'h_local', TODAY), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 2);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 2);
    assert.deepEqual(json(s.checks.get('h_class@2026-11-17')), keptCheck, 'a box with the same value is left alone');
    assert.equal(M.checkValue(s, 'h_gym', '2025-12-31'), 1);
    assert.equal(M.checkValue(s, 'h_class', '2026-11-18'), 0);
    assert.deepEqual(s.settings, { sound: true, haptics: false, motion: true }, 'settings set here are kept, even older ones');
    assert.equal(s.settingsU, NOW - 20 * DAY);
    assert.deepEqual(s.plan, { desc: 'Mine' });
    assert.deepEqual([...dirty].sort(), changed, 'the documents named are the ones that changed');
    assert.ok(dirty.includes('meta') && dirty.includes('checks-2026-11') && dirty.includes('checks-2025-12'));
    assertSound(s);
  });

  test('a backup taken before "erase everything" can be restored afterwards', () => {
    const s = populated();
    const backup = json(M.exportAll(s, NOW - HOUR));
    M.wipeAll(s, NOW);
    assert.deepEqual(M.tasks(s), []);
    // Read as a saved copy it brings nothing back: everything in it is from before the watermark.
    assert.deepEqual(M.loadAll(s, json(backup)), []);
    assert.equal(s.log.size + s.habits.size + s.checks.size, 0);
    // Imported as a backup, everything live in it returns.
    const changed = M.importAll(s, json(backup), NOW + MIN);
    assert.notEqual(changed, null);
    assert.ok(changed.length > 0);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
    assert.deepEqual(M.focusRuns(s).map((r) => r.id), ['f_1']);
    assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_gym', 'h_class']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 2);
    for (const map of [s.log, s.habits, s.checks]) for (const r of map.values()) assert.equal(r.u, NOW + MIN, r.id);
    // The timer that was running and the queued task stay erased, and the watermark stands.
    assert.deepEqual([s.active.task, s.active.focus, s.plan], [null, null, null]);
    assert.equal(s.flags.wipedAt, NOW);
    assertSound(s);
    assert.deepEqual(M.importAll(s, json(backup), NOW + HOUR), [], 'and a second import adds nothing');
  });

  test('a restore after a wipe also works on a clock that is behind the watermark', () => {
    const s = populated();
    const backup = json(M.exportAll(s, NOW - HOUR));
    M.wipeAll(s, NOW + 10 * MIN); // erased by a device whose clock is ten minutes fast
    const W = s.flags.wipedAt;
    assert.ok(M.importAll(s, json(backup), NOW + MIN).length > 0);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
    for (const map of [s.log, s.habits, s.checks]) for (const r of map.values()) assert.equal(r.u, W + 1, r.id);
    assert.equal(s.checks.get('h_gym@2026-11-16').at, NOW - 2 * DAY, 'the time the box was ticked is the original one');
    assertSound(s);
    assert.deepEqual(M.importAll(s, json(backup), NOW + 2 * MIN), []);
  });

  test('records restored after a wipe reach the other devices and are not erased again', () => {
    const a = populated();
    const b = M.emptyState();
    const store = {};
    settle([a, b], store);
    const backup = json(M.exportAll(a, NOW - HOUR));
    M.wipeAll(a, NOW);
    settle([a, b], store);
    assert.equal(b.log.size + b.habits.size + b.checks.size, 0);
    // Restored on the other device, whose clock is a minute behind the one that wiped.
    const dirty = M.importAll(b, json(backup), NOW - MIN);
    assert.ok(dirty.length > 0);
    // Saving the documents importAll names is all it takes (it is what the app does).
    for (const id of dirty) store[id] = json(M.docBody(b, id));
    assert.deepEqual(syncWithStore(b, store), { changed: false, wrote: [] });
    assert.notEqual(settle([a, b], store), -1);
    for (const s of [a, b]) {
      assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
      assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_gym', 'h_class']);
      assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 1);
    }
    assert.deepEqual(snapshot(a), snapshot(b));
    // A third device that never heard of the wipe and still holds the originals ends the same.
    const c = M.emptyState();
    M.loadAll(c, json(backup));
    assert.equal(c.active.task.id, 't_run');
    assert.notEqual(settle([c, a, b], store), -1);
    assert.deepEqual(snapshot(c), snapshot(a));
    assert.deepEqual(M.tasks(c).map((r) => r.id), ['t_1', 't_2']);
    assert.equal(c.active.task, null, 'its copy of the erased timer is gone');
  });

  test('a record, habit or box deleted here comes back from a backup that still has it', () => {
    const s = populated();
    const backup = json(M.exportAll(s, NOW));
    M.removeRec(s, 't_2', NOW + HOUR);
    M.removeHabit(s, 'h_class', NOW + HOUR);
    M.setCheck(s, 'h_gym', '2026-11-16', 0, NOW + HOUR);
    // The clock at the time of the import is behind the times of those deletions.
    const { result: dirty, changed } = docsChangedBy(s, () => M.importAll(s, json(backup), NOW));
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
    assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_gym', 'h_class']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 1);
    // Each is stamped after the deletion it undoes, so a device that still holds the deletion takes it back too.
    assert.equal(s.log.get('t_2').u, NOW + HOUR + 1);
    assert.equal(s.habits.get('h_class').u, NOW + HOUR + 1);
    assert.deepEqual(s.checks.get('h_gym@2026-11-16'), { id: 'h_gym@2026-11-16', habit: 'h_gym', day: '2026-11-16', v: 1, at: NOW - 2 * DAY, on: '2026-11-16', u: NOW + HOUR + 1 });
    assert.deepEqual([...dirty].sort(), ['checks-2026-11', M.logBucket({ start: NOW - 2 * DAY }), 'meta'].sort());
    assert.deepEqual([...dirty].sort(), changed);
    // What the file itself holds as deleted stays deleted.
    assert.equal(s.log.get('t_gone').del, 1);
    assert.equal(s.habits.get('h_gone').del, 1);
    assert.equal(M.checkValue(s, 'h_class', '2026-11-18'), 0);
  });

  test('a tombstone or a cleared box in the backup does not delete what is live here', () => {
    const other = M.emptyState();
    M.putRec(other, task('t_1', NOW - DAY), NOW - DAY + HOUR);
    M.putHabit(other, habit('h_gym'), NOW - DAY);
    M.setCheck(other, 'h_gym', '2026-11-17', 1, NOW - DAY);
    const here = M.emptyState();
    M.loadAll(here, json(M.exportAll(other, 0)));
    // The other copy then deleted all three, and its backup is imported here.
    M.removeRec(other, 't_1', NOW);
    M.removeHabit(other, 'h_gym', NOW);
    M.setCheck(other, 'h_gym', '2026-11-17', 0, NOW);
    const backup = json(M.exportAll(other, NOW));
    const before = snapshot(here);
    const rev = here.rev;
    assert.deepEqual(M.importAll(here, json(backup), LATER), []);
    assert.equal(here.rev, rev);
    assert.deepEqual(snapshot(here), before);
    assert.deepEqual(M.tasks(here).map((r) => r.id), ['t_1']);
    assert.deepEqual(M.habits(here).map((h) => h.id), ['h_gym']);
    assert.equal(M.checkValue(here, 'h_gym', '2026-11-17'), 1);
    // Tombstones for things this state never had are not taken on either.
    const fresh = M.emptyState();
    assert.deepEqual(M.importAll(fresh, json(backup), LATER), []);
    assert.equal(fresh.log.size + fresh.habits.size + fresh.checks.size, 0);
    // The same file read as a saved copy is a faithful merge, and does delete.
    M.loadAll(here, json(backup));
    assert.deepEqual(M.tasks(here), []);
    assert.deepEqual(M.habits(here), []);
    assert.equal(M.checkValue(here, 'h_gym', '2026-11-17'), 0);
  });

  test('importing never deletes anything: not a record, not the running timer, not the queued task', () => {
    const other = M.emptyState();
    M.putRec(other, task('t_1', NOW - DAY), NOW - DAY + HOUR);
    const here = M.emptyState();
    M.loadAll(here, json(M.exportAll(other, 0)));
    M.setActive(here, 'task', { id: 't_run', desc: 'Essay', start: NOW - HOUR }, NOW - HOUR);
    M.setPlan(here, { desc: 'Next: lab report' }, NOW - HOUR);
    // The other copy deleted the record and has no timer or plan; its backup is imported here.
    M.removeRec(other, 't_1', NOW);
    M.setActive(other, 'task', null, NOW);
    M.setPlan(other, null, NOW);
    assert.deepEqual(M.importAll(here, json(M.exportAll(other, NOW)), LATER), []);
    assert.deepEqual(M.tasks(here).map((r) => r.id), ['t_1']);
    assert.equal(here.active.task && here.active.task.id, 't_run');
    assert.equal(here.active.taskU, NOW - HOUR);
    assert.deepEqual(here.plan, { desc: 'Next: lab report' });
    assert.equal(here.planU, NOW - HOUR);
  });

  test('a running timer, a queued task and an erase recorded in the backup are not brought in', () => {
    // The device that made the backup had erased everything and then carried on.
    const other = M.emptyState();
    M.wipeAll(other, NOW);
    M.putRec(other, task('t_new', NOW + HOUR), NOW + 2 * HOUR);
    M.setActive(other, 'task', { id: 't_run', desc: 'Chem lab report', start: NOW + 2 * HOUR }, NOW + 2 * HOUR);
    M.setActive(other, 'focus', { id: 'f_run', start: NOW + 2 * HOUR }, NOW + 2 * HOUR);
    M.setPlan(other, { desc: 'History essay draft' }, NOW + 2 * HOUR);
    const backup = json(M.exportAll(other, NOW + 3 * HOUR));
    assert.equal(backup.docs.meta.flags.wipedAt, NOW);
    assert.equal(backup.docs.active.task.id, 't_run');
    const make = () => {
      const s = M.emptyState();
      M.putRec(s, task('t_mine', NOW - DAY), NOW - DAY + HOUR); // older than the erase recorded in the file
      M.putHabit(s, habit('h_mine'), NOW - DAY);
      M.setCheck(s, 'h_mine', '2026-11-17', 1, NOW - DAY);
      return s;
    };
    const here = make();
    assert.deepEqual(M.importAll(here, json(backup), LATER), [M.logBucket({ start: NOW + HOUR })]);
    assert.deepEqual(M.tasks(here).map((r) => r.id), ['t_mine', 't_new']);
    assert.deepEqual(M.habits(here).map((h) => h.id), ['h_mine']);
    assert.equal(M.checkValue(here, 'h_mine', '2026-11-17'), 1);
    assert.deepEqual(here.active, { task: null, taskU: 0, focus: null, focusU: 0 });
    assert.equal(here.plan, null);
    assert.equal(here.planU, 0);
    assert.equal(here.flags.wipedAt, undefined, 'the erase in the file is not carried out here');
    // The same file read as a saved copy does all three.
    const tab = make();
    M.loadAll(tab, json(backup));
    assert.deepEqual(M.tasks(tab).map((r) => r.id), ['t_new']);
    assert.equal(tab.habits.size + tab.checks.size, 0);
    assert.equal(tab.active.task.id, 't_run');
    assert.equal(tab.active.focus.id, 'f_run');
    assert.deepEqual(tab.plan, { desc: 'History essay draft' });
  });

  test('settings come from the backup only when none were ever set here', () => {
    const src = M.emptyState();
    M.setSettings(src, { sound: false, motion: false }, NOW);
    const backup = json(M.exportAll(src, NOW));
    // Never set here: taken, and meta is to be saved.
    const fresh = M.emptyState();
    assert.deepEqual(M.importAll(fresh, json(backup), LATER), ['meta']);
    assert.deepEqual(fresh.settings, { sound: false, haptics: true, motion: false });
    assert.equal(fresh.settingsU, LATER);
    assert.deepEqual(M.importAll(fresh, json(backup), LATER + 1), [], 'only once');
    // Set here, even long before the file's were: kept.
    const mine = M.emptyState();
    M.setSettings(mine, { haptics: false }, NOW - 30 * DAY);
    assert.deepEqual(M.importAll(mine, json(backup), LATER), []);
    assert.deepEqual(mine.settings, { sound: true, haptics: false, motion: true });
    assert.equal(mine.settingsU, NOW - 30 * DAY);
    // A file whose settings were never set (settingsU 0) changes nothing, whatever it lists.
    const never = json(backup);
    never.docs.meta.settingsU = 0;
    const other = M.emptyState();
    assert.deepEqual(M.importAll(other, never, LATER), []);
    assert.deepEqual(other.settings, { sound: true, haptics: true, motion: true });
    assert.equal(other.settingsU, 0);
    // Keys the file lacks are filled from the defaults.
    const partial = json(backup);
    partial.docs.meta.settings = { sound: false };
    const filled = M.emptyState();
    M.importAll(filled, partial, LATER);
    assert.deepEqual(filled.settings, { sound: false, haptics: true, motion: true });
  });

  test('only the documents that need saving are named', () => {
    const src = populated();
    const dst = M.emptyState();
    M.importAll(dst, json(M.exportAll(src, NOW)), LATER);
    M.putRec(src, task('t_new', NOW + HOUR), NOW + 2 * HOUR);
    M.setCheck(src, 'h_gym', '2027-01-04', 1, NOW + 2 * HOUR);
    const dirty = M.importAll(dst, json(M.exportAll(src, NOW + 2 * HOUR)), LATER + HOUR);
    assert.deepEqual([...dirty].sort(), ['checks-2027-01', M.logBucket({ start: NOW + HOUR })].sort());
  });

  test('a newer version in the backup whose start is in another week names both weeks', () => {
    const monday = Date.UTC(2026, 10, 16);
    const s = M.emptyState();
    M.putRec(s, task('t_1', monday - HOUR), NOW);
    const file = M.emptyState();
    M.putRec(file, task('t_1', monday + HOUR, { desc: 'start corrected' }), NOW + 5);
    const { result: dirty, changed } = docsChangedBy(s, () => M.importAll(s, json(M.exportAll(file, NOW + 5)), LATER));
    assert.deepEqual([...dirty].sort(), [M.logBucket({ start: monday - HOUR }), M.logBucket({ start: monday + HOUR })].sort());
    assert.deepEqual([...dirty].sort(), changed);
    assert.equal(s.log.get('t_1').start, monday + HOUR);
    assert.deepEqual(M.docBody(s, M.logBucket({ start: monday - HOUR })).items, []);
  });

  test('an old-layout backup (monthly log documents, yearly check documents, no `at`) is still read', () => {
    const old = oldLayoutExport();
    const [rec] = old.docs['log-2026-11'].items;
    const [run] = old.docs['log-2026-10'].items;
    const s = M.emptyState();
    const dirty = M.importAll(s, json(old), LATER);
    assert.deepEqual([...dirty].sort(), ['checks-2025-12', 'checks-2026-01', 'checks-2026-11', M.logBucket(rec), M.logBucket(run), 'meta'].sort());
    assert.deepEqual(M.tasks(s).map(strip), [strip(rec)]);
    assert.deepEqual(M.focusRuns(s).map(strip), [strip(run)]);
    assert.equal(s.log.has('t_gone'), false, 'its tombstone is left out');
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_gym']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-01-05'), 2);
    assert.equal(M.checkValue(s, 'h_gym', '2025-12-31'), 1);
    // With no `at` in the file, the old change time is the time the box was ticked.
    assert.deepEqual(s.checks.get('h_gym@2026-11-17'), { id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 1, at: NOW - DAY, u: LATER });
    // Everything is filed under the present names.
    assert.deepEqual(M.docIds(s), [...dirty, 'active'].sort());
    assert.deepEqual(M.importAll(s, json(old), LATER + HOUR), []);
    assertSound(s);
  });

  test('anything that is not a Ghost Lap backup is refused with null and changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    for (const data of NOT_EXPORTS) assert.equal(M.importAll(s, data, LATER), null, JSON.stringify(data));
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('documents with unknown names in a backup are skipped', () => {
    const s = M.emptyState();
    assert.deepEqual(M.importAll(s, misnamedExport(), LATER), []);
    assert.deepEqual(snapshot(s), snapshot(M.emptyState()));
    assert.equal(s.rev, 0);
  });

  test('records in a backup that are not usable are left out, and the rest comes in', () => {
    const backup = json(M.exportAll(populated(), NOW));
    const bucket = M.logBucket({ start: NOW - 2 * DAY });
    backup.docs[bucket].items.push(
      { id: 't_nostart', kind: 'task', desc: 'no times', u: NOW },
      { id: 't_noend', kind: 'task', start: NOW - 2 * DAY, u: NOW },
      { id: 7, kind: 'task', start: NOW - 2 * DAY, end: NOW, ms: 1, u: NOW },
      null,
      'x',
    );
    backup.docs['checks-2026-11'].items.push(
      { id: 'h_gym@x', habit: 'h_gym', v: 1, u: NOW },
      { id: 'h_gym@2026-11-30', habit: 'h_gym', day: '2026-11-30', v: 7, u: NOW },
      { id: 'h_gym@2026-11-29', day: '2026-11-29', v: 1, u: NOW },
    );
    backup.docs.meta.habits.push({ id: 'h_noname', days: [], u: NOW }, { id: 'h_nodays', name: 'x', u: NOW }, 5);
    const s = M.emptyState();
    assert.doesNotThrow(() => M.importAll(s, backup, LATER));
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
    assert.deepEqual(M.habits(s).map((h) => h.id), ['h_gym', 'h_class', 'h_old']);
    assert.equal(M.checks(s).length, 4);
    assert.equal(s.log.size + s.habits.size + s.checks.size, 3 + 3 + 4);
    assertSound(s);
    assert.doesNotThrow(() => JSON.stringify(M.exportAll(s, NOW)));
  });

  test('importAll survives a backup whose documents are junk', () => {
    const s = populated();
    const before = snapshot(s);
    const data = {
      app: 'ghost-lap',
      docs: {
        meta: null, active: 5, 'log-w2968': [], 'log-w1': 'x', 'checks-2026-11': { items: 'x' }, 'checks-2027-01': { items: [null, {}, { id: 3 }] },
        'log-w2': { items: [[], [[]], 'x'] }, 'checks-2026': 7, 'log-2026-11': { items: { 0: { id: 'x' } } },
      },
    };
    assert.deepEqual(M.importAll(s, data, LATER), []);
    assert.deepEqual(snapshot(s), before);
  });

  test('randomised: importAll only adds, names exactly the documents it changed, and a second import adds nothing', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const label = `seed ${seed}`;
      const rand = rng(seed * 104729);
      let tick = NOW;
      const clock = () => (tick += 1 + Math.floor(rand() * 5));
      const here = M.emptyState();
      const file = M.emptyState();
      randomEdits(file, rand, clock, 'file');
      if (rand() < 0.5) pull(here, file); // sometimes the two share a history
      randomEdits(here, rand, clock, 'here');
      randomEdits(file, rand, clock, 'file2');
      const backup = json(M.exportAll(file, 0));
      const before = liveParts(here);
      const rest = () => json({ active: here.active, plan: here.plan, planU: here.planU, wipedAt: here.flags.wipedAt || 0 });
      const restBefore = rest();
      const settingsBefore = json([here.settings, here.settingsU]);
      const at = tick + 1000; // this clock is ahead of every stamp in the file
      const { result: dirty, changed } = docsChangedBy(here, () => M.importAll(here, json(backup), at));
      assert.deepEqual([...dirty].sort(), changed, `${label}: the documents named are the ones that changed`);
      const after = liveParts(here);
      const theirs = liveParts(file);
      for (const kind of ['log', 'habits', 'checks']) {
        for (const [id, was] of before[kind]) {
          assert.ok(after[kind].has(id), `${label}: ${id} was removed`);
          if (!theirs[kind].has(id)) assert.deepEqual(json(after[kind].get(id)), json(was), `${label}: ${id} is not in the file and was changed`);
        }
        for (const [id, inFile] of theirs[kind]) {
          const was = before[kind].get(id);
          const now = after[kind].get(id);
          assert.ok(now, `${label}: ${id} from the file is missing`);
          if (!was) assert.deepEqual(strip(json(now)), strip(json(inFile)), `${label}: ${id} was not restored as the file has it`);
          else if (inFile.u <= was.u) assert.deepEqual(json(now), json(was), `${label}: ${id} is newer here and was changed`);
          else if (kind === 'checks') assert.equal(now.v, inFile.v, `${label}: ${id}`);
          else assert.deepEqual(strip(json(now)), strip(json(inFile)), `${label}: ${id} is newer in the file and was not taken`);
        }
      }
      assert.deepEqual(rest(), restBefore, `${label}: timers, queued task and watermark`);
      if (settingsBefore[1]) assert.deepEqual(json([here.settings, here.settingsU]), settingsBefore, `${label}: settings set here`);
      else if (file.settingsU) assert.deepEqual(here.settings, file.settings, `${label}: settings from the file`);
      assertSound(here, label);
      const snap = snapshot(here);
      const rev = here.rev;
      assert.deepEqual(M.importAll(here, json(backup), at), [], `${label}: second import`);
      assert.deepEqual(M.importAll(here, json(backup), at + 5), [], `${label}: third import`);
      assert.equal(here.rev, rev, label);
      assert.deepEqual(snapshot(here), snap, label);
    }
  });

  test('importing twice adds nothing the second time, also when the file was stamped by a faster clock',
    () => {
      const fast = NOW + 2 * MIN; // the device that made the backup runs two minutes fast
      const src = M.emptyState();
      M.putRec(src, task('t_1', NOW - HOUR), fast);
      M.putHabit(src, habit('h_gym'), fast);
      M.setCheck(src, 'h_gym', TODAY, 1, fast);
      const backup = json(M.exportAll(src, fast));
      const s = M.emptyState();
      assert.deepEqual(M.importAll(s, json(backup), NOW).sort(), ['checks-2026-11', M.logBucket({ start: NOW - HOUR }), 'meta'].sort());
      const rev = s.rev;
      assert.deepEqual(M.importAll(s, json(backup), NOW + 1000), []);
      assert.equal(s.rev, rev);
    });
});

// model.js: "Stored data can be damaged or hand-edited. A record that is not
// usable is ignored rather than adopted, so that one bad entry cannot break
// saving."
describe('model: malformed documents', () => {
  const BODIES = [
    null, undefined, 0, 1, '', 'text', true, false, NaN,
    [], [1, 2, 3], [null], [{ id: 'x', u: 1 }],
    {}, { v: 99 },
    { items: null }, { items: 'abc' }, { items: 7 }, { items: {} }, { items: { 0: { id: 'x' } } },
    { items: [] },
    { items: [null, undefined, 0, 5, '', 'x', true, [], [[]], {}] },
    { items: [{ id: 5 }, { id: null }, { id: {} }, { id: ['a'] }, { u: 5 }, { kind: 'task', start: 1, end: 2, ms: 1 }] },
    { habits: null }, { habits: 'x' }, { habits: {} }, { habits: [null, 3, 'x', {}, { id: 7 }, []] },
    { settings: null, settingsU: 5 }, { settings: 'loud', settingsU: 5 }, { settings: 5, settingsU: 'x' }, { settingsU: {} },
    { settings: { sound: false } },
    { flags: null }, { flags: 'x' }, { flags: 5 }, { flags: { a: 'yes', b: null, c: {}, d: [], e: true } },
    { plan: 'essay', planU: 5 }, { plan: 7, planU: 5 }, { plan: [], planU: [] }, { planU: 'x' },
    { task: null, taskU: 'soon' }, { taskU: {}, focusU: [] }, { task: {}, focus: {} },
    { habits: [{ id: 'h' }], settings: [1, 2], settingsU: 5, flags: [1, 2], plan: 'p', planU: {} },
    // Nearly right, with a change time newer than anything in populated().
    { items: [{ id: 't_x', kind: 'task', start: NOW, u: NOW + 1 }, { id: 't_1', kind: 'task', desc: 'no times', u: NOW + 1 }] },
    { items: [{ id: 't_x', kind: 'task', start: 'yesterday', end: 'today', ms: 'long', u: NOW + 1 }] },
    { items: [{ id: 't_x', start: NOW, end: NOW + MIN, ms: MIN, u: NOW + 1 }, { id: 't_2', del: 1, u: NOW + 1 }] },
    { items: [{ id: 'h_gym@x', habit: 'h_gym', v: 1, u: NOW + 1 }, { id: 'h_gym@2026-11-16', habit: 'h_gym', day: 20261116, v: 1, u: NOW + 1 }] },
    { items: [{ id: 'h_gym@2026-11-17', habit: 'h_gym', day: '2026-11-17', v: 3, u: NOW + 1 }, { id: 'c', habit: 7, day: '2026-11-18', v: 1, u: NOW + 1 }] },
    { habits: [{ id: 'h_gym', u: NOW + 1 }, { id: 'h_class', name: 'Gym', u: NOW + 1 }, { id: 'h_z', name: 7, days: 'MWF', u: NOW + 1 }] },
    { task: 'garbage', taskU: NOW + 1, focus: {}, focusU: NOW + 1 },
    { task: { id: 't' }, taskU: NOW + 1, focus: { start: NOW }, focusU: NOW + 1 },
    { task: [1], taskU: NOW + 2, focus: 7, focusU: NOW + 2 },
    { flags: { wipedAt: 'never', intro: NaN } },
    { flags: { wipedAt: NOW + 5 * DAY } },
  ];
  const DOC_IDS = ['meta', 'active', 'log-w2968', 'log-2026-11', 'checks-2026-11', 'checks-2026', 'something-else'];

  /** Everything the app does with a state after a merge. */
  function exercise(state, label) {
    M.docIds(state);
    for (const id of M.docIds(state)) M.docBody(state, id);
    JSON.stringify(M.exportAll(state, NOW));
    M.tasks(state);
    M.focusRuns(state);
    M.habits(state);
    M.activeHabits(state);
    M.checks(state);
    M.checkValue(state, 'h_gym', TODAY);
    M.hasFlag(state, 'a');
    for (const id of DOC_IDS) M.mergeDoc(state, id, null);
    assertSound(state, label);
  }

  test('no malformed body throws or leaves something unusable behind, in an empty state or a full one', () => {
    for (const body of BODIES) {
      for (const id of DOC_IDS) {
        const label = `${id} <- ${JSON.stringify(body)}`;
        for (const make of [M.emptyState, populated]) {
          const s = make();
          assert.doesNotThrow(() => {
            const res = M.mergeDoc(s, id, body);
            assert.equal(typeof res.changed, 'boolean', label);
            assert.equal(typeof res.ahead, 'boolean', label);
            M.mergeDoc(s, id, body);
            exercise(s, label);
            M.wipeAll(s, NOW + DAY);
            exercise(s, label);
          }, label);
        }
      }
    }
  });

  test('no malformed document in a saved copy or a backup throws or leaves something unusable behind', () => {
    for (const body of BODIES) {
      for (const id of DOC_IDS) {
        const label = `${id} <- ${JSON.stringify(body)}`;
        for (const read of [(s, data) => M.loadAll(s, data), (s, data) => M.importAll(s, data, NOW + DAY)]) {
          for (const make of [M.emptyState, populated]) {
            const s = make();
            assert.doesNotThrow(() => {
              assert.ok(Array.isArray(read(s, { app: 'ghost-lap', v: 1, docs: { [id]: body } })), label);
              exercise(s, label);
            }, label);
          }
        }
      }
    }
  });

  test('a body that is not an object counts as a missing document', () => {
    for (const body of [null, undefined, 0, 5, '', 'text', true, false]) {
      const empty = M.emptyState();
      const full = populated();
      for (const id of M.docIds(full)) {
        assert.deepEqual(M.mergeDoc(empty, id, body), { changed: false, ahead: false }, `${id} <- ${body}`);
        assert.deepEqual(M.mergeDoc(full, id, body), { changed: false, ahead: true }, `${id} <- ${body}`);
      }
      assert.equal(empty.rev, 0);
    }
  });

  test('an array or an object without the expected fields takes nothing and marks the state ahead', () => {
    for (const body of [[], [1, 2, 3], {}, { items: null }, { items: 'abc' }, { habits: 'x' }, { somethingElse: [{ id: 'x', u: 1 }] }]) {
      const empty = M.emptyState();
      const full = populated();
      const before = snapshot(full);
      for (const id of M.docIds(full)) {
        assert.deepEqual(M.mergeDoc(empty, id, body), { changed: false, ahead: false }, `${id} <- ${JSON.stringify(body)}`);
        assert.deepEqual(M.mergeDoc(full, id, body), { changed: false, ahead: true }, `${id} <- ${JSON.stringify(body)}`);
      }
      assert.deepEqual(snapshot(full), before);
      assert.equal(empty.rev, 0);
    }
  });

  test('records without a string id are skipped, the good ones beside them are taken, and the document is to be rewritten', () => {
    const good = { ...task('t_good', NOW - HOUR), u: NOW };
    const junk = [
      null, 7, 'x', [], {},
      { kind: 'task', desc: 'no id at all', start: NOW, end: NOW + 1, ms: 1, u: NOW },
      { id: 42, kind: 'task', start: NOW, u: NOW },
      { id: null, kind: 'task', start: NOW, u: NOW },
      { id: { a: 1 }, kind: 'task', start: NOW, u: NOW },
    ];
    const s = M.emptyState();
    const bucket = M.logBucket(good);
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [...junk, good, ...junk] }), { changed: true, ahead: true });
    assert.deepEqual([...s.log.keys()], ['t_good']);
    // What is written back is the good record alone, and that settles it.
    assert.deepEqual(M.docBody(s, bucket).items, [good]);
    assert.deepEqual(M.mergeDoc(s, bucket, json(M.docBody(s, bucket))), { changed: false, ahead: false });
    const onlyJunk = M.emptyState();
    assert.deepEqual(M.mergeDoc(onlyJunk, bucket, { items: junk }), { changed: false, ahead: true });
    assert.equal(onlyJunk.log.size, 0);
    assert.equal(onlyJunk.rev, 0);
    const meta = M.emptyState();
    assert.deepEqual(M.mergeDoc(meta, 'meta', { habits: junk }), { changed: false, ahead: true });
    assert.equal(meta.habits.size, 0);
    const chk = M.emptyState();
    assert.deepEqual(M.mergeDoc(chk, 'checks-2026-11', { items: junk }), { changed: false, ahead: true });
    assert.equal(chk.checks.size, 0);
  });

  const START = NOW - HOUR;
  const BUCKET = M.logBucket({ start: START });
  const without = (rec, key) => {
    const { [key]: dropped, ...rest } = rec;
    return rest;
  };

  test('a log record needs a string id, a numeric start and, unless deleted, a kind, a numeric end and ms', () => {
    const whole = { id: 't_x', kind: 'task', start: START, end: START + MIN, ms: MIN, u: NOW };
    const unusable = {
      'no id': without(whole, 'id'),
      'an id that is a number': { ...whole, id: 42 },
      'an id that is null': { ...whole, id: null },
      'no start': without(whole, 'start'),
      'a start that is text': { ...whole, start: 'yesterday' },
      'a start that is a number in quotes': { ...whole, start: String(START) },
      'a start that is null': { ...whole, start: null },
      'a start that is NaN': { ...whole, start: NaN },
      'a start that is infinite': { ...whole, start: Infinity },
      'no kind': without(whole, 'kind'),
      'a kind the app does not have': { ...whole, kind: 'nap' },
      'no end': without(whole, 'end'),
      'an end that is text': { ...whole, end: 'today' },
      'no ms': without(whole, 'ms'),
      'ms that is text': { ...whole, ms: 'long' },
      'ms that is NaN': { ...whole, ms: NaN },
      'a tombstone with no start': { id: 't_x', kind: 'task', u: NOW, del: 1 },
      'a tombstone with no id': { kind: 'task', start: START, u: NOW, del: 1 },
    };
    for (const [what, rec] of Object.entries(unusable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, BUCKET, { items: [rec] }), { changed: false, ahead: true }, what);
      assert.equal(s.log.size, 0, what);
      assert.equal(s.rev, 0, what);
      // Nor does it replace an older good copy already held.
      const full = M.emptyState();
      M.putRec(full, task('t_x', START), NOW - 5);
      const held = json(full.log.get('t_x'));
      assert.deepEqual(M.mergeDoc(full, BUCKET, { items: [rec] }), { changed: false, ahead: true }, what);
      assert.deepEqual(json(full.log.get('t_x')), held, what);
    }
    const usable = {
      'a task': { ...task('t_x', START), u: NOW },
      'a focus run': { ...focus('t_x', START), u: NOW },
      'the bare minimum': whole,
      'no change time': without(whole, 'u'),
      'a tombstone': { id: 't_x', kind: 'task', start: START, u: NOW, del: 1 },
      'a tombstone with only an id and a start': { id: 't_x', start: START, del: 1 },
    };
    for (const [what, rec] of Object.entries(usable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, BUCKET, { items: [rec] }), { changed: true, ahead: false }, what);
      assert.deepEqual(s.log.get('t_x'), rec, what);
      assertSound(s, what);
    }
  });

  test('a check needs a string id and habit, a YYYY-MM-DD day and a value of 0, 1 or 2', () => {
    const whole = { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 1, at: NOW, u: NOW };
    const unusable = {
      'no id': without(whole, 'id'),
      'an id that is a number': { ...whole, id: 7 },
      'no habit': without(whole, 'habit'),
      'a habit that is a number': { ...whole, habit: 7 },
      'no day': without(whole, 'day'),
      'a day that is a number': { ...whole, day: 20261118 },
      'a day that is null': { ...whole, day: null },
      'a day inside a list': { ...whole, day: ['2026-11-18'] },
      'a day written another way': { ...whole, day: '18/11/2026' },
      'a day without padding': { ...whole, day: '2026-11-8' },
      'a day with a time': { ...whole, day: '2026-11-18T12:00' },
      'a day with a line after it': { ...whole, day: '2026-11-18\n' },
      'an empty day': { ...whole, day: '' },
      'no value': without(whole, 'v'),
      'a value of 3': { ...whole, v: 3 },
      'a negative value': { ...whole, v: -1 },
      'a value that is text': { ...whole, v: '1' },
      'a value that is true': { ...whole, v: true },
      'a value that is a fraction': { ...whole, v: 0.5 },
      'a value that is null': { ...whole, v: null },
    };
    for (const [what, rec] of Object.entries(unusable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [rec] }), { changed: false, ahead: true }, what);
      assert.equal(s.checks.size, 0, what);
      assert.equal(s.rev, 0, what);
      assert.doesNotThrow(() => JSON.stringify(M.exportAll(s, NOW)), what);
    }
    const usable = {
      done: whole,
      excused: { ...whole, v: 2 },
      cleared: { ...whole, v: 0 },
      'no `at` (written before it existed)': without(whole, 'at'),
      'no change time': without(whole, 'u'),
    };
    for (const [what, rec] of Object.entries(usable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, 'checks-2026-11', { items: [rec] }), { changed: true, ahead: false }, what);
      assert.deepEqual(s.checks.get(whole.id), rec, what);
      assert.equal(M.checkValue(s, 'h_gym', '2026-11-18'), rec.v, what);
      assertSound(s, what);
    }
  });

  test('a habit needs a string id and, unless deleted, a name and a list of days', () => {
    const whole = { ...habit('h_x'), u: NOW };
    const unusable = {
      'no id': without(whole, 'id'),
      'an id that is a number': { ...whole, id: 7 },
      'no name': without(whole, 'name'),
      'a name that is a number': { ...whole, name: 7 },
      'a name that is null': { ...whole, name: null },
      'no days': without(whole, 'days'),
      'days that are text': { ...whole, days: 'MWF' },
      'days that are an object': { ...whole, days: { 1: true } },
      'a tombstone with no id': { u: NOW, del: 1 },
    };
    for (const [what, rec] of Object.entries(unusable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, 'meta', { habits: [rec] }), { changed: false, ahead: true }, what);
      assert.equal(s.habits.size, 0, what);
      assert.equal(s.rev, 0, what);
      assert.doesNotThrow(() => M.habits(s), what);
    }
    const usable = {
      'a habit': whole,
      'the bare minimum': { id: 'h_x', name: '', days: [] },
      'a tombstone': { id: 'h_x', u: NOW, del: 1 },
      'a tombstone with only an id': { id: 'h_x', del: 1 },
    };
    for (const [what, rec] of Object.entries(usable)) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, 'meta', { habits: [rec] }), { changed: true, ahead: false }, what);
      assert.deepEqual(s.habits.get('h_x'), rec, what);
      assertSound(s, what);
    }
  });

  test('a running timer that is not a usable object is not adopted', () => {
    const unusable = [
      'garbage', 7, true, [], [1], {}, { id: 't_run' }, { start: NOW }, { id: 7, start: NOW },
      { id: 't_run', start: 'now' }, { id: 't_run', start: null }, { id: 't_run', start: NaN },
    ];
    for (const bad of unusable) {
      const what = JSON.stringify(bad);
      const s = M.emptyState();
      M.mergeDoc(s, 'active', { task: bad, taskU: NOW, focus: bad, focusU: NOW });
      assert.equal(s.active.task, null, what);
      assert.equal(s.active.focus, null, what);
      assert.ok(Number.isFinite(M.taskElapsed(s.active.task, NOW + MIN)), `taskElapsed = ${M.taskElapsed(s.active.task, NOW + MIN)}`);
      assert.ok(Number.isFinite(M.focusElapsed(s.active.focus, NOW + MIN)), `focusElapsed = ${M.focusElapsed(s.active.focus, NOW + MIN)}`);
      assertSound(s, what);
    }
    // A usable one is.
    const s = M.emptyState();
    const timer = { id: 't_run', desc: 'Essay', start: NOW - MIN, pausedAt: null, pausedMs: 0, target: null };
    const body = { task: timer, taskU: NOW, focus: { id: 'f_run', start: NOW - MIN }, focusU: NOW };
    assert.deepEqual(M.mergeDoc(s, 'active', json(body)), { changed: true, ahead: false });
    assert.deepEqual(s.active.task, timer);
    assert.equal(M.taskElapsed(s.active.task, NOW), MIN);
    assert.equal(M.focusElapsed(s.active.focus, NOW), MIN);
  });

  test('an unusable timer in the stored document is ignored: the timer running here goes on, and the document is to be rewritten',
    () => {
      const s = M.emptyState();
      const timer = { id: 't_run', desc: 'Essay', start: NOW };
      M.setActive(s, 'task', timer, NOW);
      const res = M.mergeDoc(s, 'active', { task: 'garbage', taskU: NOW + 1, focus: null, focusU: 0 });
      assert.deepEqual(s.active.task, timer, 'the timer running here');
      assert.equal(res.ahead, true, 'ahead');
    });

  test('records that have an id but are missing other fields do not throw, and are not taken', () => {
    for (const make of [M.emptyState, populated]) {
      const s = make();
      const sizes = [s.log.size, s.checks.size];
      assert.doesNotThrow(() => {
        M.mergeDoc(s, 'log-w2968', {
          items: [
            { id: 't_bare' },
            { id: 't_nostart', kind: 'task', desc: 'no times', u: NOW },
            { id: 'f_nostart', kind: 'focus', u: NOW },
            { id: 't_textstart', kind: 'task', start: 'yesterday', end: 'today', ms: 'long', u: NOW },
            { id: 't_nokind', start: NOW, end: NOW + MIN, ms: MIN, u: NOW },
            { id: 't_deleted_bare', del: 1, u: NOW },
          ],
        });
        M.mergeDoc(s, 'meta', { habits: [{ id: 'h_bare' }, { id: 'h_nodays', name: 'Gym', u: NOW }, { id: 'h_del_bare', del: 1 }] });
        M.mergeDoc(s, 'checks-2026-11', {
          items: [
            { id: 'h_bare@2026-11-18', day: '2026-11-18' },
            { id: 'h_bare@2026-11-17', day: '2026-11-17', v: 1 },
            { id: 'h_bare@2026-11-16', habit: 'h_bare', day: '2026-11-16', v: 9, u: NOW },
          ],
        });
        exercise(s);
        M.loadAll(M.emptyState(), json(M.exportAll(s, NOW)));
        M.importAll(M.emptyState(), json(M.exportAll(s, NOW)), NOW);
      });
      assert.deepEqual([s.log.size, s.checks.size], sizes);
      for (const id of ['h_bare', 'h_nodays']) assert.equal(s.habits.has(id), false, id);
      assert.deepEqual(s.habits.get('h_del_bare'), { id: 'h_del_bare', del: 1 }, 'a deletion needs no more than an id');
      assert.doesNotThrow(() => {
        M.wipeAll(s, NOW + DAY);
        exercise(s);
      });
    }
  });

  test('damaged records in the store are dropped from their documents on the next sync, and the rest is kept', () => {
    const good = { ...task('t_good', START), u: NOW };
    const tick = { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 1, at: NOW, u: NOW };
    const gym = { ...habit('h_gym'), u: NOW };
    const store = {
      [BUCKET]: { v: 1, items: [good, { id: 't_nostart', kind: 'task', desc: 'no times', u: NOW }, null, 'x'] },
      'checks-2026-11': { v: 1, items: [{ id: 'h_gym@x', habit: 'h_gym', v: 1, u: NOW }, tick] },
      'checks-2026-10': { v: 1, items: [{ id: 'h_gym@2026-10-01', habit: 'h_gym', day: '2026-10-01', v: 'yes', u: NOW }] },
      meta: { v: 1, habits: [{ id: 'h_noname', days: [], u: NOW }, gym], settings: { sound: true, haptics: true, motion: true }, settingsU: 0, flags: {}, plan: null, planU: 0 },
    };
    const a = M.emptyState();
    const b = M.emptyState();
    const first = syncWithStore(a, store);
    assert.equal(first.changed, true);
    assert.deepEqual([...first.wrote].sort(), [BUCKET, 'checks-2026-10', 'checks-2026-11', 'meta'].sort());
    assert.deepEqual(store[BUCKET].items, [good]);
    assert.deepEqual(store['checks-2026-11'].items, [tick]);
    assert.deepEqual(store['checks-2026-10'].items, []);
    assert.deepEqual(store.meta.habits, [gym]);
    // After that one rewrite nothing more is written, by this device or another.
    assert.deepEqual(syncWithStore(a, store), { changed: false, wrote: [] });
    assert.deepEqual(syncWithStore(b, store), { changed: true, wrote: [] });
    assert.deepEqual(snapshot(a), snapshot(b));
    assert.deepEqual(M.tasks(b).map((r) => r.id), ['t_good']);
    assert.deepEqual(M.habits(b).map((h) => h.id), ['h_gym']);
    assert.equal(M.checkValue(b, 'h_gym', '2026-11-18'), 1);
    assertSound(a);
  });

  test('flags that are not numbers are not taken', () => {
    const s = M.emptyState();
    const res = M.mergeDoc(s, 'meta', { flags: { a: 'yes', b: null, c: {}, d: true, wipedAt: '99999999999999', good: NOW } });
    assert.deepEqual(res, { changed: true, ahead: false });
    assert.deepEqual(s.flags, { good: NOW });
    assert.equal(M.hasFlag(s, 'good'), true);
  });

  test('a watermark that is not a number erases nothing', () => {
    for (const wipedAt of ['99999999999999', null, true, {}, [], NaN, Infinity]) {
      const s = populated();
      const before = snapshot(s);
      assert.equal(M.mergeDoc(s, 'meta', { flags: { wipedAt } }).changed, false, String(wipedAt));
      assert.deepEqual(snapshot(s), before, String(wipedAt));
      assert.equal(s.flags.wipedAt, undefined, String(wipedAt));
    }
  });

  test('settings and plan of the wrong type are not taken', () => {
    const s = M.emptyState();
    M.mergeDoc(s, 'meta', { settings: 'loud', settingsU: NOW });
    assert.deepEqual(s.settings, { sound: true, haptics: true, motion: true });
    M.mergeDoc(s, 'meta', { plan: 'essay', planU: NOW });
    assert.equal(s.plan, null);
    M.mergeDoc(s, 'meta', { settings: { sound: false }, settingsU: NOW });
    assert.deepEqual(s.settings, { sound: false, haptics: true, motion: true }, 'missing keys are filled from the defaults');
  });

  test('a record with no u is taken once and then treated as oldest', () => {
    const s = M.emptyState();
    const start = NOW - HOUR;
    const bucket = M.logBucket({ start });
    const noStamp = task('t_1', start, { desc: 'no stamp' });
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [json(noStamp)] }), { changed: true, ahead: false });
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [json(noStamp)] }), { changed: false, ahead: false });
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [{ ...noStamp, desc: 'stamped', u: 1 }] }), { changed: true, ahead: false });
    assert.equal(s.log.get('t_1').desc, 'stamped');
    // A change made here to a record that came with no u is stamped, and then wins over that copy.
    const t = M.emptyState();
    M.mergeDoc(t, bucket, { items: [json(noStamp)] });
    M.putRec(t, task('t_1', start, { desc: 'edited here' }), NOW);
    assert.equal(t.log.get('t_1').u, NOW);
    assert.deepEqual(M.mergeDoc(t, bucket, { items: [json(noStamp)] }), { changed: false, ahead: true });
    assert.equal(t.log.get('t_1').desc, 'edited here');
  });

  test('a check record with no day does not break later saves', () => {
    for (const bad of [{ id: 'h_gym@x', habit: 'h_gym', v: 1, u: NOW }, { id: 'h_gym@y', habit: 'h_gym', day: 20261118, v: 1, u: NOW }]) {
      const s = populated();
      const before = snapshot(s);
      assert.doesNotThrow(() => M.mergeDoc(s, 'checks-2026-11', { items: [bad] }), 'the merge itself');
      assert.equal(s.checks.has(bad.id), false, 'it is not taken');
      assert.deepEqual(snapshot(s), before);
      assert.doesNotThrow(() => M.docIds(s), 'docIds');
      assert.doesNotThrow(() => M.exportAll(s, NOW), 'exportAll');
      assert.doesNotThrow(() => M.mergeDoc(s, 'checks-2025-12', { items: [] }), 'the next merge');
      assert.doesNotThrow(() => M.wipeAll(s, NOW + DAY), 'wipeAll');
    }
  });

  test('a backup with one check record that has no day can still be imported and saved', () => {
    const backup = json(M.exportAll(populated(), NOW));
    assert.equal(backup.docs['checks-2026-11'].items[0].id, 'h_gym@2026-11-16');
    delete backup.docs['checks-2026-11'].items[0].day;
    for (const read of [(s) => M.importAll(s, json(backup), NOW + DAY), (s) => M.loadAll(s, json(backup))]) {
      const s = M.emptyState();
      assert.doesNotThrow(() => read(s));
      assert.doesNotThrow(() => JSON.stringify(M.exportAll(s, NOW)));
      // The damaged box is left out; the three other ticked boxes come in.
      assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 0);
      assert.deepEqual(byId(M.checks(s)).map((c) => c.id), ['h_class@2026-11-17', 'h_gym@2025-12-31', 'h_gym@2026-11-17']);
      assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
      assertSound(s);
    }
  });

  test('a check filed under an id that is not "habit@day" is read the same way by checkValue and checks, and is imported once',
    () => {
      const odd = { id: 'odd-id', habit: 'h_gym', day: '2026-11-16', v: 1, u: NOW };
      const s = M.emptyState();
      M.mergeDoc(s, 'checks-2026-11', { items: [odd] });
      const listed = M.checks(s).filter((c) => c.habit === 'h_gym' && c.day === '2026-11-16').length;
      assert.equal(listed, M.checkValue(s, 'h_gym', '2026-11-16') ? 1 : 0, 'checks() and checkValue() agree');
      const t = M.emptyState();
      const file = { app: 'ghost-lap', v: 1, docs: { 'checks-2026-11': { v: 1, items: [odd] } } };
      M.importAll(t, json(file), NOW + HOUR);
      assert.deepEqual(M.importAll(t, json(file), NOW + 2 * HOUR), [], 'the second import');
    });
});

// ======================================================================
// what is inside a usable record
// ======================================================================

describe('model: malformed fields inside a usable record', () => {
  const START = NOW - HOUR;
  const BUCKET = M.logBucket({ start: START });
  const MONTH = 'checks-2026-11';
  const GHOST = { ms: 31 * MIN, basis: 'ghost', ghostId: 't_0', ghostDesc: 'PCR setup', ghostDay: '2026-11-11', eased: true };
  const STEPS = [{ name: 'Thaw reagents', ms: 4 * MIN, at: START + 4 * MIN, note: 'lot 42' }, { name: 'Master mix', ms: null, skip: 1 }, { name: 'Load', ms: null }];
  // One of everything, every optional field filled in the way the app writes it: the day a record
  // counts for and the zone it was saved in (minutes behind UTC) among them.
  const fullTask = () => ({
    ...task('t_x', START, { desc: 'PCR setup', target: { ...GHOST }, steps: json(STEPS), why: 'bigger', edited: 1 }),
    find: { type: 'record', tier: 2, text: 'Fastest of your 4 tasks of this kind.' },
    pattern: { id: 'tod:am:pm', kind: 'Time of day', text: 'Runs last longest before noon.', basis: '6 and 7 runs' },
    day: TODAY,
    tzo: 300,
    u: NOW,
  });
  const fullFocus = () => ({
    ...focus('f_x', START, { note: 'PCR setup', why: 'phone', target: { ms: 20 * MIN, basis: 'scaled', over: true, ghostDesc: 'Reading', ghostDay: '2026-11-10', days: 14 } }),
    find: { type: 'week', tier: 2, text: 'Your longest run this week.' },
    day: TODAY,
    tzo: -330,
    edited: 1,
    u: NOW,
  });
  // A task too short to tell whether it was finished: saved, and waiting for the answer.
  const shortTask = () => ({ ...task('t_short', START, { desc: 'Reply to emails', ms: 15_000, end: START + 15_000 }), ask: 'short', day: TODAY, tzo: -840, u: NOW });
  const fullHabit = () => ({
    ...habit('h_x', { archived: true }),
    sched: [{ from: '2026-10-19', days: [false, true, false, true, false, true, false] }, { from: '2026-11-02', days: [true, true, true, true, true, true, true] }],
    pauses: [{ from: '2026-11-05', to: '2026-11-08' }, { from: '2026-11-16', to: null }],
    u: NOW,
  });
  const fullCheck = () => ({ id: 'h_x@2026-11-17', habit: 'h_x', day: '2026-11-17', v: 1, at: NOW - DAY, on: '2026-11-17', u: NOW - DAY });
  const fullTimer = () => ({
    id: 't_run', desc: 'PCR setup', start: NOW - 10 * MIN, pausedAt: NOW - MIN, pausedMs: 30_000, target: { ms: 0, basis: 'steps' }, steps: json(STEPS), lapAt: 4 * MIN, confirmed: NOW - 2 * MIN, off: -1500, pOff: -1500,
  });
  const fullFocusTimer = () => ({ id: 'f_run', start: NOW - 5 * MIN, target: { ms: 5 * MIN, basis: 'start' }, off: 250 });

  const metaWith = (habits, extra = {}) => ({ v: 1, habits, settings: { sound: true, haptics: true, motion: true }, settingsU: 0, flags: {}, plan: null, planU: 0, ...extra });
  const activeWith = (taskTimer, focusTimer = null) => ({ v: 1, task: taskTimer, taskU: taskTimer ? NOW : 0, focus: focusTimer, focusU: focusTimer ? NOW : 0 });

  /** Merge one log record into an empty state; return what was kept and the merge result. */
  const takeLog = (rec) => {
    const s = M.emptyState();
    const res = M.mergeDoc(s, M.logBucket(rec), { v: 1, items: [json(rec)] });
    return { s, res, kept: s.log.get(rec.id) };
  };
  const takeHabit = (rec) => {
    const s = M.emptyState();
    const res = M.mergeDoc(s, 'meta', metaWith([json(rec)]));
    return { s, res, kept: s.habits.get(rec.id) };
  };
  const takeTimer = (timer, slot = 'task') => {
    const s = M.emptyState();
    const res = M.mergeDoc(s, 'active', json(slot === 'task' ? activeWith(timer) : activeWith(null, timer)));
    return { s, res, kept: s.active[slot] };
  };
  const NOT_TEXT = [null, 0, 7, true, [], ['a'], {}, { a: 1 }];
  const NOT_A_NUMBER = [null, '', '7', 'soon', true, [], [1], {}, { a: 1 }];
  const NOT_A_LIST = [null, 0, 7, 'text', true, {}, { 0: { name: 'A', ms: 1 } }];

  test('records as the app writes them are taken exactly as they are, with nothing to write back', () => {
    for (const rec of [fullTask(), fullFocus(), shortTask(), task('t_x', START), focus('f_x', START)]) {
      const { s, res, kept } = takeLog(rec);
      assert.deepEqual(res, { changed: true, ahead: false }, rec.id);
      assert.deepEqual(kept, rec);
      // A device that already holds it has nothing to take and nothing to send.
      assert.deepEqual(M.mergeDoc(s, M.logBucket(rec), { v: 1, items: [json(rec)] }), { changed: false, ahead: false }, rec.id);
    }
    // The zone a record was saved in: anything from 15 hours behind UTC to 15 hours ahead.
    for (const tzo of [0, 900, -900, 720, -840, 210]) assert.equal(takeLog({ ...fullTask(), tzo }).kept.tzo, tzo);
    // A find's type is whatever short word the rules gave it.
    for (const type of ['record', 'since', 'week', 'weekday', 'hours', 'tasks', 'a-type-added-later']) {
      const find = { type, tier: 1, text: 'Something stood out.' };
      assert.deepEqual(takeLog({ ...fullTask(), find }).kept.find, find, type);
    }
    // A target a little over one earlier time, or not, drawn from so many days.
    for (const extra of [{ over: true, days: 14 }, { over: false }, { days: 7 }]) {
      const target = { ms: 20 * MIN, basis: 'scaled', ghostDesc: 'Reading', ghostDay: '2026-11-10', ...extra };
      const { res, kept } = takeLog({ ...fullFocus(), target });
      assert.deepEqual(kept.target, target);
      assert.equal(res.ahead, false);
    }
    for (const basis of ['ghost', 'scaled', 'capped', 'start', 'first', 'steps']) {
      const target = basis === 'ghost' ? { ...GHOST } : { ms: basis === 'first' || basis === 'steps' ? 0 : 20 * MIN, basis, harder: true };
      const { res, kept } = takeLog({ ...task('t_x', START, { target }), u: NOW });
      assert.deepEqual(res, { changed: true, ahead: false }, basis);
      assert.deepEqual(kept.target, target, basis);
    }
    const h = takeHabit(fullHabit());
    assert.deepEqual(h.res, { changed: true, ahead: false });
    assert.deepEqual(h.kept, fullHabit());
    // Paused and resumed on the same day, the app leaves an empty list of pauses behind.
    const resumed = Stats.withPause(Stats.withPause({ ...habit('h_x'), u: NOW }, true, TODAY), false, TODAY);
    assert.deepEqual(resumed.pauses, [], 'what the app writes');
    for (const rec of [resumed, { ...fullHabit(), pauses: [] }, { ...fullHabit(), sched: [] }]) {
      const e = takeHabit(rec);
      assert.deepEqual(e.res, { changed: true, ahead: false }, 'an empty list is not a malformed one');
      assert.deepEqual(e.kept, rec);
      // A device that already holds it has nothing to take and nothing to send.
      assert.deepEqual(M.mergeDoc(e.s, 'meta', metaWith([json(rec)])), { changed: false, ahead: false });
    }
    const c = M.emptyState();
    assert.deepEqual(M.mergeDoc(c, MONTH, { v: 1, items: [fullCheck()] }), { changed: true, ahead: false });
    assert.deepEqual(c.checks.get(fullCheck().id), fullCheck());
    const a = M.emptyState();
    assert.deepEqual(M.mergeDoc(a, 'active', json(activeWith(fullTimer(), fullFocusTimer()))), { changed: true, ahead: false });
    assert.deepEqual(a.active.task, fullTimer());
    assert.deepEqual(a.active.focus, fullFocusTimer());
  });

  test('steps: an item that is not a step is dropped, and the field goes when nothing usable is left', () => {
    const good = { name: 'Label tubes', ms: MIN };
    const cases = [
      [[null, good], [good]],
      [[good, 7, 'x', [], {}, { ms: 5 }, { name: 7, ms: 5 }, { name: null }], [good]],
      [[null], undefined],
      [[{}, { name: 5 }], undefined],
      ...NOT_A_LIST.map((v) => [v, undefined]),
      // A list that was empty to begin with had nothing wrong in it.
      [[], []],
    ];
    for (const [steps, want] of cases) {
      const what = JSON.stringify(steps);
      for (const take of [(st) => takeLog({ ...fullTask(), steps: st }), (st) => takeTimer({ ...fullTimer(), steps: st })]) {
        const { res, kept } = take(steps);
        assert.deepEqual(kept.steps, want, what);
        assert.equal('steps' in kept, want !== undefined, what);
        assert.deepEqual(res, { changed: true, ahead: false }, `${what}: put right here; no reason by itself to write the document back`);
      }
    }
  });

  test('steps: a time that is not a number becomes "not done", and a clock time or note of the wrong type is removed', () => {
    for (const ms of [undefined, 'x', '60000', true, [], {}, NaN, -5]) {
      const { kept } = takeLog({ ...fullTask(), steps: [ms === undefined ? { name: 'A' } : { name: 'A', ms }] });
      assert.deepEqual(kept.steps, [{ name: 'A', ms: null }], `ms ${String(ms)}`);
      assert.equal(Steps.currentIndex(kept.steps), 0, `ms ${String(ms)}: the step reads as not done`);
    }
    for (const at of NOT_A_NUMBER) {
      assert.deepEqual(takeLog({ ...fullTask(), steps: [{ name: 'A', ms: 5, at }] }).kept.steps, [{ name: 'A', ms: 5 }], `at ${JSON.stringify(at)}`);
    }
    for (const note of NOT_TEXT) {
      assert.deepEqual(takeLog({ ...fullTask(), steps: [{ name: 'A', ms: 5, note }] }).kept.steps, [{ name: 'A', ms: 5 }], `note ${JSON.stringify(note)}`);
    }
    // A zero time, an empty note and a skipped step are all fine as they are.
    const fine = [{ name: '', ms: 0, note: '' }, { name: 'B', ms: null, skip: 1 }];
    assert.deepEqual(takeLog({ ...fullTask(), steps: fine }), { ...takeLog({ ...fullTask(), steps: fine }), res: { changed: true, ahead: false } });
    assert.deepEqual(takeLog({ ...fullTask(), steps: fine }).kept.steps, fine);
  });

  test('text fields that are not text, and numbers that are not numbers, are removed from a log record', () => {
    for (const key of ['desc', 'note', 'why']) {
      for (const bad of NOT_TEXT) {
        const { res, kept } = takeLog({ ...fullTask(), note: 'n', [key]: bad });
        assert.equal(key in kept, false, `${key} = ${JSON.stringify(bad)}`);
        assert.deepEqual(res, { changed: true, ahead: false });
      }
    }
    for (const key of ['pausedMs', 'u']) {
      for (const bad of NOT_A_NUMBER) {
        const { kept } = takeLog({ ...fullTask(), [key]: bad });
        assert.equal(key in kept, false, `${key} = ${JSON.stringify(bad)}`);
      }
    }
    // The rest of the record is untouched.
    const { kept } = takeLog({ ...fullTask(), desc: 7 });
    const { desc, ...rest } = fullTask();
    assert.deepEqual(kept, rest);
    // A deleted record keeps only what a deletion needs, and a bad change time goes.
    assert.deepEqual(takeLog({ id: 't_x', kind: 'task', start: START, u: 'x', del: 1 }).kept, { id: 't_x', kind: 'task', start: START, del: 1 });
  });

  test('a target is kept only with a time that is a number; one that names a past entry needs that entry\'s day', () => {
    const none = [
      0, 7, 'text', true, [], [GHOST], {}, { basis: 'ghost' }, { ms: '1860000' }, { ms: null }, { ms: NaN }, { ms: -1 },
      { ms: 5, basis: 'ghost' }, { ms: 5, basis: 'ghost', ghostDay: null }, { ms: 5, basis: 'ghost', ghostDay: 20261111 },
      { ms: 5, basis: 'ghost', ghostDay: '11 Nov' }, { ms: 5, basis: 'ghost', ghostDay: '2026-11-11T10:00' },
      // A time to beat of impossible length.
      { ms: 1e300, basis: 'scaled' }, { ms: 367 * DAY }, { ms: 1e14, basis: 'ghost', ghostDay: '2026-11-11' },
    ];
    for (const target of none) {
      const what = JSON.stringify(target);
      for (const take of [(t) => takeLog({ ...fullTask(), target: t }), (t) => takeLog({ ...fullFocus(), target: t }), (t) => takeTimer({ ...fullTimer(), target: t }), (t) => takeTimer({ ...fullFocusTimer(), target: t }, 'focus')]) {
        const { res, kept } = take(target);
        assert.equal(kept.target, null, what);
        assert.equal(res.ahead, false, what);
        assert.equal(Targets.targetSource(kept.target, TODAY), '', what);
      }
    }
    const trimmed = [
      [{ ...GHOST, ghostDesc: 7, ghostId: {} }, { ms: GHOST.ms, basis: 'ghost', ghostDay: GHOST.ghostDay, eased: true }],
      [{ ms: 5, basis: 7 }, { ms: 5 }],
      [{ ms: 5, basis: 'scaled', over: true, ghostDay: 'last week', ghostDesc: ['x'] }, { ms: 5, basis: 'scaled', over: true }],
      [{ ms: 5, basis: 'scaled', days: '14' }, { ms: 5, basis: 'scaled' }],
    ];
    for (const [target, want] of trimmed) {
      const { res, kept } = takeLog({ ...fullTask(), target });
      assert.deepEqual(kept.target, want, JSON.stringify(target));
      assert.equal(res.ahead, false);
      assert.doesNotThrow(() => Targets.targetSource(kept.target, TODAY), JSON.stringify(target));
    }
    assert.deepEqual(takeLog({ ...fullTask(), target: null }).res, { changed: true, ahead: false }, 'no target is a usable value');
  });

  test('a find or a pattern that cannot be shown is removed whole', () => {
    const finds = [null, 0, 'x', [], {}, { text: 'x' }, { tier: 2 }, { text: 5, tier: 2 }, { text: 'x', tier: '2' }, { text: 'x', tier: 2, type: 5 }];
    for (const find of finds) {
      const { res, kept } = takeLog({ ...fullTask(), find });
      assert.equal('find' in kept, false, JSON.stringify(find));
      assert.equal(res.ahead, false);
    }
    const patterns = [null, 0, 'x', [], {}, { id: 'p', kind: 'k', text: 't' }, { id: 5, kind: 'k', text: 't', basis: 'b' }, { id: 'p', kind: null, text: 't', basis: 'b' }, { id: 'p', kind: 'k', text: [], basis: 'b' }, { id: 'p', kind: 'k', text: 't', basis: 7 }];
    for (const pattern of patterns) {
      const { res, kept, s } = takeLog({ ...fullFocus(), pattern });
      assert.equal('pattern' in kept, false, JSON.stringify(pattern));
      assert.equal(res.ahead, false);
      assert.deepEqual(Insights.shownPatterns(s), []);
    }
  });

  test('the day a record counts for, its time zone, the short-task mark and the corrected mark are kept when well formed and removed when not', () => {
    const NOT_A_DAY = [...NOT_TEXT, '', '18 Nov', '20261118', '2026-11-18T10:00', '2026-1-8', 'abcdefghij', ' 2026-11-18'];
    const bad = {
      day: NOT_A_DAY,
      tzo: [...NOT_A_NUMBER, 901, -901, 1440, 1e300, -1e300],
      ask: [null, '', 'long', 'SHORT', 'short ', true, 1, [], {}],
      edited: [null, 0, 2, -1, true, '1', 'yes', [], {}],
    };
    for (const whole of [{ ...fullTask(), ask: 'short' }, fullFocus()]) {
      for (const [key, values] of Object.entries(bad)) {
        for (const value of values) {
          const what = `${whole.kind}.${key} = ${JSON.stringify(value)}`;
          const { s, res, kept } = takeLog({ ...whole, [key]: value });
          assert.equal(key in kept, false, what);
          const { [key]: dropped, ...rest } = whole;
          assert.deepEqual(kept, rest, `${what}: the rest of the record`);
          assert.deepEqual(res, { changed: true, ahead: false }, `${what}: put right here, not by itself written back`);
          assertSound(s, what);
          // A backup file is read the same way.
          const t = M.emptyState();
          M.importAll(t, { app: 'ghost-lap', v: 1, docs: { [BUCKET]: { v: 1, items: [json({ ...whole, [key]: value })] } } }, NOW);
          assert.equal(key in t.log.get(whole.id), false, `import: ${what}`);
        }
      }
    }
    // On a target: `over` is true or false, `days` a number.
    for (const over of [null, 0, 1, 'yes', 'true', [], {}]) {
      for (const take of [(t) => takeLog({ ...fullFocus(), target: t }), (t) => takeTimer({ ...fullFocusTimer(), target: t }, 'focus')]) {
        const { res, kept } = take({ ms: 20 * MIN, basis: 'scaled', over, ghostDesc: 'Reading', ghostDay: '2026-11-10', days: 14 });
        assert.deepEqual(kept.target, { ms: 20 * MIN, basis: 'scaled', ghostDesc: 'Reading', ghostDay: '2026-11-10', days: 14 }, `over = ${JSON.stringify(over)}`);
        assert.equal(res.ahead, false);
        assert.doesNotThrow(() => Targets.targetSource(kept.target, TODAY));
      }
    }
    for (const days of NOT_A_NUMBER) {
      assert.deepEqual(takeLog({ ...fullFocus(), target: { ms: 5, basis: 'scaled', over: true, days } }).kept.target, { ms: 5, basis: 'scaled', over: true }, `days = ${JSON.stringify(days)}`);
    }
    // A find whose type is not a short word cannot be told from any other: it goes whole.
    for (const type of [null, 7, true, [], {}, 'x'.repeat(41)]) {
      assert.equal('find' in takeLog({ ...fullTask(), find: { type, tier: 2, text: 'x' } }).kept, false, `find.type = ${JSON.stringify(type)}`);
    }
    assert.deepEqual(takeLog({ ...fullTask(), find: { tier: 2, text: 'x' } }).kept.find, { tier: 2, text: 'x' }, 'a find with no type at all is one from an earlier version');
    // The day a box was ticked on.
    for (const on of NOT_A_DAY) {
      const c = M.emptyState();
      assert.deepEqual(M.mergeDoc(c, MONTH, { v: 1, items: [json({ ...fullCheck(), on })] }), { changed: true, ahead: false }, `on = ${JSON.stringify(on)}`);
      const { on: dropped, ...rest } = fullCheck();
      assert.deepEqual(c.checks.get(fullCheck().id), rest, `on = ${JSON.stringify(on)}`);
      const t = M.emptyState();
      M.importAll(t, { app: 'ghost-lap', v: 1, docs: { [MONTH]: { v: 1, items: [json({ ...fullCheck(), on })] } } }, NOW);
      assert.equal('on' in t.checks.get(fullCheck().id), false, `import: on = ${JSON.stringify(on)}`);
    }
  });

  test('a habit keeps its usable schedule and pauses and loses the rest', () => {
    const entry = { from: '2026-11-02', days: [true, true, true, true, true, true, true] };
    const scheds = [
      [[null], undefined],
      [[null, entry], [entry]],
      [[entry, 7, 'x', [], {}, { from: '2026-11-09' }, { days: entry.days }, { from: 20261109, days: entry.days }, { from: '9 Nov', days: entry.days }, { from: '2026-11-09', days: 'MWF' }], [entry]],
      ...NOT_A_LIST.map((v) => [v, undefined]),
    ];
    for (const [sched, want] of scheds) {
      const { res, kept } = takeHabit({ ...fullHabit(), sched });
      assert.deepEqual(kept.sched, want, JSON.stringify(sched));
      assert.equal('sched' in kept, want !== undefined);
      assert.equal(res.ahead, false);
      assert.doesNotThrow(() => Stats.isDue(kept, TODAY));
    }
    const closed = { from: '2026-11-05', to: '2026-11-08' };
    const open = { from: '2026-11-16', to: null };
    const pauses = [
      [[null], undefined],
      [[null, closed, open], [closed, open]],
      [[closed, 7, 'x', {}, { to: '2026-11-08' }, { from: 5 }, { from: '2026-11-05', to: 7 }, { from: '2026-11-05', to: 'later' }, { from: '2026-11-10' }], [closed, { from: '2026-11-10' }]],
      ...NOT_A_LIST.map((v) => [v, undefined]),
    ];
    for (const [list, want] of pauses) {
      const { res, kept } = takeHabit({ ...fullHabit(), pauses: list });
      assert.deepEqual(kept.pauses, want, JSON.stringify(list));
      assert.equal(res.ahead, false);
      assert.doesNotThrow(() => Stats.cellState(kept, '2026-11-06', 0, TODAY));
    }
    for (const key of ['created', 'order', 'u']) {
      for (const bad of NOT_A_NUMBER) assert.equal(key in takeHabit({ ...fullHabit(), [key]: bad }).kept, false, `${key} = ${JSON.stringify(bad)}`);
    }
    for (const bad of NOT_A_NUMBER) {
      const s = M.emptyState();
      M.mergeDoc(s, MONTH, { v: 1, items: [{ ...fullCheck(), at: bad }] });
      const { at, ...rest } = fullCheck();
      assert.deepEqual(s.checks.get(rest.id), rest, `at = ${JSON.stringify(bad)}`);
    }
  });

  test('a running timer keeps what is usable: text, times, target, steps and the clock offset are each checked', () => {
    for (const bad of NOT_TEXT) assert.equal('desc' in takeTimer({ ...fullTimer(), desc: bad }).kept, false, `desc = ${JSON.stringify(bad)}`);
    for (const key of ['pausedMs', 'lapAt', 'confirmed', 'off', 'pOff']) {
      for (const bad of NOT_A_NUMBER) {
        const { res, kept } = takeTimer({ ...fullTimer(), [key]: bad });
        assert.equal(key in kept, false, `${key} = ${JSON.stringify(bad)}`);
        assert.equal(res.ahead, false);
        const { [key]: dropped, ...rest } = fullTimer();
        assert.deepEqual(kept, rest);
      }
    }
    // Paused at a moment that is not a number reads as not paused.
    for (const bad of ['x', '5', true, [], {}]) {
      const { kept } = takeTimer({ ...fullTimer(), pausedAt: bad });
      assert.equal(kept.pausedAt, null, JSON.stringify(bad));
      assert.ok(Number.isFinite(M.taskElapsed(kept, NOW)));
    }
    // The offset of the device that started it: any finite number, either sign.
    for (const off of [0, 12, -600_000, 0.5, 86_400_000]) {
      for (const [timer, slot] of [[fullTimer(), 'task'], [fullFocusTimer(), 'focus']]) {
        const { res, kept } = takeTimer({ ...timer, off }, slot);
        assert.equal(kept.off, off);
        assert.deepEqual(res, { changed: true, ahead: false }, `off ${off}`);
      }
    }
    assert.equal('off' in takeTimer({ id: 'f', start: NOW, off: 1e400 }, 'focus').kept, false, 'an offset that is not finite');
    // Stored steps that hold a null: the usable ones go on, or the task runs without steps.
    assert.deepEqual(takeTimer({ ...fullTimer(), steps: [null, { name: 'Load', ms: null }] }).kept.steps, [{ name: 'Load', ms: null }]);
    assert.equal('steps' in takeTimer({ ...fullTimer(), steps: [null] }).kept, false);
  });

  test('settings: a switch that is not true or false goes back to its default; the queued task needs text', () => {
    for (const bad of [null, 0, 1, 'yes', 'false', [], {}]) {
      const s = M.emptyState();
      M.mergeDoc(s, 'meta', metaWith([], { settings: { sound: bad, haptics: false, motion: bad, theme: 'x' }, settingsU: NOW }));
      assert.deepEqual(s.settings, { sound: true, haptics: false, motion: true, theme: 'x' }, JSON.stringify(bad));
      const t = M.emptyState();
      M.importAll(t, { app: 'ghost-lap', v: 1, docs: { meta: metaWith([], { settings: { sound: bad, haptics: false }, settingsU: NOW }) } }, NOW + DAY);
      assert.deepEqual(t.settings, { sound: true, haptics: false, motion: true }, `import ${JSON.stringify(bad)}`);
    }
    for (const plan of [7, 'essay', [], ['x'], {}, { desc: 7 }, { desc: null }, { desc: ['x'] }]) {
      const s = M.emptyState();
      const res = M.mergeDoc(s, 'meta', metaWith([], { plan, planU: NOW }));
      assert.equal(s.plan, null, JSON.stringify(plan));
      assert.equal(res.ahead, true);
    }
  });

  test('a repair is made on each device and is not by itself written back; the next change saved in the document carries it', () => {
    const bad = { ...fullTask(), steps: [null, STEPS[0]], target: { ms: 5, basis: 'ghost' }, find: 'x', note: 7 };
    const store = {
      [BUCKET]: { v: 1, items: [bad] },
      meta: metaWith([{ ...fullHabit(), sched: [null], pauses: [{ from: 5 }], created: 'x' }]),
      active: activeWith({ ...fullTimer(), steps: [null], target: 'fast', off: 'x' }, { ...fullFocusTimer(), target: { ms: -1 } }),
      [MONTH]: { v: 1, items: [{ ...fullCheck(), at: 'noon' }] },
    };
    const before = json(store);
    const a = M.emptyState();
    const b = M.emptyState();
    assert.deepEqual(syncWithStore(a, store), { changed: true, wrote: [] });
    assert.deepEqual(store, before, 'the stored documents');
    assert.deepEqual(a.log.get('t_x').steps, [STEPS[0]]);
    assert.equal(a.log.get('t_x').target, null);
    assert.equal('sched' in a.habits.get('h_x'), false);
    assert.equal('steps' in a.active.task, false);
    assert.equal(a.active.focus.target, null);
    assert.deepEqual(syncWithStore(a, store), { changed: false, wrote: [] });
    assert.deepEqual(syncWithStore(b, store), { changed: true, wrote: [] });
    assert.deepEqual(snapshot(a), snapshot(b));
    assertSound(a);
    // A change of this device's own in each document: what is saved then is the repaired version.
    M.putRec(a, { ...a.log.get('t_x'), desc: 'PCR setup, plate 2' }, NOW + MIN);
    M.putHabit(a, { ...a.habits.get('h_x'), name: 'Gym, mornings' }, NOW + MIN);
    M.setActive(a, 'task', { ...a.active.task, desc: 'Renamed' }, NOW + MIN);
    M.setCheck(a, 'h_x', '2026-11-18', 1, NOW + MIN);
    assert.deepEqual([...syncWithStore(a, store).wrote].sort(), [BUCKET, MONTH, 'active', 'meta'].sort());
    assert.deepEqual(store[BUCKET].items[0].steps, [STEPS[0]]);
    assert.equal(store[BUCKET].items[0].target, null);
    assert.equal('find' in store[BUCKET].items[0] || 'note' in store[BUCKET].items[0], false);
    assert.equal('sched' in store.meta.habits[0] || 'created' in store.meta.habits[0], false);
    assert.equal('steps' in store.active.task || 'off' in store.active.task, false);
    assert.equal(store.active.focus.target, null);
    assert.equal('at' in store[MONTH].items.find((c) => c.id === fullCheck().id), false);
    assert.equal(settle([a, b], store), 2, 'rounds until nothing moves');
    assert.deepEqual(snapshot(a), snapshot(b));
  });

  test('a device that holds the unrepaired version repairs its own copy and does not send either version', () => {
    // It got there without passing the checks (say, written by the app from another malformed value).
    const bad = { ...fullTask(), target: { ms: 5, basis: 'ghost', ghostDay: 'NaN-NaN-NaN' } };
    const holder = M.emptyState();
    holder.log.set(bad.id, json(bad));
    holder.active = { ...holder.active, task: { ...fullTimer(), target: json(bad.target) }, taskU: NOW };
    const store = { [BUCKET]: { v: 1, items: [json(bad)] }, active: activeWith({ ...fullTimer(), target: json(bad.target) }) };
    const before = json(store);
    const fresh = M.emptyState();
    assert.equal(settle([fresh, holder], store), 2, 'rounds until nothing moves');
    assert.deepEqual(store, before, 'the stored documents');
    assert.equal(holder.log.get(bad.id).target, null, 'the holder repaired the copy it held');
    assert.equal(holder.active.task.target, null);
    assert.deepEqual(snapshot(fresh), snapshot(holder));
  });

  // A page of an earlier version takes every record whose required fields
  // are of the right type, keeps its own copy against one with the same
  // change time, and writes back whatever the stored document lacks.
  const olderPage = (held) => {
    const mine = new Map(held.map((r) => [r.id, json(r)]));
    let slot = null;
    return {
      holds: (id) => mine.get(id),
      get timer() {
        return slot;
      },
      sync(store, docId) {
        let wrote = false;
        if (docId === 'active') {
          const doc = store.active;
          if (!slot || doc.taskU > slot.taskU) slot = { task: doc.task, taskU: doc.taskU };
          else if (doc.taskU < slot.taskU || JSON.stringify(doc.task) !== JSON.stringify(slot.task)) {
            store.active = { ...doc, ...json(slot) };
            wrote = true;
          }
          return wrote;
        }
        const stored = new Map(store[docId].items.map((r) => [r.id, r]));
        for (const [id, r] of stored) {
          const own = mine.get(id);
          if (!own || (r.u || 0) > (own.u || 0)) mine.set(id, json(r));
          else if (JSON.stringify(own) !== JSON.stringify(r)) wrote = true;
        }
        for (const id of mine.keys()) if (!stored.has(id)) wrote = true;
        if (wrote) store[docId] = { v: 1, items: [...mine.values()].map(json) };
        return wrote;
      },
    };
  };

  test('beside a page of an earlier version, which writes its own copy back, nothing is written while nothing changes', () => {
    // A target from an earlier version (no day), and a run with its times in nanoseconds.
    const dayless = { ...fullTask(), target: { ms: 25 * MIN, basis: 'ghost', ghostDesc: 'Read econ' } };
    const nanos = { ...fullFocus(), start: START * 1e6, end: (START + 20 * MIN) * 1e6 };
    const endless = { ...focus('f_big', START - HOUR), ms: 1e300, u: NOW };
    const fine = { ...task('t_fine', START - 2 * HOUR), u: NOW };
    const impossible = { ...fullTimer(), start: NOW * 1e6 };
    const store = { [BUCKET]: { v: 1, items: [dayless, nanos, endless, fine].map(json) }, active: activeWith(impossible) };
    const before = json(store);
    const older = olderPage([dayless, nanos, endless, fine]);
    const newer = M.emptyState();
    const round = () => {
      let writes = syncWithStore(newer, store).wrote.length;
      for (const id of [BUCKET, 'active']) if (older.sync(store, id)) writes++;
      return writes;
    };
    for (let i = 0; i < 6; i++) assert.equal(round(), 0, `round ${i + 1}: writes by the two devices`);
    assert.deepEqual(store, before, 'the stored documents');
    assert.deepEqual([...newer.log.keys()].sort(), ['t_fine', 't_x']);
    assert.equal(newer.log.get('t_x').target, null);
    assert.equal(newer.active.task, null, 'the timer with an impossible start reads as no timer');
    assertSound(newer);

    // A change made on the newer page goes out once. The older page takes it, puts its own copies back
    // beside it, and that is the end of it.
    M.putRec(newer, { ...newer.log.get('t_fine'), desc: 'Stats problem set 5' }, NOW + MIN);
    const started = { id: 't_new', desc: 'Essay', start: NOW + MIN, pausedAt: null, pausedMs: 0, target: null };
    M.setActive(newer, 'task', started, NOW + MIN);
    assert.equal(round(), 3, 'the newer page saves its two documents; the older one puts its copies back in the week');
    assert.deepEqual(store[BUCKET].items.map((r) => r.id).sort(), ['f_big', 'f_x', 't_fine', 't_x']);
    for (let i = 0; i < 6; i++) assert.equal(round(), 0, `after the change, round ${i + 1}`);
    assert.equal(older.holds('t_fine').desc, 'Stats problem set 5', 'the older page took the change');
    assert.deepEqual(older.timer.task, started, 'and the timer started on the newer page, which is the later change there too');
    assert.equal(newer.log.get('t_fine').desc, 'Stats problem set 5');
    assert.deepEqual(newer.active.task, started);
    assert.equal(newer.log.has('f_big') || newer.log.has('f_x'), false);
  });

  test('a time no clock could show, or a length of impossible size, makes a log record unusable; it is left where it lies', () => {
    const impossible = {
      'times in nanoseconds': { start: START * 1e6, end: (START + 20 * MIN) * 1e6 },
      'times in microseconds': { start: START * 1e3, end: (START + 20 * MIN) * 1e3 },
      'a start past the last date there is': { start: 8.64e15 + 1, end: 8.64e15 + 2 },
      'a start of 1e300': { start: 1e300 },
      'a start long before 1970': { start: -1e14, end: -1e14 + 20 * MIN },
      'a start just before 1970': { start: -1 },
      'a start after 2100': { start: Date.UTC(2100, 0, 1) + 1, end: Date.UTC(2100, 0, 1) + 20 * MIN },
      'an end of 1e300': { end: 1e300 },
      'an end past the last date there is': { end: 8.64e15 + 1 },
      'an end before 1970': { end: -1e14 },
      'a length of 1e300': { ms: 1e300 },
      'a length of 1e15': { ms: 1e15 },
      'a length of 1e14': { ms: 1e14 },
      'a length of a year and a day': { ms: 367 * DAY },
      'a length below nothing': { ms: -5 },
    };
    const good = { ...task('t_good', START - HOUR), u: NOW };
    for (const [what, over] of Object.entries(impossible)) {
      for (const whole of [fullTask(), fullFocus()]) {
        const rec = { ...whole, ...over };
        const label = `${rec.kind}: ${what}`;
        // Wherever it is filed: in the week it claims, or planted in another.
        for (const docId of new Set([BUCKET, M.logBucket(rec)])) {
          const s = M.emptyState();
          assert.deepEqual(M.mergeDoc(s, docId, { v: 1, items: [rec] }), { changed: false, ahead: false }, label);
          assert.equal(s.log.size, 0, label);
          assert.equal(s.rev, 0, label);
        }
        // The good record beside it is taken, and the document is not one to rewrite.
        const beside = M.emptyState();
        assert.deepEqual(M.mergeDoc(beside, BUCKET, { v: 1, items: [rec, good] }), { changed: true, ahead: false }, label);
        assert.deepEqual([...beside.log.keys()], ['t_good'], label);
        // A good copy held here with the same change time stays, and is not sent: the page that
        // stored the other one would only send it back.
        const holder = M.emptyState();
        holder.log.set(whole.id, json(whole));
        assert.deepEqual(M.mergeDoc(holder, BUCKET, { v: 1, items: [rec] }), { changed: false, ahead: false }, label);
        assert.deepEqual(holder.log.get(whole.id), whole, label);
        // A later change held here does go out.
        M.putRec(holder, { ...whole, note: 'changed here' }, NOW + MIN);
        assert.deepEqual(M.mergeDoc(holder, BUCKET, { v: 1, items: [rec] }), { changed: false, ahead: true }, label);
        // A saved copy and a backup file are read the same way.
        for (const read of ['loadAll', 'importAll']) {
          const t = M.emptyState();
          assert.deepEqual(M[read](t, { app: 'ghost-lap', v: 1, docs: { [BUCKET]: { v: 1, items: [rec, good] } } }, NOW + DAY), [BUCKET], `${read}: ${label}`);
          assert.deepEqual([...t.log.keys()], ['t_good'], `${read}: ${label}`);
          assertSound(t, `${read}: ${label}`);
        }
      }
    }
    // The limits themselves are usable: 1970, 2100, no time at all, a year.
    const edges = [{ start: 0, end: 20 * MIN }, { end: Date.UTC(2100, 0, 1) }, { ms: 0 }, { ms: 366 * DAY }];
    for (const over of edges) {
      const rec = { ...fullFocus(), ...over };
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, M.logBucket(rec), { v: 1, items: [rec] }), { changed: true, ahead: false }, JSON.stringify(over));
      assert.deepEqual(s.log.get(rec.id), rec);
    }
    // A deletion needs only its id and a start to file it under, as before.
    const gone = { id: 't_x', kind: 'task', start: START, u: NOW, del: 1 };
    assert.deepEqual(takeLog(gone).kept, gone);
  });

  test('the other times and lengths in a record are each held to the same limits, and removed when outside them', () => {
    const NO_TIME = [1e300, -1e300, 8.64e15 + 1, NOW * 1e6, NOW * 1e3, -1, -1e14, Date.UTC(2100, 0, 1) + 1];
    const NO_LENGTH = [1e300, 1e14, 367 * DAY, -1, -1e12];
    for (const bad of NO_TIME) {
      const what = `time ${bad}`;
      assert.equal('created' in takeHabit({ ...fullHabit(), created: bad }).kept, false, what);
      const c = M.emptyState();
      assert.deepEqual(M.mergeDoc(c, MONTH, { v: 1, items: [{ ...fullCheck(), at: bad }] }), { changed: true, ahead: false }, what);
      assert.equal('at' in c.checks.get(fullCheck().id), false, what);
      assert.deepEqual(takeLog({ ...fullTask(), steps: [{ name: 'A', ms: 5, at: bad }] }).kept.steps, [{ name: 'A', ms: 5 }], what);
      const t = takeTimer({ ...fullTimer(), confirmed: bad, pausedAt: bad }).kept;
      assert.equal('confirmed' in t, false, what);
      assert.equal(t.pausedAt, null, `${what}: reads as not paused`);
    }
    for (const bad of NO_LENGTH) {
      const what = `length ${bad}`;
      assert.deepEqual(takeLog({ ...fullTask(), steps: [{ name: 'A', ms: bad }] }).kept.steps, [{ name: 'A', ms: null }], what);
      assert.equal(takeLog({ ...fullTask(), target: { ms: bad, basis: 'scaled' } }).kept.target, null, what);
      assert.equal('lapAt' in takeTimer({ ...fullTimer(), lapAt: bad }).kept, false, what);
    }
    // Time paused can be a little below zero (two devices, two clocks), but not of any size.
    for (const ok of [0, 5 * MIN, -3 * MIN, 366 * DAY]) {
      assert.equal(takeLog({ ...fullTask(), pausedMs: ok }).kept.pausedMs, ok);
      assert.equal(takeTimer({ ...fullTimer(), pausedMs: ok }).kept.pausedMs, ok);
    }
    for (const bad of [1e300, -1e300, 1e12, -1e12, 367 * DAY]) {
      assert.equal('pausedMs' in takeLog({ ...fullTask(), pausedMs: bad }).kept, false, `paused ${bad}`);
      const t = takeTimer({ ...fullTimer(), pausedMs: bad }).kept;
      assert.equal('pausedMs' in t, false, `paused ${bad}`);
      assert.ok(M.taskElapsed(t, NOW) <= 10 * MIN, `paused ${bad}: the timer shows a length it could have`);
    }
    // A clock offset of more than a day is not one.
    for (const bad of [86_400_001, -9e9, 1e300]) {
      const t = takeTimer({ ...fullTimer(), off: bad, pOff: bad }).kept;
      assert.equal('off' in t || 'pOff' in t, false, `offset ${bad}`);
    }
  });

  test('a running timer whose start no clock could show reads as no timer, and the next start made here is the later change', () => {
    for (const start of [NOW * 1e6, NOW * 1e3, 1e300, 8.64e15 + 1, -5, -1e14, Date.UTC(2100, 0, 1) + 1]) {
      for (const [slot, timer] of [['task', fullTimer()], ['focus', fullFocusTimer()]]) {
        const what = `${slot} start ${start}`;
        const { s, res, kept } = takeTimer({ ...timer, start }, slot);
        assert.equal(kept, null, what);
        assert.equal(s.active[`${slot}U`], NOW, `${what}: its change time is taken`);
        assert.equal(res.ahead, false, `${what}: nothing to write back`);
        assert.deepEqual(M.mergeDoc(s, 'active', json(slot === 'task' ? activeWith({ ...timer, start }) : activeWith(null, { ...timer, start }))), { changed: false, ahead: false }, what);
        assert.equal(M.taskElapsed(s.active.task, NOW), 0);
        // A timer started here afterwards is later than it, even on a clock that is behind.
        const mine = { id: 'mine', desc: 'Essay', start: NOW - HOUR };
        M.setActive(s, slot, mine, NOW - HOUR);
        assert.ok(s.active[`${slot}U`] > NOW, what);
        assert.equal(M.mergeDoc(s, 'active', json(slot === 'task' ? activeWith({ ...timer, start }) : activeWith(null, { ...timer, start }))).ahead, true, `${what}: and is to be saved`);
        assert.deepEqual(s.active[slot], mine, what);
      }
    }
    // The limits themselves are usable.
    for (const start of [0, Date.UTC(2100, 0, 1)]) assert.equal(takeTimer({ id: 'f', start }, 'focus').kept.start, start);
  });

  test('a change time no clock could show makes a record unusable: nothing could ever be made later than it', () => {
    const NO_TIME = [1e300, 2 ** 53, 8.64e15 + 1, NOW * 1e6, NOW * 1e3, Date.UTC(2100, 0, 1) + 1, -1, -1e14];
    const gone = { id: 't_x', kind: 'task', start: START, u: NOW, del: 1 };
    const goneHabit = { id: 'h_x', u: NOW, del: 1 };
    for (const u of NO_TIME) {
      const what = `u = ${u}`;
      // A finished record, a deletion, a habit, a deleted habit and a tick, each beside a good one.
      const good = { ...task('t_good', START - HOUR), u: NOW };
      for (const rec of [fullTask(), fullFocus(), gone]) {
        const s = M.emptyState();
        assert.deepEqual(M.mergeDoc(s, BUCKET, { v: 1, items: [{ ...rec, u }, good] }), { changed: true, ahead: false }, what);
        assert.deepEqual([...s.log.keys()], ['t_good'], what);
      }
      for (const rec of [fullHabit(), goneHabit]) {
        const s = M.emptyState();
        assert.deepEqual(M.mergeDoc(s, 'meta', metaWith([{ ...rec, u }])), { changed: false, ahead: false }, what);
        assert.equal(s.habits.size, 0, what);
      }
      const c = M.emptyState();
      assert.deepEqual(M.mergeDoc(c, MONTH, { v: 1, items: [{ ...fullCheck(), u }] }), { changed: false, ahead: false }, what);
      assert.equal(c.checks.size, 0, what);

      // From a backup file it would otherwise be stamped with that time, and "Erase everything"
      // would then set a mark that nothing made afterwards could get past.
      const s = M.emptyState();
      const file = { app: 'ghost-lap', v: 1, docs: { [BUCKET]: { v: 1, items: [{ ...fullTask(), u }, good] }, meta: metaWith([{ ...fullHabit(), u }]), [MONTH]: { v: 1, items: [{ ...fullCheck(), u }] } } };
      M.importAll(s, json(file), NOW);
      assert.deepEqual([[...s.log.keys()], s.habits.size, s.checks.size], [['t_good'], 0, 0], `import: ${what}`);
      M.wipeAll(s, NOW + MIN);
      assert.equal(s.flags.wipedAt, NOW + MIN, `${what}: the erase mark is an ordinary time`);
      M.putRec(s, task('t_after', NOW + 2 * MIN), NOW + 2 * MIN);
      const again = M.emptyState();
      M.loadAll(again, json(M.exportAll(s)));
      assert.deepEqual(M.tasks(again).map((r) => r.id), ['t_after'], `${what}: what is logged after an erase is kept`);

      // A copy held here with a real change time is the one to save: the stored one cannot be told
      // from a record that was never changed.
      const holder = M.emptyState();
      holder.log.set('t_x', json(fullTask()));
      assert.deepEqual(M.mergeDoc(holder, BUCKET, { v: 1, items: [{ ...fullTask(), desc: 'Other', u }] }), { changed: false, ahead: true }, what);
      assert.deepEqual(holder.log.get('t_x'), fullTask(), what);
    }
    // A deletion is filed by its start, which has to be a time as well.
    for (const start of [1e300, NOW * 1e6, -1, Date.UTC(2100, 0, 1) + 1]) {
      const s = M.emptyState();
      assert.deepEqual(M.mergeDoc(s, BUCKET, { v: 1, items: [{ ...gone, start }] }), { changed: false, ahead: false }, `deleted, start = ${start}`);
      assert.equal(s.log.size, 0);
      assert.deepEqual(M.docIds(s), ['active', 'meta'], 'no document is named after it');
    }
    // The limits themselves are usable.
    for (const u of [0, 1, Date.UTC(2100, 0, 1)]) assert.equal(takeLog({ ...fullTask(), u }).kept.u, u);
  });

  test('flags and the change times of the settings, the queued task and the timers are held to the same limit', () => {
    const NO_TIME = [1e300, 2 ** 53, 8.64e15 + 1, NOW * 1e6, Date.UTC(2100, 0, 1) + 1, -1];
    for (const bad of NO_TIME) {
      const what = `time ${bad}`;
      // An "erase everything" mark of that size would kill every record there is and every one made after it.
      const s = populated();
      const before = snapshot(s);
      const meta = json(M.docBody(s, 'meta'));
      const res = M.mergeDoc(s, 'meta', { ...meta, flags: { ...meta.flags, wipedAt: bad, 'intro': bad, 'unlike:a|b': bad } });
      assert.deepEqual(snapshot(s), before, `${what}: nothing is erased and no flag is taken`);
      assert.equal(res.changed, false, what);
      assert.equal('wipedAt' in s.flags, false, what);
      // The same from a saved copy and a backup file.
      for (const read of ['loadAll', 'importAll']) {
        const t = M.emptyState();
        M[read](t, { app: 'ghost-lap', v: 1, docs: { meta: metaWith([fullHabit()], { flags: { wipedAt: bad, 'unlike:a|b': bad } }), [BUCKET]: { v: 1, items: [fullTask()] } } }, NOW + DAY);
        assert.deepEqual(Object.keys(t.flags), [], `${read}: ${what}`);
        assert.equal(M.tasks(t).length, 1, `${read}: ${what}`);
        assert.equal(M.habits(t).length, 1, `${read}: ${what}`);
      }
      // A timer, the settings and the queued task that claim such a change time are not taken ...
      const a = M.emptyState();
      const active = { v: 1, task: fullTimer(), taskU: bad, focus: fullFocusTimer(), focusU: bad };
      assert.deepEqual(M.mergeDoc(a, 'active', json(active)), { changed: false, ahead: false }, what);
      assert.deepEqual([a.active.task, a.active.taskU, a.active.focus, a.active.focusU], [null, 0, null, 0], what);
      const m = M.emptyState();
      assert.deepEqual(M.mergeDoc(m, 'meta', metaWith([], { settings: { sound: false, haptics: false, motion: false }, settingsU: bad, plan: { desc: 'Next' }, planU: bad })), { changed: false, ahead: false }, what);
      assert.deepEqual([m.settings, m.settingsU, m.plan, m.planU], [M.DEFAULT_SETTINGS, 0, null, 0], what);
      // ... so what is done here afterwards is an ordinary change, which is saved and can be undone.
      const mine = { id: 't_mine', desc: 'Essay', start: NOW, pausedAt: null, pausedMs: 0, target: null };
      M.setActive(a, 'task', mine, NOW);
      assert.equal(a.active.taskU, NOW, what);
      assert.equal(M.mergeDoc(a, 'active', json(active)).ahead, true, `${what}: the timer started here is to be saved`);
      assert.deepEqual(a.active.task, mine, what);
      M.setActive(a, 'task', null, NOW + MIN);
      assert.equal(M.mergeDoc(a, 'active', json(active)).ahead, true, what);
      assert.equal(a.active.task, null, `${what}: and stopping it stops it`);
      M.wipeAll(a, NOW + 2 * MIN);
      assert.equal(a.flags.wipedAt, NOW + 2 * MIN, what);
    }
    // A flag set in 2100 is still a flag.
    const s = M.emptyState();
    M.mergeDoc(s, 'meta', metaWith([], { flags: { intro: Date.UTC(2100, 0, 1) } }));
    assert.equal(M.hasFlag(s, 'intro'), true);
  });

  test('the same checks apply to a saved copy and to a backup file', () => {
    const docs = {
      [BUCKET]: { v: 1, items: [{ ...fullTask(), steps: [null, STEPS[0]], desc: 7, target: { ms: 5, basis: 'ghost' } }, { ...fullFocus(), note: {}, pattern: 'x' }] },
      meta: metaWith([{ ...fullHabit(), sched: [null], pauses: 'always' }]),
      [MONTH]: { v: 1, items: [{ ...fullCheck(), at: 'noon' }] },
      active: activeWith({ ...fullTimer(), steps: [null] }),
    };
    for (const read of ['loadAll', 'importAll']) {
      const s = M.emptyState();
      M[read](s, json({ app: 'ghost-lap', v: 1, docs }), NOW + DAY);
      const t = s.log.get('t_x');
      assert.deepEqual(t.steps, [STEPS[0]], read);
      assert.equal('desc' in t, false, read);
      assert.equal(t.target, null, read);
      const f = s.log.get('f_x');
      assert.equal('note' in f || 'pattern' in f, false, read);
      const h = s.habits.get('h_x');
      assert.equal('sched' in h || 'pauses' in h, false, read);
      assert.equal('at' in s.checks.get(fullCheck().id), read === 'importAll', `${read}: a restored tick gets a time; a loaded one is left without`);
      if (read === 'loadAll') assert.equal('steps' in s.active.task, false);
      assertSound(s, read);
    }
  });

  test('the rules the screens run can read every record that is let through', () => {
    const BAD = [
      null, 0, 7, -3, 'x', '', true, [], [null], [5, 'x', null, {}], {}, { a: 1 }, '2026-13-45', 9e15,
      [{ name: null }], [{ name: 'A', ms: 'x' }], [{ name: 'A' }], [{ from: 5, days: 1 }], [{ from: '2026-11-01' }], [{ from: '2026-11-01', to: 7 }],
      { ms: 'x' }, { ms: 5, basis: 'ghost' }, { ms: 5, basis: 'ghost', ghostDay: 7, ghostDesc: {} }, { text: 5, tier: 'x' }, { id: 5 },
    ];
    const draw = (s) => {
      const tasks = M.tasks(s);
      const runs = M.focusRuns(s);
      const valueOf = (h, d) => M.checkValue(s, h, d);
      const unlike = Result.unlikeSet(s);
      Game.totals(s); Game.week(s, NOW); Game.dipChange(s, NOW); Game.statusLine(s, NOW, {}); Game.openBoxes(s, NOW); Game.queued(s, NOW);
      Insights.patterns(s, NOW); Insights.shownPatterns(s);
      Stats.boards(runs, NOW, {}); Stats.dailyTotals(tasks, runs, TODAY, 14); Stats.whyBreakdown(runs, T.addDays(TODAY, -30));
      Sim.suggestions('', tasks, 6, NOW);
      Targets.targetSource(Targets.focusTarget(runs, NOW, {}).target, TODAY);
      for (const h of M.habits(s)) {
        Stats.habitSummary(h, valueOf, TODAY); Stats.habitGrid(h, valueOf, TODAY); Game.checkFeedback(s, h, TODAY, NOW);
        Stats.withPause(Stats.withDueDays(h, [true, false, true, false, true, false, true], TODAY), !h.archived, TODAY);
      }
      for (const r of tasks) {
        Result.taskResult(s, r); Targets.targetSource(r.target, TODAY); Steps.stepUsuals(r.steps, tasks); Steps.stepCounts(r.steps);
        Targets.targetSource(Targets.taskTarget(r.desc, tasks, NOW, { unlike }).target, TODAY); Steps.lastStepsFor(r.desc, tasks, { unlike });
        for (const st of r.steps || []) { T.clock(st.ms || 0); Steps.plannedMs(st.name); }
        if (r.find) assert.equal(typeof r.find.text, 'string');
      }
      for (const r of runs) { Result.focusResult(s, r, NOW); Targets.targetSource(r.target, TODAY); }
      const a = s.active.task;
      if (a) {
        assert.ok(Number.isFinite(M.taskElapsed(a, NOW)));
        Targets.targetSource(a.target && a.target.ms ? a.target : null, TODAY);
        Targets.taskMarks(a.target, Targets.taskTarget(a.desc, tasks, NOW, { unlike }).pool);
        if (Array.isArray(a.steps) && a.steps.length) {
          Steps.timeLeft(a.steps, Steps.stepUsuals(a.steps, tasks), 0);
          Steps.backStep(Steps.skipStep(Steps.completeStep(a, M.taskElapsed(a, NOW), NOW)));
          Steps.closeSteps(a, M.taskElapsed(a, NOW), NOW);
        }
      }
      if (s.active.focus) Targets.focusMarks(runs, NOW, s.active.focus.target, {});
      for (const k of Object.keys(M.DEFAULT_SETTINGS)) assert.equal(typeof s.settings[k], 'boolean', `setting ${k}`);
      JSON.stringify(M.exportAll(s, NOW));
    };
    const required = { task: ['id', 'kind', 'start', 'end', 'ms'], habit: ['id', 'name', 'days'], timer: ['id', 'start'] };
    const nested = {
      target: ['ms', 'basis', 'ghostId', 'ghostDesc', 'ghostDay', 'days'],
      steps: ['name', 'ms', 'at', 'note', 'skip'],
      find: ['type', 'tier', 'text'],
      pattern: ['id', 'kind', 'text', 'basis'],
    };
    let drawn = 0;
    const attempt = (label, docs) => {
      for (const read of ['loadAll', 'importAll']) {
        const s = M.emptyState();
        assert.doesNotThrow(() => {
          M[read](s, json({ app: 'ghost-lap', v: 1, docs }), NOW);
          draw(s);
        }, `${read}: ${label}`);
        // What would be saved is taken back unchanged.
        const again = M.emptyState();
        M.loadAll(again, json(M.exportAll(s, NOW)));
        for (const id of M.docIds(again)) assert.deepEqual(M.mergeDoc(again, id, json(M.docBody(s, id))), { changed: false, ahead: false }, `${read}: ${label}: ${id}`);
        drawn++;
      }
    };
    const peer = { ...task('t_peer', START - 3 * DAY, { desc: 'PCR setup', steps: json(STEPS) }), u: NOW - 3 * DAY };
    const logDocs = (rec) => {
      const docs = { [M.logBucket(peer)]: { v: 1, items: [peer] } };
      (docs[M.logBucket(rec)] = docs[M.logBucket(rec)] || { v: 1, items: [] }).items.push(rec);
      return docs;
    };
    for (const bad of BAD) {
      const tag = JSON.stringify(bad);
      for (const key of Object.keys({ ...fullTask(), ...fullFocus() })) {
        if (required.task.includes(key)) continue;
        attempt(`task.${key} = ${tag}`, logDocs({ ...fullTask(), [key]: bad }));
        attempt(`focus.${key} = ${tag}`, logDocs({ ...fullFocus(), pattern: fullTask().pattern, [key]: bad }));
      }
      for (const [field, keys] of Object.entries(nested)) {
        for (const key of keys) {
          const inner = field === 'steps' ? [{ ...STEPS[0], [key]: bad }, STEPS[2]] : { ...fullTask()[field], [key]: bad };
          attempt(`task.${field}.${key} = ${tag}`, logDocs({ ...fullTask(), [field]: inner }));
          if (field === 'target' || field === 'steps') attempt(`timer.${field}.${key} = ${tag}`, { ...logDocs(fullTask()), active: activeWith({ ...fullTimer(), [field]: inner }) });
        }
      }
      for (const key of Object.keys(fullHabit())) {
        if (required.habit.includes(key)) continue;
        attempt(`habit.${key} = ${tag}`, { meta: metaWith([{ ...fullHabit(), [key]: bad }]), [MONTH]: { v: 1, items: [fullCheck()] } });
      }
      attempt(`habit.sched[0].from = ${tag}`, { meta: metaWith([{ ...fullHabit(), sched: [{ from: bad, days: [true] }, fullHabit().sched[1]] }]) });
      attempt(`habit.pauses[0].to = ${tag}`, { meta: metaWith([{ ...fullHabit(), pauses: [{ from: '2026-11-05', to: bad }] }]) });
      attempt(`check.at = ${tag}`, { meta: metaWith([fullHabit()]), [MONTH]: { v: 1, items: [{ ...fullCheck(), at: bad }] } });
      for (const key of Object.keys(fullTimer())) {
        if (required.timer.includes(key)) continue;
        attempt(`timer.${key} = ${tag}`, { ...logDocs(fullTask()), active: activeWith({ ...fullTimer(), [key]: bad }, { ...fullFocusTimer(), [key]: bad }) });
      }
      attempt(`settings.sound = ${tag}`, { meta: metaWith([], { settings: { sound: bad }, settingsU: NOW }) });
      attempt(`plan = ${tag}`, { meta: metaWith([], { plan: bad, planU: NOW }) });
      attempt(`plan.desc = ${tag}`, { meta: metaWith([], { plan: { desc: bad }, planU: NOW }) });
    }
    // Numbers of impossible size, in every place a time or a length is read: the required ones too.
    const beside = (rec) => ({ [M.logBucket(peer)]: { v: 1, items: [peer, rec] } });
    for (const bad of [1e300, -1e300, 8.64e15 + 1, NOW * 1e6, NOW * 1e3, 1e15, 1e14, 1e12, 367 * DAY, -1, -1e12, -1e14]) {
      for (const key of ['start', 'end', 'ms', 'pausedMs']) {
        attempt(`task.${key} = ${bad}`, beside({ ...fullTask(), [key]: bad }));
        attempt(`focus.${key} = ${bad}`, beside({ ...fullFocus(), pattern: fullTask().pattern, [key]: bad }));
      }
      attempt(`task.steps.ms = ${bad}`, beside({ ...fullTask(), steps: [{ ...STEPS[0], ms: bad, at: bad }, STEPS[2]] }));
      attempt(`task.target.ms = ${bad}`, beside({ ...fullTask(), target: { ...GHOST, ms: bad } }));
      attempt(`habit.created = ${bad}`, { meta: metaWith([{ ...fullHabit(), created: bad }]), [MONTH]: { v: 1, items: [{ ...fullCheck(), at: bad }] } });
      for (const key of ['start', 'pausedAt', 'pausedMs', 'lapAt', 'confirmed', 'off', 'pOff']) {
        attempt(`timer.${key} = ${bad}`, { ...logDocs(fullTask()), active: activeWith({ ...fullTimer(), [key]: bad }, { ...fullFocusTimer(), [key]: bad }) });
      }
    }
    assert.ok(drawn > 2500, `${drawn} malformed variants drawn`);
  });

  test('the scratch document `clock` is no part of the data: it is not merged, listed, wiped or carried in a copy', () => {
    for (const body of [{}, { v: 1 }, { holder: 'abc', expiresAt: '2026-11-18T14:00:05Z' }, { items: [task('t_c', NOW)], habits: [habit('h_c')], task: fullTimer(), taskU: NOW + DAY, flags: { wipedAt: NOW + DAY } }]) {
      const empty = M.emptyState();
      assert.deepEqual(M.mergeDoc(empty, 'clock', json(body)), { changed: false, ahead: false });
      assert.equal(empty.rev, 0);
      const full = populated();
      const before = snapshot(full);
      assert.deepEqual(M.mergeDoc(full, 'clock', json(body)), { changed: false, ahead: false });
      assert.deepEqual(snapshot(full), before);
    }
    const full = populated();
    assert.deepEqual(M.mergeDoc(full, 'clock', null), { changed: false, ahead: false }, 'a missing clock document is nothing to send');
    assert.equal(M.docIds(full).includes('clock'), false);
    assert.equal(M.docBody(full, 'clock'), null);
    assert.equal('clock' in M.exportAll(full, NOW).docs, false);
    const copy = { app: 'ghost-lap', v: 1, docs: { clock: { items: [task('t_c', NOW)], habits: [habit('h_c')] } } };
    for (const read of ['loadAll', 'importAll']) {
      const s = M.emptyState();
      assert.deepEqual(M[read](s, json(copy), NOW), [], read);
      assert.equal(s.log.size + s.habits.size, 0, read);
    }
    assert.equal(M.wipeAll(full, NOW + DAY).includes('clock'), false);
  });
});

// ======================================================================
// timers and clocks that differ
// ======================================================================

describe('model: a timer handed to a device whose clock differs', () => {
  // The offset is kept in the module, so every test puts it back to "not known".
  const withOffset = (ms, fn) => {
    M.setClockOffset(ms);
    try {
      return fn();
    } finally {
      M.setClockOffset(null);
    }
  };
  let n = 0;
  const timer = (start, extra = {}) => ({ id: `t_clock_${++n}`, desc: 'Essay draft', start, pausedAt: null, pausedMs: 0, target: null, ...extra });

  test('with no offset known, a started timer carries none', () => {
    const s = M.emptyState();
    M.setActive(s, 'task', timer(NOW), NOW);
    M.setActive(s, 'focus', { id: 'f_plain', start: NOW }, NOW);
    assert.equal('off' in s.active.task, false);
    assert.equal('off' in s.active.focus, false);
  });

  test('a timer being started records this device\'s offset; changing it or putting it back does not', () => {
    withOffset(-600_000, () => {
      const s = M.emptyState();
      const t = timer(NOW);
      assert.deepEqual(M.setActive(s, 'task', t, NOW), ['active']);
      assert.deepEqual(s.active.task, { ...t, off: -600_000 });
      assert.equal('off' in t, false, 'the object passed in is not changed');
      M.setActive(s, 'focus', { id: 'f_started', start: NOW }, NOW);
      assert.equal(s.active.focus.off, -600_000);
      // An offset of zero is an offset.
      withOffset(0, () => {
        const z = M.emptyState();
        M.setActive(z, 'task', timer(NOW), NOW);
        assert.equal(z.active.task.off, 0);
      });
      // Pausing later, on a device whose own offset is different: the starter's offset stays.
      M.setClockOffset(42);
      M.setActive(s, 'task', { ...s.active.task, pausedAt: NOW + MIN }, NOW + MIN);
      assert.equal(s.active.task.off, -600_000);
      // A timer from elsewhere that carries no offset is not given this device's:
      // changed here (same timer, later moment) ...
      const other = M.emptyState();
      M.mergeDoc(other, 'active', { task: timer(NOW - HOUR), taskU: NOW - HOUR, focus: null, focusU: 0 });
      M.setActive(other, 'task', { ...other.active.task, desc: 'Renamed' }, NOW);
      assert.equal('off' in other.active.task, false);
      // ... or put back after being discarded (Undo).
      const undone = other.active.task;
      M.setActive(other, 'task', null, NOW + 1);
      M.setActive(other, 'task', undone, NOW + 2);
      assert.equal('off' in other.active.task, false);
      // Clearing a slot still works.
      M.setActive(s, 'task', null, NOW + 2 * MIN);
      assert.equal(s.active.task, null);
    });
  });

  test('both offsets known and more than 2 s apart: the start is moved onto this device\'s clock', () => {
    // The starter's clock is 10 minutes fast (its offset from the store is -10 min); it started 5 real minutes ago.
    const fast = timer(NOW + 5 * MIN, { off: -10 * MIN });
    withOffset(0, () => {
      assert.equal(M.timerStart(fast, NOW), NOW - 5 * MIN);
      assert.equal(M.taskElapsed(fast, NOW), 5 * MIN);
      assert.equal(M.focusElapsed({ id: 'f_fast', start: NOW + 5 * MIN, off: -10 * MIN }, NOW), 5 * MIN);
      assert.equal(M.timerGuessed(fast), false);
    });
    // The other way round: the starter's clock is right and this device's is 10 minutes fast.
    const right = timer(NOW - 15 * MIN, { off: 0 });
    withOffset(-10 * MIN, () => {
      assert.equal(M.timerStart(right, NOW), NOW - 5 * MIN);
      assert.equal(M.taskElapsed(right, NOW), 5 * MIN);
    });
    // The starter's clock is 10 minutes slow.
    withOffset(0, () => assert.equal(M.timerStart(timer(NOW - 15 * MIN, { off: 10 * MIN }), NOW), NOW - 5 * MIN));
    // Paused time is still taken off.
    withOffset(0, () => assert.equal(M.taskElapsed({ ...fast, pausedMs: MIN, pausedAt: NOW - MIN }, NOW), 3 * MIN));
  });

  test('offsets within 2 s of each other count as one clock: the start is left as it is', () => {
    for (const [off, own] of [[0, 0], [1500, 0], [0, 2000], [-600_000, -598_000], [300, -1700]]) {
      withOffset(own, () => {
        const t = timer(NOW - 5 * MIN, { off });
        assert.equal(M.timerStart(t, NOW), NOW - 5 * MIN, `${off} and ${own}`);
        assert.equal(M.timerGuessed(t), false);
      });
    }
    withOffset(0, () => assert.equal(M.timerStart(timer(NOW - 5 * MIN, { off: 2001 }), NOW), NOW - 5 * MIN + 2001, 'just over 2 s apart'));
  });

  test('a start worked out from two offsets is never later than now', () => {
    withOffset(0, () => {
      const t = timer(NOW - MIN, { off: 10 * MIN });
      assert.equal(M.timerStart(t, NOW), NOW);
      assert.equal(M.taskElapsed(t, NOW), 0);
      assert.equal(M.timerStart(t, NOW + HOUR), NOW + 9 * MIN, 'later on it is simply the worked-out start');
      assert.ok(M.timerStart(t) <= Date.now(), 'with no moment given, the device clock is the limit');
    });
  });

  test('when either offset is not known, the timer is read as before', () => {
    // A start in the past is taken as written, whatever is or is not known.
    const plain = timer(NOW - 5 * MIN);
    M.noteTimer(plain, NOW - 4 * MIN);
    assert.equal(M.timerStart(plain, NOW), NOW - 5 * MIN);
    assert.equal(M.timerGuessed(plain), false);
    withOffset(-10 * MIN, () => assert.equal(M.timerStart(plain, NOW), NOW - 5 * MIN, 'own offset known, the timer\'s not'));
    const carried = timer(NOW - 5 * MIN, { off: -10 * MIN });
    assert.equal(M.timerStart(carried, NOW), NOW - 5 * MIN, 'the timer\'s offset known, this device\'s not');
    assert.equal(M.timerGuessed(carried), false);

    // A start in this device's future: count from when this device first saw the timer, and say it is a guess.
    const ahead = timer(NOW + 5 * MIN);
    assert.equal(M.timerStart(ahead, NOW), NOW + 5 * MIN, 'not yet seen: nothing to fall back on');
    assert.equal(M.timerGuessed(ahead), false);
    M.noteTimer(ahead, NOW - MIN);
    M.noteTimer(ahead, NOW); // only the first sighting counts
    assert.equal(M.timerStart(ahead, NOW), NOW - MIN);
    assert.equal(M.taskElapsed(ahead, NOW), MIN);
    assert.equal(M.timerGuessed(ahead), true);
    withOffset(0, () => {
      assert.equal(M.timerStart(ahead, NOW), NOW - MIN, 'own offset alone changes nothing');
      assert.equal(M.timerGuessed(ahead), true);
    });
    // Up to 5 s ahead of the first sighting is an ordinary delay, not a clock difference.
    const close = timer(NOW + 5000);
    M.noteTimer(close, NOW);
    assert.equal(M.timerStart(close, NOW), NOW + 5000);
    assert.equal(M.timerGuessed(close), false);
  });

  test('a guess gives way to the worked-out start once both offsets are there', () => {
    const t = timer(NOW + 5 * MIN, { off: -10 * MIN });
    M.noteTimer(t, NOW - 20_000);
    assert.equal(M.timerStart(t, NOW), NOW - 20_000, 'before this device knows its own offset: counted from first sight');
    assert.equal(M.timerGuessed(t), true);
    withOffset(0, () => {
      assert.equal(M.timerStart(t, NOW), NOW - 5 * MIN);
      assert.equal(M.timerGuessed(t), false);
    });
    // Offsets that agree mean the start is exact, even though it reads as later than the first sighting.
    const same = timer(NOW + MIN, { off: 500 });
    M.noteTimer(same, NOW);
    withOffset(0, () => {
      assert.equal(M.timerStart(same, NOW), NOW + MIN);
      assert.equal(M.timerGuessed(same), false);
    });
  });

  test('a pause records the offset of the device that made it; a resume takes it off again', () => {
    withOffset(-3 * MIN, () => {
      const s = M.emptyState();
      M.setActive(s, 'task', timer(NOW - 10 * MIN), NOW - 10 * MIN);
      const asked = { ...s.active.task, pausedAt: NOW - 5 * MIN };
      M.setActive(s, 'task', asked, NOW - 5 * MIN);
      assert.deepEqual(s.active.task, { ...asked, pOff: -3 * MIN });
      assert.equal('pOff' in asked, false, 'the object passed in is not changed');
      // Changed while paused, on a device with another offset: the pause is still the first device's.
      M.setClockOffset(42);
      M.setActive(s, 'task', { ...s.active.task, desc: 'Renamed' }, NOW - 4 * MIN);
      assert.equal(s.active.task.pOff, -3 * MIN);
      // Put back after a discard (Undo): as it was.
      const paused = s.active.task;
      M.setActive(s, 'task', null, NOW - 3 * MIN);
      M.setActive(s, 'task', paused, NOW - 3 * MIN + 1);
      assert.deepEqual(s.active.task, paused);
      // Resumed: a running timer carries no pause, so no pause offset either.
      M.setActive(s, 'task', { ...paused, pausedAt: null, pausedMs: 30_000 }, NOW - 2 * MIN);
      assert.equal('pOff' in s.active.task, false);
      assert.equal(s.active.task.off, -3 * MIN, 'the starter\'s offset stays');
      // An offset of zero is an offset.
      M.setClockOffset(0);
      M.setActive(s, 'task', { ...s.active.task, pausedAt: NOW - MIN }, NOW - MIN);
      assert.equal(s.active.task.pOff, 0);
    });
    // With no offset known a pause records none, and does not keep one left by an earlier pause.
    const s = M.emptyState();
    M.mergeDoc(s, 'active', { task: timer(NOW - HOUR, { off: 0, pOff: -3 * MIN }), taskU: NOW - HOUR, focus: null, focusU: 0 });
    M.setActive(s, 'task', { ...s.active.task, pausedAt: NOW }, NOW);
    assert.equal('pOff' in s.active.task, false);
    // A focus run is never paused; nothing is added to it.
    withOffset(7, () => {
      const f = M.emptyState();
      M.setActive(f, 'focus', { id: 'f_p', start: NOW - MIN }, NOW - MIN);
      M.setActive(f, 'focus', { ...f.active.focus, confirmed: NOW }, NOW);
      assert.equal('pOff' in f.active.focus, false);
    });
  });

  test('a paused timer keeps its length on a device whose clock differs, whichever of the two is off', () => {
    // Started 10 real minutes ago and paused 5 real minutes ago, on a device whose clock is 3 minutes
    // fast (its offset from the store is -3 min). NOW is the true time.
    const onFast = timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 2 * MIN, pOff: -3 * MIN });
    for (const own of [0, null, -3 * MIN, 10 * MIN, -12 * MIN]) {
      withOffset(own, () => {
        const here = NOW - (own || 0); // what this device's clock shows
        assert.equal(M.taskElapsed(onFast, here), 5 * MIN, `own offset ${own}`);
        assert.equal(onFast.pausedAt - M.timerStart(onFast, here), 5 * MIN, `own offset ${own}: what Finish saves`);
        assert.equal(M.timerStart(onFast, here), onFast.start, 'start and pause were written by one clock: the start is exact');
        assert.equal(M.timerGuessed(onFast), false);
      });
    }
    // 12 minutes fast: the start reads as later than the moment this device first saw the timer.
    const farAhead = timer(NOW + 2 * MIN, { off: -12 * MIN, pausedAt: NOW + 7 * MIN, pOff: -12 * MIN });
    M.noteTimer(farAhead, NOW);
    for (const own of [0, null]) {
      withOffset(own, () => {
        assert.equal(M.taskElapsed(farAhead, NOW), 5 * MIN, `own offset ${own}`);
        assert.equal(M.timerGuessed(farAhead), false);
      });
    }
    // The other way round: started and paused on the right device, read on one that is 10 minutes fast.
    const onRight = timer(NOW - 10 * MIN, { off: 0, pausedAt: NOW - 5 * MIN, pOff: 0 });
    withOffset(-10 * MIN, () => assert.equal(M.taskElapsed(onRight, NOW + 10 * MIN), 5 * MIN));
    // Started on the fast device, paused on the right one: the start is moved onto the pause's clock,
    // and every device reads the same length.
    const crossed = timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 5 * MIN, pOff: 0 });
    for (const own of [0, null, -3 * MIN]) {
      withOffset(own, () => {
        assert.equal(M.timerStart(crossed, NOW - (own || 0)), NOW - 10 * MIN, `own offset ${own}`);
        assert.equal(M.taskElapsed(crossed, NOW - (own || 0)), 5 * MIN, `own offset ${own}`);
        assert.equal(M.timerGuessed(crossed), false);
      });
    }
    // ... and never to a moment after the pause.
    withOffset(0, () => assert.equal(M.taskElapsed(timer(NOW - MIN, { off: 10 * MIN, pausedAt: NOW, pOff: 0 }), NOW), 0));
    // Earlier pauses are still taken off.
    withOffset(0, () => assert.equal(M.taskElapsed({ ...onFast, pausedMs: 2 * MIN }, NOW), 3 * MIN));
    // Pause offsets within 2 s of the starter's are one clock.
    withOffset(0, () => assert.equal(M.timerStart(timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 2 * MIN, pOff: -3 * MIN + 1500 }), NOW), NOW - 7 * MIN));
  });

  test('timerPausedAt goes with timerStart: the two are on one clock, and their difference is the time worked', () => {
    for (const nothing of [null, undefined, timer(NOW - MIN), { id: 'f_run', start: NOW - MIN }, timer(NOW - MIN, { pausedAt: 0 })]) {
      assert.equal(M.timerPausedAt(nothing), null, JSON.stringify(nothing));
    }
    // Each started 10 real minutes ago and paused 5 real minutes ago; NOW is the true time.
    const cases = {
      'started and paused on a device 3 minutes fast': timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 2 * MIN, pOff: -3 * MIN }),
      'started on the fast device, paused on a right one': timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 5 * MIN, pOff: 0 }),
      'started on a right device, paused on the fast one': timer(NOW - 10 * MIN, { off: 0, pausedAt: NOW - 2 * MIN, pOff: -3 * MIN }),
      'started on a device 12 minutes slow, paused on one 12 minutes fast': timer(NOW - 22 * MIN, { off: 12 * MIN, pausedAt: NOW + 7 * MIN, pOff: -12 * MIN }),
      'no offset on either': timer(NOW - 10 * MIN, { pausedAt: NOW - 5 * MIN }),
      'with two minutes paused before': timer(NOW - 12 * MIN, { off: 0, pausedAt: NOW - 5 * MIN, pOff: 0, pausedMs: 2 * MIN }),
    };
    for (const [what, t] of Object.entries(cases)) {
      // Whatever this device's own clock says, or whether it knows its offset at all.
      for (const own of [null, 0, -3 * MIN, 12 * MIN, -12 * MIN]) {
        withOffset(own, () => {
          const here = NOW - (own || 0);
          const label = `${what}, read with own offset ${own}`;
          assert.equal(M.timerPausedAt(t), t.pausedAt, label);
          assert.equal(M.timerPausedAt(t) - M.timerStart(t, here) - t.pausedMs, 5 * MIN, `${label}: what Finish saves`);
          assert.equal(M.taskElapsed(t, here), 5 * MIN, `${label}: what the clock face shows`);
          assert.ok(M.timerStart(t, here) <= M.timerPausedAt(t), `${label}: the start is not after the pause`);
          assert.equal(M.timerGuessed(t), false, label);
        });
      }
    }
  });

  test('a pause that carries no offset is read as it was written, unless it then lies before the start', () => {
    // No account, or the store never said the time. One device started and paused it: exact, however
    // far its clock is from this one's. The start is not replaced by the first sighting.
    const written = timer(NOW + 2 * MIN, { pausedAt: NOW + 7 * MIN });
    M.noteTimer(written, NOW);
    for (const own of [null, 0]) {
      withOffset(own, () => {
        assert.equal(M.taskElapsed(written, NOW), 5 * MIN, `own offset ${own}`);
        assert.equal(M.timerStart(written, NOW), NOW + 2 * MIN);
        assert.equal(M.timerGuessed(written), false);
      });
    }
    withOffset(0, () => assert.equal(M.taskElapsed(timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 2 * MIN }), NOW), 5 * MIN, 'the starter\'s offset alone does not move the start'));
    // Paused HERE, on a start that reads as later than the pause: two clocks, and nothing to say how
    // far apart. The timer is read as a running one is: from the first sighting, as a guess.
    const split = timer(NOW + 5 * MIN, { pausedAt: NOW });
    M.noteTimer(split, NOW - MIN);
    assert.equal(M.taskElapsed(split, NOW), MIN);
    assert.equal(M.timerGuessed(split), true);
    // With the starter's offset and this device's, that start is worked out instead.
    const known = timer(NOW + 5 * MIN, { off: -10 * MIN, pausedAt: NOW });
    withOffset(0, () => {
      assert.equal(M.taskElapsed(known, NOW), 5 * MIN);
      assert.equal(M.timerGuessed(known), false);
    });
  });

  test('a pause made on one device and ended on another: the time paused is worked out across the two clocks', () => {
    // On a device 3 minutes fast: started 10 real minutes ago, paused 6 real minutes ago.
    const held = () => {
      const s = M.emptyState();
      M.mergeDoc(s, 'active', { task: timer(NOW - 7 * MIN, { off: -3 * MIN, pausedAt: NOW - 3 * MIN, pOff: -3 * MIN }), taskU: NOW - 6 * MIN, focus: null, focusU: 0 });
      return s;
    };
    // The way the page resumes: the time since `pausedAt`, added to what was paused before.
    const resume = (s, now) => {
      const a = s.active.task;
      M.setActive(s, 'task', { ...a, pausedAt: null, pausedMs: (a.pausedMs || 0) + (now - a.pausedAt) }, now);
      return s.active.task;
    };
    // Resumed on the right device 4 real minutes ago: paused for 2 minutes, 8 minutes worked by now.
    withOffset(0, () => {
      const t = resume(held(), NOW - 4 * MIN);
      assert.equal(t.pausedMs, 2 * MIN);
      assert.equal('pOff' in t, false);
      assert.equal(M.taskElapsed(t, NOW), 8 * MIN, 'on the device that resumed it');
      withOffset(-3 * MIN, () => assert.equal(M.taskElapsed(t, NOW + 3 * MIN), 8 * MIN, 'and back on the fast one'));
    });
    // Resumed on the device that paused it: nothing to work out.
    withOffset(-3 * MIN, () => assert.equal(resume(held(), NOW - MIN).pausedMs, 2 * MIN));
    // Clocks within 2 s of each other are one clock.
    withOffset(-3 * MIN + 1500, () => assert.equal(resume(held(), NOW - MIN).pausedMs, 2 * MIN));
    // The time paused never comes out below what was paused before (here the resume reads as before the pause).
    withOffset(-60 * MIN, () => assert.equal(resume(held(), NOW - 4 * MIN).pausedMs, 0));
    // Without both offsets it is left as the page worked it out.
    assert.equal(resume(held(), NOW - 4 * MIN).pausedMs, -MIN, 'this device\'s offset not known');
    withOffset(0, () => {
      const s = M.emptyState();
      M.mergeDoc(s, 'active', { task: timer(NOW - 7 * MIN, { pausedAt: NOW - 3 * MIN }), taskU: NOW - 6 * MIN, focus: null, focusU: 0 });
      assert.equal(resume(s, NOW - 4 * MIN).pausedMs, -MIN, 'the pause carries none');
      // A figure the caller did not get by that sum is not touched.
      const other = held();
      M.setActive(other, 'task', { ...other.active.task, pausedAt: null, pausedMs: 90_000 }, NOW - 4 * MIN);
      assert.equal(other.active.task.pausedMs, 90_000);
    });
  });

  test('timerGuessed is false when there is no timer, and an offset that is not a number counts as not known', () => {
    assert.equal(M.timerGuessed(null), false);
    assert.equal(M.timerGuessed(undefined), false);
    for (const bad of [undefined, null, NaN, Infinity, '5', {}]) {
      M.setClockOffset(-10 * MIN);
      M.setClockOffset(bad);
      const s = M.emptyState();
      M.setActive(s, 'task', timer(NOW), NOW);
      assert.equal('off' in s.active.task, false, String(bad));
      assert.equal(M.timerStart(timer(NOW - MIN, { off: 10 * MIN }), NOW), NOW - MIN, String(bad));
    }
    M.setClockOffset(null);
  });

  test('the offset travels with the timer through a merge and a saved copy, and never reaches the finished record by itself', () => {
    withOffset(-10 * MIN, () => {
      const a = M.emptyState();
      M.setActive(a, 'task', timer(NOW), NOW);
      const b = M.emptyState();
      assert.deepEqual(M.mergeDoc(b, 'active', json(M.docBody(a, 'active'))), { changed: true, ahead: false });
      assert.equal(b.active.task.off, -10 * MIN);
      const c = M.emptyState();
      M.loadAll(c, json(M.exportAll(a, NOW)));
      assert.equal(c.active.task.off, -10 * MIN);
      assert.deepEqual(pull(a, b), { changed: false, ahead: false });
    });
  });
});
