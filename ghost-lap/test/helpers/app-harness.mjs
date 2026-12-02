// Loads src/ui/actions.js in Node, so the actions can be tested the way the
// screens call them: with a fake store, a fake localStorage, a fake document
// and a clock that the test sets. Importing this file replaces Date.now for
// the whole process; node --test runs each test file in a process of its own.
const RealDate = Date;
let clockNow = RealDate.now();
export const setNow = (t) => { clockNow = t; };
export const getNow = () => clockNow;
Date.now = () => clockNow;

export const mem = new Map();
globalThis.window = {
  localStorage: {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  },
  matchMedia: () => ({ matches: true }),
  innerWidth: 400,
  innerHeight: 800,
};
const listeners = {};
globalThis.document = {
  visibilityState: 'visible',
  addEventListener: (n, f) => { (listeners[n] ||= []).push(f); },
  getElementById: () => null,
  documentElement: {},
};
globalThis.setInterval = () => 0;

const src = new URL('../../src/', import.meta.url).href;
export const model = await import(src + 'core/model.js');
export const time = await import(src + 'core/time.js');
export const game = await import(src + 'core/game.js');
export const targets = await import(src + 'core/targets.js');
export const result = await import(src + 'core/result.js');
export const similarity = await import(src + 'core/similarity.js');
export const stats = await import(src + 'core/stats.js');
export const steps = await import(src + 'core/steps.js');
export const rules = await import(src + 'core/rules.js');
export const demo = await import(src + 'core/demo.js');
export const device = await import(src + 'ui/device.js');
const { createActions } = await import(src + 'ui/actions.js');

/** Page hidden / shown, as the browser would report it. */
export function setVisible(visible) {
  globalThis.document.visibilityState = visible ? 'visible' : 'hidden';
  for (const f of listeners.visibilitychange || []) f();
}
/** A fresh page load at the current clock. */
export function pageLoad() {
  listeners.visibilitychange = [];
  globalThis.document.visibilityState = 'visible';
  device.startDeviceTracking();
}

export function makeApp(state = model.emptyState()) {
  const commits = [];
  const store = { state, commit: (ids, opts) => { commits.push({ ids, opts }); } };
  const actions = createActions(store);
  // main.jsx calls noteTimer whenever the state changes.
  const note = () => {
    model.noteTimer(store.state.active.task, clockNow);
    model.noteTimer(store.state.active.focus, clockNow);
  };
  return { store, actions, commits, note, get state() { return store.state; } };
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const at = (y, mo, d, h = 12, mi = 0, s = 0) => new RealDate(y, mo - 1, d, h, mi, s).getTime();
