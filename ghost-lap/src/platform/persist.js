// Keeps the state saved.
//
// Two places hold the data:
//
//   1. The browser's local storage: read at start-up so the page is usable
//      at once, and written after every change.
//   2. When the page runs as a Claude artifact and the viewer is signed in,
//      their private part of the artifact's document store
//      (data/users/<id>/). This is what carries the data to other devices.
//
// The two are reconciled by core/model.js mergeDoc(): per record, the copy
// changed most recently wins, and deletions are kept as tombstones. So it
// is safe to start a timer on a laptop and stop it on a phone.

import { emptyState, mergeDoc, docBody, docIds, exportAll, importAll, loadAll } from '../core/model.js';

const LS_DATA = 'ghost-lap:v1:data';
const LS_OWNER = 'ghost-lap:v1:owner';

const readLS = (key) => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const writeLS = (key, value) => {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Create the store.
 *   onChange()         the state changed (re-render)
 *   onStatus(status)   where the data is being kept, for the status line:
 *                      { mode: 'device' | 'account', state: 'starting' |
 *                        'saved' | 'saving' | 'unreachable' | 'problem',
 *                        detail }
 */
export function createStore({ onChange, onStatus }) {
  let state = emptyState();
  let collection = null;
  let unsubscribe = null;
  const dirty = new Set();
  const writing = new Set();
  const retries = new Map();
  let localTimer = null;
  let flushTimer = null;
  let status = { mode: 'device', state: 'starting', detail: '' };
  let localOk = true;
  let resubscribes = 0;

  function setStatus(patch) {
    const next = { ...status, ...patch };
    if (next.mode === status.mode && next.state === status.state && next.detail === status.detail) return;
    status = next;
    onStatus(status);
  }

  // ------------------------------------------------------------ local copy

  function loadLocal() {
    const raw = readLS(LS_DATA);
    if (!raw) return;
    try {
      loadAll(state, JSON.parse(raw));
    } catch {
      // A damaged cache is ignored; the store copy, if any, fills in.
    }
  }

  function saveLocalNow() {
    clearTimeout(localTimer);
    localTimer = null;
    localOk = writeLS(LS_DATA, JSON.stringify(exportAll(state)));
    if (!collection) {
      setStatus(localOk
        ? { state: 'saved', detail: '' }
        : { state: 'problem', detail: 'This browser is not letting the page save. Export a backup from Progress before closing it.' });
    }
  }

  function saveLocalSoon() {
    if (!localTimer) localTimer = setTimeout(saveLocalNow, 250);
  }

  // ------------------------------------------------------------ account copy

  async function connect() {
    const claude = window.claude;
    if (!claude || typeof claude.use !== 'function') {
      setStatus({ mode: 'device', state: 'saved' });
      return;
    }
    let db = null;
    let uid = null;
    try {
      const [dbNs, user] = await Promise.all([claude.use('db'), claude.use('user')]);
      db = dbNs;
      uid = user ? await user.id() : null;
    } catch {
      db = null;
    }
    if (!db || !uid) {
      setStatus({ mode: 'device', state: 'saved' });
      return;
    }

    // A cache left by a different signed-in person must not leak into this
    // account. Data made before any sign-in (no owner recorded) is adopted.
    const owner = readLS(LS_OWNER);
    if (owner && owner !== uid) {
      state = emptyState();
      saveLocalNow();
      onChange();
    }
    writeLS(LS_OWNER, uid);

    try {
      collection = db.collection('data/users/' + uid);
    } catch {
      collection = null;
      setStatus({ mode: 'device', state: 'saved' });
      return;
    }
    setStatus({ mode: 'account', state: 'starting', detail: '' });

    subscribe();
  }

  // Listen to the account copy. Each delivery is merged into the state;
  // anything this device has that the store lacks is queued to be sent.
  function subscribe() {
    if (!collection) return;
    const col = collection;
    // If the store has not answered in 10 s, say so; keep listening.
    let waiting = setTimeout(() => {
      waiting = null;
      setStatus({ mode: 'account', state: 'unreachable', detail: 'Changes are kept on this device and sent when the connection returns.' });
    }, 10_000);
    const lastSeen = new Map();

    unsubscribe = col.limit(1000).onSnapshot(
      (snap) => {
        let changed = false;
        const seen = new Set();
        for (const doc of snap.docs) {
          seen.add(doc.id);
          // A document that has not changed is delivered as the same object.
          if (lastSeen.get(doc.id) === doc) continue;
          lastSeen.set(doc.id, doc);
          const res = mergeDoc(state, doc.id, doc.data());
          if (res.changed) changed = true;
          if (res.ahead) dirty.add(doc.id);
        }
        if (!snap.metadata.fromCache) {
          if (waiting) {
            clearTimeout(waiting);
            waiting = null;
          }
          resubscribes = 0;
          // Documents this device has that the store has never seen.
          for (const id of docIds(state)) {
            if (!seen.has(id) && mergeDoc(state, id, null).ahead) dirty.add(id);
          }
          refreshStatus(true);
        }
        if (changed) {
          saveLocalSoon();
          onChange();
        }
        if (dirty.size) flushSoon(600);
      },
      (err) => {
        if (waiting) clearTimeout(waiting);
        unsubscribe = null;
        const code = (err && err.code) || 'unavailable';
        const gone = code === 'revoked' || code === 'not_granted' || code === 'capability_disabled' || code === 'capability_removed';
        if (!gone && resubscribes < 5) {
          // The listener died for a passing reason: start a fresh one later.
          resubscribes++;
          setStatus({ mode: 'account', state: 'unreachable', detail: 'Changes are kept on this device and sent when the connection returns.' });
          setTimeout(subscribe, 30_000 * resubscribes);
          return;
        }
        collection = null;
        setStatus({
          mode: 'device',
          state: 'problem',
          detail: gone
            ? 'This page lost access to your account storage. Changes are kept on this device.'
            : 'Account storage stopped responding. Changes are kept on this device; reload to reconnect.',
        });
      },
    );
  }

  // `answered` is true when the store has just answered (a full snapshot or
  // a successful write), which clears an "unreachable" notice.
  function refreshStatus(answered = false) {
    if (!collection) return;
    if (status.mode === 'account' && status.state === 'problem') return;
    if (status.mode === 'account' && status.state === 'unreachable' && !answered) return;
    setStatus({ mode: 'account', state: dirty.size || writing.size ? 'saving' : 'saved', detail: '' });
  }

  function flushSoon(delay) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, delay);
  }

  // One write at a time per document. A change that arrives while a write is
  // in flight marks the document dirty again and is sent when it returns.
  function flush() {
    flushTimer = null;
    if (!collection) return;
    for (const id of [...dirty]) {
      if (writing.has(id)) continue;
      dirty.delete(id);
      writing.add(id);
      let body;
      try {
        body = JSON.parse(JSON.stringify(docBody(state, id)));
      } catch {
        writing.delete(id);
        continue;
      }
      collection
        .doc(id)
        .set(body)
        .then(
          () => {
            retries.delete(id);
            if (status.mode === 'account' && status.state !== 'saved') setStatus({ state: 'saving', detail: '' });
            refreshStatus(true);
          },
          (err) => {
            const code = (err && err.code) || 'unavailable';
            const tries = (retries.get(id) || 0) + 1;
            retries.set(id, tries);
            if (code === 'quota_exceeded') {
              setStatus({ mode: 'account', state: 'problem', detail: 'Account storage for this page is full. Your data is safe on this device; export a backup from Progress.' });
            } else if (code === 'invalid_argument' || code === 'transform_error') {
              setStatus({ mode: 'account', state: 'problem', detail: 'One change could not be saved to your account. It is kept on this device.' });
            } else if (code === 'revoked' || code === 'not_granted' || code === 'capability_disabled' || code === 'capability_removed') {
              collection = null;
              setStatus({ mode: 'device', state: 'problem', detail: 'This page lost access to your account storage. Changes are kept on this device.' });
            } else {
              // Passing trouble (offline, busy): keep the change queued and
              // try again, backing off to once a minute, for as long as it
              // takes. It is safe on this device in the meantime.
              dirty.add(id);
              if (tries >= 3) {
                setStatus({ mode: 'account', state: 'unreachable', detail: 'Changes are kept on this device and sent when the connection returns.' });
              }
              setTimeout(() => flushSoon(0), Math.min(60_000, 1500 * 2 ** (tries - 1)) * (0.75 + Math.random() / 2));
            }
          },
        )
        .finally(() => {
          writing.delete(id);
          if (dirty.has(id) && !retries.get(id)) flushSoon(200);
          refreshStatus();
        });
    }
    refreshStatus();
  }

  // ------------------------------------------------------------ public API

  /** Call after any mutator from core/model.js with the ids it returned. */
  function commit(ids, { urgent = false } = {}) {
    for (const id of ids || []) dirty.add(id);
    saveLocalSoon();
    if (collection) {
      refreshStatus();
      flushSoon(urgent ? 100 : 500);
    }
    onChange();
  }

  /** Write everything out now (the page is being hidden or closed). */
  function flushNow() {
    saveLocalNow();
    if (collection && dirty.size) {
      clearTimeout(flushTimer);
      flush();
    }
  }

  /**
   * Bring a backup file back in (see importAll: it only ever adds).
   * Returns false if the object is not a backup, else the number of
   * documents it changed.
   */
  function restore(data) {
    const dirty = importAll(state, data);
    if (!dirty) return false;
    commit(dirty, { urgent: true });
    return { changed: dirty.length };
  }

  // Another tab of the same page saved: take its changes.
  function onStorage(ev) {
    if (ev.key !== LS_DATA || !ev.newValue) return;
    try {
      const changed = loadAll(state, JSON.parse(ev.newValue));
      if (changed && changed.length) onChange();
    } catch {
      /* ignore */
    }
  }

  loadLocal();
  window.addEventListener('storage', onStorage);
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushNow();
    else if (collection && dirty.size) flushSoon(0);
  });
  window.addEventListener('online', () => {
    if (collection && dirty.size) flushSoon(0);
  });
  connect();

  return {
    get state() {
      return state;
    },
    get status() {
      return status;
    },
    commit,
    flushNow,
    restore,
    backup: () => exportAll(state),
    stop() {
      if (unsubscribe) unsubscribe();
      window.removeEventListener('storage', onStorage);
    },
  };
}
