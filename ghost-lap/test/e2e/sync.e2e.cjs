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
  const mock = {
    cfg,
    ctl,
    down: Boolean(cfg.down), // this device cannot reach the store
    fail: cfg.fail || null, // { code, onlyNew, ids, times }; code "hang" = never answered, "slow" = answered after { ms }
    listenError: cfg.listenError || null, // new listeners end with this code
    sets: [], // every set() call: { id, t, result }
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
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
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
            rec.result = 'ok';
            notify(colPath, latency);
            resolve();
          }, latency);
        });
      },
      get() {
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (mock.down) return reject(err('unavailable'));
            const json = rawGet.call(window.localStorage, key);
            const body = json === null ? undefined : freeze(JSON.parse(json));
            return resolve(Object.freeze({ id, exists: json !== null, data: () => body, metadata: Object.freeze({ fromCache: false, hasPendingWrites: false }) }));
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
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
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
    same({ ...after, status: 0 }, { ...before, status: 0 }, 'state after the reload');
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
    const before = await A.evaluate(() => window.__mock.sets.length) + await B.evaluate(() => window.__mock.sets.length);
    await wait(2500);
    const after = await A.evaluate(() => window.__mock.sets.length) + await B.evaluate(() => window.__mock.sets.length);
    same(after, before, 'set() calls while both devices are idle (a write loop would show here)');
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
    await slowCtx.close();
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

  await bug(
    '3c. account: a timer handed to a device whose clock differs must keep its length',
    'the running time is the stopping device\'s clock minus the start written by the other device\'s clock. When that start lies in this device\'s future, model.js timerStart() counts from the moment this device first saw the timer instead, so opening the second device and finishing there still discards the task as "Under 20 seconds" (and a reload starts the count again); with a smaller difference the length is simply off by it (2 minutes ahead: a 5 minute task is saved as 3)',
    async () => {
      const skewCtx = await newContext();
      const fast = await open(skewCtx, { device: 'dA', uid: ALICE, skewMs: 10 * MIN });
      const right = await open(skewCtx, { device: 'dB', uid: ALICE });
      await saved(fast);
      await fast.evaluate(() => window.ghostLap.actions.startTask('Essay draft', {}, Date.now() - 5 * 60_000));
      await until(right, () => Boolean(window.ghostLap.store.state.active.task));
      await right.bringToFront();
      await right.click('#task-finish');
      await wait(500);
      const toast = (await right.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      const recs = (await summary(right)).tasks;
      await skewCtx.close();
      ok(recs.length === 1 && Math.abs(recs[0].ms - 5 * MIN) < 30_000, `a task started 5 minutes ago on the other device: ${recs.length ? `saved as ${Math.round(recs[0].ms / 1000)} s` : `not saved, toast "${toast}"`}`);
    },
  );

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

  await bug(
    '6f. after sign-out, the last signed-in person\'s data must not be drawn for, or changed by, whoever opens the page',
    'persist.js adoptLocal(null): when the viewer cannot be identified (signed out, or user.id() is null) the copy of the person who used the browser last is loaded, drawn and saved to, against the rule at the top of the file ("One person\'s copy is never drawn for ... another"). The status reads "Saved in this browser on this device only" with no word that nobody is signed in. Whatever the unidentified visitor does goes into that person\'s copy and is uploaded the next time they sign in here, "Erase everything" included',
    async () => {
      const ctx = await newContext();
      const alice = await open(ctx, { device: 'shared', uid: ALICE });
      await addHabit(alice, "Alice's habit");
      const t = await addTask(alice, "Alice's private task");
      await saved(alice);
      await wait(400);
      await alice.close();
      // Alice has signed out. Somebody opens the page.
      const visitor = await open(ctx, { device: 'shared', signedOut: true });
      await until(visitor, () => !window.ghostLap.store.loading && window.ghostLap.store.status.state !== 'starting', null, 12000);
      await wait(300);
      const shown = /Alice's habit/.test(await visitor.locator('body').innerText());
      const st = await status(visitor);
      await visitor.evaluate(() => window.ghostLap.actions.eraseAll());
      await wait(500);
      await visitor.close();
      // Alice signs in again on this browser.
      const back = await open(ctx, { device: 'shared', uid: ALICE });
      await saved(back);
      await wait(1500);
      const kept = (await serverItems(back, ALICE)).some((r) => r.id === t);
      await ctx.close();
      const problems = [];
      if (shown) problems.push(`a signed-out visitor is shown Alice's habit and tasks (status ${JSON.stringify(st)})`);
      if (!kept) problems.push("the visitor's \"Erase everything\" emptied Alice's account store when she signed in again");
      ok(problems.length === 0, problems.join('; '));
    },
  );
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
    await wait(3000);
    const later = await page.evaluate(() => window.__mock.sets.length);
    ok(later - sets <= 4, `a write that cannot succeed is not retried in a loop (${later - sets} more set() calls in 3 s of doing nothing)`);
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
    const sets = await page.evaluate(() => window.__mock.sets.length);
    const run = await addFocus(page);
    await page.fill('#task-desc', 'Still works');
    await page.click('#task-start');
    await page.waitForSelector('#task-finish');
    await wait(1200);
    same(await page.evaluate(() => window.__mock.sets.length), sets, 'set() calls after access was lost');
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
    same(await page.evaluate(() => window.__mock.sets.length), 0, 'set() calls after the listener was revoked');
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
      for (let i = 0; i < 10; i++) {
        await page.clock.runFor(60_000);
        const n = await page.evaluate(([t0, i]) => window.__mock.sets.filter((s) => s.t >= t0 + i * 60_000 && s.t < t0 + (i + 1) * 60_000).length, [t0, i]);
        perMinute.push(n);
        if (n > 400) break;
      }
      const docs = await page.evaluate(() => new Set(window.__mock.sets.map((s) => s.id)).size);
      await ctx.close();
      // Backed off to "once a minute" (the comment in persist.js), a minute
      // after the first holds one or two tries per document.
      const worst = Math.max(...perMinute.slice(1));
      ok(worst <= docs * 3, `${docs} unsent documents; set() calls in each minute offline: ${perMinute.join(', ')}${worst > 400 ? ' (stopped there)' : ''}`);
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
      await wait(5000);
      const n2 = await page.evaluate(() => window.__mock.sets.length);
      await ctx.close();
      ok(n2 - n1 <= 4, `${n2 - n1} more set() calls in 5 s of doing nothing, all refused with quota_exceeded`);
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

  await bug(
    '9d. a device that was asleep must not overwrite what another device wrote meanwhile',
    'writes wait for the listener only after it has reported an ERROR. A listener that has merely gone quiet (asleep, offline: per the db contract it "may hear nothing, not even an error") still counts as live, so the first change after waking is written from the old copy 100-500 ms later, and set() replaces whole documents: the other device\'s records and its running timer disappear from the account until that device is opened again (persist.js flush(): gate is `live`, which only an error callback clears)',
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
    },
  );

  await bug(
    '9e. account mode, browser storage blocked: an ordinary change that reaches the account must not raise "Saving problem"',
    'persist.js refreshStatus(): with no usable local storage (the usual case for a framed page when the browser blocks third-party storage) every change is "unsent" for the moment its write is in flight, so the status goes to "problem" and the red "Saving problem" chip flashes in the header on every tap, although the write succeeds a moment later',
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
    },
  );

  await bug(
    '9f. signed in: the check made on opening (should targets be eased?) must look at the person\'s data',
    'ui/app.jsx runs dipChange() once, when the app is first drawn. Inside the viewer the signed-in person\'s copy is now loaded only after claude.use() and user.id() answer (persist.js: loading), so that one check sees an empty state and the "dip:on" flag is not set on opening; it is set only after the first finished timer or habit tick. The same page opened outside the viewer sets it on opening',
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
    },
  );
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

  await bug(
    '8g. one malformed entry in a backup file, the local copy or the account store must not stop the app from drawing',
    'model.js validLog(), validTimer() and validHabit() check only a few top-level fields, so an entry whose inner list holds a null (steps of a task or of the running timer, sched of a habit) is taken in, saved and sent to the account. The screens then throw on it and, with no error boundary, the page stays empty on every load on every device that receives it. The comment above the validators says an unusable record is ignored "so that one bad entry cannot break saving"',
    async () => {
      const now = Date.now();
      const week = (r) => `log-w${Math.floor((r.start + 3 * 86_400_000) / (7 * 86_400_000))}`;
      const done = { id: 't_bad', kind: 'task', desc: 'PCR setup', start: now - 90 * MIN, end: now - 60 * MIN, ms: 30 * MIN, pausedMs: 0, target: null, u: now - 60 * MIN, steps: [null, { name: 'Label tubes', ms: 60_000 }] };
      const cases = {
        'a finished task whose steps hold a null': { [week(done)]: { v: 1, items: [done] } },
        'a running task whose steps hold a null': { active: { v: 1, task: { id: 't_run', desc: 'PCR setup', start: now - 10 * MIN, pausedAt: null, pausedMs: 0, target: null, steps: [null], lapAt: 0 }, taskU: now, focus: null, focusU: 0 } },
        'a habit whose schedule holds a null': { meta: { v: 1, habits: [{ id: 'h_x', name: 'Gym', days: [true, true, true, true, true, true, true], created: now - 20 * 86_400_000, order: 0, archived: false, sched: [null], u: now }], settings: {}, settingsU: 0, flags: {}, plan: null, planU: 0 } },
      };
      const broken = [];
      for (const [name, docs] of Object.entries(cases)) {
        const { ctx, page } = await openWithStoredCopy(JSON.stringify({ app: 'ghost-lap', v: 1, docs }));
        await wait(800);
        const taken = await page.evaluate(() => { const st = window.ghostLap.store.state; return st.log.size + st.habits.size + (st.active.task ? 1 : 0); });
        const drawn = (await page.locator('#task-desc, #task-finish, #step-next').count()) > 0;
        if (taken && !drawn) broken.push(`${name} (${[...new Set(page.errors)][0] || 'no page error'})`);
        await ctx.close();
      }
      ok(broken.length === 0, `the Run screen is empty on every load after the stored copy held: ${broken.join('; ')}`);
    },
  );

  await bug(
    '8h. backup inside the artifact: "a save prompt is already open" must not be reported as "this view cannot save files"',
    'files.js saveTextFile() turns every downloads error except "declined" into "unavailable", and progress.jsx then copies the whole backup to the clipboard (or fails to) and says the view cannot save files. rate_limited is what a second tap on Export gets while the host\'s confirmation from the first tap is still open',
    async () => {
      const ctx = await newContext();
      const page = await open(ctx, { device: 'dA', uid: ALICE, downloads: 'rate_limited' });
      await saved(page);
      await page.getByRole('button', { name: 'Progress', exact: true }).click();
      await page.click('#data-export');
      await page.waitForFunction(() => document.querySelector('.toasts').textContent.trim().length > 0);
      const toast = (await page.locator('.toasts').innerText()).replace(/\s+/g, ' ').trim();
      await ctx.close();
      ok(!/cannot save files/.test(toast), `toast after downloads.save() rejected with rate_limited: "${toast}"`);
    },
  );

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
