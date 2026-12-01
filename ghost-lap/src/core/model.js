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
//   Check    { id:`${habitId}@${day}`, habit, day:'YYYY-MM-DD', v, u }
//            v = 1 done, 2 excused ("didn't apply": class cancelled, sick),
//            0 cleared.
//
// Every record carries `u`, the time it was last changed. A deleted record
// stays behind as a tombstone ({ id, kind, start, u, del:1 }) so that a
// device that still holds the old copy does not bring it back.
//
// DOCUMENTS (one per bucket, under data/users/<id>/ in the store)
//
//   meta          { habits:[...], settings:{...}, settingsU, flags:{...},
//                   plan, planU }
//   active        { task, taskU, focus, focusU }      timers that are running
//   log-wNNNN     { items:[task and focus records] }  by week of start
//   checks-YYYY   { items:[check records] }           by year of the day
//
// A week of records stays far below the store's 256 KiB limit per document
// even with dozens of timers a day, and the document count stays small
// (about 55 a year). NNNN counts weeks from Monday 5 January 1970 in UTC,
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
  return `checks-${check.day.slice(0, 4)}`;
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

export function putRec(state, rec, now = Date.now()) {
  const next = { ...rec, u: now };
  const prev = state.log.get(rec.id);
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
  state.log.set(id, { id, kind: prev.kind, start: prev.start, u: now, del: 1 });
  touch(state);
  return [logBucket(prev)];
}

export function putHabit(state, habit, now = Date.now()) {
  state.habits.set(habit.id, { ...habit, u: now });
  touch(state);
  return ['meta'];
}

export function removeHabit(state, id, now = Date.now()) {
  if (!state.habits.has(id)) return [];
  state.habits.set(id, { id, u: now, del: 1 });
  touch(state);
  return ['meta'];
}

export function setCheck(state, habitId, day, v, now = Date.now()) {
  const rec = { id: checkId(habitId, day), habit: habitId, day, v, u: now };
  state.checks.set(rec.id, rec);
  touch(state);
  return [checkBucket(rec)];
}

export function setSettings(state, patch, now = Date.now()) {
  state.settings = { ...state.settings, ...patch };
  state.settingsU = now;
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
  state.flags = { ...state.flags, [name]: now };
  touch(state);
  return ['meta'];
}

/** Set a flag's time to now whether or not it is already set. */
export function stampFlag(state, name, now = Date.now()) {
  state.flags = { ...state.flags, [name]: now };
  touch(state);
  return ['meta'];
}

/** The saved plan for the next start ({ desc, when }) or null. */
export function setPlan(state, plan, now = Date.now()) {
  state.plan = plan ? { ...plan } : null;
  state.planU = now;
  touch(state);
  return ['meta'];
}

/** slot is 'task' or 'focus'; value is the running timer or null. */
export function setActive(state, slot, value, now = Date.now()) {
  state.active = { ...state.active, [slot]: value, [slot + 'U']: now };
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

/**
 * Merge one stored document into the state. Newer `u` wins per record.
 * Returns { changed, ahead }:
 *   changed  the state took something from the document (re-render)
 *   ahead    the state holds something the document lacks (save it back)
 */
export function mergeDoc(state, docId, body) {
  const res = { changed: false, ahead: false };
  if (!body || typeof body !== 'object') {
    res.ahead = docHasContent(state, docId);
    return res;
  }

  const mergeMap = (map, items, belongs) => {
    const seen = new Set();
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item.id !== 'string') continue;
      seen.add(item.id);
      const mine = map.get(item.id);
      const theirs = item.u || 0;
      if (!mine || theirs > (mine.u || 0)) {
        map.set(item.id, item);
        res.changed = true;
      } else if ((mine.u || 0) > theirs) {
        res.ahead = true;
      }
    }
    for (const [id, mine] of map) {
      if (!seen.has(id) && belongs(mine)) res.ahead = true;
    }
  };

  if (docId === 'meta') {
    mergeMap(state.habits, body.habits, () => true);
    const theirsU = body.settingsU || 0;
    if (theirsU > state.settingsU && body.settings && typeof body.settings === 'object') {
      state.settings = { ...DEFAULT_SETTINGS, ...body.settings };
      state.settingsU = theirsU;
      res.changed = true;
    } else if (state.settingsU > theirsU) {
      res.ahead = true;
    }
    const theirPlanU = body.planU || 0;
    if (theirPlanU > state.planU) {
      state.plan = body.plan && typeof body.plan === 'object' ? body.plan : null;
      state.planU = theirPlanU;
      res.changed = true;
    } else if (state.planU > theirPlanU) {
      res.ahead = true;
    }
    const theirFlags = body.flags && typeof body.flags === 'object' ? body.flags : {};
    const flags = { ...state.flags };
    for (const [k, ts] of Object.entries(theirFlags)) {
      if (typeof ts === 'number' && ts > (flags[k] || 0)) {
        flags[k] = ts;
        res.changed = true;
      }
    }
    for (const k of Object.keys(flags)) {
      if (flags[k] > (typeof theirFlags[k] === 'number' ? theirFlags[k] : 0)) res.ahead = true;
    }
    state.flags = flags;
  } else if (docId === 'active') {
    const active = { ...state.active };
    for (const slot of ['task', 'focus']) {
      const theirsU = body[slot + 'U'] || 0;
      const mineU = active[slot + 'U'] || 0;
      if (theirsU > mineU) {
        active[slot] = body[slot] || null;
        active[slot + 'U'] = theirsU;
        res.changed = true;
      } else if (mineU > theirsU) {
        res.ahead = true;
      }
    }
    state.active = active;
  } else if (docId.startsWith('log-')) {
    mergeMap(state.log, body.items, (r) => logBucket(r) === docId);
  } else if (docId.startsWith('checks-')) {
    mergeMap(state.checks, body.items, (c) => checkBucket(c) === docId);
  }

  if (res.changed) touch(state);
  return res;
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

/** A plain object holding everything, for a backup file or the local cache. */
export function exportAll(state, now = Date.now()) {
  const docs = {};
  for (const id of docIds(state)) docs[id] = docBody(state, id);
  return { app: 'ghost-lap', v: SCHEMA, exportedAt: now, docs };
}

/**
 * Merge a backup into the state. Importing never deletes anything and
 * importing the same file twice changes nothing. Returns the ids of the
 * documents that changed, or null if the object is not a Ghost Lap backup.
 */
export function importAll(state, data) {
  if (!data || data.app !== 'ghost-lap' || !data.docs || typeof data.docs !== 'object') return null;
  const changed = [];
  for (const [docId, body] of Object.entries(data.docs)) {
    if (!/^(meta|active|log-[\w-]+|checks-\d{4})$/.test(docId)) continue;
    if (mergeDoc(state, docId, body).changed) changed.push(docId);
  }
  return changed;
}

/**
 * Delete everything, on every device. Records become tombstones so that a
 * device holding an old copy does not bring them back. Settings are kept.
 */
export function wipeAll(state, now = Date.now()) {
  const dirty = new Set(['meta', 'active']);
  for (const r of [...state.log.values()]) {
    if (!r.del) for (const d of removeRec(state, r.id, now)) dirty.add(d);
  }
  for (const h of [...state.habits.values()]) {
    if (!h.del) removeHabit(state, h.id, now);
  }
  for (const c of [...state.checks.values()]) {
    if (c.v) for (const d of setCheck(state, c.habit, c.day, 0, now)) dirty.add(d);
  }
  state.active = { task: null, taskU: now, focus: null, focusU: now };
  state.plan = null;
  state.planU = now;
  state.flags = { ...state.flags, wipedAt: now };
  touch(state);
  return [...dirty];
}

/** Elapsed active time of a running task timer. */
export function taskElapsed(active, now = Date.now()) {
  if (!active) return 0;
  const until = active.pausedAt || now;
  return Math.max(0, until - active.start - (active.pausedMs || 0));
}

/** Elapsed time of a running focus run. */
export function focusElapsed(active, now = Date.now()) {
  return active ? Math.max(0, now - active.start) : 0;
}
