// Small facts kept on this device only (not synced): when the app was last
// on screen, and recent opens that led to nothing being started.

const KEY_SEEN = 'ghost-lap:v1:seen';
const KEY_OPENS = 'ghost-lap:v1:opens';
const KEY_LEFT = 'ghost-lap:v1:left';
const KEY_PREFS = 'ghost-lap:v1:prefs';

const read = (key, fallback) => {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key, value) => {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: these are conveniences only */
  }
};

/** A small preference kept on this device, such as whether a section is open. */
export function pref(name, fallback) {
  const all = read(KEY_PREFS, {});
  return all && name in all ? all[name] : fallback;
}

export function setPref(name, value) {
  write(KEY_PREFS, { ...read(KEY_PREFS, {}), [name]: value });
}

let seenBefore = read(KEY_SEEN, 0);

/**
 * When the app was last on screen before this visit. Used as the suggested
 * end time for a timer that was left running.
 */
export function lastSeenBefore() {
  return seenBefore;
}

/**
 * The end time first suggested for a timer that was left running, by timer
 * id. It is kept so that a later visit offers the same time again: by then
 * "when the app was last on screen" is the earlier visit that asked, which
 * says nothing about when the work stopped.
 */
export function leftAt(id) {
  const at = read(KEY_LEFT, {})[id];
  return typeof at === 'number' ? at : 0;
}

export function keepLeftAt(id, at) {
  const all = read(KEY_LEFT, {});
  if (all[id] === at) return;
  const next = Object.fromEntries(Object.entries(all).slice(-5));
  next[id] = at;
  write(KEY_LEFT, next);
}

function stampSeen() {
  if (document.visibilityState === 'visible') write(KEY_SEEN, Date.now());
}

/** Note that the app was opened (page load, or back on screen after a while). */
function noteOpen() {
  const now = Date.now();
  const opens = read(KEY_OPENS, []).filter((o) => now - o.at < 72 * 3600_000);
  const last = opens[opens.length - 1];
  if (last && now - last.at < 10 * 60_000) return;
  opens.push({ at: now, acted: false });
  write(KEY_OPENS, opens.slice(-12));
}

/** Note that something was started or checked: the latest open led somewhere. */
export function noteAction() {
  const opens = read(KEY_OPENS, []);
  if (opens.length && !opens[opens.length - 1].acted) {
    opens[opens.length - 1].acted = true;
    write(KEY_OPENS, opens);
  }
}

/**
 * True when the app has been opened three or more times in the last three
 * days without anything being started within ten minutes of opening. The
 * current visit only counts once it is ten minutes old.
 */
export function hovering(now = Date.now()) {
  const opens = read(KEY_OPENS, []).filter((o) => now - o.at < 72 * 3600_000);
  return opens.filter((o) => !o.acted && now - o.at >= 10 * 60_000).length >= 3;
}

export function startDeviceTracking() {
  seenBefore = read(KEY_SEEN, 0);
  noteOpen();
  stampSeen();
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      write(KEY_SEEN, hiddenAt);
    } else {
      if (hiddenAt && Date.now() - hiddenAt > 5 * 60_000) {
        seenBefore = hiddenAt;
        noteOpen();
      }
      stampSeen();
    }
  });
  setInterval(stampSeen, 30_000);
}
