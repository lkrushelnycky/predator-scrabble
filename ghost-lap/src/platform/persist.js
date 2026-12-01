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
//
// Rules this file keeps:
//   - Nothing is written to the account before the account has been read.
//     A write replaces a whole document, so a device with an old or empty
//     copy must merge what the store holds first. The same holds again
//     whenever the listener has dropped: writes wait until it is back.
//   - Each signed-in person has their own local copy. One person's copy is
//     never drawn for, merged into, or uploaded by another.
//   - A write the store refuses is not sent again until the document
//     changes; a write that fails for a passing reason is retried on a
//     schedule of its own, at most once a minute per document.
//   - A notice that the account copy is off stays until the page reloads.

import { emptyState, mergeDoc, docBody, docIds, exportAll, importAll, loadAll } from '../core/model.js';

// The copy for a browser with no signed-in viewer (the standalone page).
// Older versions kept every copy here, with its owner beside it.
const LS_DATA = 'ghost-lap:v1:data';
const LS_OWNER = 'ghost-lap:v1:owner';
// One copy per signed-in viewer, and who used this browser last.
const LS_USER = 'ghost-lap:v1:user:';
const LS_LAST = 'ghost-lap:v1:last';
// Changes made before the viewer was known (the page closed in that time).
const LS_PENDING = 'ghost-lap:v1:pending';

const WRITE_TIMEOUT = 30_000;
const REFUSED_FOR = 10 * 60_000;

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
const removeLS = (key) => {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* nothing to remove */
  }
};

const GONE = new Set(['revoked', 'not_granted', 'capability_disabled', 'capability_removed']);
const REFUSED = new Set(['quota_exceeded', 'invalid_argument', 'transform_error']);

const NOT_SAVING = 'This browser is not letting the page save. Export a backup from Progress before closing it.';
const WAITING = 'Changes are kept on this device and sent when the connection returns.';

/**
 * Create the store.
 *   onChange()         the state changed (re-render)
 *   onStatus(status)   where the data is being kept, for the status line:
 *                      { mode: 'device' | 'account', state: 'starting' |
 *                        'saved' | 'saving' | 'unreachable' | 'problem',
 *                        detail }
 * The returned store has `loading`: true while a signed-in person's local
 * copy is waiting for the page to learn who is looking.
 */
export function createStore({ onChange, onStatus }) {
  const state = emptyState();
  let collection = null;
  let unsubscribe = null;
  let live = false; // the listener has delivered the store's own answer and has not failed since
  let lost = ''; // why the account copy is off for this page load, once it is
  const dirty = new Set(); // documents to send
  const writing = new Map(); // id -> token of the write in flight
  const tries = new Map(); // id -> failed tries in a row
  const retryAt = new Map(); // id -> earliest time of the next try
  const refused = new Map(); // id -> { until, detail }: the store said no
  let localTimer = null;
  let flushTimer = null;
  let status = { mode: 'device', state: 'starting', detail: '' };
  let localOk = true;
  let resubscribes = 0;
  let dataKey = null; // where the local copy goes; null until it is known whose it is
  let loading = false;

  function setStatus(patch) {
    const next = { ...status, ...patch };
    if (next.mode === status.mode && next.state === status.state && next.detail === status.detail) return;
    status = next;
    onStatus(status);
  }

  // ------------------------------------------------------------ local copy

  function loadFrom(key) {
    const raw = readLS(key);
    if (!raw) return false;
    try {
      const changed = loadAll(state, JSON.parse(raw));
      return Boolean(changed && changed.length);
    } catch {
      // A damaged copy is ignored; the account copy, if any, fills in.
      return false;
    }
  }

  function saveLocalNow() {
    clearTimeout(localTimer);
    localTimer = null;
    localOk = writeLS(dataKey || LS_PENDING, JSON.stringify(exportAll(state)));
    if (collection) {
      refreshStatus();
    } else if (!loading) {
      if (!localOk) setStatus({ mode: 'device', state: 'problem', detail: NOT_SAVING });
      else if (lost) setStatus({ mode: 'device', state: 'problem', detail: lost });
      else setStatus({ mode: 'device', state: 'saved', detail: '' });
    }
  }

  function saveLocalSoon() {
    if (!localTimer) localTimer = setTimeout(saveLocalNow, 250);
  }

  // Start-up. Outside the Claude viewer there is one copy and it is used at
  // once. Inside it, a copy that belongs to a signed-in person waits until
  // the page knows who is looking; whatever is done meanwhile is kept and
  // joins that person's data.
  const inViewer = Boolean(window.claude && typeof window.claude.use === 'function');
  if (!inViewer) {
    dataKey = LS_DATA;
    loadFrom(LS_DATA);
  } else {
    loadFrom(LS_PENDING);
    if (readLS(LS_LAST) || readLS(LS_OWNER)) loading = true;
    else loadFrom(LS_DATA);
  }

  // The local copy for this viewer (`uid`, or null when nobody is signed
  // in or the page could not find out).
  function adoptLocal(uid) {
    const legacyOwner = readLS(LS_OWNER);
    const last = readLS(LS_LAST);
    if (uid) {
      dataKey = LS_USER + uid;
      loadFrom(dataKey);
      if (readLS(LS_DATA)) {
        // A copy from before sign-in, or from an older version of the page.
        if (!legacyOwner || legacyOwner === uid) loadFrom(LS_DATA);
        else if (!readLS(LS_USER + legacyOwner)) writeLS(LS_USER + legacyOwner, readLS(LS_DATA));
        removeLS(LS_DATA);
        removeLS(LS_OWNER);
      }
      writeLS(LS_LAST, uid);
    } else if (last) {
      // Nobody could be identified: the person at this browser is most
      // likely the one who used it last. Nothing is uploaded in this case.
      dataKey = LS_USER + last;
      loadFrom(dataKey);
    } else {
      dataKey = LS_DATA;
      loadFrom(LS_DATA);
    }
    loading = false;
    saveLocalNow();
    if (localOk) removeLS(LS_PENDING);
    onChange();
  }

  // ------------------------------------------------------------ account copy

  async function connect() {
    if (!inViewer) {
      setStatus({ mode: 'device', state: 'saved' });
      return;
    }
    let db = null;
    let uid = null;
    // The viewer normally answers within a second, and gives up by itself
    // after ten. Should it never answer at all, the page must not sit on
    // "Loading": it carries on with the local copy and uploads nothing.
    let gaveUp = false;
    const giveUp = setTimeout(() => {
      gaveUp = true;
      adoptLocal(null);
    }, 15_000);
    try {
      const [dbNs, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      db = dbNs;
      uid = user ? await user.id() : null;
    } catch {
      db = null;
    }
    clearTimeout(giveUp);
    if (gaveUp) return;
    adoptLocal(uid || null);
    if (!db || !uid) return;

    try {
      collection = db.collection('data/users/' + uid);
    } catch {
      collection = null;
      saveLocalNow();
      return;
    }
    setStatus({ mode: 'account', state: 'starting', detail: '' });
    subscribe();
  }

  function accountOff(detail) {
    collection = null;
    live = false;
    lost = detail;
    setStatus({ mode: 'device', state: 'problem', detail });
  }

  // Queue a document because the store's copy is behind this device's.
  // Not one the store has just refused: asking again cannot succeed.
  function queueBehind(id) {
    const r = refused.get(id);
    if (r && r.until > Date.now()) return;
    dirty.add(id);
  }

  // Listen to the account copy. Each delivery is merged into the state;
  // anything this device has that the store lacks is queued to be sent.
  function subscribe() {
    if (!collection) return;
    const col = collection;
    // If the store has not answered in 10 s, say so; keep listening.
    let waiting = setTimeout(() => {
      waiting = null;
      setStatus({ mode: 'account', state: 'unreachable', detail: WAITING });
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
          if (res.ahead) queueBehind(doc.id);
        }
        if (!snap.metadata.fromCache) {
          if (waiting) {
            clearTimeout(waiting);
            waiting = null;
          }
          resubscribes = 0;
          live = true;
          // Documents this device has that the store has never seen.
          for (const id of docIds(state)) {
            if (!seen.has(id) && mergeDoc(state, id, null).ahead) queueBehind(id);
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
        live = false;
        const code = (err && err.code) || 'unavailable';
        const gone = GONE.has(code);
        if (!gone && resubscribes < 5) {
          // The listener died for a passing reason: start a fresh one
          // later. Until it answers, nothing is written.
          resubscribes++;
          setStatus({ mode: 'account', state: 'unreachable', detail: WAITING });
          setTimeout(subscribe, 30_000 * resubscribes);
          return;
        }
        accountOff(
          gone
            ? 'This page lost access to your account storage. Changes are kept on this device.'
            : 'Account storage stopped responding. Changes are kept on this device; reload to reconnect.',
        );
      },
    );
  }

  // `answered` is true when the store has just answered (a full snapshot or
  // a successful write), which clears an "unreachable" notice.
  function refreshStatus(answered = false) {
    if (!collection) return;
    const unsent = dirty.size > 0 || writing.size > 0 || refused.size > 0 || !live;
    if (!localOk && unsent) {
      setStatus({
        mode: 'account',
        state: 'problem',
        detail: 'This browser is not letting the page keep a copy on this device, and the latest changes have not reached your account yet. Keep this page open, or export a backup from Progress.',
      });
      return;
    }
    if (refused.size) {
      setStatus({ mode: 'account', state: 'problem', detail: [...refused.values()][0].detail });
      return;
    }
    // Before the first answer, and while the listener is down, the status
    // is the listener's ("connecting", "cannot be reached").
    if (!live) return;
    if (status.state === 'unreachable' && !answered) return;
    setStatus({ mode: 'account', state: dirty.size || writing.size ? 'saving' : 'saved', detail: '' });
  }

  function flushSoon(delay) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, Math.max(0, delay));
  }

  function writeFailed(id, err) {
    const code = (err && err.code) || 'unavailable';
    if (GONE.has(code)) {
      dirty.add(id);
      accountOff('This page lost access to your account storage. Changes are kept on this device.');
      return;
    }
    if (REFUSED.has(code)) {
      // Asking again with the same content cannot succeed. The document
      // waits until it changes (see commit) or for a while.
      refused.set(id, {
        until: Date.now() + REFUSED_FOR,
        detail:
          code === 'quota_exceeded'
            ? 'Account storage for this page is full. Your data is safe on this device; export a backup from Progress.'
            : 'One change could not be saved to your account. It is kept on this device.',
      });
      return;
    }
    // Passing trouble (offline, busy, too many calls): keep the change
    // queued and try again, backing off to once a minute, for as long as
    // it takes. It is safe on this device in the meantime.
    const n = (tries.get(id) || 0) + 1;
    tries.set(id, n);
    dirty.add(id);
    const base = code === 'resource_exhausted' ? 10_000 : 1500;
    retryAt.set(id, Date.now() + Math.min(60_000, base * 2 ** (n - 1)) * (0.75 + Math.random() / 2));
    if (n >= 3) setStatus({ mode: 'account', state: 'unreachable', detail: WAITING });
  }

  // One write at a time per document. A change that arrives while a write is
  // in flight marks the document dirty again and is sent when it returns.
  // One timer serves every retry: it is set for the earliest one due.
  function flush() {
    flushTimer = null;
    if (!collection || !live) return;
    const now = Date.now();
    let nextAt = Infinity;
    for (const id of [...dirty]) {
      if (writing.has(id)) continue;
      const due = retryAt.get(id) || 0;
      if (due > now) {
        nextAt = Math.min(nextAt, due);
        continue;
      }
      let body;
      try {
        body = JSON.parse(JSON.stringify(docBody(state, id)));
      } catch {
        dirty.delete(id);
        continue;
      }
      dirty.delete(id);
      const token = {};
      writing.set(id, token);
      // Whichever comes first settles the write: the store's answer, or
      // the time limit. A write that is never answered must not hold its
      // document back for good.
      const settle = (ok, err) => {
        if (writing.get(id) !== token) return;
        clearTimeout(limit);
        writing.delete(id);
        if (ok) {
          tries.delete(id);
          retryAt.delete(id);
          refused.delete(id);
          refreshStatus(true);
        } else {
          writeFailed(id, err);
          refreshStatus();
        }
        if (dirty.size) flushSoon(200);
      };
      const limit = setTimeout(() => settle(false, { code: 'unavailable' }), WRITE_TIMEOUT);
      let sent;
      try {
        sent = collection.doc(id).set(body);
      } catch (err) {
        sent = Promise.reject(err);
      }
      Promise.resolve(sent).then(
        () => settle(true),
        (err) => settle(false, err),
      );
    }
    if (nextAt < Infinity && collection) flushSoon(nextAt - Date.now() + 50);
    refreshStatus();
  }

  // ------------------------------------------------------------ public API

  /** Call after any mutator from core/model.js with the ids it returned. */
  function commit(ids, { urgent = false } = {}) {
    for (const id of ids || []) {
      dirty.add(id);
      // A document that changed is worth one more try even if the store
      // refused its last version. The notice stays until it is saved.
      const r = refused.get(id);
      if (r) r.until = 0;
    }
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
    if (collection && live && dirty.size) {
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
    const changed = importAll(state, data);
    if (!changed) return false;
    commit(changed, { urgent: true });
    return { changed: changed.length };
  }

  // Another tab of the same page, open for the same person, saved: take
  // its changes.
  function onStorage(ev) {
    if (!dataKey || ev.key !== dataKey || !ev.newValue) return;
    try {
      const changed = loadAll(state, JSON.parse(ev.newValue));
      if (changed && changed.length) onChange();
    } catch {
      /* ignore */
    }
  }

  window.addEventListener('storage', onStorage);
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushNow();
    else if (collection && dirty.size) flushSoon(0);
  });
  window.addEventListener('online', () => {
    // The connection is back: what was waiting for its next try goes now.
    retryAt.clear();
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
    get loading() {
      return loading;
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
