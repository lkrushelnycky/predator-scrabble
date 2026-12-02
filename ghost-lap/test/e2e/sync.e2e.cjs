// The saving and syncing test.
//
// Drives the built page in Chromium and checks src/platform/persist.js and
// src/platform/files.js from the outside: the local copy, the account copy
// (through a mock of the artifact's `db` and `user` capabilities), a timer
// handed from one device to another, writes that fail, and backup files.
//
// Run: npm run build && node test/e2e/sync.e2e.cjs
// Needs Playwright (require('playwright')) and a Chromium it can launch.
//
// THE MOCK. installMock() below runs in the page before the app. It gives
// the page window.claude.use('db' | 'user' | 'downloads') with the call
// shapes of the real capability (collection(path).doc(id).set(body),
// doc(id).get() with metadata.fromCache, doc(id).acquire({ holder, ttlMs }),
// collection.limit(n).onSnapshot(next, error), snapshots of frozen documents
// where an unchanged document is the same object, set() replacing the whole
// document, the documented error codes). The "account store" is the
// browser's local storage under keys starting "mockdb:", so every page of
// one browser context reads and writes the same store, and a write on one
// page reaches the listeners of the others through the 'storage' event.
// The app's OWN local-storage keys are renamed per page ("dev:<device>:...")
// so that two pages behave like two devices with separate caches rather
// than two tabs of one browser.
//
// The store has a clock of its own: the real one, whatever a page's faked
// clock (skewMs) says. acquire() answers with it, and a granted lease
// leaves its document behind in the collection, as a listener would see it.
// get() honours "down" and "latency" like every other call, and with
// readsFromCache it answers from what this page last saw, marked
// metadata.fromCache: a read the store has not confirmed.
//
// By default a listener only ever sees what the store holds. With
// { optimistic: true } the mock also does what the capability's contract
// describes for a page's own writes: they show up at once in its listeners
// (hasPendingWrites: true) and are taken back if the store refuses them.
// Only check 7i uses that mode.
//
// OUTPUT. One line per check:
//   PASS   the behaviour is right
//   FAIL   a required behaviour is wrong (the script exits 1)
//   BUG    a known defect in the code, reproduced here (written with bug()
//          instead of check()). These do not fail the script; each line says
//          what is wrong and, in brackets, what was seen. When one starts
//          passing it prints FIXED: change its bug( to check( and drop the
//          description. A probe that cannot run at all prints SKIP.
//          There are none at the moment.
//
// ONLY=7h,9d node test/e2e/sync.e2e.cjs runs just those checks.

const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = path.resolve(__dirname, '../../dist/index.html');
const MIN = 60_000;

// ---------------------------------------------------------------- the mock

/* eslint-disable no-undef */
function installMock(cfg) {
  // The store's clock: this page's clock before it is skewed.
  const StoreDate = Date;
  // This device's clock is off by cfg.skewMs.
  if (cfg.skewMs) {
    const Real = Date;
    const off = cfg.skewMs;
    window.Date = class extends Real {
      constructor(...a) {
        if (a.length === 0) super(Real.now() + off);
        else super(...a);
      }

      static now() {
        return Real.now() + off;
      }
    };
  }
  const rawGet = Storage.prototype.getItem;
  const rawSet = Storage.prototype.setItem;
  const rawRemove = Storage.prototype.removeItem;
  const APP = 'ghost-lap:';
  const DEV = `dev:${cfg.device}:`;
  const DB = 'mockdb:';
  const LEASE = 'mocklease:';
  const latency = cfg.latency == null ? 10 : cfg.latency;

  // --- each page is its own "device": the app's keys are renamed
  const ctl = { lsFail: Boolean(cfg.lsFail) };
  const mapKey = (k) => (typeof k === 'string' && k.startsWith(APP) ? DEV + k : k);
  Storage.prototype.getItem = function (k) {
    return rawGet.call(this, mapKey(k));
  };
  Storage.prototype.setItem = function (k, v) {
    if (ctl.lsFail && typeof k === 'string' && k.startsWith(APP)) throw new DOMException('mock: storage full', 'QuotaExceededError');
    return rawSet.call(this, mapKey(k), v);
  };
  Storage.prototype.removeItem = function (k) {
    return rawRemove.call(this, mapKey(k));
  };
  // Listing the keys shows this device's own under the names the app gave
  // them, and none of another device's.
  const rawKey = Storage.prototype.key;
  const rawLength = Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get;
  const ownKeys = (store) => {
    const out = [];
    for (let i = 0; i < rawLength.call(store); i++) {
      const k = rawKey.call(store, i);
      if (k.startsWith(DEV)) out.push(k.slice(DEV.length));
      else if (!k.startsWith('dev:')) out.push(k);
    }
    return out;
  };
  Storage.prototype.key = function (i) {
    const k = ownKeys(this)[i];
    return k === undefined ? null : k;
  };
  Object.defineProperty(Storage.prototype, 'length', { configurable: true, get() { return ownKeys(this).length; } });
  // Another page with the SAME device id is another tab of this browser:
  // pass its saves on under the name the app listens for.
  window.addEventListener(
    'storage',
    (ev) => {
      if (ev.__mock || !ev.key || !ev.key.startsWith(DEV)) return;
      ev.stopImmediatePropagation();
      const again = new StorageEvent('storage', { key: ev.key.slice(DEV.length), newValue: ev.newValue, oldValue: ev.oldValue, url: ev.url, storageArea: ev.storageArea });
      again.__mock = true;
      window.dispatchEvent(again);
    },
    true,
  );

  // --- the account store
  const listeners = new Set();
  const pending = new Map(); // key -> json, own writes not yet confirmed (optimistic mode)
  const inflight = new Map(); // key -> set() calls not yet settled
  const known = new Map(); // key -> json, what this page last saw of each document (its cache)
  const mock = {
    cfg,
    ctl,
    down: Boolean(cfg.down), // this device cannot reach the store
    readsFromCache: Boolean(cfg.readsFromCache), // get() answers from this page's cache, marked fromCache
    fail: cfg.fail || null, // for set(): { code, onlyNew, ids, times }; code "hang" = never answered, "slow" = answered after { ms }
    listenError: cfg.listenError || null, // new listeners end with this code
    sets: [], // every set() call: { id, t, result }
    gets: [], // every get() call: { id, t, result }
    acquires: [], // every acquire() call: { id, result }
    overlaps: 0, // set() calls made while an earlier one for the same document was unsettled
    listens: 0, // onSnapshot calls so far
    saved: [], // downloads.save() calls
  };

  const err = (code, message) => ({ code, message: message || `mock: ${code}` });
  const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
  const checkPath = (p, parity) => {
    const segs = String(p).split('/');
    if (segs.length % 2 !== parity || !segs.every((s) => SEG.test(s) && s !== '.' && s !== '..')) {
      throw new TypeError(`mock db: bad ${parity ? 'collection' : 'document'} path "${p}"`);
    }
  };

  const serverDocs = (colPath) => {
    const prefix = `${DB}${colPath}/`;
    const out = new Map();
    for (let i = 0; i < rawLength.call(window.localStorage); i++) {
      const k = rawKey.call(window.localStorage, i);
      if (!k.startsWith(prefix)) continue;
      const id = k.slice(prefix.length);
      if (!id.includes('/')) out.set(id, rawGet.call(window.localStorage, k));
    }
    return out;
  };

  const freeze = (v) => {
    if (v && typeof v === 'object') {
      Object.values(v).forEach(freeze);
      Object.freeze(v);
    }
    return v;
  };

  function deliver(l) {
    l.timer = null;
    if (l.dead) return;
    if (mock.down) {
      l.stale = true;
      return;
    }
    const view = serverDocs(l.col);
    let hasPending = false;
    for (const [key, json] of pending) {
      const prefix = `${DB}${l.col}/`;
      if (key.startsWith(prefix)) {
        view.set(key.slice(prefix.length), json);
        hasPending = true;
      }
    }
    const ids = [...view.keys()].sort().slice(0, l.limit);
    const docs = ids.map((id) => {
      const json = view.get(id);
      known.set(`${DB}${l.col}/${id}`, json);
      const pend = pending.has(`${DB}${l.col}/${id}`);
      const had = l.cache.get(id);
      if (had && had.json === json && had.pend === pend) return had.snap;
      const body = freeze(JSON.parse(json));
      const snap = Object.freeze({ id, exists: true, data: () => body, metadata: Object.freeze({ fromCache: false, hasPendingWrites: pend }) });
      l.cache.set(id, { json, pend, snap });
      return snap;
    });
    for (const id of [...l.cache.keys()]) if (!view.has(id)) l.cache.delete(id);
    l.answered = true;
    l.next(
      Object.freeze({
        docs: Object.freeze(docs),
        size: docs.length,
        empty: docs.length === 0,
        docChanges: () => [],
        metadata: Object.freeze({ fromCache: false, hasPendingWrites: hasPending }),
      }),
    );
  }

  const schedule = (l, delay) => {
    if (l.dead || l.timer) return;
    l.timer = setTimeout(() => deliver(l), delay);
  };
  const notify = (colPath, delay) => {
    for (const l of listeners) if (l.col === colPath) schedule(l, delay);
  };

  // Writes on other pages of this browser context.
  window.addEventListener('storage', (ev) => {
    if (!ev.key || !ev.key.startsWith(DB)) return;
    const colPath = ev.key.slice(DB.length).split('/').slice(0, -1).join('/');
    notify(colPath, latency);
  });

  const failureFor = (id, isNew) => {
    if (mock.down) return { code: 'unavailable' };
    const f = mock.fail;
    if (!f) return null;
    if (f.onlyNew && !isNew) return null;
    if (f.ids && !f.ids.includes(id)) return null;
    if (f.times != null) {
      if (f.times <= 0) return null;
      f.times--;
    }
    return f;
  };

  function docRef(colPath, id) {
    const docPath = `${colPath}/${id}`;
    checkPath(docPath, 0);
    const key = DB + docPath;
    return {
      id,
      path: docPath,
      set(body) {
        const rec = { id, t: Date.now(), result: 'pending' };
        mock.sets.push(rec);
        // "One write at a time per document": count calls that break it.
        if (inflight.get(key)) mock.overlaps++;
        inflight.set(key, (inflight.get(key) || 0) + 1);
        const settled = () => inflight.set(key, inflight.get(key) - 1);
        return new Promise((resolve, reject) => {
          let json = null;
          try {
            if (body && typeof body === 'object' && !Array.isArray(body)) json = JSON.stringify(body);
          } catch {
            json = null;
          }
          if (json === null || json.length > 256 * 1024) {
            rec.result = 'invalid_argument';
            setTimeout(() => {
              settled();
              reject(err('invalid_argument', 'mock: body is not a JSON object under 256 KiB'));
            }, latency);
            return;
          }
          if (cfg.optimistic) {
            pending.set(key, json);
            notify(colPath, 0);
          }
          setTimeout(() => {
            const isNew = rawGet.call(window.localStorage, key) === null;
            const failure = failureFor(id, isNew);
            const code = failure && failure.code;
            if (code === 'hang') {
              rec.result = 'hung'; // the request is held and never answered
              return;
            }
            if (code === 'slow') {
              // The request is held for failure.ms, then goes through.
              setTimeout(() => {
                settled();
                rawSet.call(window.localStorage, key, json);
                known.set(key, json);
                rec.result = 'ok, late';
                notify(colPath, latency);
                resolve();
              }, failure.ms);
              return;
            }
            settled();
            if (cfg.optimistic) pending.delete(key);
            if (code) {
              rec.result = code;
              if (cfg.optimistic) notify(colPath, 0); // the unconfirmed write is taken back
              reject(err(code));
              return;
            }
            rawSet.call(window.localStorage, key, json);
            known.set(key, json);
            rec.result = 'ok';
            notify(colPath, latency);
            resolve();
          }, latency);
        });
      },
      get() {
        const rec = { id, t: Date.now(), result: 'pending' };
        mock.gets.push(rec);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            const answer = (json, fromCache) => {
              const body = json == null ? undefined : freeze(JSON.parse(json));
              rec.result = fromCache ? 'from cache' : 'ok';
              resolve(Object.freeze({ id, exists: json != null, data: () => body, metadata: Object.freeze({ fromCache, hasPendingWrites: false }) }));
            };
            // Not confirmed by the store: whatever this page saw last.
            if (mock.readsFromCache) return answer(known.get(key), true);
            if (mock.down) {
              rec.result = 'unavailable';
              return reject(err('unavailable'));
            }
            const json = rawGet.call(window.localStorage, key);
            if (json !== null) known.set(key, json);
            return answer(json, false);
          }, latency);
        });
      },
      acquire(opts) {
        const rec = { id, result: 'pending' };
        mock.acquires.push(rec);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (mock.down) {
              rec.result = 'unavailable';
              return reject(err('unavailable'));
            }
            if (!opts || typeof opts.holder !== 'string' || !opts.holder) {
              rec.result = 'invalid_argument';
              return reject(err('invalid_argument', 'mock: acquire needs a holder'));
            }
            // By the store's clock, not this page's.
            const now = StoreDate.now();
            const held = JSON.parse(rawGet.call(window.localStorage, LEASE + docPath) || 'null');
            if (held && held.exp > now && held.holder !== opts.holder) {
              rec.result = 'busy';
              return resolve({ acquired: false, expiresAt: new StoreDate(held.exp).toISOString() });
            }
            const exp = now + Math.min(600_000, Math.max(1000, opts.ttlMs || 30_000));
            rawSet.call(window.localStorage, LEASE + docPath, JSON.stringify({ holder: opts.holder, exp }));
            // A granted lease leaves the document behind, with opts.data merged in.
            const had = rawGet.call(window.localStorage, key);
            if (had === null || opts.data) {
              rawSet.call(window.localStorage, key, JSON.stringify({ ...(had === null ? {} : JSON.parse(had)), ...(opts.data || {}) }));
              notify(colPath, latency);
            }
            rec.result = 'granted';
            return resolve({ acquired: true, version: 1, expiresAt: new StoreDate(exp).toISOString(), holder: opts.holder });
          }, latency);
        });
      },
      delete() {
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (mock.down) return reject(err('unavailable'));
            rawRemove.call(window.localStorage, key);
            notify(colPath, latency);
            return resolve();
          }, latency);
        });
      },
    };
  }

  function query(colPath, limit) {
    return {
      path: colPath,
      doc: (id) => docRef(colPath, id),
      limit(n) {
        if (!(Number.isInteger(n) && n >= 1 && n <= 1000)) throw new TypeError('mock db: limit must be 1-1000');
        return query(colPath, n);
      },
      onSnapshot(next, error) {
        mock.listens++;
        const l = { col: colPath, limit, next, error, cache: new Map(), dead: false, stale: false, answered: false, timer: null };
        listeners.add(l);
        if (mock.listenError) {
          // The host stops answering: the listener ends with an error instead of data.
          const code = mock.listenError;
          setTimeout(() => {
            if (l.dead) return;
            l.dead = true;
            listeners.delete(l);
            if (error) error(err(code));
          }, latency);
        } else {
          schedule(l, cfg.listenDelay == null ? latency : cfg.listenDelay);
        }
        return () => {
          l.dead = true;
          listeners.delete(l);
        };
      },
    };
  }

  const db = Object.freeze({
    collection(p) {
      checkPath(p, 1);
      return query(p, 1000);
    },
    doc(p) {
      checkPath(p, 0);
      const segs = p.split('/');
      return docRef(segs.slice(0, -1).join('/'), segs[segs.length - 1]);
    },
  });
  const user = Object.freeze({
    id: async () => cfg.uid,
    isOwner: async () => true,
    canEdit: async () => true,
    can: async () => null,
  });
  const downloads = Object.freeze({
    save(req) {
      mock.saved.push({ filename: req.filename, data: String(req.data) });
      return new Promise((resolve, reject) => {
        // cfg.downloads is 'saved', or the error code the save ends with.
        setTimeout(() => (cfg.downloads === 'saved' ? resolve({ status: 'saved' }) : reject({ code: cfg.downloads, message: `mock: ${cfg.downloads}` })), 5);
      });
    },
  });

  // --- controls for the test
  // setDown(false, ms): the connection is back, writes go through at once,
  // and the listeners catch up `ms` later (a stream that has to reconnect).
  mock.setDown = (down, catchUp) => {
    mock.down = Boolean(down);
    if (mock.down) return;
    for (const l of listeners) {
      if (l.stale || catchUp) {
        l.stale = false;
        clearTimeout(l.timer);
        l.timer = null;
        schedule(l, catchUp || latency);
      }
    }
  };
  mock.killListeners = (code) => {
    for (const l of [...listeners]) {
      l.dead = true;
      listeners.delete(l);
      if (l.error) l.error(err(code));
    }
  };
  mock.liveListeners = () => listeners.size;
  mock.docs = (colPath) => {
    const out = {};
    for (const [id, json] of serverDocs(colPath)) out[id] = JSON.parse(json);
    return out;
  };
  window.__mock = mock;

  if (cfg.uid || cfg.signedOut) {
    // cfg.signedOut: inside the viewer, but nobody is signed in: no db, and user.id() is null.
    const table = cfg.signedOut ? { user: Object.freeze({ id: async () => null }) } : { db, user, downloads: cfg.downloads ? downloads : null };
    window.claude = Object.freeze({
      // Resolves later, never within the page script's first run.
      use: (name) => new Promise((resolve) => setTimeout(() => resolve(table[name] || null), cfg.useDelay == null ? 5 : cfg.useDelay)),
    });
  }
}
/* eslint-enable no-undef */

// ---------------------------------------------------------------- helpers

let BASE = '';
let browser = null;
const results = [];

const line = (status, name, note) => {
  results.push({ status, name });
  console.log(`${status.padEnd(5)} ${name}${note ? `\n      ${note}` : ''}`);
};

const oneLine = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 400);

// ONLY=7h node test/e2e/sync.e2e.cjs runs the checks whose name starts with "7h".
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const wanted = (name) => !ONLY || ONLY.some((p) => name.startsWith(`${p}.`));

/** A behaviour that must hold. */
async function check(name, fn) {
  if (!wanted(name)) return;
  try {
    await fn();
    line('PASS', name);
  } catch (e) {
    line('FAIL', name, oneLine(e));
  }
}

/** A known defect: fn asserts the RIGHT behaviour and is expected to throw. */
async function bug(name, what, fn) {
  if (!wanted(name)) return;
  try {
    await fn();
    line('FIXED', name, `expected defect did not reproduce: ${what}`);
  } catch (e) {
    if (e && e.name === 'AssertionError') line('BUG', name, `${what} [${oneLine(e)}]`);
    else line('SKIP', name, `the probe could not run (the code around it changed?): ${oneLine(e)}`);
  }
}

class AssertionError extends Error {
  constructor(m) {
    super(m);
    this.name = 'AssertionError';
  }
}
const ok = (cond, msg) => {
  if (!cond) throw new AssertionError(msg);
};
const same = (a, b, msg) => {
  // String(): a value that is not there at all has no JSON form.
  const x = String(JSON.stringify(a));
  const y = String(JSON.stringify(b));
  if (x !== y) throw new AssertionError(`${msg}: ${x.slice(0, 160)} != ${y.slice(0, 160)}`);
};

async function newContext() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  // The page links a web font; the test must not depend on the network.
  await ctx.route((url) => !url.href.startsWith(BASE), (route) => route.abort());
  return ctx;
}

/** Open the app. `cfg` installs the mock (see installMock); null = a plain page. */
async function open(ctx, cfg, { clock = false } = {}) {
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) page.errors.push(m.text());
  });
  if (clock) await page.clock.install();
  if (cfg) await page.addInitScript(installMock, cfg);
  await page.goto(BASE);
  await page.waitForFunction(() => window.ghostLap);
  return page;
}

/**
 * A plain page (no account) whose local copy holds `value` when the app
 * starts. Writing the key from a running page does not work: the page saves
 * its own state over it as it unloads.
 */
async function openWithStoredCopy(value) {
  const ctx = await newContext();
  await ctx.addInitScript((value) => {
    if (!window.sessionStorage.getItem('planted')) {
      window.localStorage.setItem('ghost-lap:v1:data', value);
      window.sessionStorage.setItem('planted', '1');
    }
  }, value);
  const page = await open(ctx, null);
  return { ctx, page };
}

const until = (page, fn, arg, timeout = 8000) => page.waitForFunction(fn, arg, { timeout });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Everything a person would call "my data", without change times. */
const summary = (page) =>
  page.evaluate(() => {
    const st = window.ghostLap.store.state;
    const strip = (r) => {
      const { u, ...rest } = r;
      return rest;
    };
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const live = [...st.log.values()].filter((r) => !r.del).map(strip).sort(byId);
    return JSON.parse(
      JSON.stringify({
        tasks: live.filter((r) => r.kind === 'task'),
        runs: live.filter((r) => r.kind === 'focus'),
        habits: [...st.habits.values()].filter((h) => !h.del).map(strip).sort(byId),
        checks: [...st.checks.values()].filter((c) => c.v).map(strip).sort(byId),
        tombs: [...st.log.values()].filter((r) => r.del).map((r) => r.id).sort(),
        active: { task: st.active.task, focus: st.active.focus },
        flags: Object.keys(st.flags).sort(),
        status: window.ghostLap.store.status,
      }),
    );
  });

const status = (page) => page.evaluate(() => ({ ...window.ghostLap.store.status }));
const statusText = async (page) => {
  await page.getByRole('button', { name: 'Progress', exact: true }).click();
  const t = (await page.locator('#save-status').innerText()).replace(/\s+/g, ' ').trim();
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  return t;
};
const saved = (page) => until(page, () => window.ghostLap.store.status.state === 'saved');
/** Calls this page has made to the store: reads and writes. */
const calls = (page) => page.evaluate(() => window.__mock.gets.length + window.__mock.sets.length);
/** This device has asked the store the time and worked out its clock offset. */
const clockKnown = (page) => until(page, () => window.ghostLap.store.clockOffset !== null, null, 20000);
/** A key of the app's own local storage on this page's device. */
const appKey = (page, key) => page.evaluate((key) => window.localStorage.getItem(key), key);
const serverDocs = (page, uid) => page.evaluate((col) => window.__mock.docs(col), `data/users/${uid}`);
const serverItems = async (page, uid) => {
  const docs = await serverDocs(page, uid);
  const out = [];
  for (const [id, body] of Object.entries(docs)) if (id.startsWith('log-')) out.push(...(body.items || []));
  return out;
};

/** A finished task that ran for `mins` minutes and ended `agoMin` minutes ago. Returns its id. */
const addTask = (page, desc, mins = 30, agoMin = 5) =>
  page.evaluate(
    ([desc, mins, agoMin]) => {
      const { actions } = window.ghostLap;
      const now = Date.now();
      actions.startTask(desc, {}, now - (mins + agoMin) * 60_000);
      return actions.finishTask({ now: now - agoMin * 60_000 }).rec.id;
    },
    [desc, mins, agoMin],
  );

/** A finished focus run. Returns its id. */
const addFocus = (page, mins = 25, agoMin = 5) =>
  page.evaluate(
    ([mins, agoMin]) => {
      const { actions } = window.ghostLap;
      const now = Date.now();
      actions.startFocus(null, now - (mins + agoMin) * 60_000);
      return actions.stopFocus({ now: now - agoMin * 60_000 }).rec.id;
    },
    [mins, agoMin],
  );

/** A habit due every day, ticked today. Returns its id. */
const addHabit = (page, name, v = 1) =>
  page.evaluate(
    ([name, v]) => {
      const { actions } = window.ghostLap;
      const now = Date.now();
      const d = new Date(now - 4 * 3600_000); // a day rolls over at 04:00
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const h = actions.saveHabit({ name, days: [true, true, true, true, true, true, true] }, now);
      actions.setHabitDay(h, day, v, now);
      return h.id;
    },
    [name, v],
  );

const hasRec = (page, id) =>
  page.evaluate((id) => {
    const r = window.ghostLap.store.state.log.get(id);
    return Boolean(r && !r.del);
  }, id);

const ALICE = 'u_alice';
const BOB = 'u_bob';

// ---------------------------------------------------------------- checks

async function localOnly() {
  // (1) No window.claude: local storage only, survives a reload.
  await check('1. no account: data is saved in the browser and survives a reload', async () => {
    const ctx = await newContext();
    const page = await open(ctx, null);
    const taskId = await addTask(page, 'Write lab report');
    const runId = await addFocus(page);
    const habitId = await addHabit(page, 'Gym');
    await page.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 3 * 60_000));
    await wait(400); // the local copy is written 250 ms after a change
    const before = await summary(page);
    same(before.status, { mode: 'device', state: 'saved', detail: '' }, 'status with no account');
    ok(/Saved in this browser on this device only/.test(await statusText(page)), 'the status line says the data is on this device only');
    await page.reload();
    await page.waitForFunction(() => window.ghostLap);
    const after = await summary(page);
    ok(after.tasks.some((t) => t.id === taskId) && after.runs.some((r) => r.id === runId), 'task and focus run are back after the reload');
    ok(after.habits.some((h) => h.id === habitId) && after.checks.length === 1, 'habit and its check are back after the reload');
    ok(after.active.focus && after.active.focus.start === before.active.focus.start, 'the running focus timer is still running after the reload');
    // Going off screen, a running timer notes the time (so a device that finds it left on can offer
    // that as its end). Everything else is as it was.
    ok(after.active.focus.seen >= before.active.focus.start, 'the running timer has noted when the page was last on screen');
    const plain = (s) => ({ ...s, status: 0, active: { ...s.active, focus: { ...s.active.focus, seen: 0 }, focusU: 0 } });
    same(plain(after), plain(before), 'state after the reload');
    ok(await page.locator('#focus-stop').count(), 'the running timer is on screen after the reload');
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('1b. no account: a change made and the page closed at once is not lost (pagehide writes the copy)', async () => {
    const ctx = await newContext();
    const page = await open(ctx, null);
    const id = await addTask(page, 'Quick note');
    await page.close({ runBeforeUnload: true });
    const again = await open(ctx, null);
    ok(await hasRec(again, id), 'the task finished just before closing is there on the next visit');
    await ctx.close();
  });

  await check('1c. no account: a damaged local copy does not stop the page from starting', async () => {
    const copies = [
      '{"app":"ghost-lap","docs":{"log-w1":{"items":[{"id":7},null,"x"]},"meta":{"habits":"no","fl', // cut off mid-write
      JSON.stringify({ app: 'ghost-lap', docs: { 'log-w1': { items: [{ id: 7 }, null, 'x', { id: 't', kind: 'task', start: 'x' }] }, meta: { habits: 'no', flags: [1], settings: 5, plan: 'x', planU: 'y' }, active: { task: { id: 3 }, taskU: 'x', focus: 'f', focusU: 9e15 }, 'checks-2026-11': 5, '../x': {} } }),
      'null',
      '[]',
      '"ghost-lap"',
    ];
    for (const copy of copies) {
      const { ctx, page } = await openWithStoredCopy(copy);
      ok(await page.locator('#task-desc').count(), `the start screen is drawn with the stored copy ${copy.slice(0, 40)}`);
      const id = await addTask(page, 'After the damage');
      await wait(400);
      await page.reload();
      await page.waitForFunction(() => window.ghostLap);
      ok(await hasRec(page, id), 'a task saved after the damaged copy was read is there after a reload');
      same(page.errors, [], 'console errors');
      await ctx.close();
    }
  });

  await check('1d. no account: two tabs of one browser stay in step (a timer started in one is stopped in the other)', async () => {
    const ctx = await newContext();
    const one = await open(ctx, null);
    const two = await open(ctx, null);
    await one.evaluate(() => window.ghostLap.actions.startTask('Shared between tabs', {}, Date.now() - 6 * 60_000));
    await until(two, () => Boolean(window.ghostLap.store.state.active.task));
    await two.bringToFront();
    await two.click('#task-finish');
    await until(one, () => !window.ghostLap.store.state.active.task);
    const a = await summary(one);
    const b = await summary(two);
    same(a.tasks.map((t) => t.id), b.tasks.map((t) => t.id), 'both tabs hold the finished task');
    ok(a.tasks.length === 1 && Math.abs(a.tasks[0].ms - 6 * MIN) < 5000, 'the task is saved once with its six minutes');
    await ctx.close();
  });

  await check('1e. the browser refuses to save (private mode, storage full): the status says so and the app keeps working', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: null, lsFail: true });
    const id = await addTask(page, 'Not saved anywhere');
    await until(page, () => window.ghostLap.store.status.state === 'problem');
    const st = await status(page);
    ok(st.mode === 'device' && /not letting the page save/.test(st.detail), 'the status explains that this browser will not save');
    ok(await hasRec(page, id), 'the task is still usable in this visit');
    ok(/Saving problem/.test(await page.locator('header').innerText()), 'the header shows the problem');
    await ctx.close();
  });
}

async function twoDevices() {
  const ctx = await newContext();
  const A = await open(ctx, { device: 'dA', uid: ALICE });
  const B = await open(ctx, { device: 'dB', uid: ALICE });
  let taskId = null;

  // (2) Data created on A appears on B without a reload.
  await check('2. account: a task, a focus run, a habit and its check made on device A appear on device B without a reload', async () => {
    await saved(A);
    await saved(B);
    same((await status(A)).mode, 'account', 'A is saving to the account');
    taskId = await addTask(A, 'Stats problem set 4');
    const runId = await addFocus(A);
    const habitId = await addHabit(A, 'Stats lecture');
    await until(B, ([t, r, h]) => {
      const st = window.ghostLap.store.state;
      return st.log.has(t) && st.log.has(r) && st.habits.has(h) && st.checks.size === 1;
    }, [taskId, runId, habitId]);
    const a = await summary(A);
    const b = await summary(B);
    same({ ...b, status: 0 }, { ...a, status: 0 }, 'B holds exactly what A holds');
    await saved(A);
    same(await status(A), { mode: 'account', state: 'saved', detail: '' }, 'A status once everything is sent');
    ok(/Saved to your Claude account/.test(await statusText(A)), 'the status line says the data is in the account');
    // B drew it: the habit box for today is on B's start screen.
    ok(await B.locator(`#today-${habitId}`).count(), "B's start screen shows the habit made on A");
    const items = await serverItems(A, ALICE);
    ok(items.some((r) => r.id === taskId) && items.some((r) => r.id === runId), 'the account store holds both records');
    // The device caches really are separate (so this was the account copy, not a shared cache).
    await wait(400);
    const devices = await A.evaluate(() => [...new Set(Object.keys(window.localStorage).filter((k) => k.startsWith('dev:')).map((k) => k.split(':')[1]))].sort());
    same(devices, ['dA', 'dB'], 'each device has its own local copy');
  });

  await check('2b. account: an edit and a tick made on B come back to A; nothing is written when nothing changed', async () => {
    await B.evaluate((id) => window.ghostLap.actions.patchRec(id, { desc: 'Stats problem set 4 (redo)' }), taskId);
    await until(A, (id) => window.ghostLap.store.state.log.get(id).desc === 'Stats problem set 4 (redo)', taskId);
    await saved(A);
    await saved(B);
    await wait(1500); // let any echo writes settle
    const before = (await calls(A)) + (await calls(B));
    await wait(2500);
    const after = (await calls(A)) + (await calls(B));
    same(after, before, 'get() and set() calls while both devices are idle (a write loop would show here)');
    ok(Object.keys(await serverDocs(A, ALICE)).includes('clock'), 'precondition: the scratch document left by the clock check is in the collection');
  });

  await check('2c. account: changes made while a write is in flight are sent after it, one write at a time per document', async () => {
    const slowCtx = await newContext();
    const page = await open(slowCtx, { device: 'dA', uid: ALICE, latency: 400 });
    await saved(page);
    await page.evaluate(() => window.ghostLap.actions.startTask('v1', {}, Date.now() - 60_000));
    for (const name of ['v2', 'v3', 'v4']) {
      await wait(150);
      await page.evaluate((name) => window.ghostLap.actions.renameTask(name), name);
    }
    same((await status(page)).state, 'saving', 'status while writes are outstanding');
    await until(page, () => window.ghostLap.store.status.state === 'saved', null, 10000);
    const active = (await serverDocs(page, ALICE)).active;
    same(active.task.desc, 'v4', 'the account store holds the last change');
    same(await page.evaluate(() => window.__mock.overlaps), 0, 'overlapping set() calls to one document');
    const n = await page.evaluate(() => window.__mock.sets.filter((x) => x.id === 'active').length);
    ok(n <= 3, `four changes in half a second are sent in at most three writes (${n})`);
    // Every write was preceded by a read of the same document, answered before the write was made.
    const unread = await page.evaluate(() => {
      const m = window.__mock;
      const counted = {};
      return m.sets.filter((w) => {
        const before = m.gets.filter((g) => g.id === w.id && g.t <= w.t && g.result === 'ok').length;
        const fresh = before > (counted[w.id] || 0);
        counted[w.id] = before;
        return !fresh;
      }).length;
    });
    same(unread, 0, 'set() calls not preceded by a get() of their own');
    await slowCtx.close();
  });

  // The app leaves `pauses: []` on a habit paused and resumed within one
  // day. A record the app wrote is taken as it is on every device.
  await check('2d. account: a habit paused and resumed on the same day arrives as it was written, and the device that only listens writes nothing', async () => {
    await saved(A);
    await saved(B);
    await wait(800);
    const writes = async () => [await A.evaluate(() => window.__mock.sets.length), await B.evaluate(() => window.__mock.sets.length)];
    const before = await writes();
    const id = await A.evaluate(() => {
      const { actions } = window.ghostLap;
      const h = actions.saveHabit({ name: 'Stretch', days: [true, true, true, true, true, true, true] });
      actions.saveHabit({ id: h.id, archived: true });
      actions.saveHabit({ id: h.id, archived: false });
      return h.id;
    });
    await until(B, (id) => window.ghostLap.store.state.habits.has(id), id);
    await saved(A);
    await saved(B);
    await wait(2500);
    const stored = (await serverDocs(A, ALICE)).meta.habits.find((h) => h.id === id);
    same(stored.pauses, [], 'the stored habit, with the empty list the app left on it');
    same(await B.evaluate((id) => window.ghostLap.store.state.habits.get(id), id), stored, "B's copy of the habit");
    const after = await writes();
    same(after[1] - before[1], 0, 'writes by the device that changed nothing');
    same(after[0] - before[0], 1, 'writes by the device that made the three changes (they go out together)');
    await A.evaluate((id) => window.ghostLap.actions.deleteHabit(id), id);
    await until(B, (id) => Boolean(window.ghostLap.store.state.habits.get(id).del), id);
    await saved(A);
  });

  // (3) A timer started on A can be stopped on B; A then shows no running timer.
  await check('3. account: a task timer started on A is running on B, is finished on B, and A then shows no running timer', async () => {
    await A.evaluate(() => window.ghostLap.actions.startTask('Chem lab report', {}, Date.now() - 5 * 60_000));
    ok(await A.locator('#task-finish').count(), 'A shows the running task');
    await until(B, () => Boolean(window.ghostLap.store.state.active.task));
    await B.bringToFront();
    await B.waitForSelector('#task-finish');
    const startA = await A.evaluate(() => window.ghostLap.store.state.active.task.start);
    const startB = await B.evaluate(() => window.ghostLap.store.state.active.task.start);
    same(startB, startA, 'B shows the timer with the start time from A');
    await B.click('#task-finish');
    await until(A, () => !window.ghostLap.store.state.active.task);
    await A.bringToFront();
    await A.waitForSelector('#task-finish', { state: 'detached' });
    ok(await A.locator('#task-start').count(), 'A is back on the start form');
    const a = await summary(A);
    const b = await summary(B);
    const rec = a.tasks.find((t) => t.desc === 'Chem lab report');
    ok(rec && Math.abs(rec.ms - 5 * MIN) < 5000, 'A holds the finished task with its five minutes');
    same(a.tasks, b.tasks, 'both devices hold the same tasks');
    ok(a.tasks.filter((t) => t.desc === 'Chem lab report').length === 1, 'the task is saved once, not twice');
    await B.keyboard.press('Escape');
  });

  await check('3b. account: a focus run started on A is stopped on B; a running timer survives a reload of B', async () => {
    await A.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 12 * 60_000));
    await until(B, () => Boolean(window.ghostLap.store.state.active.focus));
    await saved(A);
    await B.reload();
    await B.waitForFunction(() => window.ghostLap);
    ok(await B.evaluate(() => Boolean(window.ghostLap.store.state.active.focus)), 'the run is still running on B after B reloads');
    await B.bringToFront();
    await B.click('#focus-stop');
    await until(A, () => !window.ghostLap.store.state.active.focus);
    await A.bringToFront();
    await A.waitForSelector('#focus-stop', { state: 'detached' });
    const a = await summary(A);
    const run = a.runs.find((r) => Math.abs(r.ms - 12 * MIN) < 5000);
    ok(run, 'A holds the twelve-minute run that B stopped');
    await B.keyboard.press('Escape');
    await saved(B);
    await saved(A);
  });

  // The store's clock is the same for every device (see the mock's acquire).
  // Each device works out how far its own clock is from it, a started timer
  // carries the starter's offset, and the device that stops it reads the
  // start on its own clock (model.js timerStart).
  await check('3c. account: a timer handed to a device whose clock differs by minutes keeps its length, running or paused, whichever of the two is off', async () => {
    const skewCtx = await newContext();
    const fast = await open(skewCtx, { device: 'dA', uid: ALICE, skewMs: 10 * MIN });
    const right = await open(skewCtx, { device: 'dB', uid: ALICE });
    await saved(fast);
    await saved(right);
    // Both ask the store the time; the second waits for the first one's lease to run out.
    await clockKnown(fast);
    await clockKnown(right);
    const offsets = [await fast.evaluate(() => window.ghostLap.store.clockOffset), await right.evaluate(() => window.ghostLap.store.clockOffset)];
    ok(Math.abs(offsets[0] + 10 * MIN) < 1000 && Math.abs(offsets[1]) < 1000, `each device knows its clock offset: ${offsets.join(' and ')} ms`);
    same(await calls(fast) + await calls(right), 0, 'reads and writes caused by asking the time (the scratch document is no data)');

    const handOver = async (from, to, desc) => {
      await from.evaluate((desc) => window.ghostLap.actions.startTask(desc, {}, Date.now() - 5 * 60_000), desc);
      await until(to, () => Boolean(window.ghostLap.store.state.active.task));
      const slot = await to.evaluate(() => window.ghostLap.store.state.active.task);
      await to.bringToFront();
      await to.waitForSelector('#task-finish');
      await to.click('#task-finish');
      await wait(500);
      const toast = (await to.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const rec = (await summary(to)).tasks.find((t) => t.desc === desc);
      await to.keyboard.press('Escape');
      return { slot, rec, toast };
    };
    // The starter's clock is ten minutes fast: the start it wrote is in the other device's future.
    const a = await handOver(fast, right, 'Essay draft');
    ok(Math.abs(a.slot.off + 10 * MIN) < 1000, `the running timer carries the starter's offset (${a.slot.off})`);
    ok(a.rec && Math.abs(a.rec.ms - 5 * MIN) < 30_000, `started 5 minutes ago on the fast device, finished on the right one: ${a.rec ? `saved as ${Math.round(a.rec.ms / 1000)} s` : `not saved, toast "${a.toast}"`}`);
    await until(fast, () => !window.ghostLap.store.state.active.task);
    // The other way round: the device that stops it is the one whose clock is fast (the start reads as 15 minutes ago there).
    const b = await handOver(right, fast, 'Second draft');
    ok(Math.abs(b.slot.off) < 1000, `the running timer carries the starter's offset (${b.slot.off})`);
    ok(b.rec && Math.abs(b.rec.ms - 5 * MIN) < 30_000, `started 5 minutes ago on the right device, finished on the fast one: ${b.rec ? `saved as ${Math.round(b.rec.ms / 1000)} s` : `not saved, toast "${b.toast}"`}`);
    // A timer started and stopped on the same device is untouched, fast clock or not.
    await until(right, () => !window.ghostLap.store.state.active.task);
    await fast.evaluate(() => window.ghostLap.actions.startTask('All on the fast device', {}, Date.now() - 7 * 60_000));
    const own = await fast.evaluate(() => window.ghostLap.actions.finishTask({}).rec);
    ok(Math.abs(own.ms - 7 * MIN) < 5000 && !own.edited, `a task timed on one device keeps its own times (${Math.round(own.ms / 1000)} s${own.edited ? ', tagged edited' : ''})`);

    // A paused timer holds two moments, the start and the pause, both written by the clock of the
    // device it was paused on. Started 10 minutes ago and paused 5 minutes ago: 5 minutes of work.
    const pausedOver = async (from, to, desc) => {
      await until(to, () => !window.ghostLap.store.state.active.task);
      await from.evaluate((desc) => {
        const { actions } = window.ghostLap;
        const n = Date.now();
        actions.startTask(desc, {}, n - 10 * 60_000);
        actions.pauseTask(n - 5 * 60_000);
      }, desc);
      await until(to, (desc) => {
        const a = window.ghostLap.store.state.active.task;
        return Boolean(a && a.desc === desc && a.pausedAt);
      }, desc);
      const slot = await to.evaluate(() => window.ghostLap.store.state.active.task);
      await to.bringToFront();
      await to.waitForSelector('#task-finish');
      // The tab title carries the time on the clock face.
      const face = await to.waitForFunction(() => /^5:00 /.test(document.title), null, { timeout: 3000 }).then(() => '5:00', () => to.title());
      await to.click('#task-finish');
      await wait(500);
      const toast = (await to.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const rec = (await summary(to)).tasks.find((t) => t.desc === desc);
      await to.keyboard.press('Escape');
      return { slot, face, rec, toast };
    };
    const saw = (r) => `${r.rec ? `saved as ${Math.round(r.rec.ms / 1000)} s${r.rec.edited ? ', tagged edited' : ''}` : `not saved, toast "${r.toast}"`}`;
    const c = await pausedOver(fast, right, 'Paused on the fast device');
    same(c.face, '5:00', 'paused on the fast device after 5 minutes of work: the time shown on the right one');
    ok(c.rec && Math.abs(c.rec.ms - 5 * MIN) < 2000 && !c.rec.edited, `paused on the fast device after 5 minutes of work, finished on the right one: ${saw(c)}`);
    ok(Math.abs(c.slot.pOff + 10 * MIN) < 1000, `the paused timer carries the offset of the device that paused it (${c.slot.pOff})`);
    const d = await pausedOver(right, fast, 'Paused on the right device');
    same(d.face, '5:00', 'paused on the right device after 5 minutes of work: the time shown on the fast one');
    ok(d.rec && Math.abs(d.rec.ms - 5 * MIN) < 2000 && !d.rec.edited, `paused on the right device after 5 minutes of work, finished on the fast one: ${saw(d)}`);
    ok(Math.abs(d.slot.pOff) < 1000, `the paused timer carries the offset of the device that paused it (${d.slot.pOff})`);

    // Paused on one device, resumed on the other: the time paused is the time between the two
    // moments, each read on its own clock. Started 10 minutes ago, paused from 6 to 4 minutes ago.
    const resumedOver = async (from, to, desc) => {
      await until(from, () => !window.ghostLap.store.state.active.task);
      await until(to, () => !window.ghostLap.store.state.active.task);
      await from.evaluate((desc) => {
        const { actions } = window.ghostLap;
        const n = Date.now();
        actions.startTask(desc, {}, n - 10 * 60_000);
        actions.pauseTask(n - 6 * 60_000);
      }, desc);
      await until(to, (desc) => {
        const a = window.ghostLap.store.state.active.task;
        return Boolean(a && a.desc === desc && a.pausedAt);
      }, desc);
      await to.evaluate(() => window.ghostLap.actions.resumeTask(Date.now() - 4 * 60_000));
      const slot = await to.evaluate(() => window.ghostLap.store.state.active.task);
      // Back on the first device it is running again, and is finished there.
      await until(from, (desc) => {
        const a = window.ghostLap.store.state.active.task;
        return Boolean(a && a.desc === desc && !a.pausedAt);
      }, desc);
      await from.bringToFront();
      await from.waitForSelector('#task-finish');
      await from.click('#task-finish');
      await wait(500);
      const toast = (await from.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const rec = (await summary(from)).tasks.find((t) => t.desc === desc);
      await from.keyboard.press('Escape');
      return { slot, rec, toast };
    };
    for (const [from, to, desc] of [[fast, right, 'Paused fast, resumed right'], [right, fast, 'Paused right, resumed fast']]) {
      const r = await resumedOver(from, to, desc);
      ok(Math.abs(r.slot.pausedMs - 2 * MIN) < 5000 && !('pOff' in r.slot), `${desc}: the time paused, worked out on the device that resumed it (${Math.round(r.slot.pausedMs / 1000)} s)`);
      ok(r.rec && Math.abs(r.rec.ms - 8 * MIN) < 30_000, `${desc}: 8 minutes of work, finished on the device that started it: ${saw(r)}`);
    }
    same([...fast.errors, ...right.errors], [], 'console errors');
    await skewCtx.close();
  });

  // (4) Offline on both, then recovery.
  await check('4. account: records made on both devices while the store rejects writes ("unavailable") are on both after it recovers', async () => {
    await A.evaluate(() => window.__mock.setDown(true));
    await B.evaluate(() => window.__mock.setDown(true));
    const ra = await addTask(A, 'Offline on A');
    const rb = await addTask(B, 'Offline on B');
    const ha = await addHabit(A, 'Offline habit A');
    const hb = await addHabit(B, 'Offline habit B');
    await wait(700);
    ok(!(await hasRec(B, ra)) && !(await hasRec(A, rb)), 'while offline, neither device has the other one\'s record');
    ok((await status(A)).state !== 'saved' && (await status(B)).state !== 'saved', 'while offline, neither device claims to be saved');
    // After three failed tries the status says the store cannot be reached.
    await until(A, () => window.ghostLap.store.status.state === 'unreachable', null, 15000);
    ok(/sent when the connection returns/.test((await status(A)).detail), 'A says changes are kept and sent later');
    ok(await hasRec(A, ra), 'the app is usable offline: A still has its record');
    for (const p of [A, B]) {
      await p.evaluate(() => {
        window.__mock.setDown(false);
        window.dispatchEvent(new Event('online'));
      });
    }
    await until(A, ([x, y]) => { const s = window.ghostLap.store.state; return s.log.has(x) && s.habits.has(y); }, [rb, hb], 20000);
    await until(B, ([x, y]) => { const s = window.ghostLap.store.state; return s.log.has(x) && s.habits.has(y); }, [ra, ha], 20000);
    await until(A, () => window.ghostLap.store.status.state === 'saved', null, 20000);
    await until(B, () => window.ghostLap.store.status.state === 'saved', null, 20000);
    await wait(1500);
    const a = await summary(A);
    const b = await summary(B);
    same({ ...b, status: 0 }, { ...a, status: 0 }, 'both devices hold the same data after recovery');
    ok(a.checks.length === 3, 'all three ticks (one from before, two made offline) are there');
    const items = await serverItems(A, ALICE);
    ok(items.some((r) => r.id === ra) && items.some((r) => r.id === rb), 'the account store holds both offline records');
    const meta = (await serverDocs(A, ALICE)).meta;
    ok(meta.habits.some((h) => h.id === ha) && meta.habits.some((h) => h.id === hb), 'the account store holds both offline habits');
    same(await status(A), { mode: 'account', state: 'saved', detail: '' }, 'A status after recovery');
  });

  await check('4b. account: a page closed while the store was unreachable sends its unsent changes on the next visit', async () => {
    const C = await open(ctx, { device: 'dC', uid: ALICE });
    await saved(C);
    await C.evaluate(() => window.__mock.setDown(true));
    const id = await addTask(C, 'Closed before it was sent');
    await C.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 4 * 60_000));
    await C.close({ runBeforeUnload: true });
    ok(!(await serverItems(A, ALICE)).some((r) => r.id === id), 'precondition: the record did not reach the store');
    const again = await open(ctx, { device: 'dC', uid: ALICE });
    await until(A, (id) => window.ghostLap.store.state.log.has(id), id, 15000);
    await until(A, () => Boolean(window.ghostLap.store.state.active.focus), null, 15000);
    ok(await again.evaluate(() => Boolean(window.ghostLap.store.state.active.focus)), 'the timer that was running when the page closed is still running');
    await again.evaluate(() => window.ghostLap.actions.discard('focus'));
    await until(A, () => !window.ghostLap.store.state.active.focus);
    await saved(again);
    await again.close();
  });

  // (5) A deletion on A is not undone by B's copy.
  await check('5. account: a record deleted on A does not come back from B\'s older copy', async () => {
    const doomed = await addTask(A, 'To be deleted');
    await until(B, (id) => window.ghostLap.store.state.log.has(id), doomed);
    await saved(A);
    // B drops off, still holding the live copy.
    await B.evaluate(() => window.__mock.setDown(true));
    await A.evaluate((id) => window.ghostLap.actions.deleteRec(id), doomed);
    await saved(A);
    ok(await hasRec(B, doomed), 'B, offline, still holds the old copy');
    // B changes the same week's document while holding the stale copy, then returns.
    const fresh = await addTask(B, 'Made on B before it heard of the deletion');
    await wait(500);
    await B.evaluate(() => {
      window.__mock.setDown(false);
      window.dispatchEvent(new Event('online'));
    });
    await until(B, (id) => Boolean(window.ghostLap.store.state.log.get(id).del), doomed, 20000);
    await until(A, (id) => window.ghostLap.store.state.log.has(id), fresh, 20000);
    await until(A, () => window.ghostLap.store.status.state === 'saved', null, 20000);
    await until(B, () => window.ghostLap.store.status.state === 'saved', null, 20000);
    await wait(1500);
    ok(!(await hasRec(A, doomed)) && !(await hasRec(B, doomed)), 'the record is gone on both devices');
    const items = await serverItems(A, ALICE);
    const stored = items.find((r) => r.id === doomed);
    ok(stored && stored.del === 1, 'the account store holds the deletion, not the old copy');
    ok(items.some((r) => r.id === fresh && !r.del), "B's new record survived");
    // B's own cache does not bring it back either.
    await B.reload();
    await B.waitForFunction(() => window.ghostLap);
    await saved(B);
    await wait(800);
    ok(!(await hasRec(B, doomed)) && !(await hasRec(A, doomed)), 'still gone after B reloads from its cache');
    // "Undo" after a deletion puts the entry back on both devices (a later change beats the deletion).
    const again = await addTask(A, 'Deleted, then undone');
    await until(B, (id) => window.ghostLap.store.state.log.has(id), again);
    await A.evaluate((id) => { window.__gone = window.ghostLap.actions.deleteRec(id); }, again);
    await until(B, (id) => Boolean(window.ghostLap.store.state.log.get(id).del), again);
    await A.evaluate(() => window.ghostLap.actions.restoreRec(window.__gone));
    await until(B, (id) => !window.ghostLap.store.state.log.get(id).del, again);
    same([...A.errors, ...B.errors], [], 'console errors on either device');
  });

  await check('5b. account: "Erase everything" on A empties B, and a record B made before the erase stays dead', async () => {
    const C = await open(ctx, { device: 'dC', uid: ALICE });
    await saved(C);
    await C.evaluate(() => window.__mock.setDown(true));
    const late = await addTask(C, 'Made on C, never sent', 10, 1);
    await A.evaluate(() => window.ghostLap.actions.eraseAll());
    await until(B, () => window.ghostLap.store.state.log.size === 0 && window.ghostLap.store.state.habits.size === 0);
    await C.evaluate(() => {
      window.__mock.setDown(false);
      window.dispatchEvent(new Event('online'));
    });
    await until(C, () => window.ghostLap.store.state.log.size === 0, null, 20000);
    await wait(2500);
    for (const p of [A, B, C]) {
      const s = await summary(p);
      ok(s.tasks.length + s.runs.length + s.habits.length + s.checks.length === 0, 'every device is empty after the erase');
    }
    ok(!(await serverItems(A, ALICE)).some((r) => r.id === late), 'the unsent record did not reach the store after the erase');
    await C.close();
  });

  await check(
    '5c. account: a habit deleted on B while its editor is open on A must not be "saved" as a deleted habit',
    async () => {
      const hid = await A.evaluate(() => window.ghostLap.actions.saveHabit({ name: 'Gym', days: [true, true, true, true, true, true, true] }).id);
      await until(B, (id) => window.ghostLap.store.state.habits.has(id), hid);
      await A.bringToFront();
      await A.getByRole('button', { name: 'Habits', exact: true }).click();
      await A.click(`#habit-${hid} .habit-name`);
      await A.waitForSelector('#habit-name');
      await B.evaluate((id) => window.ghostLap.actions.deleteHabit(id), hid);
      await until(A, (id) => Boolean(window.ghostLap.store.state.habits.get(id).del), hid);
      await A.fill('#habit-name', 'Gym (evenings)');
      await A.click('#habit button[type=submit]');
      await wait(400);
      const toast = (await A.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const rec = await A.evaluate((id) => window.ghostLap.store.state.habits.get(id), hid);
      await A.getByRole('button', { name: 'Run', exact: true }).click();
      ok(!(/Habit saved/.test(toast) && rec.del), `toast "${toast}", stored record ${JSON.stringify(rec)}`);
    },
  );

  await ctx.close();
}

async function ownerChange() {
  // (6) A cache left by another user must not be uploaded into a new account.
  await check('6. account: a local copy left by a different user is not shown to, kept for, or uploaded into the next user\'s account', async () => {
    const ctx = await newContext();
    const alice = await open(ctx, { device: 'shared', uid: ALICE });
    const t = await addTask(alice, "Alice's private task");
    const h = await addHabit(alice, "Alice's habit");
    await saved(alice);
    // And something Alice never got to send.
    await alice.evaluate(() => window.__mock.setDown(true));
    const unsent = await addFocus(alice);
    await wait(400);
    await alice.close();

    const bob = await open(ctx, { device: 'shared', uid: BOB });
    await until(bob, () => window.ghostLap.store.status.mode === 'account');
    await saved(bob);
    const s = await summary(bob);
    ok(s.tasks.length + s.runs.length + s.habits.length + s.checks.length === 0, "Bob's state has none of Alice's data");
    ok(!/Alice/.test(await bob.locator('body').innerText()), "Bob's screen shows none of Alice's data once connected");
    // Bob uses the app, which makes it write.
    const mine = await addTask(bob, "Bob's own task");
    await addHabit(bob, "Bob's habit");
    await saved(bob);
    await wait(1200);
    const bobDocs = JSON.stringify(await serverDocs(bob, BOB));
    ok(!bobDocs.includes(t) && !bobDocs.includes(h) && !bobDocs.includes(unsent) && !bobDocs.includes('Alice'), "nothing of Alice's is in Bob's account store");
    ok(bobDocs.includes(mine), "Bob's own task is in his account store");
    const aliceDocs = JSON.stringify(await serverDocs(bob, ALICE));
    ok(aliceDocs.includes(t) && !aliceDocs.includes("Bob's"), "Alice's account store is untouched");
    await bob.reload();
    await bob.waitForFunction(() => window.ghostLap);
    await saved(bob);
    const again = await summary(bob);
    ok(again.tasks.length === 1 && again.tasks[0].id === mine, "after a reload Bob still has only his own task");
    await ctx.close();
  });

  await check('6b. account: data made before any sign-in on this device is adopted by the first account that signs in', async () => {
    const ctx = await newContext();
    const anon = await open(ctx, { device: 'mine', uid: null });
    const t = await addTask(anon, 'Before signing in');
    await wait(400);
    await anon.close();
    const me = await open(ctx, { device: 'mine', uid: ALICE });
    await saved(me);
    await until(me, () => window.__mock.sets.some((s) => s.result === 'ok'));
    await saved(me);
    ok((await serverItems(me, ALICE)).some((r) => r.id === t), 'the earlier task was sent to the account');
    await ctx.close();
  });
}

async function ownerWindow() {
  await check(
    '6c. a local copy left by a different user must not be drawn or used before the viewer is known',
    async () => {
      const ctx = await newContext();
      const alice = await open(ctx, { device: 'shared', uid: ALICE });
      await addHabit(alice, "Alice's habit");
      await addTask(alice, "Alice's private task");
      await saved(alice);
      await alice.close();
      // For Bob the host takes 2.5 s to hand over the capabilities.
      const bob = await open(ctx, { device: 'shared', uid: BOB, useDelay: 2500 });
      await wait(600);
      const shown = /Alice's habit/.test(await bob.locator('body').innerText());
      await bob.click('#focus-start');
      const started = await bob.evaluate(() => Boolean(window.ghostLap.store.state.active.focus));
      await until(bob, () => window.ghostLap.store.status.mode === 'account', null, 10000);
      await saved(bob);
      const running = await bob.evaluate(() => Boolean(window.ghostLap.store.state.active.focus));
      await ctx.close();
      const problems = [];
      if (shown) problems.push("Bob's start screen showed Alice's habit until the viewer id arrived");
      if (started && !running) problems.push('the focus run Bob started meanwhile was silently discarded');
      ok(problems.length === 0, problems.join('; '));
    },
  );

  await check("6d. account: a previous user's unsent work is still there when they come back, and is sent then", async () => {
    const ctx = await newContext();
    const alice = await open(ctx, { device: 'shared', uid: ALICE });
    await saved(alice);
    await alice.evaluate(() => window.__mock.setDown(true));
    const unsent = await addFocus(alice);
    await wait(400);
    await alice.close();
    const bob = await open(ctx, { device: 'shared', uid: BOB });
    await saved(bob);
    await addTask(bob, "Bob's own task");
    await saved(bob);
    await wait(400);
    await bob.close();
    const back = await open(ctx, { device: 'shared', uid: ALICE });
    await until(back, (id) => window.ghostLap.store.state.log.has(id), unsent);
    await until(back, (id) => Object.values(window.__mock.docs('data/users/u_alice')).some((d) => (d.items || []).some((r) => r.id === id)), unsent, 10000);
    ok(!JSON.stringify(await serverDocs(back, ALICE)).includes("Bob's"), "nothing of Bob's reached Alice's account");
    ok((await summary(back)).tasks.length === 0, "Alice's page shows none of Bob's tasks");
    await ctx.close();
  });

  await check('6e. a local copy in the older layout (one copy plus an owner key) goes to its owner and to nobody else', async () => {
    const ctx = await newContext();
    // The older layout: everything under ghost-lap:v1:data, the owner's id beside it.
    const old = await open(ctx, { device: 'shared', uid: null });
    const t = await addTask(old, "Alice's task from the old version");
    await wait(400);
    await old.evaluate(() => window.localStorage.setItem('ghost-lap:v1:owner', 'u_alice'));
    await old.close();
    const bob = await open(ctx, { device: 'shared', uid: BOB });
    await saved(bob);
    await addHabit(bob, "Bob's habit");
    await saved(bob);
    await wait(800);
    ok(!(await hasRec(bob, t)), "Bob's page does not show the task");
    ok(!JSON.stringify(await serverDocs(bob, BOB)).includes(t), "the task was not uploaded into Bob's account");
    await bob.close();
    const alice = await open(ctx, { device: 'shared', uid: ALICE });
    await until(alice, (id) => window.ghostLap.store.state.log.has(id), t);
    await until(alice, (id) => Object.values(window.__mock.docs('data/users/u_alice')).some((d) => (d.items || []).some((r) => r.id === id)), t, 10000);
    ok((await summary(alice)).habits.length === 0, "Alice's page shows none of Bob's habits");
    await ctx.close();
  });

  await check('6f. a viewer who cannot be identified is not shown the last signed-in person\'s data, cannot change it, and is told why the page is empty', async () => {
    const ctx = await newContext();
    const alice = await open(ctx, { device: 'shared', uid: ALICE });
    await addHabit(alice, "Alice's habit");
    const t = await addTask(alice, "Alice's private task");
    await saved(alice);
    await wait(400);
    await alice.close();
    // Alice has signed out (or the viewer does not say who is looking). Somebody opens the page.
    const visitor = await open(ctx, { device: 'shared', signedOut: true });
    await until(visitor, () => !window.ghostLap.store.loading && window.ghostLap.store.status.state !== 'starting', null, 12000);
    await wait(300);
    ok(!/Alice/.test(await visitor.locator('body').innerText()), "the visitor's screen shows none of Alice's data");
    const s = await summary(visitor);
    ok(s.tasks.length + s.habits.length + s.checks.length === 0, "the visitor's state holds none of Alice's data");
    // The page says so, and keeps saying so.
    const st = await status(visitor);
    ok(st.mode === 'device' && st.state === 'problem' && /Could not confirm who is signed in to Claude/.test(st.detail) && /kept on this device/.test(st.detail), `the status explains the empty page (${JSON.stringify(st)})`);
    ok(/Could not confirm who is signed in/.test(await statusText(visitor)), 'the status line on Progress says it');
    ok(/Saving problem/.test(await visitor.locator('header').innerText()), 'the header points to it');
    // What the visitor does stays out of Alice's copy.
    const aliceCopy = await appKey(visitor, 'ghost-lap:v1:user:u_alice');
    await visitor.evaluate(() => window.ghostLap.actions.eraseAll());
    const logged = await addTask(visitor, 'Logged while nobody was identified');
    await wait(500);
    same((await status(visitor)).state, 'problem', 'the notice is still there after changes');
    same(await appKey(visitor, 'ghost-lap:v1:user:u_alice'), aliceCopy, "Alice's local copy after the visitor's erase and new task");
    same(await appKey(visitor, 'ghost-lap:v1:last'), ALICE, 'who used this browser last');
    ok((await appKey(visitor, 'ghost-lap:v1:data')).includes(logged), "the visitor's task is kept on this device, in the copy that belongs to nobody");
    await visitor.reload();
    await visitor.waitForFunction(() => window.ghostLap);
    await until(visitor, () => !window.ghostLap.store.loading, null, 12000);
    ok(await hasRec(visitor, logged), "the visitor's task is still there after a reload");
    ok(!(await hasRec(visitor, t)), "and Alice's still is not");
    await visitor.close();
    // Alice signs in again on this browser.
    const back = await open(ctx, { device: 'shared', uid: ALICE });
    await saved(back);
    await until(back, (id) => Object.values(window.__mock.docs('data/users/u_alice')).some((d) => (d.items || []).some((r) => r.id === id)), logged, 10000);
    await wait(1200);
    const items = await serverItems(back, ALICE);
    ok(items.some((r) => r.id === t && !r.del), "the visitor's \"Erase everything\" did not reach Alice's account store");
    ok((await hasRec(back, t)) && (await summary(back)).habits.length === 1, "Alice's page shows her task and her habit");
    ok(items.some((r) => r.id === logged && !r.del) && (await hasRec(back, logged)), 'what was logged meanwhile has joined her data');
    same(await appKey(back, 'ghost-lap:v1:data'), null, 'the copy that belonged to nobody, once it has joined hers');
    same(await status(back), { mode: 'account', state: 'saved', detail: '' }, "Alice's status");
    same([...visitor.errors, ...back.errors], [], 'console errors');
    await ctx.close();
  });

  await check('6g. a viewer who cannot be identified, on a browser nobody has signed in on, has an ordinary device-only session; it later joins an account by adding only', async () => {
    const ctx = await newContext();
    // Alice's data lives in her account, made on her laptop.
    const laptop = await open(ctx, { device: 'laptop', uid: ALICE });
    const mine = await addTask(laptop, 'Made on the laptop', 30, 600);
    await laptop.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 8 * 60_000));
    await saved(laptop);
    await wait(400);
    // A phone nobody has signed in on. The viewer does not say who is looking.
    const anon = await open(ctx, { device: 'phone', signedOut: true });
    await until(anon, () => window.ghostLap.store.status.state !== 'starting');
    same(await status(anon), { mode: 'device', state: 'saved', detail: '' }, 'status with nobody to confirm and nobody to protect');
    ok(/Saved in this browser on this device only/.test(await statusText(anon)), 'the status line reads as on the standalone page');
    const gone = await addTask(anon, 'Logged, then erased', 10, 300);
    await anon.evaluate(() => window.ghostLap.actions.eraseAll());
    const kept = await addTask(anon, 'Logged on the phone', 10, 5);
    const habit = await addHabit(anon, 'Phone habit');
    await anon.evaluate(() => window.ghostLap.actions.startTask('Running on the phone', {}, Date.now() - 60_000));
    await wait(400);
    await anon.reload();
    await anon.waitForFunction(() => window.ghostLap);
    await until(anon, () => !window.ghostLap.store.loading);
    ok((await hasRec(anon, kept)) && !(await hasRec(anon, gone)), 'the device-only data survives a reload as it was');
    same(await status(anon), { mode: 'device', state: 'saved', detail: '' }, 'status after the reload');
    await anon.close();
    // The same phone, now signed in as Alice.
    const phone = await open(ctx, { device: 'phone', uid: ALICE });
    await until(phone, (id) => window.ghostLap.store.state.log.has(id), mine, 10000);
    await saved(phone);
    await until(laptop, (id) => window.ghostLap.store.state.log.has(id), kept, 10000);
    await wait(1200);
    const s = await summary(phone);
    ok(s.tasks.some((r) => r.id === mine), "the erase made before signing in did not remove the account's task");
    ok(s.tasks.some((r) => r.id === kept) && s.habits.some((h) => h.id === habit) && s.checks.length === 1, 'the task, habit and tick made before signing in were added');
    ok(!s.tasks.some((r) => r.id === gone), 'what was erased before signing in stays erased');
    ok(s.active.focus && !s.active.task, "the account's running focus timer is still running; the phone's own running timer was not carried over (a joined copy only adds finished entries)");
    const items = await serverItems(phone, ALICE);
    ok(items.some((r) => r.id === mine && !r.del) && items.some((r) => r.id === kept && !r.del), 'the account store holds both');
    same({ ...(await summary(laptop)), status: 0 }, { ...s, status: 0 }, 'the laptop ends up with the same data');
    same([...laptop.errors, ...phone.errors], [], 'console errors');
    await ctx.close();
  });

  // The older layout names nobody as the last person here, and once its copy has been put aside for
  // its owner the owner key is gone too. The copy itself then says a signed-in person has used this
  // browser.
  await check('6h. a copy in the older layout, opened where nobody can be identified: it is put aside for its owner unseen, and every such visit says why the page is empty', async () => {
    const ctx = await newContext();
    const old = await open(ctx, { device: 'shared', uid: null });
    const t = await addTask(old, "Alice's task from the old version");
    await addHabit(old, "Alice's habit");
    await wait(400);
    await old.evaluate(() => window.localStorage.setItem('ghost-lap:v1:owner', 'u_alice'));
    await old.close();
    const visit = async (what) => {
      const page = await open(ctx, { device: 'shared', signedOut: true });
      await until(page, () => !window.ghostLap.store.loading && window.ghostLap.store.status.state !== 'starting', null, 12000);
      await wait(300);
      ok(!/Alice/.test(await page.locator('body').innerText()), `${what}: the screen shows none of Alice's data`);
      const s = await summary(page);
      ok(s.tasks.length + s.habits.length + s.checks.length === 0, `${what}: the state holds none of Alice's data`);
      const st = await status(page);
      ok(st.mode === 'device' && st.state === 'problem' && /Could not confirm who is signed in to Claude/.test(st.detail), `${what}: the status explains the empty page (${JSON.stringify(st)})`);
      ok(/Saving problem/.test(await page.locator('header').innerText()), `${what}: the header points to it`);
      ok(/Could not confirm who is signed in/.test(await statusText(page)), `${what}: the status line on Progress says it`);
      return page;
    };
    const first = await visit('first visit');
    ok((await appKey(first, 'ghost-lap:v1:user:u_alice')).includes(t), "the copy has been put aside under its owner's name");
    same([await appKey(first, 'ghost-lap:v1:owner'), await appKey(first, 'ghost-lap:v1:last')], [null, null], 'the owner key, and who used this browser last');
    await first.close();
    const second = await visit('second visit');
    // The notice stays through a change and a reload.
    const logged = await addTask(second, 'Logged while nobody was identified');
    await wait(500);
    same((await status(second)).state, 'problem', 'the notice after a change');
    await second.reload();
    await second.waitForFunction(() => window.ghostLap);
    await until(second, () => !window.ghostLap.store.loading && window.ghostLap.store.status.state !== 'starting', null, 12000);
    const st = await status(second);
    ok(st.state === 'problem' && /Could not confirm who is signed in/.test(st.detail), `third visit (a reload): the status explains the page (${JSON.stringify(st)})`);
    ok((await hasRec(second, logged)) && !(await hasRec(second, t)), "what was logged meanwhile is there; Alice's task is not");
    await second.close();
    // Alice signs in: her copy is hers again, and what was logged meanwhile joins it.
    const alice = await open(ctx, { device: 'shared', uid: ALICE });
    await until(alice, (id) => window.ghostLap.store.state.log.has(id), t);
    await saved(alice);
    ok((await hasRec(alice, logged)) && (await summary(alice)).habits.length === 1, 'Alice has her task, her habit and what was logged meanwhile');
    same(await status(alice), { mode: 'account', state: 'saved', detail: '' }, "Alice's status");
    same([...first.errors, ...second.errors, ...alice.errors], [], 'console errors');
    await ctx.close();
  });
}

async function failingWrites() {
  // (7) quota_exceeded and revoked.
  await check('7. account: when every write is rejected with quota_exceeded the app stays usable and the status says storage is full', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE, fail: { code: 'quota_exceeded' } });
    await until(page, () => window.ghostLap.store.status.mode === 'account');
    const id = await addTask(page, 'Does not fit');
    await until(page, () => window.ghostLap.store.status.state === 'problem');
    const st = await status(page);
    ok(st.mode === 'account' && /full/.test(st.detail) && /safe on this device/.test(st.detail), `the status says account storage is full and the data is on this device (got "${st.detail}")`);
    ok(/Saving problem/.test(await page.locator('header').innerText()), 'the header shows a saving problem');
    ok(/Account storage for this page is full/.test(await statusText(page)), 'the status line on Progress says so');
    // Still usable: timers start and stop, and a reload keeps the data.
    await page.fill('#task-desc', 'Still works');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await page.evaluate(() => window.ghostLap.actions.discard('task'));
    const run = await addFocus(page);
    ok((await status(page)).state === 'problem', 'the status still shows the problem after more changes');
    await wait(400);
    await page.reload();
    await page.waitForFunction(() => window.ghostLap);
    ok((await hasRec(page, id)) && (await hasRec(page, run)), 'both records are still on this device after a reload');
    await wait(1500);
    const sets = await page.evaluate(() => window.__mock.sets.length);
    const reads = await page.evaluate(() => window.__mock.gets.length);
    await wait(3000);
    const later = await page.evaluate(() => window.__mock.sets.length);
    const laterReads = await page.evaluate(() => window.__mock.gets.length);
    ok(later - sets <= 4, `a write that cannot succeed is not retried in a loop (${later - sets} more set() calls in 3 s of doing nothing)`);
    ok(laterReads - reads <= 4, `nor is the read that goes before it (${laterReads - reads} more get() calls in 3 s of doing nothing)`);
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('7b. account: when a write is rejected with "revoked" the app stays usable and the status says access was lost', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE });
    await saved(page);
    const kept = await addTask(page, 'Sent before access was lost');
    await saved(page);
    await page.evaluate(() => { window.__mock.fail = { code: 'revoked' }; });
    const id = await addTask(page, 'Made as access was lost');
    await until(page, () => window.ghostLap.store.status.state === 'problem');
    const st = await status(page);
    ok(st.mode === 'device' && /lost access/.test(st.detail) && /kept on this device/.test(st.detail), `the status says access was lost and changes stay on this device (got "${st.detail}")`);
    // Usable, and nothing more is sent.
    const sets = await calls(page);
    const run = await addFocus(page);
    await page.fill('#task-desc', 'Still works');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await wait(1200);
    same(await calls(page), sets, 'get() and set() calls after access was lost');
    await page.evaluate(() => { window.__mock.fail = null; });
    await page.reload();
    await page.waitForFunction(() => window.ghostLap);
    ok((await hasRec(page, kept)) && (await hasRec(page, id)) && (await hasRec(page, run)), 'all records are on this device after a reload');
    ok(await page.evaluate(() => Boolean(window.ghostLap.store.state.active.task)), 'the timer started after the loss is still running after a reload');
    // With access back, the reload sends what was held.
    await until(page, (id) => Object.values(window.__mock.docs('data/users/u_alice')).some((d) => (d.items || []).some((r) => r.id === id)), id, 10000);
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('7c. account: a listener that ends with "revoked" leaves the app usable on this device', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE });
    await saved(page);
    await page.evaluate(() => window.__mock.killListeners('revoked'));
    const st = await status(page);
    ok(st.mode === 'device' && st.state === 'problem' && /lost access/.test(st.detail), 'the status says access was lost');
    const id = await addTask(page, 'After the listener ended');
    await wait(900);
    ok(await hasRec(page, id), 'the task is kept');
    same(await calls(page), 0, 'get() and set() calls after the listener was revoked');
    same(await page.evaluate(() => window.__mock.liveListeners()), 0, 'listeners after "revoked" (must not subscribe again)');
    await ctx.close();
  });

  await check('7d. account: a listener that dies with "unavailable" is replaced by a fresh one, and data flows again', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE }, { clock: true });
    const other = await open(ctx, { device: 'dB', uid: ALICE });
    await saved(page);
    await page.evaluate(() => window.__mock.killListeners('unavailable'));
    same((await status(page)).state, 'unreachable', 'status while the listener is down');
    const id = await addTask(other, 'Made while A was not listening');
    await page.clock.runFor(31_000);
    same(await page.evaluate(() => window.__mock.liveListeners()), 1, 'listeners 31 s after the first one died');
    await page.clock.runFor(2_000);
    ok(await hasRec(page, id), 'the record made meanwhile arrived through the new listener');
    same((await status(page)).state, 'saved', 'status once the new listener answered');
    await ctx.close();
  });

  // The account store is full. The capability's contract: "at the size cap
  // creating documents can fail, and so can a write that makes an existing
  // document larger", while other writes still succeed.
  await check(
    '7e. account full: the status must keep saying so while a document is still unsent',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE });
      await saved(page);
      await addTask(page, 'Fits'); // this week's log document now exists
      await page.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 30 * 60_000));
      await saved(page);
      const logDoc = await page.evaluate(() => Object.keys(window.__mock.docs('data/users/u_alice')).find((k) => k.startsWith('log-')));
      // From here the week's document may not grow; smaller writes (the timer being cleared) still succeed.
      await page.evaluate((id) => { window.__mock.fail = { code: 'quota_exceeded', ids: [id] }; }, logDoc);
      const id = await page.evaluate(() => window.ghostLap.actions.stopFocus({}).rec.id);
      await until(page, () => window.__mock.sets.some((s) => s.result === 'quota_exceeded'));
      await wait(2500);
      const st = await status(page);
      const text = await statusText(page);
      const stored = (await serverItems(page, ALICE)).some((r) => r.id === id);
      const tries = await page.evaluate(() => window.__mock.sets.filter((s) => s.result === 'quota_exceeded').length);
      await ctx.close();
      ok(!stored, 'precondition: the run is not in the account store');
      ok(st.state !== 'saved', `status is ${JSON.stringify(st)} ("${text}") while the focus run is not in the account; it was tried ${tries} time(s) and is not queued`);
    },
  );

  await check(
    '7f. access lost: the notice must stay until the page is reloaded',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE });
      await saved(page);
      await page.evaluate(() => window.__mock.killListeners('revoked'));
      const first = await status(page);
      await addHabit(page, 'Gym');
      await wait(500);
      const st = await status(page);
      const text = await statusText(page);
      await ctx.close();
      ok(first.state === 'problem', 'precondition: the notice was shown');
      ok(st.state === 'problem' && /lost access/.test(st.detail), `after one change the status is ${JSON.stringify(st)}, line: "${text}"`);
    },
  );

  await check(
    '7g. listener gave up after five errors: the "reload to reconnect" notice must stay',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE }, { clock: true });
      await saved(page);
      await page.evaluate(() => {
        window.__mock.listenError = 'unavailable'; // every new listener fails too
        window.__mock.killListeners('unavailable');
      });
      for (let i = 1; i <= 5; i++) await page.clock.runFor(30_000 * i + 1000);
      const first = await status(page);
      const listens = await page.evaluate(() => window.__mock.listens);
      await addHabit(page, 'Gym');
      await page.clock.runFor(1000);
      const st = await status(page);
      await ctx.close();
      ok(first.state === 'problem' && /reload to reconnect/.test(first.detail), `precondition: gave up with the reload notice (${JSON.stringify(first)} after ${listens} listeners)`);
      ok(st.state === 'problem' && /reload/.test(st.detail), `after one change the status is ${JSON.stringify(st)}`);
    },
  );

  await check(
    '7h. offline with several unsent documents: retries must stay bounded',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE }, { clock: true });
      await saved(page);
      await page.evaluate(() => window.__mock.setDown(true));
      // One finished task, one habit tick, one running timer: log-w, meta, checks, active.
      await addTask(page, 'Offline');
      await addHabit(page, 'Gym');
      await page.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now()));
      const t0 = await page.evaluate(() => Date.now());
      const perMinute = [];
      // Stop as soon as it is clearly running away: left alone it reaches
      // millions of calls and the tab stops responding.
      // A try is the read that goes before a write; offline it gets no further.
      for (let i = 0; i < 10; i++) {
        await page.clock.runFor(60_000);
        const n = await page.evaluate(([t0, i]) => [...window.__mock.gets, ...window.__mock.sets].filter((s) => s.t >= t0 + i * 60_000 && s.t < t0 + (i + 1) * 60_000).length, [t0, i]);
        perMinute.push(n);
        if (n > 400) break;
      }
      const docs = await page.evaluate(() => new Set([...window.__mock.gets, ...window.__mock.sets].map((s) => s.id)).size);
      const written = await page.evaluate(() => window.__mock.sets.length);
      await ctx.close();
      // Backed off to "once a minute" (the comment in persist.js), a minute
      // after the first holds one or two tries per document.
      const worst = Math.max(...perMinute.slice(1));
      ok(docs >= 4, `precondition: the page tried to send its ${docs} unsent documents`);
      same(written, 0, 'set() calls while the store cannot be read');
      ok(worst <= docs * 3, `${docs} unsent documents; get() and set() calls in each minute offline: ${perMinute.join(', ')}${worst > 400 ? ' (stopped there)' : ''}`);
    },
  );

  await check(
    '7i. a write that cannot succeed must not be retried in a loop (store that shows a page its own unconfirmed writes)',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE, optimistic: true, fail: { code: 'quota_exceeded' } });
      await until(page, () => window.ghostLap.store.status.mode === 'account');
      await addTask(page, 'Does not fit');
      await wait(1500);
      const n1 = await page.evaluate(() => window.__mock.sets.length);
      const r1 = await page.evaluate(() => window.__mock.gets.length);
      await wait(5000);
      const n2 = await page.evaluate(() => window.__mock.sets.length);
      const r2 = await page.evaluate(() => window.__mock.gets.length);
      await ctx.close();
      ok(n2 - n1 <= 4, `${n2 - n1} more set() calls in 5 s of doing nothing, all refused with quota_exceeded`);
      ok(r2 - r1 <= 4, `${r2 - r1} more get() calls in 5 s of doing nothing`);
    },
  );

  await check(
    '7j. a write that is never answered must not block its document for good',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE }, { clock: true });
      await saved(page);
      // One request to the "active" document goes into a dead connection.
      await page.evaluate(() => { window.__mock.fail = { code: 'hang', ids: ['active'], times: 1 }; });
      await page.evaluate(() => window.ghostLap.actions.startTask('Sent into a dead connection', {}, Date.now() - 60_000));
      await page.clock.runFor(2000);
      // The connection is fine again. Five minutes of normal use follow.
      await page.evaluate(() => {
        window.ghostLap.actions.discard('task');
        window.ghostLap.actions.startFocus(null, Date.now());
        window.dispatchEvent(new Event('online'));
      });
      await page.clock.runFor(5 * 60_000);
      const active = (await serverDocs(page, ALICE)).active;
      const st = await status(page);
      await ctx.close();
      ok(active && active.focus, `five minutes later the running focus timer is still not in the account store (so no other device can see or stop it); status ${JSON.stringify(st)}`);
    },
  );

  await check('7k. account: a write answered only after the time limit does not leave an older version in the account', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE }, { clock: true });
    await saved(page);
    // The first write of the running task takes 45 s to go through.
    await page.evaluate(() => { window.__mock.fail = { code: 'slow', ms: 45_000, ids: ['active'], times: 1 }; });
    await page.evaluate(() => window.ghostLap.actions.startTask('v1', {}, Date.now() - 60_000));
    await page.clock.runFor(1000);
    await page.evaluate(() => window.ghostLap.actions.renameTask('v2'));
    await page.clock.runFor(120_000);
    const active = (await serverDocs(page, ALICE)).active;
    ok(active && active.task && active.task.desc === 'v2', `two minutes later the account store holds ${active && active.task ? `"${active.task.desc}"` : 'no running task'} (the page shows "v2")`);
    same((await status(page)).state, 'saved', 'status');
    await ctx.close();
  });
}

async function staleDevice() {
  await check(
    '9. a device with an empty or old cache must not overwrite the account before it has read it',
    async () => {
      const ctx = await newContext();
      // The old phone: makes the data, sends it, and is never opened again.
      const old = await open(ctx, { device: 'old-phone', uid: ALICE });
      const h = await addHabit(old, 'Gym');
      const t = await addTask(old, 'On the old phone');
      await saved(old);
      await wait(800);
      await old.close();
      // The new phone, empty cache. Its first listener fails; the host is back a moment later.
      const page = await open(ctx, { device: 'new-phone', uid: ALICE, listenError: 'unavailable' }, { clock: true });
      await until(page, () => window.ghostLap.store.status.state === 'unreachable');
      await page.evaluate(() => { window.__mock.listenError = null; });
      // The person turns sounds off and times a task while the page waits to listen again.
      await page.evaluate(() => {
        window.ghostLap.actions.setSetting({ sound: false });
        window.ghostLap.actions.startTask('First thing on the new phone', {}, Date.now() - 30 * 60_000);
        window.ghostLap.actions.finishTask({});
      });
      await page.clock.runFor(40_000); // the new listener starts after 30 s
      const s = await summary(page);
      const meta = (await serverDocs(page, ALICE)).meta;
      const items = await serverItems(page, ALICE);
      const listens = await page.evaluate(() => window.__mock.listens);
      await ctx.close();
      const lost = [];
      if (!meta.habits.some((x) => x.id === h)) lost.push(`the habit (meta.habits now has ${meta.habits.length} entries)`);
      if (!items.some((r) => r.id === t)) lost.push('the task');
      ok(listens === 2, `precondition: the page listened again (${listens} listeners so far)`);
      ok(lost.length === 0, `gone from the account store: ${lost.join(' and ')}; the new phone shows ${s.habits.length} habits and ${s.tasks.length} task(s)`);
    },
  );

  await check(
    '9a. the same when the store is merely slow to answer the first read',
    async () => {
      const ctx = await newContext();
      const old = await open(ctx, { device: 'old-phone', uid: ALICE });
      const h = await addHabit(old, 'Gym');
      const t = await addTask(old, 'On the old phone');
      await saved(old);
      await wait(800);
      await old.close();
      const page = await open(ctx, { device: 'new-phone', uid: ALICE, listenDelay: 3000 });
      await until(page, () => window.ghostLap.store.status.mode === 'account');
      await page.evaluate(() => {
        window.ghostLap.actions.setSetting({ sound: false });
        window.ghostLap.actions.startTask('First thing on the new phone', {}, Date.now() - 30 * 60_000);
        window.ghostLap.actions.finishTask({});
      });
      await wait(4500);
      await saved(page);
      const meta = (await serverDocs(page, ALICE)).meta;
      const items = await serverItems(page, ALICE);
      await ctx.close();
      const lost = [];
      if (!meta.habits.some((x) => x.id === h)) lost.push('the habit');
      if (!items.some((r) => r.id === t)) lost.push('the task');
      ok(lost.length === 0, `gone from the account store: ${lost.join(' and ')}`);
    },
  );

  await check(
    '9b. two accounts in one browser: a tab still open for the first user must not feed its data to the second',
    async () => {
      const ctx = await newContext();
      const alice = await open(ctx, { device: 'shared', uid: ALICE });
      const t = await addTask(alice, "Alice's private task");
      await saved(alice);
      await wait(600); // Alice's tab has finished writing its local copy
      // Bob signs in in a second tab; Alice's tab is still open in the background.
      const bob = await open(ctx, { device: 'shared', uid: BOB });
      await saved(bob);
      await wait(300);
      const clean = (await summary(bob)).tasks.length === 0;
      // Alice's tab is closed (or hidden): it writes its copy one last time.
      await alice.close({ runBeforeUnload: true });
      await wait(500);
      await addHabit(bob, "Bob's habit");
      await saved(bob);
      await wait(1500);
      const shown = await hasRec(bob, t);
      const bobDocs = JSON.stringify(await serverDocs(bob, BOB));
      await ctx.close();
      ok(clean, 'precondition: Bob started clean');
      const problems = [];
      if (shown) problems.push("Bob's page now shows Alice's task");
      if (bobDocs.includes(t)) problems.push("Alice's task was uploaded into Bob's account store");
      ok(problems.length === 0, problems.join('; '));
    },
  );

  await check(
    '9c. account mode: a local copy that cannot be written must be reported',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE });
      await saved(page);
      await page.evaluate(() => {
        window.__mock.ctl.lsFail = true; // the browser stops accepting local writes
        window.__mock.setDown(true); // and the store cannot be reached
      });
      const id = await addTask(page, 'Saved nowhere');
      await wait(1200);
      const st = await status(page);
      await page.reload();
      await page.waitForFunction(() => window.ghostLap);
      const kept = await hasRec(page, id);
      await ctx.close();
      ok(kept || st.state === 'problem', `the task was lost on reload and the status before it was ${JSON.stringify(st)}`);
    },
  );

  // A listener that has gone quiet reports nothing, so the page reads each
  // document before it replaces it (persist.js send()).
  await check(
    '9d. a device that was asleep must not overwrite what another device wrote meanwhile',
    async () => {
      const ctx = await newContext();
      const laptop = await open(ctx, { device: 'laptop', uid: ALICE });
      const phone = await open(ctx, { device: 'phone', uid: ALICE });
      await saved(laptop);
      await saved(phone);
      const first = await addTask(laptop, 'Morning reading', 30, 300);
      await until(phone, (id) => window.ghostLap.store.state.log.has(id), first);
      await saved(laptop);
      // The phone sleeps with the page open.
      await phone.evaluate(() => window.__mock.setDown(true));
      // On the laptop: a finished task, and a focus run left running. Then the lid is shut.
      const onLaptop = await addTask(laptop, 'Written on the laptop', 40, 60);
      await laptop.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 10 * 60_000));
      await saved(laptop);
      await wait(500);
      await laptop.close();
      // The phone wakes. Writes go through at once; its listener needs 4 s to
      // catch up. Within the first second the person finishes a short task.
      await phone.evaluate(() => {
        window.__mock.setDown(false, 4000);
        window.dispatchEvent(new Event('online'));
      });
      const onPhone = await addTask(phone, 'Done on the phone', 5, 0);
      await wait(6500);
      const items = await serverItems(phone, ALICE);
      const active = (await serverDocs(phone, ALICE)).active;
      const s = await summary(phone);
      await ctx.close();
      const lost = [];
      if (!items.some((r) => r.id === onLaptop)) lost.push('the task finished on the laptop');
      if (!active.focus) lost.push('the focus run still running on the laptop');
      ok(items.some((r) => r.id === onPhone), "precondition: the phone's task reached the account store");
      ok(lost.length === 0, `gone from the account store: ${lost.join(' and ')}; the phone shows ${s.tasks.length} of 3 tasks and ${s.active.focus ? 'the' : 'no'} running focus timer`);
      ok(s.tasks.length === 3 && s.active.focus, `the phone shows all three tasks and the running focus timer (${s.tasks.length} tasks, ${s.active.focus ? 'timer' : 'no timer'})`);
      same(s.status, { mode: 'account', state: 'saved', detail: '' }, 'the phone\'s status once it has caught up');
    },
  );

  await check('9g. a read answered from the cache is not the store\'s answer: nothing is written until the store itself has been read', async () => {
    const ctx = await newContext();
    const laptop = await open(ctx, { device: 'laptop', uid: ALICE });
    const phone = await open(ctx, { device: 'phone', uid: ALICE });
    await saved(laptop);
    await saved(phone);
    const first = await addTask(laptop, 'Morning reading', 30, 300);
    await until(phone, (id) => window.ghostLap.store.state.log.has(id), first);
    await saved(laptop);
    await phone.evaluate(() => window.__mock.setDown(true));
    const onLaptop = await addTask(laptop, 'Written on the laptop', 40, 60);
    await saved(laptop);
    await wait(500);
    await laptop.close();
    // The phone wakes on a poor connection: writes would go through, but
    // its listener is quiet and its reads come back from its own cache.
    await phone.evaluate(() => {
      window.__mock.readsFromCache = true;
      window.__mock.setDown(false, 60_000);
      window.dispatchEvent(new Event('online'));
    });
    const onPhone = await addTask(phone, 'Done on the phone', 5, 0);
    await wait(2500);
    const during = await phone.evaluate(() => ({ sets: window.__mock.sets.length, cached: window.__mock.gets.filter((g) => g.result === 'from cache').length }));
    const st = await status(phone);
    ok(during.cached >= 1, `precondition: the phone's reads were answered from its cache (${during.cached})`);
    same(during.sets, 0, 'set() calls made on the strength of a cached read');
    ok((await serverItems(phone, ALICE)).some((r) => r.id === onLaptop), "the laptop's task is still in the account store");
    ok(st.state !== 'saved', `the phone does not claim to be saved (${JSON.stringify(st)})`);
    // The store answers again.
    await phone.evaluate(() => {
      window.__mock.readsFromCache = false;
      window.dispatchEvent(new Event('online'));
    });
    await until(phone, (id) => Object.values(window.__mock.docs('data/users/u_alice')).some((d) => (d.items || []).some((r) => r.id === id)), onPhone, 10000);
    await until(phone, () => window.ghostLap.store.status.state === 'saved', null, 10000);
    const items = await serverItems(phone, ALICE);
    ok(items.some((r) => r.id === onLaptop) && items.some((r) => r.id === onPhone) && items.some((r) => r.id === first), 'the account store holds all three tasks');
    ok(await hasRec(phone, onLaptop), "the phone took the laptop's task from the read, before its listener caught up");
    await ctx.close();
  });

  await check(
    '9e. account mode, browser storage blocked: an ordinary change that reaches the account must not raise "Saving problem"',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE, lsFail: true, latency: 150 });
      await until(page, () => window.ghostLap.store.status.state === 'saved');
      await page.evaluate(() => {
        const log = (window.__statusLog = []);
        let last = null;
        setInterval(() => {
          const st = window.ghostLap.store.status;
          if (st !== last) {
            last = st;
            log.push(`${st.mode}/${st.state}`);
          }
        }, 2);
      });
      await page.click('#focus-start');
      await wait(1200);
      await addHabit(page, 'Gym');
      await wait(1200);
      const log = await page.evaluate(() => window.__statusLog);
      const stored = (await serverDocs(page, ALICE)).active;
      await ctx.close();
      ok(stored && stored.focus, 'precondition: the change reached the account store');
      ok(!log.includes('account/problem'), `status during two ordinary changes that both reached the account: ${log.join(' -> ')}`);
      ok(log.includes('account/saving') && log[log.length - 1] === 'account/saved', `the status goes to "saving" and back to "saved": ${log.join(' -> ')}`);
    },
  );

  await check('9h. account mode, browser storage blocked: a change that is still unsent after a few seconds does raise the notice, and it goes once the change is sent', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE, lsFail: true }, { clock: true });
    await page.clock.runFor(1000);
    same((await status(page)).state, 'saved', 'status before the change');
    // The write of the running timer is held up for 9 s, then goes through.
    await page.evaluate(() => { window.__mock.fail = { code: 'slow', ms: 9000, ids: ['active'], times: 1 }; });
    await page.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now()));
    await page.clock.runFor(2000);
    same((await status(page)).state, 'saving', 'status two seconds in');
    await page.clock.runFor(3000);
    const late = await status(page);
    ok(late.mode === 'account' && late.state === 'problem' && /not letting the page keep a copy on this device/.test(late.detail) && /have not reached your account yet/.test(late.detail), `status five seconds in: ${JSON.stringify(late)}`);
    ok(/Saving problem/.test(await page.locator('header').innerText()), 'the header shows it');
    await page.clock.runFor(6000);
    same(await status(page), { mode: 'account', state: 'saved', detail: '' }, 'status once the write has gone through');
    ok((await serverDocs(page, ALICE)).active.focus, 'the timer is in the account store');
    await ctx.close();
  });

  // ui/app.jsx makes the check when the store says the person's data is in
  // (store.opened), not when the app is first drawn.
  await check(
    '9f. signed in: the check made on opening (should targets be eased?) must look at the person\'s data',
    async () => {
      // Six ordinary weeks, then a week with one active day and no habit ticks.
      const thin = () => {
        const { store, actions } = window.ghostLap;
        actions.loadDemo();
        const st = store.state;
        const now = Date.now();
        const DAY = 86_400_000;
        for (const [id, r] of st.log) {
          const age = now - r.end;
          if (!r.del && age > 1.6 * DAY && age < 7.5 * DAY) st.log.set(id, { id, kind: r.kind, start: r.start, u: r.u + 1, del: 1 });
        }
        for (const [id, c] of st.checks) if (now - (c.at || c.u) < 7.5 * DAY) st.checks.set(id, { ...c, v: 0, u: c.u + 1 });
        st.rev++;
        store.commit(Object.keys(store.backup().docs));
      };
      const flagAfterReopening = async (cfg) => {
        const ctx = await newContext();
        let page = await open(ctx, cfg);
        if (cfg.uid) await saved(page);
        await page.evaluate(thin);
        await wait(cfg.uid ? 2500 : 600);
        await page.close({ runBeforeUnload: true });
        page = await open(ctx, cfg);
        await until(page, () => !window.ghostLap.store.loading && window.ghostLap.store.status.state === 'saved', null, 10000);
        await wait(1500);
        const on = await page.evaluate(() => Boolean(window.ghostLap.store.state.flags['dip:on']));
        await ctx.close();
        return on;
      };
      const outside = await flagAfterReopening({ device: 'd', uid: null });
      // The host takes 400 ms to hand over the capabilities.
      const inside = await flagAfterReopening({ device: 'd', uid: ALICE, useDelay: 400 });
      ok(outside, 'precondition: with this history the flag is set on opening the standalone page');
      ok(inside, 'opened signed in with the same history, "dip:on" is not set: the check ran before the data was loaded');

      // A device with nothing cached: the data arrives with the account's
      // first full answer, and the check is made once more then.
      const ctx = await newContext();
      const old = await open(ctx, { device: 'old', uid: ALICE });
      await saved(old);
      await old.evaluate(thin);
      await until(old, () => window.ghostLap.store.status.state === 'saved', null, 15000);
      await wait(1500);
      const before = Boolean((await serverDocs(old, ALICE)).meta.flags['dip:on']);
      await old.close();
      const fresh = await open(ctx, { device: 'new', uid: ALICE, useDelay: 400, listenDelay: 1500 });
      await until(fresh, () => !window.ghostLap.store.loading && window.ghostLap.store.opened === 1, null, 5000);
      const early = await fresh.evaluate(() => Boolean(window.ghostLap.store.state.flags['dip:on']));
      await until(fresh, () => window.ghostLap.store.state.log.size > 0, null, 10000);
      await until(fresh, () => Boolean(window.ghostLap.store.state.flags['dip:on']), null, 5000).catch(() => {});
      const onFresh = await fresh.evaluate(() => Boolean(window.ghostLap.store.state.flags['dip:on']));
      await until(fresh, () => window.ghostLap.store.status.state === 'saved', null, 10000);
      const n = await calls(fresh);
      await wait(2500);
      const idle = (await calls(fresh)) - n;
      const sent = Boolean((await serverDocs(fresh, ALICE)).meta.flags['dip:on']);
      await ctx.close();
      ok(!before && !early, 'precondition: nothing had made the check for this history, and the new device had no data when it opened');
      ok(onFresh, 'on a device with an empty cache the check is made again once the account has answered in full');
      ok(sent, 'and its result is sent to the account');
      same(idle, 0, 'calls to the store while idle afterwards (the check is not made over and over)');
    },
  );

  await check('9i. signed in on a device that is seldom opened: easing switched on from its old copy is taken back when the account shows there was no drop', async () => {
    const ctx = await newContext();
    // The laptop holds six ordinary weeks, up to today, and has sent them.
    const laptop = await open(ctx, { device: 'laptop', uid: ALICE });
    await saved(laptop);
    await laptop.evaluate(() => window.ghostLap.actions.loadDemo());
    await until(laptop, () => window.ghostLap.store.status.state === 'saved', null, 15000);
    await wait(1500);
    const dipIn = (page) => page.evaluate(() => {
      const f = window.ghostLap.store.state.flags;
      return (f['dip:on'] || 0) > (f['dip:off'] || 0);
    });
    ok(!(await dipIn(laptop)), 'precondition: with the whole history there is no drop');
    // The phone was last opened nine days ago: its copy ends there.
    const stale = await laptop.evaluate(() => {
      const copy = window.ghostLap.store.backup();
      const cut = Date.now() - 9 * 86_400_000;
      for (const [id, body] of Object.entries(copy.docs)) {
        if (id.startsWith('log-')) body.items = body.items.filter((r) => r.end < cut);
        if (id.startsWith('checks-')) body.items = body.items.filter((c) => (c.at || c.u) < cut);
      }
      copy.docs.meta.flags = {};
      window.localStorage.setItem('dev:phone:ghost-lap:v1:user:u_alice', JSON.stringify(copy));
      window.localStorage.setItem('dev:phone:ghost-lap:v1:last', 'u_alice');
      return Object.values(copy.docs).reduce((n, d) => n + (d.items ? d.items.length : 0), 0);
    });
    ok(stale > 20, `precondition: the phone's copy holds the older part of the history (${stale} entries)`);
    const phone = await open(ctx, { device: 'phone', uid: ALICE, listenDelay: 2000 });
    await until(phone, () => window.ghostLap.store.opened === 1, null, 5000);
    await wait(400);
    const first = await dipIn(phone);
    await until(phone, () => window.ghostLap.store.opened === 2, null, 10000);
    await until(phone, () => window.ghostLap.store.status.state === 'saved', null, 10000);
    await wait(1200);
    const after = await dipIn(phone);
    const flags = (await serverDocs(phone, ALICE)).meta.flags;
    await until(laptop, (on) => (window.ghostLap.store.state.flags['dip:on'] || 0) >= on, flags['dip:on'] || 0, 5000);
    const onLaptop = await dipIn(laptop);
    await ctx.close();
    ok(first, 'precondition: going by its own old copy, the phone switched easing on when it opened');
    ok(!after, 'once the account has answered, easing is off again on the phone');
    ok(!onLaptop && (flags['dip:off'] || 0) >= (flags['dip:on'] || 0), `and it does not reach the other device as switched on (${JSON.stringify(flags)})`);
  });
}

async function backups() {
  // (8) Export, import into a fresh profile, import again.
  let fileText = '';
  let original = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-lap-sync-'));
  const file = path.join(dir, 'backup.json');

  await check('8. backup: "Export a backup" downloads JSON holding every task, run, habit and check', async () => {
    const ctx = await newContext();
    const page = await open(ctx, null);
    // Own data of every kind, including a task with steps, an edited entry,
    // an excused day, a deleted entry and a running timer.
    await addTask(page, 'Write lab report', 30, 200);
    const edited = await addTask(page, 'Reply to emails', 12, 150);
    await page.evaluate(() => {
      const { actions } = window.ghostLap;
      const now = Date.now();
      actions.startTask('PCR setup', { steps: ['Thaw reagents', 'Master mix', 'Load'] }, now - 100 * 60_000);
      actions.nextStep(now - 90 * 60_000);
      actions.noteStep(1, 'lot 42', now - 85 * 60_000);
      actions.nextStep(now - 80 * 60_000);
      actions.finishTask({ now: now - 75 * 60_000 });
    });
    await page.evaluate((id) => {
      window.ghostLap.actions.shorten(id, 9 * 60_000);
      window.ghostLap.actions.patchRec(id, { why: 'partway' });
    }, edited);
    await addFocus(page, 25, 60);
    const run = await addFocus(page, 41, 10);
    await page.evaluate((id) => window.ghostLap.actions.patchRec(id, { why: 'phone', note: 'lab report' }), run);
    await addHabit(page, 'Gym', 1);
    await addHabit(page, 'Stats lecture', 2);
    const gone = await addTask(page, 'Deleted before the export', 5, 1);
    await page.evaluate((id) => window.ghostLap.actions.deleteRec(id), gone);
    await page.evaluate(() => window.ghostLap.actions.startFocus(null, Date.now() - 60_000));
    original = await summary(page);
    ok(original.tasks.length === 3 && original.runs.length === 2 && original.habits.length === 2 && original.checks.length === 2, 'the profile holds 3 tasks, 2 runs, 2 habits, 2 checks');
    ok(original.tasks.some((t) => Array.isArray(t.steps) && t.steps.length === 3 && t.steps[1].note === 'lot 42'), 'one task has steps with a note');

    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#data-export')]);
    ok(/^ghost-lap-backup-\d{4}-\d{2}-\d{2}\.json$/.test(download.suggestedFilename()), `the file is named for the day (${download.suggestedFilename()})`);
    await download.saveAs(file);
    fileText = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(fileText);
    ok(data.app === 'ghost-lap' && data.docs && data.docs.meta && data.docs.active, 'the file is a Ghost Lap backup with its documents');
    const items = Object.entries(data.docs).filter(([k]) => k.startsWith('log-')).flatMap(([, d]) => d.items);
    for (const r of [...original.tasks, ...original.runs]) ok(items.some((x) => x.id === r.id && !x.del), `record ${r.id} is in the file`);
    await page.waitForFunction(() => /Backup file saved/.test(document.querySelector('.toasts').textContent));
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('8b. backup: imported into a fresh profile it reproduces the same tasks, runs, habits and checks; importing twice changes nothing', async () => {
    ok(fileText, 'the export produced a file');
    const ctx = await newContext();
    const page = await open(ctx, null);
    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    await page.setInputFiles('#data-file', file);
    await page.waitForFunction(() => /Backup brought in/.test(document.querySelector('.toasts').textContent));
    const first = await summary(page);
    same(first.tasks, original.tasks, 'tasks after import');
    same(first.runs, original.runs, 'focus runs after import');
    same(first.habits, original.habits, 'habits after import');
    same(first.checks, original.checks, 'checks after import');
    ok(first.active.task === null && first.active.focus === null, "the file's running timer is not started here (as documented)");
    same(first.tombs, [], 'the deleted entry is not brought in');

    const raw = () => page.evaluate(() => JSON.stringify(window.ghostLap.store.backup().docs));
    await wait(400);
    const before = await raw();
    await page.setInputFiles('#data-file', file);
    await page.waitForFunction(() => /Everything in that backup is already here/.test(document.querySelector('.toasts').textContent));
    same(await raw(), before, 'every document, change times included, after the second import');

    // And it is saved: a reload shows the same.
    await wait(400);
    await page.reload();
    await page.waitForFunction(() => window.ghostLap);
    const again = await summary(page);
    same([again.tasks, again.runs, again.habits, again.checks], [original.tasks, original.runs, original.habits, original.checks], 'after a reload');
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('8c. backup: importing never removes or rolls back what is already here, and a file that is not a backup is refused', async () => {
    const ctx = await newContext();
    const page = await open(ctx, null);
    const mine = await addTask(page, 'Already here');
    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    await page.setInputFiles('#data-file', file);
    await page.waitForFunction(() => /Backup brought in/.test(document.querySelector('.toasts').textContent));
    const target = original.tasks[0].id;
    await page.evaluate((id) => window.ghostLap.actions.patchRec(id, { desc: 'Renamed after the import' }), target);
    await page.setInputFiles('#data-file', file);
    await wait(500);
    ok(await hasRec(page, mine), 'the task that was already here is still here');
    same(await page.evaluate((id) => window.ghostLap.store.state.log.get(id).desc, target), 'Renamed after the import', 'a newer edit is not rolled back by importing the older file again');
    const before = JSON.stringify(await summary(page));
    for (const [name, body] of [['notes.json', '{"hello":1}'], ['broken.json', '{"app":"ghost-lap","docs":'], ['list.json', '[1,2,3]'], ['null.json', 'null'], ['docs.json', '{"app":"ghost-lap","docs":{"meta":null,"log-w1":{"items":[null,{"id":1},{"id":"x","start":"y"}]},"checks-2026-11":{"items":[{"id":"a","habit":"h","day":"2026-13-45","v":9}]},"../evil":{"items":[]}}}']]) {
      await page.setInputFiles('#data-file', { name, mimeType: 'application/json', buffer: Buffer.from(body) });
      await wait(250);
    }
    same(JSON.stringify(await summary(page)), before, 'state after five files that are not usable backups');
    ok(/not a Ghost Lap backup|could not be read|already here/.test(await page.locator('.toasts').innerText()), 'the person is told the file was not usable');
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  await check('8d. backup inside the artifact: the file is offered through the downloads capability, and a refusal is reported', async () => {
    const ctx = await newContext();
    const page = await open(ctx, { device: 'dA', uid: ALICE, downloads: 'saved' });
    await saved(page);
    await addTask(page, 'In the account');
    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    await page.click('#data-export');
    await page.waitForFunction(() => /Backup file saved/.test(document.querySelector('.toasts').textContent));
    const savedFile = await page.evaluate(() => window.__mock.saved[0]);
    ok(/\.json$/.test(savedFile.filename) && JSON.parse(savedFile.data).app === 'ghost-lap', 'downloads.save() got a .json name and the backup text');
    const no = await open(ctx, { device: 'dB', uid: ALICE, downloads: 'declined' });
    await saved(no);
    await no.getByRole('button', { name: 'Progress', exact: true }).click();
    await no.click('#data-export');
    await no.waitForFunction(() => /Nothing was saved/.test(document.querySelector('.toasts').textContent));
    await ctx.close();
  });

  await check(
    '8e. backup: example data that came in through a backup must still be removable',
    async () => {
      const ctx = await newContext();
      const one = await open(ctx, null);
      await one.evaluate(() => window.ghostLap.actions.loadDemo());
      const text = await one.evaluate(() => JSON.stringify(window.ghostLap.store.backup()));
      const ctx2 = await newContext();
      const two = await open(ctx2, null);
      await two.getByRole('button', { name: 'Progress', exact: true }).click();
      await two.setInputFiles('#data-file', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(text) });
      await two.waitForFunction(() => /Backup brought in/.test(document.querySelector('.toasts').textContent));
      const left = async (page) => {
        await page.evaluate(() => window.ghostLap.actions.clearDemo());
        return (await summary(page)).checks.length;
      };
      const inOriginal = await left(one);
      const inRestored = await left(two);
      await ctx.close();
      await ctx2.close();
      ok(inOriginal === 0, 'precondition: removing example data in the original profile leaves no ticks');
      ok(inRestored === 0, `${inRestored} example ticks are left (and still counted) after removing example data in the restored profile`);
    },
  );

  await check(
    '8f. backup: "Not the same kind" separations must survive export and import',
    async () => {
      const ctx = await newContext();
      const one = await open(ctx, null);
      await addTask(one, 'Read econ chapter 3');
      await addTask(one, 'Read econ chapter 3 summary');
      const marked = await one.evaluate(() => window.ghostLap.actions.markUnlike('Read econ chapter 3', 'Read econ chapter 3 summary'));
      const text = await one.evaluate(() => JSON.stringify(window.ghostLap.store.backup()));
      const before = (await summary(one)).flags.filter((f) => f.startsWith('unlike:'));
      const ctx2 = await newContext();
      const two = await open(ctx2, null);
      await two.evaluate((text) => window.ghostLap.store.restore(JSON.parse(text)), text);
      const after = (await summary(two)).flags.filter((f) => f.startsWith('unlike:'));
      await ctx.close();
      await ctx2.close();
      ok(marked && before.length === 1, 'precondition: one separation was stored and exported');
      same(after, before, 'separations after import');
    },
  );

  // model.js checks what is inside a record on every way in, and removes
  // what the screens could not read.
  await check('8g. one malformed entry in the local copy, the account store or a backup file, of the wrong type or of impossible size, must not stop the app from drawing', async () => {
    const now = Date.now();
    const week = (r) => `log-w${Math.floor((r.start + 3 * 86_400_000) / (7 * 86_400_000))}`;
    const done = { id: 't_bad', kind: 'task', desc: 'PCR setup', start: now - 90 * MIN, end: now - 60 * MIN, ms: 30 * MIN, pausedMs: 0, target: null, u: now - 60 * MIN, steps: [null, { name: 'Label tubes', ms: 60_000 }] };
    const odd = { id: 't_odd', kind: 'task', desc: 'Read econ chapter 3', start: now - 200 * MIN, end: now - 170 * MIN, ms: 30 * MIN, pausedMs: 'none', target: { ms: 25 * MIN, basis: 'ghost', ghostDesc: 'Read econ', ghostDay: 5 }, find: 'a record', pattern: { id: 7 }, why: ['bigger'], u: now - 170 * MIN };
    const run = { id: 'f_odd', kind: 'focus', start: now - 150 * MIN, end: now - 120 * MIN, ms: 30 * MIN, note: { text: 'x' }, why: 7, target: 'twenty minutes', u: now - 120 * MIN };
    const days = [true, true, true, true, true, true, true];
    const cases = {
      'a finished task whose steps hold a null': { [week(done)]: { v: 1, items: [done] } },
      'a running task whose steps hold a null': { active: { v: 1, task: { id: 't_run', desc: 'PCR setup', start: now - 10 * MIN, pausedAt: null, pausedMs: 0, target: null, steps: [null], lapAt: 0 }, taskU: now, focus: null, focusU: 0 } },
      'a habit whose schedule holds a null': { meta: { v: 1, habits: [{ id: 'h_x', name: 'Gym', days, created: now - 20 * 86_400_000, order: 0, archived: false, sched: [null], u: now }], settings: {}, settingsU: 0, flags: {}, plan: null, planU: 0 } },
      'a task and a focus run whose target, find, pattern, note and reason are of the wrong type': { [week(odd)]: { v: 1, items: [odd, run] } },
      'a running task with no usable text or target, beside a focus run with a broken one': { active: { v: 1, task: { id: 't_run', desc: 9, start: now - 10 * MIN, pausedAt: 'no', pausedMs: null, target: { ms: 5, basis: 'ghost' }, steps: 'three' }, taskU: now, focus: { id: 'f_run', start: now - 5 * MIN, target: { ms: 'long' }, off: 'x' }, focusU: now } },
      'a paused habit whose pauses and schedule are damaged, with a tick at no time, and settings of the wrong type': { meta: { v: 1, habits: [{ id: 'h_y', name: 'Class', days, created: 'spring', order: 'first', archived: true, sched: [{ from: 5, days }, { from: '2026-01-05' }], pauses: [null, { from: 'x' }, { from: '2026-01-05', to: 7 }], u: now }], settings: { sound: 'loud', motion: null }, settingsU: now, flags: {}, plan: { desc: 7 }, planU: now }, 'checks-2026-01': { v: 1, items: [{ id: 'h_y@2026-01-06', habit: 'h_y', day: '2026-01-06', v: 1, at: 'noon', u: now }] } },
    };
    const good = { id: 't_good', kind: 'task', desc: 'Stats problem set', start: now - 300 * MIN, end: now - 270 * MIN, ms: 30 * MIN, pausedMs: 0, target: null, u: now - 270 * MIN };
    const nanos = { id: 'f_ns', kind: 'focus', start: now * 1e6, end: (now + 25 * MIN) * 1e6, ms: 25 * MIN, note: '', why: '', target: null, u: now };
    const long = (id, ms, kind = 'focus') => ({ id, kind, ...(kind === 'task' ? { desc: 'Big', pausedMs: 0 } : { note: '', why: '' }), start: now - 120 * MIN, end: now - 60 * MIN, ms, target: null, u: now - 60 * MIN });
    const endless = long('f_big', 1e300);
    const unchangeable = { ...good, id: 't_u', desc: 'Changed at no time', u: 1e300 };
    const beside = (...recs) => ({ [week(good)]: { v: 1, items: [good, ...recs] } });
    const impossible = {
      'a focus run whose times are in nanoseconds': { docs: beside(nanos), refused: ['f_ns'] },
      'the same run filed under the week its start claims': { docs: { ...beside(), [week(nanos)]: { v: 1, items: [nanos] } }, refused: ['f_ns'] },
      'a focus run 1e300 ms long': { docs: beside(endless), refused: ['f_big'] },
      'a focus run 1e15 ms long and a task 1e14 ms long': { docs: beside(long('f_big', 1e15), long('t_big', 1e14, 'task')), refused: ['f_big', 't_big'] },
      'a task that ended in the year 2500, one that started before 1970 and one that lasted less than nothing': {
        docs: beside({ ...good, id: 't_late', end: Date.UTC(2500, 0, 1) }, { ...good, id: 't_early', start: -1e12 }, { ...good, id: 't_neg', ms: -5 }),
        refused: ['t_late', 't_early', 't_neg'],
      },
      'a task last changed at a time of 1e300, and a deletion made then': { docs: beside(unchangeable, { id: 't_gone', kind: 'task', start: now - 400 * MIN, u: 1e300, del: 1 }), refused: ['t_u', 't_gone'] },
      'a running task and a focus run whose starts no clock could show': {
        docs: { ...beside(), active: { v: 1, task: { id: 't_ns_run', desc: 'Started when?', start: now * 1e6, pausedAt: null, pausedMs: 0, target: null }, taskU: now, focus: { id: 'f_far_run', start: 1e300, target: null }, focusU: now } },
        refused: ['t_ns_run', 'f_far_run'],
      },
      'an "erase everything" mark of 1e300, a habit made at 1e300 and a tick at 1e300': {
        docs: {
          ...beside(),
          meta: { v: 1, habits: [{ id: 'h_z', name: 'Gym', days, created: 1e300, order: 0, archived: false, u: now }], settings: {}, settingsU: 0, flags: { wipedAt: 1e300 }, plan: null, planU: 0 },
          'checks-2026-01': { v: 1, items: [{ id: 'h_z@2026-01-06', habit: 'h_z', day: '2026-01-06', v: 1, at: 1e300, u: now }] },
        },
        refused: [],
      },
    };
    // Every tab draws, with no error and without the "could not be drawn" notice.
    const drawsEverywhere = async (page, what) => {
      for (const tab of ['Boards', 'Habits', 'Progress', 'Run']) {
        await page.getByRole('button', { name: tab, exact: true }).click({ timeout: 10000 });
        await wait(150);
        const main = await page.locator('main').innerText();
        ok(main.trim().length > 20 && !(await page.locator('#screen-error').count()), `${what}: the ${tab} screen is drawn`);
      }
      same([...new Set(page.errors)], [], `${what}: errors`);
    };
    // The running task (one started five minutes ago, if there is none) is finished with the button,
    // and saved with its length.
    const finishes = async (page, what) => {
      await page.getByRole('button', { name: 'Run', exact: true }).click({ timeout: 10000 });
      const id = await page.evaluate(() => {
        const { store, actions } = window.ghostLap;
        if (!store.state.active.task) actions.startTask('Finished afterwards', {}, Date.now() - 5 * 60_000);
        return store.state.active.task.id;
      });
      await page.click('#task-finish', { timeout: 10000 });
      await page.waitForSelector('#result', { timeout: 10000 });
      const rec = await page.evaluate((id) => window.ghostLap.store.state.log.get(id), id);
      ok(rec && !rec.del && rec.ms > 4.9 * MIN && rec.ms < 30 * MIN, `${what}: a task finished afterwards is saved with its length (${rec ? rec.ms : 'not saved'})`);
      await page.keyboard.press('Escape');
      await page.waitForSelector('.scrim', { state: 'detached', timeout: 10000 });
      // Progress still offers the backup and the erase.
      await page.getByRole('button', { name: 'Progress', exact: true }).click({ timeout: 10000 });
      ok((await page.locator('#data-export').count()) === 1, `${what}: Progress still offers the backup`);
      await page.getByRole('button', { name: 'Run', exact: true }).click({ timeout: 10000 });
      same([...new Set(page.errors)], [], `${what}: errors after finishing a task`);
    };

    // (1) The local copy.
    const broken = [];
    for (const [name, docs] of Object.entries(cases)) {
      const { ctx, page } = await openWithStoredCopy(JSON.stringify({ app: 'ghost-lap', v: 1, docs }));
      await wait(800);
      const taken = await page.evaluate(() => { const st = window.ghostLap.store.state; return st.log.size + st.habits.size + (st.active.task ? 1 : 0); });
      const drawn = (await page.locator('#task-desc, #task-finish, #step-next').count()) > 0;
      if (!taken) broken.push(`${name}: the entry was thrown away whole`);
      else if (!drawn) broken.push(`${name} (${[...new Set(page.errors)][0] || 'no page error'})`);
      else await drawsEverywhere(page, name);
      await ctx.close();
    }
    ok(broken.length === 0, `the Run screen is empty on every load after the stored copy held: ${broken.join('; ')}`);

    // Numbers that are numbers, but of impossible size: a time no clock could show, a length no timer
    // could have run, a change time nothing could come after. Such an entry is refused whole, the good
    // entry beside it stays, every screen draws, and a task can still be finished.
    for (const [name, { docs, refused }] of Object.entries(impossible)) {
      const { ctx, page } = await openWithStoredCopy(JSON.stringify({ app: 'ghost-lap', v: 1, docs }));
      await wait(800);
      const held = await page.evaluate(() => {
        const st = window.ghostLap.store.state;
        return { log: [...st.log.keys()], timers: [st.active.task, st.active.focus].filter(Boolean).map((t) => t.id), flags: Object.keys(st.flags), habits: [...st.habits.values()], checks: [...st.checks.values()] };
      });
      for (const id of refused) ok(!held.log.includes(id) && !held.timers.includes(id), `${name}: ${id} is not taken`);
      ok(held.log.includes('t_good'), `${name}: the good entry beside it is kept`);
      ok(!held.flags.includes('wipedAt'), `${name}: nothing is erased`);
      ok(held.habits.every((h) => !('created' in h)) && held.checks.every((c) => !('at' in c)), `${name}: a habit or a tick keeps no time of that size`);
      await drawsEverywhere(page, name);
      await finishes(page, name);
      await ctx.close();
    }

    // (2) The account store, with two devices open on it.
    const stored = {
      [week(done)]: { v: 1, items: [done, odd, run, nanos, endless, unchangeable] },
      ...cases['a habit whose schedule holds a null'],
      active: { ...cases['a running task whose steps hold a null'].active, focus: { id: 'f_ns_run', start: now * 1e6, target: null }, focusU: now },
    };
    const ctx = await newContext();
    await ctx.addInitScript((docs) => {
      if (window.localStorage.getItem('planted')) return;
      window.localStorage.setItem('planted', '1');
      for (const [id, body] of Object.entries(docs)) window.localStorage.setItem(`mockdb:data/users/u_alice/${id}`, JSON.stringify(body));
    }, stored);
    const A = await open(ctx, { device: 'dA', uid: ALICE });
    const B = await open(ctx, { device: 'dB', uid: ALICE });
    for (const page of [A, B]) {
      await until(page, () => window.ghostLap.store.state.log.has('t_bad') && Boolean(window.ghostLap.store.state.active.task), null, 10000);
      await until(page, () => window.ghostLap.store.status.state === 'saved', null, 10000);
    }
    await wait(1500);
    for (const page of [A, B]) {
      const held = await page.evaluate(() => { const st = window.ghostLap.store.state; return { log: [...st.log.keys()].sort(), focus: st.active.focus }; });
      same(held, { log: ['f_odd', 't_bad', 't_odd'], focus: null }, 'from the account: the entries taken (those of impossible size are not), and the focus run that started at no time');
    }
    await A.bringToFront();
    ok(await A.locator('#task-finish').count(), 'from the account: the running task is on screen, without its unusable steps');
    await drawsEverywhere(A, 'from the account, first device');
    await B.bringToFront();
    await drawsEverywhere(B, 'from the account, second device');
    // The entry opens, too.
    await B.getByRole('button', { name: 'Boards', exact: true }).click();
    await B.locator('button.row', { hasText: 'PCR setup' }).first().click();
    await B.waitForSelector('#result');
    ok(/label tubes/i.test(await B.locator('#result').innerText()), 'the result card of the repaired task shows its one usable step');
    await B.keyboard.press('Escape');
    same([...new Set(B.errors)], [], 'errors after opening the entry');
    // What was malformed is put right on each device. The stored documents are left as they are:
    // a repair is not by itself a reason to write (a page of an earlier version would write its own
    // copy straight back, see 8j).
    const writes = async () => [...(await A.evaluate(() => window.__mock.sets.map((s) => s.id))), ...(await B.evaluate(() => window.__mock.sets.map((s) => s.id)))];
    same(await writes(), [], 'writes by the two devices, which have changed nothing');
    const untouched = await serverDocs(A, ALICE);
    for (const id of Object.keys(stored)) same(untouched[id], JSON.parse(JSON.stringify(stored[id])), `the stored document ${id}`);
    same(await A.evaluate(() => window.ghostLap.store.state.log.get('t_bad').steps), [{ name: 'Label tubes', ms: 60_000 }], 'the task as the first device holds it');
    // A change of this device's own in a document carries the repair with it, and leaves out what was refused.
    await A.evaluate(() => window.ghostLap.actions.patchRec('t_bad', { desc: 'PCR setup, plate 2' }));
    await A.evaluate(() => window.ghostLap.actions.renameTask('PCR setup, running'));
    await A.evaluate(() => window.ghostLap.actions.saveHabit({ id: 'h_x', name: 'Gym, mornings' }));
    await until(B, () => window.ghostLap.store.state.log.get('t_bad').desc === 'PCR setup, plate 2' && window.ghostLap.store.state.active.task.desc === 'PCR setup, running' && window.ghostLap.store.state.habits.get('h_x').name === 'Gym, mornings', null, 10000);
    await saved(A);
    await saved(B);
    await wait(1200);
    const docs = await serverDocs(A, ALICE);
    const items = docs[week(done)].items;
    same(items.map((r) => r.id).sort(), ['f_odd', 't_bad', 't_odd'], 'the entries in the stored week once it has been saved again');
    same(items.find((r) => r.id === 't_bad').steps, [{ name: 'Label tubes', ms: 60_000 }], 'the stored task once it has been saved again');
    const fixed = items.find((r) => r.id === 't_odd');
    same([fixed.target, 'find' in fixed, 'pattern' in fixed, 'why' in fixed, 'pausedMs' in fixed], [null, false, false, false, false], 'the stored task with fields of the wrong type, once saved again');
    ok(!('steps' in docs.active.task) && !('sched' in docs.meta.habits[0]) && docs.active.focus === null, 'the stored timers and habit once saved again');
    same((await writes()).sort(), [week(done), 'active', 'meta'].sort(), 'writes in all: one for each document the first device changed');
    const n = (await calls(A)) + (await calls(B));
    await wait(2500);
    same((await calls(A)) + (await calls(B)), n, 'calls to the store while both devices are idle afterwards');
    same({ ...(await summary(A)), status: 0 }, { ...(await summary(B)), status: 0 }, 'both devices hold the same data');
    await B.bringToFront();
    await finishes(B, 'from the account, second device');
    await ctx.close();

    // (3) A backup file, imported on one device and synced to another.
    const ctx2 = await newContext();
    const one = await open(ctx2, { device: 'dA', uid: ALICE });
    const two = await open(ctx2, { device: 'dB', uid: ALICE });
    await saved(one);
    await saved(two);
    const backup = {
      app: 'ghost-lap',
      v: 1,
      exportedAt: now,
      docs: { [week(done)]: { v: 1, items: [done, odd, run, endless, unchangeable, long('t_big', 1e14, 'task')] }, [week(nanos)]: { v: 1, items: [nanos] }, ...cases['a habit whose schedule holds a null'] },
    };
    await one.getByRole('button', { name: 'Progress', exact: true }).click();
    await one.setInputFiles('#data-file', { name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
    await one.waitForFunction(() => /Backup brought in/.test(document.querySelector('.toasts').textContent));
    same(await one.evaluate(() => window.ghostLap.store.state.log.get('t_bad').steps), [{ name: 'Label tubes', ms: 60_000 }], 'the imported task');
    same(await one.evaluate(() => [...window.ghostLap.store.state.log.keys()].sort()), ['f_odd', 't_bad', 't_odd'], 'the entries brought in (those of impossible size are not)');
    await drawsEverywhere(one, 'after importing the backup');
    await finishes(one, 'after importing the backup');
    await until(two, () => window.ghostLap.store.state.log.has('t_bad') && window.ghostLap.store.state.habits.has('h_x'), null, 10000);
    await saved(one);
    const reached = Object.keys(await serverDocs(one, ALICE));
    ok(!reached.includes(week(nanos)) && !JSON.stringify(await serverItems(one, ALICE)).includes('f_big'), `nothing of impossible size reached the account (${reached.join(', ')})`);
    await two.reload();
    await two.waitForFunction(() => window.ghostLap);
    await until(two, () => !window.ghostLap.store.loading && window.ghostLap.store.state.log.has('t_bad'), null, 10000);
    await two.bringToFront();
    ok(await two.locator('#task-desc').count(), 'the second device draws its Run screen after a reload');
    await drawsEverywhere(two, 'second device, after the import reached it');
    await finishes(two, 'second device, after the import reached it');
    await ctx2.close();
  });

  await check('8h. backup inside the artifact: "a save prompt is already open" is reported as that, and only a view that cannot save files gets the copy instead', async () => {
    const ctx = await newContext();
    const exportWith = async (device, downloads) => {
      const page = await open(ctx, { device, uid: ALICE, downloads });
      await saved(page);
      // The clipboard, watched: what the page copies ends up in window.__copied.
      await page.evaluate(() => {
        window.__copied = null;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } } });
      });
      await page.getByRole('button', { name: 'Progress', exact: true }).click();
      await page.click('#data-export');
      await page.waitForFunction(() => document.querySelector('.toasts').textContent.trim().length > 0);
      const toast = (await page.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const copied = await page.evaluate(() => window.__copied);
      const asked = await page.evaluate(() => window.__mock.saved.length);
      await page.close();
      return { toast, copied, asked };
    };
    // rate_limited is what a second tap on Export gets while the first prompt is still open.
    const busy = await exportWith('d1', 'rate_limited');
    ok(/already waiting for your answer/.test(busy.toast) && !/cannot save files/.test(busy.toast), `toast after downloads.save() rejected with rate_limited: "${busy.toast}"`);
    same(busy.copied, null, 'copied to the clipboard after rate_limited');
    same(busy.asked, 1, 'downloads.save() calls (no retry by itself)');
    // The view cannot save files: the backup is copied instead, and the toast says so.
    for (const code of ['unavailable', 'not_granted', 'host_unavailable']) {
      const res = await exportWith('d2', code);
      ok(/cannot save files, so the backup was copied/.test(res.toast), `toast after ${code}: "${res.toast}"`);
      ok(res.copied && JSON.parse(res.copied).app === 'ghost-lap', `${code}: the backup text is on the clipboard`);
    }
    // Any other refusal: said plainly, and the clipboard is left alone.
    for (const code of ['bad_request', 'too_large', 'capability_disabled', 'a_code_from_the_future']) {
      const res = await exportWith('d3', code);
      ok(/could not be saved from this view/.test(res.toast) && !/cannot save files/.test(res.toast), `toast after ${code}: "${res.toast}"`);
      same(res.copied, null, `copied to the clipboard after ${code}`);
    }
    const no = await exportWith('d4', 'declined');
    ok(/Nothing was saved/.test(no.toast) && no.copied === null, `declined: "${no.toast}"`);
    await ctx.close();
  });

  await check('8i. a screen that cannot be drawn leaves the header, the tabs and the other screens usable, says so, and gets a fresh try when the tab changes', async () => {
    const ctx = await newContext();
    const page = await open(ctx, null);
    await addTask(page, 'Before it broke');
    ok(await page.locator('#task-desc').count(), 'precondition: the Run screen is drawn');
    // Something the checks on the way in never let through, put straight into memory.
    await page.evaluate(() => {
      const st = window.ghostLap.store.state;
      const now = Date.now();
      st.active = { ...st.active, task: { id: 't_broken', desc: 'Broken', start: now - 60_000, pausedAt: null, pausedMs: 0, target: null, steps: [null], lapAt: 0 }, taskU: now };
      st.rev++;
      window.ghostLap.store.commit([]);
    });
    await page.waitForSelector('#screen-error');
    same((await page.locator('#screen-error').innerText()).replace(/\s+/g, ' ').trim(), 'This screen could not be drawn. Your data is kept. You can export a backup from Progress.', 'the notice on the Run tab');
    ok(await page.locator('header .brand').count() && (await page.locator('nav.tabs button').count()) === 4, 'the header and the four tabs are still there');
    // The other tabs work, and the backup can be exported.
    await page.getByRole('button', { name: 'Boards', exact: true }).click();
    ok(/tasks by kind/i.test(await page.locator('main').innerText()) && !(await page.locator('#screen-error').count()), 'Boards is drawn');
    await page.getByRole('button', { name: 'Habits', exact: true }).click();
    ok(await page.locator('#habit-add').count(), 'Habits is drawn');
    await page.getByRole('button', { name: 'Progress', exact: true }).click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#data-export')]);
    ok(/^ghost-lap-backup-/.test(download.suggestedFilename()), 'a backup can still be exported from Progress');
    // Back on Run it is tried again, and still cannot be drawn.
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForSelector('#screen-error');
    // Once the cause is gone, changing tab and coming back draws it.
    await page.evaluate(() => window.ghostLap.actions.discard('task'));
    await page.getByRole('button', { name: 'Habits', exact: true }).click();
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForSelector('#task-desc');
    ok(!(await page.locator('#screen-error').count()), 'the notice is gone once the screen can be drawn');
    ok(page.errors.length > 0 && page.errors.every((e) => /Cannot read properties of null/.test(e)), `the error is still reported to the console (${[...new Set(page.errors)].join(' | ').slice(0, 200)})`);

    // An entry that cannot be opened: the card is not shown, the page says so, and everything else goes on.
    page.errors.length = 0;
    await page.evaluate(() => {
      const st = window.ghostLap.store.state;
      const now = Date.now();
      st.log.set('t_sheet', { id: 't_sheet', kind: 'task', desc: 'Opens badly', start: now - 50 * 60_000, end: now - 40 * 60_000, ms: 10 * 60_000, pausedMs: 0, target: { ms: 9 * 60_000, basis: 'ghost', ghostDesc: 'x', ghostDay: 5 }, u: now });
      st.rev++;
      window.ghostLap.store.commit([]);
    });
    await page.getByRole('button', { name: 'Boards', exact: true }).click();
    await page.locator('button.row', { hasText: 'Opens badly' }).first().click();
    await page.waitForFunction(() => /could not be opened/.test(document.querySelector('.toasts').textContent));
    same((await page.locator('.toasts .toast').last().innerText()).replace(/\s+/g, ' ').trim(), 'That could not be opened. Your data is kept.', 'the toast');
    ok(!(await page.locator('#result').count()) && !(await page.locator('#screen-error').count()), 'no card, and the Boards screen is still drawn');
    await page.locator('button.row', { hasText: 'Before it broke' }).first().click();
    await page.waitForSelector('#result');
    const card = await page.locator('#result').innerText();
    ok(/before it broke/i.test(card), `another entry opens as usual ("${card.replace(/\s+/g, ' ').slice(0, 80)}")`);
    await ctx.close();
  });

  // A page still running an earlier version takes these records as they are, and writes its own
  // copy back whenever the stored one differs. The page of this version must not answer that:
  // the two would rewrite one document for ever.
  await check('8j. a repair is not written back by itself: beside a page of an earlier version that keeps putting its own copy back, nothing is written while nothing changes', async () => {
    const now = Date.now();
    const col = `data/users/${ALICE}`;
    const base = { kind: 'task', start: now - 200 * MIN, end: now - 170 * MIN, ms: 30 * MIN, pausedMs: 0, u: now - 170 * MIN };
    // A target as an earlier version stored it (it names a past entry, without its day), a run with
    // its times in nanoseconds, and a well-formed entry.
    const dayless = { ...base, id: 't_dayless', desc: 'Read econ chapter 3', target: { ms: 25 * MIN, basis: 'ghost', ghostDesc: 'Read econ' } };
    const nanos = { id: 'f_ns', kind: 'focus', start: now * 1e6, end: (now + 25 * MIN) * 1e6, ms: 25 * MIN, note: '', why: '', target: null, u: now };
    const fine = { ...base, id: 't_fine', desc: 'Read econ chapter 4', target: null };
    const weekId = `log-w${Math.floor((base.start + 3 * 86_400_000) / (7 * 86_400_000))}`;
    const original = { v: 1, items: [dayless, nanos, fine] };
    const timer = { id: 't_old_run', desc: 'Lab notes', start: now - 10 * MIN, pausedAt: null, pausedMs: 0, target: { ms: 20 * MIN, basis: 'ghost', ghostDesc: 'Lab notes' } };
    const active = { v: 1, task: timer, taskU: now - 10 * MIN, focus: null, focusU: 0 };
    const ctx = await newContext();
    await ctx.addInitScript(([col, docs]) => {
      if (window.localStorage.getItem('planted')) return;
      window.localStorage.setItem('planted', '1');
      for (const [id, body] of Object.entries(docs)) window.localStorage.setItem(`mockdb:${col}/${id}`, JSON.stringify(body));
    }, [col, { [weekId]: original, active }]);
    const page = await open(ctx, { device: 'new', uid: ALICE });
    await until(page, () => window.ghostLap.store.state.log.has('t_dayless') && Boolean(window.ghostLap.store.state.active.task), null, 10000);
    await saved(page);
    // The earlier page, played by hand: it writes straight into the store, as its set() would.
    const earlier = await ctx.newPage();
    await earlier.goto(BASE);
    const putBack = (id, body) => earlier.evaluate(([key, json]) => window.localStorage.setItem(key, json), [`mockdb:${col}/${id}`, JSON.stringify(body)]);
    const writes = () => page.evaluate(() => window.__mock.sets.map((s) => s.id));
    const stored = async (id) => (await serverDocs(page, ALICE))[id];

    await wait(2500);
    same(await writes(), [], 'writes by this page with nothing changed');
    same([await stored(weekId), await stored('active')], [original, active], 'the stored documents');
    const held = await page.evaluate(() => { const st = window.ghostLap.store.state; return { target: st.log.get('t_dayless').target, timerTarget: st.active.task.target, ids: [...st.log.keys()].sort() }; });
    same(held, { target: null, timerTarget: null, ids: ['t_dayless', 't_fine'] }, 'what this page holds: the repaired entry and timer, and not the run of impossible times');
    same((await status(page)).state, 'saved', 'the status');

    // A change made here goes out once, with the repaired entry beside it.
    await page.evaluate(() => window.ghostLap.actions.patchRec('t_fine', { desc: 'Read econ chapter 4, twice' }));
    await page.evaluate(() => window.ghostLap.actions.renameTask('Lab notes, tidy'));
    await until(page, () => window.__mock.sets.filter((s) => s.result === 'ok').length === 2, null, 10000);
    await saved(page);
    const mine = await stored(weekId);
    same(mine.items.map((r) => r.id).sort(), ['t_dayless', 't_fine'], 'the week as this page saved it');
    same(mine.items.find((r) => r.id === 't_dayless').target, null, 'the repaired entry in it');

    // The earlier page takes the change, and puts its own copies back beside it: the entry and the
    // timer with the targets it holds, and the run this page left out. Three times over.
    const theirWeek = { v: 1, items: [dayless, nanos, mine.items.find((r) => r.id === 't_fine')] };
    const theirActive = { ...(await stored('active')), task: { ...(await stored('active')).task, target: timer.target } };
    for (let round = 1; round <= 3; round++) {
      await putBack(weekId, theirWeek);
      await putBack('active', theirActive);
      await wait(2000);
      same((await writes()).sort(), [weekId, 'active'].sort(), `round ${round}: writes by this page (the two it made for its own change, and none in answer)`);
      same([await stored(weekId), await stored('active')], [theirWeek, theirActive], `round ${round}: the stored documents stay as the earlier page left them`);
      same((await status(page)).state, 'saved', `round ${round}: the status`);
    }
    const after = await page.evaluate(() => { const st = window.ghostLap.store.state; return { target: st.log.get('t_dayless').target, timerTarget: st.active.task.target, desc: st.log.get('t_fine').desc, timer: st.active.task.desc, ids: [...st.log.keys()].sort() }; });
    same(after, { target: null, timerTarget: null, desc: 'Read econ chapter 4, twice', timer: 'Lab notes, tidy', ids: ['t_dayless', 't_fine'] }, 'what this page holds at the end');
    same(page.errors, [], 'console errors');
    await ctx.close();
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- run

(async () => {
  if (!fs.existsSync(DIST)) {
    console.error(`FAIL  ${DIST} is missing: run "npm run build" first`);
    process.exit(1);
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(DIST));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();

  try {
    await localOnly();
    await twoDevices();
    await ownerChange();
    await ownerWindow();
    await failingWrites();
    await staleDevice();
    await backups();
  } finally {
    await browser.close();
    server.close();
  }

  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`\nsync test: ${count('PASS')} passed, ${count('FAIL')} failed, ${count('BUG')} known defects reproduced${count('FIXED') ? `, ${count('FIXED')} no longer reproduce` : ''}${count('SKIP') ? `, ${count('SKIP')} probes skipped` : ''}`);
  process.exit(count('FAIL') ? 1 : 0);
})().catch((e) => {
  console.error('FAIL  sync test crashed:', e);
  process.exit(1);
});
