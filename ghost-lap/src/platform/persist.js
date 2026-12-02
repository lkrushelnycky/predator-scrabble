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
//   - Every write reads first. A listener that has gone quiet (a phone
//     asleep, a connection that drops requests) reports nothing, not even
//     an error, so what it last delivered can be hours old. Each document
//     is fetched, merged and only then replaced. A read answered from a
//     cache is not the store's answer: the write waits and is tried again.
//     If the merge leaves nothing the store lacks, nothing is written.
//   - Each signed-in person has their own local copy. One person's copy is
//     never drawn for, merged into, or uploaded by another. A page that
//     cannot find out who is signed in touches none of them: it works on
//     the copy that belongs to nobody, and says so. That copy joins the
//     next person identified in this browser, by adding only.
//   - A write the store refuses is not sent again until the document
//     changes; a write that fails for a passing reason is retried on a
//     schedule of its own, at most once a minute per document.
//   - A notice that the account copy is off stays until the page reloads.
//   - Once per page load the store is asked the time, so that two devices
//     whose clocks differ agree on when a timer started (see model.js
//     timerStart). Nothing else depends on the answer.

import { emptyState, mergeDoc, docBody, docIds, exportAll, importAll, loadAll, setClockOffset } from '../core/model.js';

// The copy that belongs to no signed-in person: the standalone page's, and
// what a viewer who could not be identified logs. Older versions kept
// every copy here, with its owner beside it.
const LS_DATA = 'ghost-lap:v1:data';
const LS_OWNER = 'ghost-lap:v1:owner';
// One copy per signed-in viewer, and who used this browser last.
const LS_USER = 'ghost-lap:v1:user:';
const LS_LAST = 'ghost-lap:v1:last';
// Changes made before the viewer was known (the page closed in that time).
const LS_PENDING = 'ghost-lap:v1:pending';

// One read and the write that follows it share this limit.
const WRITE_TIMEOUT = 30_000;
const REFUSED_FOR = 10 * 60_000;
// With no copy on this device, how long a change may be on its way before
// the status calls it a problem.
const SLOW_SAVE = 4000;
// The scratch document behind readClock(), and how long its lease lasts.
const CLOCK_DOC = 'clock';
const CLOCK_TTL = 5000;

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
const parse = (raw) => {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};
// Some signed-in person's copy is kept in this browser.
const anyUserCopy = () => {
  try {
    const ls = window.localStorage;
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (key && key.startsWith(LS_USER)) return true;
    }
  } catch {
    /* storage cannot be read: nothing kept here that could be shown */
  }
  return false;
};

const GONE = new Set(['revoked', 'not_granted', 'capability_disabled', 'capability_removed']);
const REFUSED = new Set(['quota_exceeded', 'invalid_argument', 'transform_error']);

const NOT_SAVING = 'This browser is not letting the page save. Export a backup from Progress before closing it.';
const NO_COPY =
  'This browser is not letting the page keep a copy on this device, and the latest changes have not reached your account yet. Keep this page open, or export a backup from Progress.';
const WAITING = 'Changes are kept on this device and sent when the connection returns.';
const NOT_IDENTIFIED =
  'Could not confirm who is signed in to Claude, so your saved data is not shown here. Reload to try again. Anything logged now is kept on this device.';

/**
 * Create the store.
 *   onChange()         the state changed (re-render)
 *   onStatus(status)   where the data is being kept, for the status line:
 *                      { mode: 'device' | 'account', state: 'starting' |
 *                        'saved' | 'saving' | 'unreachable' | 'problem',
 *                        detail }
 * The returned store has
 *   loading      true while a copy kept in this browser is waiting for the
 *                page to learn who is looking
 *   opened       0 until the viewer's local copy is in the state, then 1;
 *                2 once the account's first full answer has added to it.
 *                Each step is a moment to look at the log as a whole.
 *   clockOffset  this device's offset from the store's clock in ms, or
 *                null while it is not known
 */
export function createStore({ onChange, onStatus }) {
  const state = emptyState();
  let collection = null;
  let unsubscribe = null;
  let live = false; // the listener has delivered the store's own answer and has not failed since
  let lost = ''; // the notice that stays for this page load: why the account copy is off, or that the viewer is not known
  const dirty = new Set(); // documents to send
  const unsentSince = new Map(); // id -> when the oldest change still to be sent was made
  const writing = new Map(); // id -> token of the read-and-write in flight
  const tries = new Map(); // id -> failed tries in a row
  const retryAt = new Map(); // id -> earliest time of the next try
  const refused = new Map(); // id -> { until, detail }: the store said no
  let localTimer = null;
  let flushTimer = null;
  let slowTimer = null;
  let status = { mode: 'device', state: 'starting', detail: '' };
  let localOk = true;
  let resubscribes = 0;
  let dataKey = null; // where the local copy goes; null until it is known whose it is
  let loading = false;
  let opened = 0;
  let answered = false; // the account has answered in full at least once
  let accountAdded = false; // an account delivery has changed the state
  let clockOffset = null;

  function setStatus(patch) {
    const next = { ...status, ...patch };
    if (next.mode === status.mode && next.state === status.state && next.detail === status.detail) return;
    status = next;
    onStatus(status);
  }

  function markDirty(id) {
    dirty.add(id);
    if (!unsentSince.has(id)) unsentSince.set(id, Date.now());
  }

  // ------------------------------------------------------------ local copy

  function loadFrom(key) {
    const data = parse(readLS(key));
    if (!data) return false;
    try {
      const changed = loadAll(state, data);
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
  // once. Inside it, whose data to load depends on who is looking, so any
  // copy kept here waits until the page knows; whatever is done meanwhile
  // is kept and joins that viewer's data.
  const inViewer = Boolean(window.claude && typeof window.claude.use === 'function');
  if (!inViewer) {
    dataKey = LS_DATA;
    loadFrom(LS_DATA);
    opened = 1;
  } else {
    loadFrom(LS_PENDING);
    loading = Boolean(readLS(LS_LAST) || readLS(LS_OWNER) || readLS(LS_DATA));
  }

  // Put a copy aside under its owner's key, merged with any copy already
  // there. False if this browser would not store it.
  function keepFor(owner, raw) {
    const key = LS_USER + owner;
    const theirs = parse(readLS(key));
    const data = parse(raw);
    if (!data) return true; // damaged: nothing to keep
    if (!theirs) return writeLS(key, raw);
    try {
      const both = emptyState();
      loadAll(both, theirs);
      loadAll(both, data);
      return writeLS(key, JSON.stringify(exportAll(both)));
    } catch {
      return false;
    }
  }

  // The local copy for this viewer (`uid`, or null when nobody is signed
  // in or the page could not find out).
  function adoptLocal(uid) {
    let loose = readLS(LS_DATA);
    let owner = readLS(LS_OWNER); // older layout: whose copy `loose` is
    // The older layout names no last person, and once its copy has been
    // put aside for its owner the owner key is gone too: the copy itself
    // is then what says a signed-in person has used this browser.
    const signedInBefore = Boolean(readLS(LS_LAST) || owner || anyUserCopy());
    // A copy that names somebody else is put aside for them. If this
    // browser will not store it there, it stays where it is, untouched.
    if (owner && owner !== uid && (!loose || keepFor(owner, loose))) {
      removeLS(LS_DATA);
      removeLS(LS_OWNER);
      loose = null;
      owner = null;
    }
    let joined = false; // the copy at LS_DATA has gone into this viewer's
    if (uid) {
      dataKey = LS_USER + uid;
      loadFrom(dataKey);
      if (owner === uid) {
        // This person's own copy from an older version: merged in full.
        loadFrom(LS_DATA);
        joined = true;
      } else if (!owner) {
        // Logged while nobody was identified. It only ever adds to this
        // person's data (see importAll): an "Erase everything" or a
        // deletion in it, whoever made it, must not reach their account.
        const added = loose ? importAll(state, parse(loose)) : null;
        for (const id of added || []) markDirty(id);
        joined = true;
      }
      writeLS(LS_LAST, uid);
    } else {
      // Nobody could be identified, so no signed-in person's copy is
      // loaded, shown or written, and who was here last is left as it is.
      if (!owner) {
        dataKey = LS_DATA;
        loadFrom(LS_DATA);
      }
      if (signedInBefore) lost = NOT_IDENTIFIED;
    }
    loading = false;
    opened = 1;
    saveLocalNow();
    // What has been taken in is removed only once it is saved where it went.
    if (localOk && dataKey) removeLS(LS_PENDING);
    if (localOk && joined) {
      removeLS(LS_DATA);
      removeLS(LS_OWNER);
    }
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
    // "Loading": it carries on as for a viewer it cannot identify.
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
    clearTimeout(slowTimer);
    setStatus({ mode: 'device', state: 'problem', detail });
  }

  // Queue a document because the store's copy is behind this device's.
  // Not one the store has just refused: asking again cannot succeed.
  function queueBehind(id) {
    const r = refused.get(id);
    if (r && r.until > Date.now()) return;
    markDirty(id);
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
          if (doc.id === CLOCK_DOC) continue; // readClock()'s scratch document holds no data
          seen.add(doc.id);
          // A document that has not changed is delivered as the same object.
          if (lastSeen.get(doc.id) === doc) continue;
          lastSeen.set(doc.id, doc);
          const res = mergeDoc(state, doc.id, doc.data());
          if (res.changed) changed = true;
          if (res.ahead) queueBehind(doc.id);
        }
        if (changed) accountAdded = true;
        let first = false;
        if (!snap.metadata.fromCache) {
          if (waiting) {
            clearTimeout(waiting);
            waiting = null;
          }
          resubscribes = 0;
          if (!live) {
            // Sending is possible from here on: what was waiting for the
            // listener counts as unsent from now.
            const now = Date.now();
            for (const id of dirty) unsentSince.set(id, now);
          }
          live = true;
          // Documents this device has that the store has never seen.
          for (const id of docIds(state)) {
            if (!seen.has(id) && mergeDoc(state, id, null).ahead) queueBehind(id);
          }
          if (!answered) {
            answered = true;
            first = true;
            if (accountAdded) opened = 2;
            readClock(true);
          }
          refreshStatus(true);
        }
        if (changed) saveLocalSoon();
        if (changed || (first && accountAdded)) onChange();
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

  // `fresh` is true when the store has just answered (a full snapshot, or
  // a read or write that went through), which clears an "unreachable"
  // notice.
  function refreshStatus(fresh = false) {
    clearTimeout(slowTimer);
    slowTimer = null;
    if (!collection) return;
    const pending = dirty.size > 0 || writing.size > 0;
    if (!localOk) {
      // No copy on this device, so an unsent change exists on this page
      // only. For the moment an ordinary change takes to go through, that
      // is "saving". It is a problem once the change is not getting
      // through: the listener is down, a try has gone wrong, or it has
      // been on its way for seconds.
      const waited = pending ? Date.now() - Math.min(Date.now(), ...unsentSince.values()) : 0;
      if (refused.size || (pending && (!live || tries.size > 0 || waited >= SLOW_SAVE))) {
        setStatus({ mode: 'account', state: 'problem', detail: NO_COPY });
        return;
      }
      if (pending) slowTimer = setTimeout(refreshStatus, SLOW_SAVE - waited + 20);
    }
    if (refused.size) {
      setStatus({ mode: 'account', state: 'problem', detail: [...refused.values()][0].detail });
      return;
    }
    // Before the first answer, and while the listener is down, the status
    // is the listener's ("connecting", "cannot be reached").
    if (!live) return;
    if (status.state === 'unreachable' && !fresh) return;
    setStatus({ mode: 'account', state: pending ? 'saving' : 'saved', detail: '' });
  }

  function flushSoon(delay) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, Math.max(0, delay));
  }

  function sendFailed(id, err) {
    const code = (err && err.code) || 'unavailable';
    if (GONE.has(code)) {
      markDirty(id);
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
    // Passing trouble (offline, busy, too many calls, a read answered from
    // a cache): keep the change queued and try again, backing off to once
    // a minute, for as long as it takes. It is safe on this device in the
    // meantime.
    const n = (tries.get(id) || 0) + 1;
    tries.set(id, n);
    markDirty(id);
    const base = code === 'resource_exhausted' ? 10_000 : 1500;
    retryAt.set(id, Date.now() + Math.min(60_000, base * 2 ** (n - 1)) * (0.75 + Math.random() / 2));
    if (n >= 3 && collection) setStatus({ mode: 'account', state: 'unreachable', detail: WAITING });
  }

  // One read-and-write at a time per document. A change that arrives while
  // one is in flight marks the document dirty again and is sent when it
  // returns. One timer serves every retry: it is set for the earliest one
  // due.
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
      dirty.delete(id);
      send(id);
    }
    if (nextAt < Infinity && collection) flushSoon(nextAt - Date.now() + 50);
    refreshStatus();
  }

  // Send one document: read what the store holds, merge it, then replace
  // it with the merged version (see the rules at the top).
  function send(id) {
    const col = collection;
    const token = {};
    writing.set(id, token);
    // Whichever comes first settles it: the store's answer, or the time
    // limit. A request that is never answered must not hold its document
    // back for good.
    const settle = (ok, err) => {
      if (writing.get(id) !== token) return;
      clearTimeout(limit);
      writing.delete(id);
      if (ok) {
        tries.delete(id);
        retryAt.delete(id);
        refused.delete(id);
        // Changed again meanwhile: that change is unsent from now.
        if (dirty.has(id)) unsentSince.set(id, Date.now());
        else unsentSince.delete(id);
        refreshStatus(true);
      } else {
        sendFailed(id, err);
        refreshStatus();
      }
      if (dirty.size) flushSoon(200);
    };
    const limit = setTimeout(() => settle(false, { code: 'unavailable' }), WRITE_TIMEOUT);
    const call = (fn) => {
      try {
        return Promise.resolve(fn());
      } catch (err) {
        return Promise.reject(err);
      }
    };
    call(() => col.doc(id).get())
      .then((snap) => {
        if (writing.get(id) !== token) return null; // the time limit came first
        if (collection !== col) {
          // The account went off while the read was out: nothing is sent.
          clearTimeout(limit);
          writing.delete(id);
          markDirty(id);
          return null;
        }
        // Answered from a cache: not what the store holds now.
        if (!snap || !snap.metadata || snap.metadata.fromCache) return Promise.reject({ code: 'unavailable' });
        const res = mergeDoc(state, id, snap.exists ? snap.data() : null);
        if (res.changed) {
          saveLocalSoon();
          onChange();
        }
        // The body is built now, so it carries every change made so far.
        dirty.delete(id);
        if (!res.ahead) return null; // the store lacks nothing
        let body;
        try {
          body = JSON.parse(JSON.stringify(docBody(state, id)));
        } catch {
          return null;
        }
        return body ? col.doc(id).set(body) : null;
      })
      .then(
        () => settle(true),
        (err) => settle(false, err),
      );
  }

  // ------------------------------------------------------------ shared clock

  // Ask the store the time, once per page load: a short lease on a scratch
  // document comes back with the moment it expires by the store's clock.
  // That moment, less the length of the lease, is the store's time halfway
  // through the request. Not granted means another device is asking right
  // now: one more try once its lease has run out. Anything else that goes
  // wrong is left at that; timers then work as they do without an account.
  function readClock(again) {
    const col = collection;
    if (!col) return;
    try {
      const ref = col.doc(CLOCK_DOC);
      if (typeof ref.acquire !== 'function') return;
      const sent = Date.now();
      const holder = `${sent.toString(36)}-${Math.random().toString(36).slice(2)}`;
      Promise.resolve(ref.acquire({ holder, ttlMs: CLOCK_TTL })).then(
        (res) => {
          const got = Date.now();
          if (!res || !res.acquired) {
            if (res && res.acquired === false && again) setTimeout(() => readClock(false), CLOCK_TTL + 1000 + Math.random() * 1000);
            return;
          }
          const offset = Date.parse(res.expiresAt) - CLOCK_TTL - (sent + got) / 2;
          // A slow answer could be off by half the time it took; an offset
          // of more than a day is not a clock difference.
          if (!Number.isFinite(offset) || Math.abs(offset) > 86_400_000 || got - sent > 4000) return;
          clockOffset = Math.round(offset);
          setClockOffset(clockOffset);
          onChange();
        },
        () => {},
      );
    } catch {
      /* no shared clock this time */
    }
  }

  // ------------------------------------------------------------ public API

  /** Call after any mutator from core/model.js with the ids it returned. */
  function commit(ids, { urgent = false } = {}) {
    for (const id of ids || []) {
      markDirty(id);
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

  /**
   * Write everything out now (the page is being hidden or closed). The
   * local copy is written at once. The account copy is best effort: each
   * document is still read before it is replaced, and the page may be gone
   * before that is done; the next visit sends what is left.
   */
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
    get opened() {
      return opened;
    },
    get clockOffset() {
      return clockOffset;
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
