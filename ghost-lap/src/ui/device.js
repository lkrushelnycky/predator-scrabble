// Small facts kept on this device only (not synced): when the app was last
// on screen, and recent opens that led to nothing being started.

const KEY_SEEN = 'ghost-lap:v1:seen';
const KEY_OPENS = 'ghost-lap:v1:opens';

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

let seenBefore = read(KEY_SEEN, 0);

/**
 * When the app was last on screen before this visit. Used as the suggested
 * end time for a timer that was left running.
 */
export function lastSeenBefore() {
  return seenBefore;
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
