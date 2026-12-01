// The data model: what is stored, how it is split into documents, and how two
// copies of the data (this device and the store, or two devices) are merged.
//
// Everything the app shows is computed from these records. Points, levels,
// streaks and badges are never stored; they are recomputed from the log, so
// two devices can never disagree about them.
//
// RECORD SHAPES
//
//   Task     { id, kind:'task', desc, start, end, ms, pausedMs, target,
//              steps, u }
//            ms = active time in milliseconds (end - start - pausedMs).
//            steps (optional) = [{ name, ms, skip, note }], the parts the
//            task was broken into and how long each took; see core/steps.js.
//   Focus    { id, kind:'focus', start, end, ms, note, why, target, u }
//            ms = how long the run lasted. why = what ended it (optional code).
//   target   null, or { ms, basis, ghostId, ghostDay, ghostDesc, eased }
//            The time the person was shown before starting. See core/targets.js.
//   Habit    { id, name, days:[7 booleans, index 0 = Sunday], created, order,
//              archived, u }
//   Check    { id:`${habitId}@${day}`, habit, day:'YYYY-MM-DD', v, at, u }
//            v = 1 done, 2 excused ("didn't apply": class cancelled, sick),
//            0 cleared. at = when the box was ticked.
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
//   log-wNNNN     { items:[task and focus records] }  by week of start
//   checks-YYYY-MM  { items:[check records] }         by month of the day
//
// A week of records stays far below the store's 256 KiB limit per document
// even with dozens of timers a day, and the document count stays small
// (about 67 a year: 53 weeks, 12 months and the two fixed ones). NNNN
// counts weeks from Monday 5 January 1970 in UTC,
// so every device files a record in the same bucket whatever its timezone.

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
 * as given when a backup is restored.
 */
export function setCheck(state, habitId, day, v, now = Date.now(), at = now) {
  const id = checkId(habitId, day);
  const prev = state.checks.get(id);
  const rec = { id, habit: habitId, day, v, at, u: stamp(state, prev && prev.u, now) };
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

/** slot is 'task' or 'focus'; value is the running timer or null. */
export function setActive(state, slot, value, now = Date.now()) {
  state.active = { ...state.active, [slot]: value, [slot + 'U']: stamp(state, state.active[slot + 'U'], now) };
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
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Stored data can be damaged or hand-edited. A record that is not usable is
// ignored rather than adopted, so that one bad entry cannot break saving.
const validLog = (r) =>
  r && typeof r.id === 'string' && isNum(r.start) && (r.del ? true : (r.kind === 'task' || r.kind === 'focus') && isNum(r.end) && isNum(r.ms));
const validCheck = (c) =>
  c && typeof c.habit === 'string' && typeof c.day === 'string' && DAY_RE.test(c.day) && c.id === checkId(c.habit, c.day) && [0, 1, 2].includes(c.v);
const validHabit = (h) => h && typeof h.id === 'string' && (h.del ? true : typeof h.name === 'string' && Array.isArray(h.days));
const validTimer = (t) => t && typeof t === 'object' && typeof t.id === 'string' && isNum(t.start);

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

  const mergeMap = (map, items, belongs, valid) => {
    const wiped = state.flags.wipedAt || 0;
    const seen = new Set();
    for (const item of Array.isArray(items) ? items : []) {
      if (!valid(item)) {
        res.ahead = true; // rewrite the document without it
        continue;
      }
      const theirs = item.u || 0;
      if (wiped > 0 && theirs <= wiped) {
        res.ahead = true;
        continue;
      }
      seen.add(item.id);
      const mine = map.get(item.id);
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
    for (const [k, ts] of Object.entries(theirFlags)) {
      if (isNum(ts) && ts > (flags[k] || 0)) {
        flags[k] = ts;
        res.changed = true;
      }
    }
    for (const k of Object.keys(flags)) {
      if (flags[k] > (isNum(theirFlags[k]) ? theirFlags[k] : 0)) res.ahead = true;
    }
    const wipedBefore = state.flags.wipedAt || 0;
    state.flags = flags;
    if ((flags.wipedAt || 0) > wipedBefore) sweep(state);

    mergeMap(state.habits, body.habits, () => true, validHabit);
    const wiped = state.flags.wipedAt || 0;
    // A document with no settings in it simply has none to offer.
    const settingsOk = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings);
    const settings =
      body.settings == null
        ? { take: false, ahead: state.settingsU > (isNum(body.settingsU) ? body.settingsU : 0) }
        : mergeOne(state.settings, state.settingsU, settingsOk ? { ...DEFAULT_SETTINGS, ...body.settings } : null, body.settingsU, settingsOk, 0);
    if (settings.take) {
      state.settings = settings.value;
      state.settingsU = settings.u;
    }
    const planOk = body.plan == null || (typeof body.plan === 'object' && typeof body.plan.desc === 'string');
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
      const theirs = body[slot] == null ? null : body[slot];
      const r = mergeOne(active[slot], active[slot + 'U'] || 0, theirs, body[slot + 'U'], theirs === null || validTimer(theirs), wiped);
      if (r.take) {
        active[slot] = r.value;
        active[slot + 'U'] = r.u;
        res.changed = true;
      }
      if (r.ahead) res.ahead = true;
    }
    state.active = active;
  } else if (docId.startsWith('log-')) {
    mergeMap(state.log, body.items, (r) => logBucket(r) === docId, validLog);
  } else if (docId.startsWith('checks-')) {
    mergeMap(state.checks, body.items, (c) => checkBucket(c) === docId, validCheck);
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
  const tU = isNum(theirsU) ? theirsU : 0;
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
      for (const h of Array.isArray(body.habits) ? body.habits : []) {
        if (!validHabit(h) || h.del) continue;
        const mine = state.habits.get(h.id);
        if (!mine || mine.del || (h.u || 0) > (mine.u || 0)) add(putHabit(state, h, later(h)));
      }
      if (!state.settingsU && isNum(body.settingsU) && body.settingsU > 0 && body.settings && typeof body.settings === 'object') {
        add(setSettings(state, { ...DEFAULT_SETTINGS, ...body.settings }, now));
      }
      // Pairs of tasks the person separated ("Not the same kind") are their
      // own work and come back too. Other flags are notices and are not.
      const flags = body.flags && typeof body.flags === 'object' ? body.flags : {};
      const fileWiped = isNum(flags.wipedAt) ? flags.wipedAt : 0;
      for (const [k, ts] of Object.entries(flags)) {
        if (k.startsWith('unlike:') && isNum(ts) && ts > fileWiped && !hasFlag(state, k)) add(stampFlag(state, k, now));
      }
    } else if (docId.startsWith('log-')) {
      for (const r of Array.isArray(body.items) ? body.items : []) {
        if (!validLog(r) || r.del) continue;
        const mine = state.log.get(r.id);
        if (!mine || mine.del || (r.u || 0) > (mine.u || 0)) add(putRec(state, r, later(r)));
      }
    } else if (docId.startsWith('checks-')) {
      for (const c of Array.isArray(body.items) ? body.items : []) {
        if (!validCheck(c) || !c.v) continue;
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

// A timer started on another device carries that device's clock. If that
// clock runs ahead of this one, the start can be later than the moment this
// device first saw the timer, which cannot be. This device then counts
// from when it first saw the timer: a lower bound, but never nothing (the
// alternative is a five-minute task thrown away as "under 20 seconds").
// The store offers no shared clock, and a clock that runs behind cannot be
// told apart from an ordinary delay, so that case is left alone.
// The page calls noteTimer() whenever the state changes; nothing here
// reads the clock by itself.
const firstSeen = new Map();

/** Record when this device first saw a running timer. */
export function noteTimer(active, now) {
  if (!active || typeof active.id !== 'string' || firstSeen.has(active.id)) return;
  if (firstSeen.size > 40) firstSeen.delete(firstSeen.keys().next().value);
  firstSeen.set(active.id, now);
}

/** When a running timer started, by this device's clock. */
export function timerStart(active) {
  const seen = firstSeen.get(active.id);
  return seen !== undefined && active.start > seen + 5000 ? seen : active.start;
}

/** Elapsed active time of a running task timer. */
export function taskElapsed(active, now = Date.now()) {
  if (!active) return 0;
  const until = active.pausedAt || now;
  const ms = until - timerStart(active) - (active.pausedMs || 0);
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** Elapsed time of a running focus run. */
export function focusElapsed(active, now = Date.now()) {
  const ms = active ? now - timerStart(active) : 0;
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}
