// The data model: what is stored, how it is split into documents, and how two
// copies of the data (this device and the store, or two devices) are merged.
//
// Everything the app shows is computed from these records. Totals, boards
// and counts are never stored; they are recomputed from the log, so two
// devices can never disagree about them.
//
// RECORD SHAPES
//
//   Task     { id, kind:'task', desc, start, end, ms, pausedMs, target,
//              steps, u } and the optional fields below
//            ms = active time in milliseconds (end - start - pausedMs).
//            steps (optional) = [{ name, ms, skip, note }], the parts the
//            task was broken into and how long each took; see core/steps.js.
//   Focus    { id, kind:'focus', start, end, ms, note, target, u } and the
//            optional fields below
//            ms = how long the run lasted.
//   Optional on a task or a focus run:
//            why      what ended it (a short code, 'partway' for one)
//            find     { type, tier, text }: what stood out about it when it
//                     was saved. type is a short word ('record', 'since',
//                     'week', ...); see core/game.js.
//            pattern  { id, kind, text, basis }: the pattern shown with it;
//                     see core/insights.js.
//            day      'YYYY-MM-DD': the day it counts for, worked out on the
//                     device that saved it
//            tzo      that device's minutes behind UTC at the time (what
//                     Date.getTimezoneOffset() gives), -900 to 900
//            ask      'short': a very short task not yet said to be
//                     finished or stopped partway
//            edited   1: its times were corrected afterwards
//   target   null, or { ms, basis, ghostId, ghostDay, ghostDesc, eased,
//            days, over }
//            The time the person was shown before starting. days = how many
//            days of entries it was drawn from; over = true when it is a
//            little over one earlier time. See core/targets.js.
//   Habit    { id, name, days:[7 booleans, index 0 = Sunday], created, order,
//              archived, sched, pauses, u }
//   Check    { id:`${habitId}@${day}`, habit, day:'YYYY-MM-DD', v, at, on, u }
//            v = 1 done, 2 excused ("didn't apply": class cancelled, sick),
//            0 cleared. at = when the box was ticked. on = the day that
//            moment fell on, 'YYYY-MM-DD', on the device that ticked it.
//
// Every record carries `u`, the time it was last changed. A deleted record
// stays behind as a tombstone ({ id, kind, start, u, del:1 }) so that a
// device that still holds the old copy does not bring it back. A change
// always gets a `u` later than the copy it replaces, even if this device's
// clock is behind the one that wrote that copy.
//
// "Erase everything" sets a watermark (flags.wipedAt). Any record last
// changed at or before it is dead on every device, including records
// another device made and had not yet sent.
//
// DOCUMENTS (one per bucket, under data/users/<id>/ in the store)
//
//   meta          { habits:[...], settings:{...}, settingsU, flags:{...},
//                   plan, planU }
//   active        { task, taskU, focus, focusU }      timers that are running
//                 (a timer: { id, start, target, off } and, for a task,
//                 { desc, pausedAt, pausedMs, steps, lapAt, pOff })
//   log-wNNNN     { items:[task and focus records] }  by week of start
//   checks-YYYY-MM  { items:[check records] }         by month of the day
//
// A week of records stays far below the store's 256 KiB limit per document
// even with dozens of timers a day, and the document count stays small
// (about 67 a year: 53 weeks, 12 months and the two fixed ones). NNNN
// counts weeks from Monday 5 January 1970 in UTC,
// so every device files a record in the same bucket whatever its timezone.
// The collection also holds one scratch document, `clock`, that carries no
// data (see timerStart below). Nothing in this file reads or writes it.

import { dayKey } from './time.js';

export const SCHEMA = 1;

export const DEFAULT_SETTINGS = Object.freeze({
  sound: true,
  haptics: true,
  motion: true,
});

export function emptyState() {
  return {
    log: new Map(),
    habits: new Map(),
    checks: new Map(),
    settings: { ...DEFAULT_SETTINGS },
    settingsU: 0,
    flags: {},
    plan: null,
    planU: 0,
    active: { task: null, taskU: 0, focus: null, focusU: 0 },
    rev: 0,
  };
}

let idCounter = 0;
/** A new record id. Sortable by creation time; unique across devices. */
export function newId(prefix, now = Date.now()) {
  idCounter = (idCounter + 1) % 1296;
  const rand = Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
  return `${prefix}_${now.toString(36)}${idCounter.toString(36).padStart(2, '0')}${rand}`;
}

// ---------------------------------------------------------------- buckets


const WEEK_MS = 7 * 86_400_000;

export function logBucket(rec) {
  return `log-w${Math.floor((rec.start + 3 * 86_400_000) / WEEK_MS)}`;
}

export function checkBucket(check) {
  return `checks-${check.day.slice(0, 7)}`;
}

export const checkId = (habitId, day) => `${habitId}@${day}`;

// ---------------------------------------------------------------- reads

const live = (r) => !r.del;

function memo(state, key, build) {
  const c = state._cache && state._cache.rev === state.rev ? state._cache : (state._cache = { rev: state.rev });
  if (!(key in c)) c[key] = build();
  return c[key];
}

/** Finished tasks, oldest first. */
export function tasks(state) {
  return memo(state, 'tasks', () =>
    [...state.log.values()].filter((r) => live(r) && r.kind === 'task').sort((a, b) => a.end - b.end));
}

/** Finished focus runs, oldest first. */
export function focusRuns(state) {
  return memo(state, 'focus', () =>
    [...state.log.values()].filter((r) => live(r) && r.kind === 'focus').sort((a, b) => a.end - b.end));
}

/** Habits that are not deleted, in display order. Archived ones included. */
export function habits(state) {
  return memo(state, 'habits', () =>
    [...state.habits.values()].filter(live).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.created - b.created));
}

/** Habits currently being tracked. */
export function activeHabits(state) {
  return habits(state).filter((h) => !h.archived);
}

/** 0 (nothing), 1 (done) or 2 (excused) for a habit on a day. */
export function checkValue(state, habitId, day) {
  const c = state.checks.get(checkId(habitId, day));
  return c ? c.v : 0;
}

/** All check records with a value, as an array. */
export function checks(state) {
  return memo(state, 'checks', () => [...state.checks.values()].filter((c) => c.v));
}

// ---------------------------------------------------------------- writes
// Each mutator changes the state and returns the ids of the documents that
// now need saving.

const touch = (state) => { state.rev++; };

// The change time for a write: now, but always later than the copy being
// replaced and later than the last "erase everything". Clocks on two
// devices differ; without this a change made on the slower one would lose
// to the very copy it replaced.
const stamp = (state, prevU, now) => Math.max(now, (prevU || 0) + 1, (state.flags.wipedAt || 0) + 1);

export function putRec(state, rec, now = Date.now()) {
  const prev = state.log.get(rec.id);
  const next = { ...rec, u: stamp(state, prev && prev.u, now) };
  state.log.set(rec.id, next);
  touch(state);
  const out = new Set([logBucket(next)]);
  // If the start moved to another week, the old week's document must be
  // rewritten without the record.
  if (prev && logBucket(prev) !== logBucket(next)) out.add(logBucket(prev));
  return [...out];
}

export function removeRec(state, id, now = Date.now()) {
  const prev = state.log.get(id);
  if (!prev) return [];
  state.log.set(id, { id, kind: prev.kind, start: prev.start, u: stamp(state, prev.u, now), del: 1 });
  touch(state);
  return [logBucket(prev)];
}

export function putHabit(state, habit, now = Date.now()) {
  const prev = state.habits.get(habit.id);
  state.habits.set(habit.id, { ...habit, u: stamp(state, prev && prev.u, now) });
  touch(state);
  return ['meta'];
}

export function removeHabit(state, id, now = Date.now()) {
  const prev = state.habits.get(id);
  if (!prev) return [];
  state.habits.set(id, { id, u: stamp(state, prev.u, now), del: 1 });
  touch(state);
  return ['meta'];
}

/**
 * Set a habit's value for a day. `at` is when the box was actually ticked
 * (it decides which day counts as active); it defaults to now and is kept
 * as given when a backup is restored. The day that moment fell on is
 * stored beside it as `on`, worked out here: read from `at` alone, a tick
 * made late in the evening would count for another day on a device in
 * another time zone.
 */
export function setCheck(state, habitId, day, v, now = Date.now(), at = now) {
  const id = checkId(habitId, day);
  const prev = state.checks.get(id);
  const rec = { id, habit: habitId, day, v, at, u: stamp(state, prev && prev.u, now) };
  const on = isTime(at) ? dayKey(at) : '';
  if (isDay(on)) rec.on = on;
  state.checks.set(id, rec);
  touch(state);
  return [checkBucket(rec)];
}

export function setSettings(state, patch, now = Date.now()) {
  state.settings = { ...state.settings, ...patch };
  state.settingsU = Math.max(now, state.settingsU + 1);
  touch(state);
  return ['meta'];
}

/**
 * Flags record one-off events (a notice dismissed, the intro finished) as
 * name -> time. A flag set before the last full wipe counts as unset.
 */
export function hasFlag(state, name) {
  return (state.flags[name] || 0) > (state.flags.wipedAt || 0);
}

export function setFlag(state, name, now = Date.now()) {
  if (hasFlag(state, name)) return [];
  return stampFlag(state, name, now);
}

/** Set a flag's time to now whether or not it is already set. */
export function stampFlag(state, name, now = Date.now()) {
  state.flags = { ...state.flags, [name]: stamp(state, state.flags[name], now) };
  touch(state);
  return ['meta'];
}

/** The one task queued for next time ({ desc }) or null. */
export function setPlan(state, plan, now = Date.now()) {
  state.plan = plan ? { ...plan } : null;
  state.planU = stamp(state, state.planU, now);
  touch(state);
  return ['meta'];
}

/**
 * slot is 'task' or 'focus'; value is the running timer or null. A timer
 * being started (its start is `now`) also records this device's clock
 * offset as `off`, when that is known, and one being paused records it as
 * `pOff`: see timerStart().
 */
export function setActive(state, slot, value, now = Date.now()) {
  const held = state.active[slot];
  const same = Boolean(value && held && held.id === value.id);
  let next = value;
  if (value) {
    const starting = value.start === now && value.off === undefined && !same;
    if (starting && clockOffset !== null) next = { ...next, off: clockOffset };
    const wasPaused = same && Boolean(held.pausedAt);
    if (value.pausedAt && same && !wasPaused) {
      // Paused here: `pausedAt` is on this device's clock. An offset left
      // by an earlier pause is not this pause's.
      next = { ...next };
      if (clockOffset !== null) next.pOff = clockOffset;
      else delete next.pOff;
    } else if (!value.pausedAt && value.pOff !== undefined) {
      next = { ...next };
      delete next.pOff;
    }
    // Resumed here after a pause made on a device whose clock differs. The
    // caller measured the pause from `pausedAt` as it was written, on that
    // device's clock; the difference between the two clocks is taken out.
    const measured = same ? (held.pausedMs || 0) + (now - held.pausedAt) : NaN;
    if (wasPaused && !value.pausedAt && value.pausedMs === measured && clocksApart(held.pOff, clockOffset)) {
      next = { ...next, pausedMs: Math.max(held.pausedMs || 0, measured + clockOffset - held.pOff) };
    }
  }
  state.active = { ...state.active, [slot]: next, [slot + 'U']: stamp(state, state.active[slot + 'U'], now) };
  touch(state);
  return ['active'];
}

// ---------------------------------------------------------------- documents

export function docIds(state) {
  const ids = new Set(['meta', 'active']);
  for (const r of state.log.values()) ids.add(logBucket(r));
  for (const c of state.checks.values()) ids.add(checkBucket(c));
  return [...ids].sort();
}

/** The body to store for one document id. */
export function docBody(state, docId) {
  if (docId === 'meta') {
    return {
      v: SCHEMA,
      habits: [...state.habits.values()],
      settings: state.settings,
      settingsU: state.settingsU,
      flags: state.flags,
      plan: state.plan,
      planU: state.planU,
    };
  }
  if (docId === 'active') {
    return { v: SCHEMA, ...state.active };
  }
  if (docId.startsWith('log-')) {
    return { v: SCHEMA, items: [...state.log.values()].filter((r) => logBucket(r) === docId) };
  }
  if (docId.startsWith('checks-')) {
    return { v: SCHEMA, items: [...state.checks.values()].filter((c) => checkBucket(c) === docId) };
  }
  return null;
}

// ---------------------------------------------------------------- merging

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isStr = (v) => typeof v === 'string';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v) => isStr(v) && DAY_RE.test(v);

// Stored data can be damaged or hand-edited, and it arrives three ways: the
// local copy, the account's documents, a backup file. A record whose
// required fields are wrong is ignored rather than adopted. The rest of it
// is not trusted either: every nested field the screens read is checked,
// and a malformed one is removed or put back to its empty value, so that
// one bad entry cannot break saving or stop a screen from drawing.
// Each clean*() returns the record itself when nothing was wrong, a
// repaired copy, or nothing for a record that cannot be used: null when its
// required fields are missing or of the wrong type, undefined when they are
// numbers no clock or timer could have produced (see isTime below). A field
// that is simply absent is left absent: only what is there and wrong is
// touched, so a record this app wrote is never altered.
//
// What is found wrong is put right in memory, and the stored document is
// left as it is until this device has a change of its own to save in it.
// A page of an earlier version takes these records as they are and would
// write its own copy straight back: answering each other, the two would
// rewrite one document for ever. The one exception is a record with
// missing or mistyped required fields, which every version refuses: its
// document is rewritten without it.

// Numbers of impossible size are as unusable as text. A time is a moment a
// device's clock can show, 1970 to 2100, and a length is between nothing
// and a year: beyond these the day arithmetic and the charts stop working
// (a time in nanoseconds is no date at all; a run of 1e14 ms has more
// hours than a chart can draw lines for). A change time is a time like any
// other: past 2^53 nothing can be made later than it, so the record could
// never be changed or erased again. The limits are fixed, not measured
// from now, so every device judges a record alike whatever its own clock
// says.
const TIME_MAX = Date.UTC(2100, 0, 1);
const SPAN_MAX = 366 * 86_400_000;
const OFFSET_MAX = 86_400_000;
const isTime = (v) => isNum(v) && v >= 0 && v <= TIME_MAX;
const isSpan = (v) => isNum(v) && v >= 0 && v <= SPAN_MAX;
// A number, but no time.
const noTime = (v) => isNum(v) && !isTime(v);

// Apply { field: fix } to a record. A fix returns the value to keep, or
// undefined to remove the field.
function repair(rec, fixes) {
  let out = rec;
  for (const key of Object.keys(fixes)) {
    const v = rec[key];
    if (v === undefined) continue;
    const kept = fixes[key](v);
    if (kept === v) continue;
    if (out === rec) out = { ...rec };
    if (kept === undefined) delete out[key];
    else out[key] = kept;
  }
  return out;
}

const keepNum = (v) => (isNum(v) ? v : undefined);
const keepStr = (v) => (isStr(v) ? v : undefined);
const keepDay = (v) => (isDay(v) ? v : undefined);
const keepBool = (v) => (typeof v === 'boolean' ? v : undefined);
const keepTime = (v) => (isTime(v) ? v : undefined);
const keepSpan = (v) => (isSpan(v) ? v : undefined);
// Time paused is taken off a length. Pausing on one device and resuming on
// another whose clock is behind can leave it a little below zero.
const keepPaused = (v) => (isNum(v) && Math.abs(v) <= SPAN_MAX ? v : undefined);
// A clock offset of more than a day is not a clock difference.
const keepOffset = (v) => (isNum(v) && Math.abs(v) <= OFFSET_MAX ? v : undefined);

// A list with its unusable items dropped; the same list when all are fine,
// or when it was empty to begin with (the app writes `pauses: []`);
// undefined when it is not a list or nothing usable is left.
function keepList(list, cleanItem) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  let same = true;
  for (const item of list) {
    const kept = cleanItem(item);
    if (!kept || kept !== item) same = false;
    if (kept) out.push(kept);
  }
  if (same) return list;
  return out.length ? out : undefined;
}

// See core/targets.js for the shape. A target without a time is no target,
// and one that names a past entry needs the day of that entry.
function keepTarget(t) {
  if (t === null) return null;
  if (!isObj(t) || !isSpan(t.ms)) return null;
  const out = repair(t, { basis: keepStr, ghostId: keepStr, ghostDesc: keepStr, ghostDay: keepDay, days: keepNum, over: keepBool });
  return out.basis === 'ghost' && !out.ghostDay ? null : out;
}

// See core/steps.js: a step needs its name, and a time that is a length or
// null (null = not done yet).
function cleanStep(s) {
  if (!isObj(s) || !isStr(s.name)) return null;
  const out = repair(s, { at: keepTime, note: keepStr });
  return out.ms === null || isSpan(out.ms) ? out : { ...out, ms: null };
}
const keepSteps = (v) => keepList(v, cleanStep);

// A find's type is a short word; new ones are added now and then, so any is taken.
const keepFind = (f) => (isObj(f) && isStr(f.text) && isNum(f.tier) && (f.type === undefined || (isStr(f.type) && f.type.length <= 40)) ? f : undefined);
const keepPattern = (p) => (isObj(p) && isStr(p.id) && isStr(p.kind) && isStr(p.text) && isStr(p.basis) ? p : undefined);

const LOG_FIXES = {
  u: keepNum,
  desc: keepStr,
  pausedMs: keepPaused,
  target: keepTarget,
  steps: keepSteps,
  note: keepStr,
  why: keepStr,
  find: keepFind,
  pattern: keepPattern,
  // The day it counts for and the time zone it was saved in (core/time.js).
  day: keepDay,
  tzo: (v) => (isNum(v) && Math.abs(v) <= 900 ? v : undefined),
  ask: (v) => (v === 'short' ? v : undefined),
  edited: (v) => (v === 1 ? v : undefined),
};

function cleanLog(r) {
  if (!isObj(r) || !isStr(r.id) || !isNum(r.start)) return null;
  if (!r.del && (!(r.kind === 'task' || r.kind === 'focus') || !isNum(r.end) || !isNum(r.ms))) return null;
  // A deletion is filed by its start and decided by its change time, so
  // both have to be times for it as well.
  if (!isTime(r.start) || noTime(r.u)) return undefined;
  if (r.del) return repair(r, { u: keepNum });
  if (!isTime(r.end) || !isSpan(r.ms)) return undefined;
  return repair(r, LOG_FIXES);
}

function cleanCheck(c) {
  if (!isObj(c) || !isStr(c.habit) || !isDay(c.day) || c.id !== checkId(c.habit, c.day) || ![0, 1, 2].includes(c.v)) return null;
  if (noTime(c.u)) return undefined;
  return repair(c, { u: keepNum, at: keepTime, on: keepDay });
}

// See core/stats.js: the due days in force from a day on, and the
// stretches when the habit was paused.
const cleanSched = (x) => (isObj(x) && isDay(x.from) && Array.isArray(x.days) ? x : null);
const cleanPause = (x) => (isObj(x) && isDay(x.from) && (x.to == null || isDay(x.to)) ? x : null);
const HABIT_FIXES = {
  u: keepNum,
  created: keepTime,
  order: keepNum,
  sched: (v) => keepList(v, cleanSched),
  pauses: (v) => keepList(v, cleanPause),
};

function cleanHabit(h) {
  if (!isObj(h) || !isStr(h.id)) return null;
  if (!h.del && (!isStr(h.name) || !Array.isArray(h.days))) return null;
  if (noTime(h.u)) return undefined;
  if (h.del) return repair(h, { u: keepNum });
  return repair(h, HABIT_FIXES);
}

// `off` and `pOff` are the clock offsets of the devices that started and
// paused it (see timerStart below).
const TIMER_FIXES = {
  desc: keepStr,
  pausedAt: (v) => (v === null || isTime(v) ? v : null),
  pausedMs: keepPaused,
  lapAt: keepSpan,
  confirmed: keepTime,
  seen: keepTime,
  off: keepOffset,
  pOff: keepOffset,
  target: keepTarget,
  steps: keepSteps,
};

/** A running timer as stored, checked. */
function cleanTimer(t) {
  if (!isObj(t) || !isStr(t.id) || !isNum(t.start)) return null;
  if (!isTime(t.start)) return undefined;
  return repair(t, TIMER_FIXES);
}

// The stored settings over the defaults; a known switch that is not
// true or false goes back to its default.
function cleanSettings(s) {
  const out = { ...DEFAULT_SETTINGS, ...s };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (typeof out[k] !== 'boolean') out[k] = DEFAULT_SETTINGS[k];
  return out;
}

// A fixed text form of a record, so two devices order two versions alike.
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}

/**
 * Merge one stored document into the state. Per record the later change
 * wins; if two versions carry the same change time, both devices pick the
 * same one. Records at or before the "erase everything" watermark are dead.
 * Returns { changed, ahead }:
 *   changed  the state took something from the document (re-render)
 *   ahead    the state holds something the document lacks, or the document
 *            holds something stale (save it back)
 */
export function mergeDoc(state, docId, body) {
  const res = { changed: false, ahead: false };
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.ahead = docHasContent(state, docId);
    return res;
  }

  const mergeMap = (map, items, belongs, clean) => {
    const wiped = state.flags.wipedAt || 0;
    const seen = new Set();
    for (const raw of Array.isArray(items) ? items : []) {
      const item = clean(raw);
      if (item === null) {
        res.ahead = true; // rewrite the document without it
        continue;
      }
      if (!item) {
        // Numbers of impossible size: not taken, and left where it lies
        // (see the note above the checks). A later change held here still
        // goes out; an earlier page takes that as the newer one.
        seen.add(raw.id);
        const held = map.get(raw.id);
        if (held && (held.u || 0) > (isTime(raw.u) ? raw.u : 0)) res.ahead = true;
        continue;
      }
      // A repaired record is compared like any other, and is not by itself
      // a reason to write the document back.
      const theirs = item.u || 0;
      if (wiped > 0 && theirs <= wiped) {
        res.ahead = true;
        continue;
      }
      seen.add(item.id);
      let mine = map.get(item.id);
      // The copy held here is put through the same check, so that both
      // sides of the comparison below follow the same rules.
      const tidy = mine ? clean(mine) : null;
      if (tidy && tidy !== mine) {
        map.set(item.id, tidy);
        mine = tidy;
        res.changed = true;
      }
      const mineU = mine ? mine.u || 0 : -1;
      if (theirs > mineU) {
        map.set(item.id, item);
        res.changed = true;
      } else if (mineU > theirs) {
        res.ahead = true;
      } else {
        const a = canon(mine);
        const b = canon(item);
        if (b > a) {
          map.set(item.id, item);
          res.changed = true;
        } else if (a > b) {
          res.ahead = true;
        }
      }
    }
    for (const [id, mine] of map) {
      if (!seen.has(id) && belongs(mine)) res.ahead = true;
    }
  };

  if (docId === 'meta') {
    // Flags first: a newer "erase everything" from another device decides
    // which of the records below are still alive.
    const theirFlags = body.flags && typeof body.flags === 'object' ? body.flags : {};
    const flags = { ...state.flags };
    // A flag is the time it was set. One that no clock could show is not
    // taken: as the "erase everything" mark it would kill every record
    // there is and every one made after it.
    for (const [k, ts] of Object.entries(theirFlags)) {
      if (isTime(ts) && ts > (flags[k] || 0)) {
        flags[k] = ts;
        res.changed = true;
      }
    }
    for (const k of Object.keys(flags)) {
      if (flags[k] > (isTime(theirFlags[k]) ? theirFlags[k] : 0)) res.ahead = true;
    }
    const wipedBefore = state.flags.wipedAt || 0;
    state.flags = flags;
    if ((flags.wipedAt || 0) > wipedBefore) sweep(state);

    mergeMap(state.habits, body.habits, () => true, cleanHabit);
    const wiped = state.flags.wipedAt || 0;
    // A document with no settings in it simply has none to offer.
    const settingsOk = isObj(body.settings);
    const settings =
      body.settings == null
        ? { take: false, ahead: state.settingsU > (isTime(body.settingsU) ? body.settingsU : 0) }
        : mergeOne(state.settings, state.settingsU, settingsOk ? cleanSettings(body.settings) : null, body.settingsU, settingsOk, 0);
    if (settings.take) {
      state.settings = settings.value;
      state.settingsU = settings.u;
    }
    const planOk = body.plan == null || (isObj(body.plan) && isStr(body.plan.desc));
    const plan = mergeOne(state.plan, state.planU, body.plan == null ? null : body.plan, body.planU, planOk, wiped);
    if (plan.take) {
      state.plan = plan.value;
      state.planU = plan.u;
    }
    for (const r of [settings, plan]) {
      if (r.take) res.changed = true;
      if (r.ahead) res.ahead = true;
    }
  } else if (docId === 'active') {
    const active = { ...state.active };
    const wiped = state.flags.wipedAt || 0;
    for (const slot of ['task', 'focus']) {
      const raw = body[slot] == null ? null : body[slot];
      const cleaned = raw === null ? null : cleanTimer(raw);
      // A timer whose start no clock could show reads as no timer, with
      // the change time it came with: the next start or stop made here is
      // then the later change on every device, whatever its page makes of
      // this one.
      const theirs = cleaned === undefined ? null : cleaned;
      const tidy = active[slot] ? cleanTimer(active[slot]) : null;
      if (tidy && tidy !== active[slot]) {
        active[slot] = tidy; // as in mergeMap above
        res.changed = true;
      }
      const r = mergeOne(active[slot], active[slot + 'U'] || 0, theirs, body[slot + 'U'], raw === null || cleaned !== null, wiped);
      if (r.take) {
        active[slot] = r.value;
        active[slot + 'U'] = r.u;
        res.changed = true;
      }
      // As in mergeMap, a repaired timer is no reason by itself to write.
      if (r.ahead) res.ahead = true;
    }
    state.active = active;
  } else if (docId.startsWith('log-')) {
    mergeMap(state.log, body.items, (r) => logBucket(r) === docId, cleanLog);
  } else if (docId.startsWith('checks-')) {
    mergeMap(state.checks, body.items, (c) => checkBucket(c) === docId, cleanCheck);
  }

  if (res.changed) touch(state);
  return res;
}

// Merge a single stored value (the settings, the queued task, a timer
// slot) that carries one change time. The later change wins; on the same
// change time with different contents both devices pick the same one. A
// value that is not usable is never taken, and one from before the
// watermark is dead. Returns { take, value, u, ahead }.
function mergeOne(mine, mineU, theirs, theirsU, usable, wiped) {
  // A change time no clock could show counts as none: taken, it could
  // never be followed by a later one.
  const tU = isTime(theirsU) ? theirsU : 0;
  if (!usable) return { take: false, ahead: true }; // rewrite the document without it
  if (wiped > 0 && tU <= wiped) return { take: false, ahead: mineU > tU || theirs !== null };
  if (tU > mineU) return { take: true, value: theirs, u: tU, ahead: false };
  if (mineU > tU) return { take: false, ahead: true };
  if (!tU) return { take: false, ahead: false }; // neither side has ever set it
  const a = canon(mine);
  const b = canon(theirs);
  if (b > a) return { take: true, value: theirs, u: tU, ahead: false };
  return { take: false, ahead: a > b };
}

// Drop everything at or before the watermark. No tombstones are needed for
// these: the watermark itself says they are gone.
function sweep(state) {
  const wiped = state.flags.wipedAt || 0;
  if (!wiped) return;
  for (const map of [state.log, state.habits, state.checks]) {
    for (const [id, r] of map) if ((r.u || 0) <= wiped) map.delete(id);
  }
  // Running timers and the queued task from before the watermark go too.
  // Their change times are moved up to the watermark, so every device ends
  // in the same state whichever document it happened to read first.
  const a = state.active;
  state.active = {
    task: a.taskU <= wiped ? null : a.task,
    taskU: Math.max(a.taskU, wiped),
    focus: a.focusU <= wiped ? null : a.focus,
    focusU: Math.max(a.focusU, wiped),
  };
  if (state.planU <= wiped) {
    state.plan = null;
    state.planU = wiped;
  }
  touch(state);
}

function docHasContent(state, docId) {
  if (docId === 'meta') {
    return state.habits.size > 0 || state.settingsU > 0 || state.planU > 0 || Object.keys(state.flags).length > 0;
  }
  if (docId === 'active') return state.active.taskU > 0 || state.active.focusU > 0;
  if (docId.startsWith('log-')) return [...state.log.values()].some((r) => logBucket(r) === docId);
  if (docId.startsWith('checks-')) return [...state.checks.values()].some((c) => checkBucket(c) === docId);
  return false;
}

// ---------------------------------------------------------------- backup

const DOC_ID = /^(meta|active|log-[\w-]+|checks-\d{4}(-\d{2})?)$/;

/** A plain object holding everything, for a backup file or the local cache. */
export function exportAll(state, now = Date.now()) {
  const docs = {};
  for (const id of docIds(state)) docs[id] = docBody(state, id);
  return { app: 'ghost-lap', v: SCHEMA, exportedAt: now, docs };
}

const isExport = (data) => Boolean(data && data.app === 'ghost-lap' && data.docs && typeof data.docs === 'object');

/**
 * Load a saved copy exactly as it was: deletions, running timers and all.
 * Used for this device's own cache and for another tab's save. Returns the
 * ids of the documents that changed the state, or null if it is not a copy.
 */
export function loadAll(state, data) {
  if (!isExport(data)) return null;
  const changed = [];
  // meta first, so a watermark in it applies to the records that follow.
  const ids = Object.keys(data.docs).sort((a, b) => (a === 'meta' ? -1 : b === 'meta' ? 1 : 0));
  for (const docId of ids) {
    if (!DOC_ID.test(docId)) continue;
    if (mergeDoc(state, docId, data.docs[docId]).changed) changed.push(docId);
  }
  return changed;
}

/**
 * Bring a backup file back in. This only ever adds: every task, focus run,
 * habit and check in the file that is missing here (or was deleted here, or
 * erased) is restored, and a newer version in the file replaces an older
 * one here. Deletions recorded in the file, its running timers and its
 * queued task are ignored, so importing never removes anything. Importing
 * the same file twice changes nothing the second time.
 * Returns the ids of the documents to save, or null if it is not a backup.
 */
export function importAll(state, data, now = Date.now()) {
  if (!isExport(data)) return null;
  const dirty = new Set();
  const add = (ids) => ids.forEach((id) => dirty.add(id));
  // A restored record is stamped no earlier than it was in the file. A file
  // made on a device with a fast clock would otherwise look newer than the
  // copy just restored from it, and be brought in again on every import.
  const later = (rec) => Math.max(now, isNum(rec.u) ? rec.u : 0);
  for (const [docId, body] of Object.entries(data.docs)) {
    if (!DOC_ID.test(docId) || !body || typeof body !== 'object') continue;
    if (docId === 'meta') {
      for (const raw of Array.isArray(body.habits) ? body.habits : []) {
        const h = cleanHabit(raw);
        if (!h || h.del) continue;
        const mine = state.habits.get(h.id);
        if (!mine || mine.del || (h.u || 0) > (mine.u || 0)) add(putHabit(state, h, later(h)));
      }
      if (!state.settingsU && isTime(body.settingsU) && body.settingsU > 0 && isObj(body.settings)) {
        add(setSettings(state, cleanSettings(body.settings), now));
      }
      // Pairs of tasks the person separated ("Not the same kind") are their
      // own work and come back too. Other flags are notices and are not.
      const flags = body.flags && typeof body.flags === 'object' ? body.flags : {};
      const fileWiped = isTime(flags.wipedAt) ? flags.wipedAt : 0;
      for (const [k, ts] of Object.entries(flags)) {
        if (k.startsWith('unlike:') && isTime(ts) && ts > fileWiped && !hasFlag(state, k)) add(stampFlag(state, k, now));
      }
    } else if (docId.startsWith('log-')) {
      for (const raw of Array.isArray(body.items) ? body.items : []) {
        const r = cleanLog(raw);
        if (!r || r.del) continue;
        const mine = state.log.get(r.id);
        if (!mine || mine.del || (r.u || 0) > (mine.u || 0)) add(putRec(state, r, later(r)));
      }
    } else if (docId.startsWith('checks-')) {
      for (const raw of Array.isArray(body.items) ? body.items : []) {
        const c = cleanCheck(raw);
        if (!c || !c.v) continue;
        const mine = state.checks.get(c.id);
        if (!mine || !mine.v || (c.u || 0) > (mine.u || 0)) {
          if (!mine || mine.v !== c.v) {
            // The record is kept whole (example data carries a mark, for one).
            const rec = { ...c, at: c.at || c.u || now, u: stamp(state, mine && mine.u, later(c)) };
            state.checks.set(rec.id, rec);
            touch(state);
            add([checkBucket(rec)]);
          }
        }
      }
    }
  }
  return [...dirty];
}

/**
 * Delete everything, on every device. Sets a watermark later than every
 * record that exists; anything changed at or before it is dead wherever it
 * turns up, so a device that had not synced cannot bring old records back.
 * Settings are kept. A backup can still be imported afterwards.
 */
export function wipeAll(state, now = Date.now()) {
  const dirty = new Set(docIds(state));
  let latest = Math.max(state.active.taskU || 0, state.active.focusU || 0, state.planU || 0);
  // Flags too: one set by a device with a fast clock must not outlive this.
  for (const ts of Object.values(state.flags)) if (isNum(ts) && ts > latest) latest = ts;
  for (const map of [state.log, state.habits, state.checks]) {
    for (const r of map.values()) if ((r.u || 0) > latest) latest = r.u;
  }
  const wipedAt = Math.max(now, latest + 1);
  state.flags = { ...state.flags, wipedAt };
  sweep(state);
  state.active = { task: null, taskU: wipedAt, focus: null, focusU: wipedAt };
  state.plan = null;
  state.planU = wipedAt;
  touch(state);
  return [...dirty];
}

// A timer started on another device carries that device's clock, and two
// devices' clocks can differ by minutes.
//
// The store's clock is the one thing they share. Once per page load the
// page asks it the time (platform/persist.js) and passes on this device's
// offset from it: store time minus device time, in milliseconds. A timer
// records its starting device's offset as `off`. A device that knows its
// own offset as well can then say when the timer started by its own clock:
// start + off - its own offset. Offsets within two seconds of each other
// are taken as the same clock, since the measurement is no finer than that.
//
// A pause is a second moment written by a device's clock, so it records
// that device's offset too, as `pOff`. While a timer is paused, its length
// is pausedAt - start, and the two must be on one clock: the start is
// moved onto the pausing device's (start + off - pOff, by the same two
// second rule), not onto this one's. A pause that carries no offset is
// read as written, on the likelier guess that one device started and
// paused it. When a pause made elsewhere is resumed here, the time paused
// is worked out across the two clocks the same way (see setActive).
//
// Without both offsets (no account, or the store did not answer) only one
// case can be told at all: a start that lies in this device's future, later
// than the moment this device first saw the timer, which cannot be. The
// device then counts from when it first saw the timer: a lower bound, but
// never nothing (the alternative is a five-minute task thrown away as
// "under 20 seconds"). A clock that runs behind cannot be told apart from
// an ordinary delay, so that case is left alone.
// The page calls noteTimer() whenever the state changes.
const firstSeen = new Map();
let clockOffset = null;

/** This device's offset from the store's clock in ms, or null for "not known". */
export function setClockOffset(ms) {
  clockOffset = isNum(ms) ? ms : null;
}

/** Record when this device first saw a running timer. */
export function noteTimer(active, now) {
  if (!active || typeof active.id !== 'string' || firstSeen.has(active.id)) return;
  if (firstSeen.size > 40) firstSeen.delete(firstSeen.keys().next().value);
  firstSeen.set(active.id, now);
}

const sawLate = (active) => {
  const seen = firstSeen.get(active.id);
  return seen !== undefined && active.start > seen + 5000;
};

// Two measured offsets that are not the same clock.
const clocksApart = (a, b) => isNum(a) && isNum(b) && Math.abs(a - b) > 2000;

// The start of a paused timer by the clock its pause was written on, or
// null when the two cannot be put on one clock: no offsets to go by, and a
// pause that reads as earlier than the start, so they were not written by
// the same clock.
function pausedStart(active) {
  if (clocksApart(active.off, active.pOff)) return Math.min(active.start + active.off - active.pOff, active.pausedAt);
  return active.pausedAt >= active.start || (isNum(active.off) && isNum(active.pOff)) ? active.start : null;
}

/**
 * When a running timer started, by this device's clock. `now` only caps a
 * start worked out from two offsets: a timer cannot have started later
 * than this moment.
 * For a paused timer it is the start by the clock the pause was written
 * on: see timerPausedAt().
 */
export function timerStart(active, now = Date.now()) {
  const paused = active.pausedAt ? pausedStart(active) : null;
  if (paused !== null) return paused;
  if (isNum(active.off) && clockOffset !== null) {
    if (!clocksApart(active.off, clockOffset)) return active.start;
    return Math.min(active.start + active.off - clockOffset, now);
  }
  return sawLate(active) ? firstSeen.get(active.id) : active.start;
}

/**
 * True when timerStart() is only a guess: it had to fall back to the
 * moment this device first saw the timer. False when the start is exact,
 * or worked out from measured offsets, or the timer is paused and its
 * start and pause are read on one clock.
 */
export function timerGuessed(active) {
  if (!active || (active.pausedAt && pausedStart(active) !== null)) return false;
  if (isNum(active.off) && clockOffset !== null) return false;
  return sawLate(active);
}

/**
 * For a paused timer: what to add to timerStart() and timerPausedAt() to
 * put them on this device's clock (they are on the clock the pause was
 * written on). 0 when the two clocks are the same or cannot be compared.
 */
export function pauseClockShift(active) {
  return active && active.pausedAt && clocksApart(active.pOff, clockOffset) ? active.pOff - clockOffset : 0;
}

/**
 * When a paused timer was paused, or null for one that is running. It goes
 * with timerStart(): the two are on one clock, so the time worked is
 * timerPausedAt() - timerStart() less the time paused before. Read
 * `pausedAt` and `start` straight off the timer and the two can be on
 * different clocks.
 */
export function timerPausedAt(active) {
  return (active && active.pausedAt) || null;
}

/** Elapsed active time of a running task timer. */
export function taskElapsed(active, now = Date.now()) {
  if (!active) return 0;
  const until = timerPausedAt(active) || now;
  const ms = until - timerStart(active, now) - (active.pausedMs || 0);
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** Elapsed time of a running focus run. */
export function focusElapsed(active, now = Date.now()) {
  const ms = active ? now - timerStart(active, now) : 0;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}
