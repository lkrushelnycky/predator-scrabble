// Tests for src/core/time.js and src/core/model.js.
//
// Tests marked `todo: 'BUG: ...'` assert the behaviour the README or the
// comments in the code promise and currently fail. They are kept so the
// defect stays visible; the suite still exits 0.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../src/core/time.js';
import * as M from '../src/core/model.js';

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

/** A burst of random edits on one device. `clock()` must never repeat. */
function randomEdits(state, rand, clock, tag, { wipes = true } = {}) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const n = 2 + Math.floor(rand() * 12);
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
    else if (r < 0.75) M.setSettings(state, { sound: rand() < 0.5, motion: rand() < 0.5 }, t);
    else if (r < 0.8) M.setFlag(state, 'flag' + Math.floor(rand() * 3), t);
    else if (r < 0.85) M.stampFlag(state, 'flag' + Math.floor(rand() * 3), t);
    else if (r < 0.9) M.setPlan(state, rand() < 0.5 ? { desc: `${tag}-${i}` } : null, t);
    else if (r < 0.97 || !wipes) M.setActive(state, rand() < 0.5 ? 'task' : 'focus', rand() < 0.6 ? { id: `${tag}-${i}`, start: t } : null, t);
    else M.wipeAll(state, t);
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

  test('04:00 to 04:59 on the morning the clocks go forward belongs to that day',
    { todo: 'BUG: dayKey subtracts four real hours, so on the spring-forward day the rollover happens at 05:00' },
    (t) => {
      if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
      withTZ('America/New_York', () => {
        // README / time.js: "A day rolls over at 04:00 local time".
        assert.equal(T.dayKey(local(2026, 3, 8, 4, 0)), '2026-03-08');
        assert.equal(T.dayKey(local(2026, 3, 8, 4, 30)), '2026-03-08');
        assert.equal(T.dayKey(local(2026, 3, 8, 4, 59)), '2026-03-08');
      });
    });

  test('03:00 to 03:59 on the morning the clocks go back still belongs to the day before',
    { todo: 'BUG: dayKey subtracts four real hours, so on the fall-back day the rollover happens at 03:00' },
    (t) => {
      if (!zoneWorks('America/New_York')) return t.skip('no time zone data');
      withTZ('America/New_York', () => {
        assert.equal(T.dayKey(local(2026, 11, 1, 3, 0)), '2026-10-31');
        assert.equal(T.dayKey(local(2026, 11, 1, 3, 30)), '2026-10-31');
        assert.equal(T.dayKey(local(2026, 11, 1, 3, 59)), '2026-10-31');
      });
    });

  test('dayStartTs(k) is the first instant dayKey calls k, on every day of 2026 in zones with daylight saving',
    { todo: 'BUG: dayKey(dayStartTs("2026-03-08")) is "2026-03-07" in New York; the two functions disagree twice a year' },
    (t) => {
      const bad = [];
      for (const zone of ['America/New_York', 'Europe/Berlin', 'Australia/Sydney']) {
        if (!zoneWorks(zone)) continue;
        withTZ(zone, () => {
          let k = '2026-01-01';
          for (let i = 0; i < 365; i++) {
            const start = T.dayStartTs(k);
            if (T.dayKey(start) !== k) bad.push(`${zone}: dayKey(dayStartTs(${k})) = ${T.dayKey(start)}`);
            if (T.dayKey(start - 1) !== T.addDays(k, -1)) bad.push(`${zone}: 1 ms before ${k} starts is ${T.dayKey(start - 1)}`);
            k = T.addDays(k, 1);
          }
        });
      }
      assert.deepEqual(bad, []);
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

  test('words rounds to the nearest minute',
    { todo: 'BUG: words rounds to seconds and then to minutes, so 89.5 s (1.49 min) reads "2 min"' },
    () => {
      assert.equal(T.words(89_500), '1 min'); // 1 min 29.5 s
      assert.equal(T.words(59 * MIN + 29_500), '59 min'); // 59 min 29.5 s is not an hour
    });

  test('signedClock shows the documented examples with a true minus sign', () => {
    assert.equal(T.signedClock(130_000), '+2:10');
    assert.equal(T.signedClock(-45_000), '−0:45');
    assert.equal(T.signedClock(0), '+0:00');
    assert.equal(T.signedClock(-HOUR - 1_000), '−1:00:01');
  });

  test('a difference that displays as zero carries no minus sign',
    { todo: 'BUG: signedClock(-1) is "−0:00"; any difference from −1 to −999 ms shows as minus zero' },
    () => {
      // clock() drops the part of a second, so these all display 0:00.
      for (const ms of [-1, -500, -999]) {
        assert.match(T.signedClock(ms), /0:00$/);
        assert.doesNotMatch(T.signedClock(ms), /^−/, `signedClock(${ms}) = ${T.signedClock(ms)}`);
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

  test('checks are bucketed by the year of the day they are for', () => {
    assert.equal(M.checkBucket({ day: '2026-11-18' }), 'checks-2026');
    assert.equal(M.checkBucket({ day: '2026-12-31' }), 'checks-2026');
    assert.equal(M.checkBucket({ day: '2027-01-01' }), 'checks-2027');
    assert.equal(M.checkId('h_gym', '2026-11-18'), 'h_gym@2026-11-18');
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

  test('a year of daily use makes about 55 documents', () => {
    const s = M.emptyState();
    for (let d = 0; d < 365; d++) {
      const day = T.addDays('2026-01-01', d);
      const start = T.dayStartTs(day) + 10 * HOUR;
      M.putRec(s, task(`t_${d}`, start), start + 30 * MIN);
      M.setCheck(s, 'h_gym', day, 1, start);
    }
    const ids = M.docIds(s);
    assert.ok(ids.length >= 54 && ids.length <= 57, `${ids.length} documents`);
    assert.equal(ids.filter((id) => id.startsWith('checks-')).length, 1);
  });

  test('a year of checks for seven daily habits stays under the 256 KiB document limit',
    { todo: 'BUG: checks-YYYY is one document a year; 7 daily habits make it about 268 KB, over the store limit model.js quotes' },
    () => {
      const s = M.emptyState();
      const ids = [];
      for (let i = 0; i < 7; i++) ids.push(M.newId('h', NOW + i));
      for (let d = 0; d < 365; d++) {
        const day = T.addDays('2026-01-01', d);
        for (const h of ids) M.setCheck(s, h, day, 1, NOW + d);
      }
      const bytes = Buffer.byteLength(JSON.stringify(M.docBody(s, 'checks-2026')));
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

  test('setCheck writes one record per habit and day, in the year of the day', () => {
    const s = M.emptyState();
    assert.deepEqual(M.setCheck(s, 'h_gym', '2026-11-18', 1, NOW), ['checks-2026']);
    assert.deepEqual(s.checks.get('h_gym@2026-11-18'), { id: 'h_gym@2026-11-18', habit: 'h_gym', day: '2026-11-18', v: 1, u: NOW });
    // Ticking 31 December after midnight on 1 January still saves to the old year.
    const jan1 = local(2027, 1, 1, 1, 0);
    assert.deepEqual(M.setCheck(s, 'h_gym', T.dayKey(jan1), 1, jan1), ['checks-2026']);
    assert.equal(M.checkValue(s, 'h_gym', '2026-12-31'), 1);
    assert.deepEqual(M.setCheck(s, 'h_gym', '2027-01-01', 2, jan1 + DAY), ['checks-2027']);
    assert.equal(s.checks.size, 3);
  });

  test('clearing a check keeps a record so the clear can reach other devices', () => {
    const s = M.emptyState();
    M.setCheck(s, 'h_gym', TODAY, 1, NOW);
    M.setCheck(s, 'h_gym', TODAY, 0, NOW + 1);
    assert.equal(M.checkValue(s, 'h_gym', TODAY), 0);
    assert.deepEqual(s.checks.get('h_gym@' + TODAY), { id: 'h_gym@' + TODAY, habit: 'h_gym', day: TODAY, v: 0, u: NOW + 1 });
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
});

describe('model: documents', () => {
  test('meta and active always exist; ids are sorted and one per bucket', () => {
    assert.deepEqual(M.docIds(M.emptyState()), ['active', 'meta']);
    const s = populated();
    const ids = M.docIds(s);
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes('meta') && ids.includes('active'));
    assert.ok(ids.includes('checks-2025') && ids.includes('checks-2026'));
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
    assert.deepEqual(M.docBody(s, 'checks-2025').items.map((c) => c.id), ['h_gym@2025-12-31']);
    assert.equal(M.docBody(s, 'checks-2026').items.length, 4, 'cleared checks are stored too');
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
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', { items: [] }), { changed: false, ahead: false });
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
    for (const id of ['meta', 'active', 'log-w2968', 'checks-2026', 'unknown']) {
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
    assert.deepEqual(M.mergeDoc(s, 'checks-1999', null), { changed: false, ahead: false });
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
    assert.deepEqual(M.mergeDoc(s, 'checks-2026', body), { changed: true, ahead: true });
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 0);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-17'), 1);
    assert.equal(M.checkValue(s, 'h_gym', '2026-11-18'), 2);
    // Another year's document is not behind because of these.
    assert.deepEqual(M.mergeDoc(s, 'checks-2027', { items: [] }), { changed: false, ahead: false });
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

  test('two copies of one record with the same change time but different contents are reconciled',
    { todo: 'BUG: on equal u mergeDoc reports neither changed nor ahead, so both sides keep their own copy for good' },
    () => {
      const start = NOW - HOUR;
      const a = M.emptyState();
      const b = M.emptyState();
      M.putRec(a, task('t_1', start, { desc: 'written on the phone' }), NOW);
      M.putRec(b, task('t_1', start, { desc: 'written on the laptop' }), NOW);
      const first = pull(a, b);
      const second = pull(b, a);
      assert.ok(first.changed || first.ahead || second.changed || second.ahead, 'somebody notices the difference');
      assert.equal(a.log.get('t_1').desc, b.log.get('t_1').desc);
    });

  test('a change made here is not undone by the very copy it replaced',
    { todo: 'BUG: mutators stamp u = now even when the copy being replaced is newer, so the store copy wins the next merge (hits "Load example data" after removing it, and devices whose clocks differ)' },
    () => {
      const start = NOW - 3 * DAY;
      const bucket = M.logBucket({ start });
      const tomb = { id: 't_demo_000', kind: 'task', start, u: NOW, del: 1 };
      const s = M.emptyState();
      M.mergeDoc(s, bucket, { items: [json(tomb)] }); // deleted an hour ago, as the store knows
      // Put the record back with a stamp from the past, as demo.js addDemo does (u = rec.end).
      M.putRec(s, task('t_demo_000', start), start + 30 * MIN);
      assert.equal(M.tasks(s).length, 1);
      // The store still holds the tombstone and delivers it again.
      const res = M.mergeDoc(s, bucket, { items: [json(tomb)] });
      assert.equal(M.tasks(s).length, 1, 'the record that was just put back is still there');
      assert.equal(res.ahead, true, 'and it is sent to the store');
    });

  test('a timer stopped here stays stopped even if the device that started it has a fast clock',
    { todo: 'BUG: setActive stamps the stop with this device\'s clock; if the starter\'s clock was ahead, the next merge starts the timer again' },
    () => {
      const skew = 90_000; // the phone's clock is 90 s fast
      const store = {};
      const phone = M.emptyState();
      const laptop = M.emptyState();
      M.setActive(phone, 'task', { id: 't_1', desc: 'Essay', start: NOW + skew }, NOW + skew);
      syncWithStore(phone, store);
      syncWithStore(laptop, store);
      assert.equal(laptop.active.task.id, 't_1');
      // 30 real seconds later the laptop finishes the task.
      M.putRec(laptop, task('t_1', NOW), NOW + 30_000);
      M.setActive(laptop, 'task', null, NOW + 30_000);
      syncWithStore(laptop, store);
      assert.equal(laptop.active.task, null);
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
    M.importAll(a, json(staleCopyOfB));
    M.importAll(b, json(staleCopyOfB));
    assert.ok(!M.tasks(a).some((r) => r.id === 't_1'));
    assert.ok(!M.tasks(b).some((r) => r.id === 't_1'));
  });

  test('randomised: three copies merged in any order give the same result, and merging again changes nothing', () => {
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
        for (const i of order) assert.notEqual(M.importAll(s, json(exports[i])), null);
        return s;
      });
      const first = snapshot(results[0]);
      for (const [i, s] of results.entries()) assert.deepEqual(snapshot(s), first, `seed ${seed}, order ${orders[i]}`);
      const rev = results[0].rev;
      for (const e of exports) assert.deepEqual(M.importAll(results[0], json(e)), [], `seed ${seed}`);
      assert.equal(results[0].rev, rev, `seed ${seed}`);
      assert.deepEqual(snapshot(results[0]), first, `seed ${seed}`);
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
    }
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
    assert.deepEqual(s.active, { task: null, taskU: NOW, focus: null, focusU: NOW });
    assert.deepEqual(s.settings, { sound: false, haptics: true, motion: true }, 'settings are kept');
    assert.equal(s.settingsU, NOW - 8 * DAY);
    assert.equal(s.flags.wipedAt, NOW);
  });

  test('wipeAll leaves tombstones, not gaps, and no task or habit words', () => {
    const s = populated();
    const logIds = [...s.log.keys()].sort();
    M.wipeAll(s, NOW);
    assert.deepEqual([...s.log.keys()].sort(), logIds);
    for (const r of s.log.values()) {
      assert.equal(r.del, 1, r.id);
      assert.deepEqual(Object.keys(r).sort(), ['del', 'id', 'kind', 'start', 'u']);
    }
    for (const h of s.habits.values()) assert.deepEqual(Object.keys(h).sort(), ['del', 'id', 'u']);
    for (const c of s.checks.values()) assert.equal(c.v, 0, c.id);
    const text = JSON.stringify(M.exportAll(s, 0));
    for (const word of ['Stats problem set', 'Read econ', 'Gym', 'Stats lecture', 'History essay', 'Chem lab']) {
      assert.ok(!text.includes(word), `"${word}" is still stored`);
    }
  });

  test('wipeAll names every document it changed', () => {
    const s = populated();
    const idsBefore = M.docIds(s);
    const before = Object.fromEntries(idsBefore.map((id) => [id, JSON.stringify(M.docBody(s, id))]));
    const dirty = new Set(M.wipeAll(s, NOW));
    for (const id of new Set([...idsBefore, ...M.docIds(s)])) {
      if (before[id] !== JSON.stringify(M.docBody(s, id))) assert.ok(dirty.has(id), `${id} changed but was not returned`);
    }
    assert.ok(dirty.has('meta') && dirty.has('active'));
  });

  test('wipeAll on an empty state is harmless', () => {
    const s = M.emptyState();
    assert.deepEqual(M.wipeAll(s, NOW).sort(), ['active', 'meta']);
    assert.deepEqual(M.tasks(s), []);
    assert.equal(s.flags.wipedAt, NOW);
    assert.deepEqual(M.docIds(s), ['active', 'meta']);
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
    const fresh = M.emptyState();
    syncWithStore(fresh, store);
    assert.deepEqual(M.tasks(fresh), []);
    assert.deepEqual(M.habits(fresh), []);
    assert.equal(M.hasFlag(fresh, 'tip:home'), false);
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

  test('a wipe also removes records another device made before it and had not synced yet',
    { todo: 'BUG: wipeAll only tombstones records the wiping device holds; older records from an unsynced device come back on every device' },
    () => {
      const a = populated();
      const b = M.emptyState();
      const store = {};
      settle([a, b], store);
      // Offline on b, an hour before the wipe:
      M.putRec(b, task('t_offline', NOW - 2 * HOUR), NOW - HOUR);
      M.putHabit(b, habit('h_offline', { name: 'Seminar' }), NOW - HOUR);
      M.setCheck(b, 'h_offline', '2026-11-18', 1, NOW - HOUR);
      // "Delete everything, on every device" on a:
      M.wipeAll(a, NOW);
      settle([a, b], store);
      assert.deepEqual(M.tasks(a).map((r) => r.id), [], 'tasks on the device that wiped');
      assert.deepEqual(M.tasks(b).map((r) => r.id), [], 'tasks on the other device');
      assert.deepEqual(M.habits(a).map((h) => h.id), []);
      assert.deepEqual(M.checks(a).map((c) => c.id), []);
    });

  test('a wipe keeps deleted what was already deleted, even if another device edited it in between',
    { todo: 'BUG: wipeAll skips existing tombstones and cleared checks, so an edit made elsewhere before the wipe outranks them and the record returns' },
    () => {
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
      settle([a, b], store);
      assert.deepEqual(M.tasks(a).map((r) => r.id), []);
      assert.deepEqual(M.checks(a).map((c) => c.id), []);
    });
});

describe('model: exportAll and importAll', () => {
  test('a backup is a labelled set of every document', () => {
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

  test('an empty state exports and imports as nothing', () => {
    const backup = json(M.exportAll(M.emptyState(), NOW));
    assert.deepEqual(Object.keys(backup.docs).sort(), ['active', 'meta']);
    const s = M.emptyState();
    assert.deepEqual(M.importAll(s, backup), []);
    assert.equal(s.rev, 0);
  });

  test('round trip through JSON into an empty state gives back the same data', () => {
    const src = populated();
    const backup = JSON.parse(JSON.stringify(M.exportAll(src, NOW)));
    const dst = M.emptyState();
    const changed = M.importAll(dst, backup);
    assert.deepEqual([...changed].sort(), M.docIds(src));
    assert.deepEqual(snapshot(dst), snapshot(src));
    assert.deepEqual(M.tasks(dst), M.tasks(src));
    assert.deepEqual(M.focusRuns(dst), M.focusRuns(src));
    assert.deepEqual(M.habits(dst), M.habits(src));
    assert.deepEqual(json(M.checks(dst)).sort((x, y) => (x.id < y.id ? -1 : 1)), json(M.checks(src)).sort((x, y) => (x.id < y.id ? -1 : 1)));
    assert.deepEqual(dst.settings, src.settings);
    assert.deepEqual(dst.plan, src.plan);
    assert.deepEqual(dst.active, src.active);
    assert.equal(M.hasFlag(dst, 'tip:home'), true);
    assert.equal(dst.log.get('t_gone').del, 1, 'tombstones travel in the backup');
    assert.equal(dst.habits.get('h_gone').del, 1);
    assert.equal(dst.checks.get('h_class@2026-11-18').v, 0, 'so do cleared checks');
    // A backup of the copy is the same backup, and restores to the same data again.
    const second = M.emptyState();
    M.importAll(second, JSON.parse(JSON.stringify(M.exportAll(dst, NOW))));
    assert.deepEqual(snapshot(second), snapshot(src));
  });

  test('importing the same file twice changes nothing', () => {
    const backup = json(M.exportAll(populated(), NOW));
    const s = M.emptyState();
    M.importAll(s, json(backup));
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.importAll(s, json(backup)), []);
    assert.deepEqual(M.importAll(s, json(backup)), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('importing a state\'s own backup changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    assert.deepEqual(M.importAll(s, json(M.exportAll(s, NOW))), []);
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('importing is a merge: what is only here stays, what is newer here stays', () => {
    const src = populated();
    const backup = json(M.exportAll(src, NOW));
    const s = M.emptyState();
    M.putRec(s, task('t_local', NOW - HOUR), NOW);
    M.putRec(s, task('t_2', NOW - 2 * DAY, { desc: 'edited here, later' }), NOW + HOUR);
    M.putHabit(s, habit('h_local', { order: 9 }), NOW);
    M.setCheck(s, 'h_local', TODAY, 1, NOW);
    M.setSettings(s, { haptics: false }, NOW + HOUR);
    const changed = M.importAll(s, backup);
    assert.ok(changed.length > 0);
    assert.deepEqual(M.tasks(s).map((r) => r.id).sort(), ['t_1', 't_2', 't_local']);
    assert.equal(s.log.get('t_2').desc, 'edited here, later');
    assert.ok(M.habits(s).some((h) => h.id === 'h_local') && M.habits(s).some((h) => h.id === 'h_gym'));
    assert.equal(M.checkValue(s, 'h_local', TODAY), 1);
    assert.deepEqual(s.settings, { sound: true, haptics: false, motion: true }, 'newer local settings win');
  });

  test('only the documents that brought something are reported as changed', () => {
    const src = populated();
    const dst = M.emptyState();
    M.importAll(dst, json(M.exportAll(src, NOW)));
    M.putRec(src, task('t_new', NOW + HOUR), NOW + 2 * HOUR);
    assert.deepEqual(M.importAll(dst, json(M.exportAll(src, NOW))), [M.logBucket({ start: NOW + HOUR })]);
  });

  test('a backup made in an older layout (monthly log documents) is still read', () => {
    const rec = { ...task('t_1', NOW - DAY), u: NOW };
    const s = M.emptyState();
    const changed = M.importAll(s, { app: 'ghost-lap', v: 1, docs: { 'log-2026-11': { v: 1, items: [rec] } } });
    assert.deepEqual(changed, ['log-2026-11']);
    assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1']);
    assert.ok(M.docIds(s).includes(M.logBucket(rec)));
  });

  test('anything that is not a Ghost Lap backup is refused with null and changes nothing', () => {
    const s = populated();
    const before = snapshot(s);
    const rev = s.rev;
    const notBackups = [
      null, undefined, 0, 5, '', 'ghost-lap', true, [], [1, 2], {}, { app: 'ghost-lap' }, { app: 'ghost-lap', docs: null },
      { app: 'ghost-lap', docs: 'x' }, { app: 'ghost-lap', docs: 7 }, { app: 'other-app', docs: {} }, { docs: { meta: {} } },
    ];
    for (const data of notBackups) assert.equal(M.importAll(s, data), null, JSON.stringify(data));
    assert.equal(s.rev, rev);
    assert.deepEqual(snapshot(s), before);
  });

  test('documents with unknown names in a backup are skipped', () => {
    const s = M.emptyState();
    const data = {
      app: 'ghost-lap',
      docs: {
        bogus: { items: [{ id: 'x', u: 1 }] },
        'meta ': { habits: [{ id: 'h', u: 1 }] },
        'checks-26': { items: [{ id: 'h@2026-01-01', day: '2026-01-01', v: 1, u: 1 }] },
        logs: { items: [{ id: 't', kind: 'task', start: NOW, u: 1 }] },
      },
    };
    assert.deepEqual(M.importAll(s, data), []);
    assert.equal(s.log.size + s.habits.size + s.checks.size, 0);
  });

  test('a backup taken before "erase everything" can be restored afterwards',
    { todo: 'BUG: importAll merges by u, so after wipeAll every record in an earlier backup loses to its tombstone; importAll returns [] and nothing comes back' },
    () => {
      const s = populated();
      const backup = json(M.exportAll(s, NOW - HOUR));
      M.wipeAll(s, NOW);
      assert.deepEqual(M.tasks(s), []);
      const changed = M.importAll(s, json(backup));
      assert.notEqual(changed, null);
      assert.deepEqual(M.tasks(s).map((r) => r.id), ['t_1', 't_2']);
      assert.deepEqual(M.activeHabits(s).map((h) => h.id), ['h_gym', 'h_class']);
      assert.equal(M.checkValue(s, 'h_gym', '2026-11-16'), 1);
    });

  test('importing never deletes anything (as the comment on importAll says)',
    { todo: 'BUG: a backup that holds a newer tombstone, a stopped timer or a cleared plan removes the live record, the running timer and the plan' },
    () => {
      const other = M.emptyState();
      M.putRec(other, task('t_1', NOW - DAY), NOW - DAY + HOUR);
      const here = M.emptyState();
      M.importAll(here, json(M.exportAll(other, 0)));
      M.setActive(here, 'task', { id: 't_run', desc: 'Essay', start: NOW - HOUR }, NOW - HOUR);
      M.setPlan(here, { desc: 'Next: lab report' }, NOW - HOUR);
      // The other copy deleted the record and has no timer or plan; its backup is imported here.
      M.removeRec(other, 't_1', NOW);
      M.setActive(other, 'task', null, NOW);
      M.setPlan(other, null, NOW);
      M.importAll(here, json(M.exportAll(other, NOW)));
      assert.deepEqual(M.tasks(here).map((r) => r.id), ['t_1']);
      assert.equal(here.active.task && here.active.task.id, 't_run');
      assert.deepEqual(here.plan, { desc: 'Next: lab report' });
    });
});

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
  ];
  const DOC_IDS = ['meta', 'active', 'log-w2968', 'log-2026-11', 'checks-2026', 'something-else'];

  /** Everything the app does with a state after a merge. */
  function exercise(state) {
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
  }

  test('no malformed body throws, into an empty state or a full one', () => {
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
            exercise(s);
            M.wipeAll(s, NOW + DAY);
            exercise(s);
          }, label);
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

  test('records without a string id are skipped, and the good ones beside them are taken', () => {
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
    assert.deepEqual(M.mergeDoc(s, bucket, { items: [...junk, good, ...junk] }), { changed: true, ahead: false });
    assert.deepEqual([...s.log.keys()], ['t_good']);
    const onlyJunk = M.emptyState();
    assert.deepEqual(M.mergeDoc(onlyJunk, bucket, { items: junk }), { changed: false, ahead: false });
    assert.equal(onlyJunk.log.size, 0);
    assert.equal(onlyJunk.rev, 0);
    const meta = M.emptyState();
    assert.deepEqual(M.mergeDoc(meta, 'meta', { habits: junk }), { changed: false, ahead: false });
    assert.equal(meta.habits.size, 0);
    const chk = M.emptyState();
    assert.deepEqual(M.mergeDoc(chk, 'checks-2026', { items: junk }), { changed: false, ahead: false });
    assert.equal(chk.checks.size, 0);
  });

  test('records that have an id but are missing other fields do not throw', () => {
    for (const make of [M.emptyState, populated]) {
      const s = make();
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
        M.mergeDoc(s, 'checks-2026', {
          items: [
            { id: 'h_bare@2026-11-18', day: '2026-11-18' },
            { id: 'h_bare@2026-11-17', day: '2026-11-17', v: 1 },
            { id: 'odd-id', habit: 'h_bare', day: '2026-11-16', v: 2, u: NOW },
          ],
        });
        exercise(s);
        M.importAll(M.emptyState(), json(M.exportAll(s, NOW)));
        M.wipeAll(s, NOW + DAY);
        exercise(s);
      });
    }
  });

  test('a record with an id but no start survives a save and reload', () => {
    const s = M.emptyState();
    M.mergeDoc(s, 'log-w2968', { items: [{ id: 't_nostart', kind: 'task', desc: 'no times', u: NOW }] });
    const reloaded = M.emptyState();
    M.importAll(reloaded, json(M.exportAll(s, NOW)));
    assert.deepEqual([...reloaded.log.keys()], ['t_nostart']);
  });

  test('flags that are not numbers are not taken', () => {
    const s = M.emptyState();
    const res = M.mergeDoc(s, 'meta', { flags: { a: 'yes', b: null, c: {}, d: true, wipedAt: '99999999999999', good: NOW } });
    assert.deepEqual(res, { changed: true, ahead: false });
    assert.deepEqual(s.flags, { good: NOW });
    assert.equal(M.hasFlag(s, 'good'), true);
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
  });

  test('importAll survives a backup whose documents are junk', () => {
    const s = populated();
    const before = snapshot(s);
    const data = {
      app: 'ghost-lap',
      docs: {
        meta: null, active: 5, 'log-w2968': [], 'log-w1': 'x', 'checks-2026': { items: 'x' }, 'checks-2027': { items: [null, {}, { id: 3 }] },
        'log-w2': { items: [[], [[]], 'x'] },
      },
    };
    assert.deepEqual(M.importAll(s, data), []);
    assert.deepEqual(snapshot(s), before);
  });

  test('a check record with no day does not break later saves',
    { todo: 'BUG: mergeDoc stores a check without `day`; after that docIds, docBody, exportAll, mergeDoc and wipeAll all throw TypeError (checkBucket reads day.slice)' },
    () => {
      for (const bad of [{ id: 'h_gym@x', habit: 'h_gym', v: 1, u: NOW }, { id: 'h_gym@y', habit: 'h_gym', day: 20261118, v: 1, u: NOW }]) {
        const s = populated();
        assert.doesNotThrow(() => M.mergeDoc(s, 'checks-2026', { items: [bad] }), 'the merge itself');
        assert.doesNotThrow(() => M.docIds(s), 'docIds');
        assert.doesNotThrow(() => M.exportAll(s, NOW), 'exportAll');
        assert.doesNotThrow(() => M.mergeDoc(s, 'checks-2025', { items: [] }), 'the next merge');
        assert.doesNotThrow(() => M.wipeAll(s, NOW + DAY), 'wipeAll');
      }
    });

  test('a backup with one check record that has no day can still be imported and saved',
    { todo: 'BUG: importAll accepts the record, then exportAll (used for the local cache on every save) throws' },
    () => {
      const backup = json(M.exportAll(populated(), NOW));
      delete backup.docs['checks-2026'].items[0].day;
      const s = M.emptyState();
      assert.doesNotThrow(() => M.importAll(s, backup));
      assert.doesNotThrow(() => JSON.stringify(M.exportAll(s, NOW)));
    });

  test('a running timer that is not a usable object is not adopted',
    { todo: 'BUG: mergeDoc copies any truthy value into active.task / active.focus; taskElapsed and focusElapsed then return NaN' },
    () => {
      const s = M.emptyState();
      M.mergeDoc(s, 'active', { task: 'garbage', taskU: NOW, focus: {}, focusU: NOW });
      assert.ok(Number.isFinite(M.taskElapsed(s.active.task, NOW + MIN)), `taskElapsed = ${M.taskElapsed(s.active.task, NOW + MIN)}`);
      assert.ok(Number.isFinite(M.focusElapsed(s.active.focus, NOW + MIN)), `focusElapsed = ${M.focusElapsed(s.active.focus, NOW + MIN)}`);
    });
});
