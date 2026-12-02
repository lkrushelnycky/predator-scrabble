// Date and duration helpers. Everything that asks "which day is this?" goes
// through dayKey(), so the whole app agrees on one definition of a day.
//
// A day rolls over at 04:00 local time, not midnight. A session that ends at
// 01:30 belongs to the day the person is still living in, and a habit checked
// off after midnight lands on the day it was done for.

export const ROLLOVER_HOUR = 4;
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

const pad = (n) => String(n).padStart(2, '0');

/**
 * Local day key 'YYYY-MM-DD' for a timestamp, using the 04:00 rollover.
 * It works from the wall-clock hour, not by subtracting four hours, so the
 * rollover stays at 04:00 on the days the clocks change.
 */
export function dayKey(ts) {
  const d = new Date(ts);
  if (d.getHours() < ROLLOVER_HOUR) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The calendar date of a timestamp, 'YYYY-MM-DD', with no 04:00 rollover.
 * This is the date to print beside a clock time: 01:30 on Thursday is
 * Thursday's 01:30, even though the app files it under Wednesday.
 */
export function calDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The day key of a timestamp for a clock `tzo` minutes behind UTC (the
 * value Date.getTimezoneOffset() gives), with the same 04:00 rollover.
 * Used to move a record's stored day when its end is edited on a device in
 * another time zone than the one that saved it.
 */
export function dayKeyAt(ts, tzo) {
  const d = new Date(ts - tzo * MIN);
  if (d.getUTCHours() < ROLLOVER_HOUR) d.setUTCDate(d.getUTCDate() - 1);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * The day a finished record belongs to. Records carry the day they were
 * saved on (`day`), worked out on the device that saved them, so a run that
 * ended late on a Monday in New York is still Monday's when the log is read
 * in London. Older records have none and fall back to their end time read
 * on this device's clock.
 */
export function dayOf(rec) {
  return typeof rec.day === 'string' && rec.day.length === 10 ? rec.day : dayKey(rec.end);
}

/** Date at local noon of a day key. Noon keeps arithmetic clear of DST edges. */
export function dayDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

/** Day key n days after (or before, if negative) the given key. */
export function addDays(key, n) {
  const d = dayDate(key);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Whole days from key a to key b (positive when b is later). */
export function daysBetween(a, b) {
  return Math.round((dayDate(b) - dayDate(a)) / DAY);
}

/** Weekday of a day key: 0 = Sunday ... 6 = Saturday. */
export function weekdayOf(key) {
  return dayDate(key).getDay();
}

/** Key of the Monday that starts the week containing the given day. */
export function weekStart(key) {
  const wd = weekdayOf(key);
  return addDays(key, -((wd + 6) % 7));
}

/** 'YYYY-MM' of a day key. */
export function monthOf(key) {
  return key.slice(0, 7);
}

/** The n day keys ending at `endKey`, oldest first. */
export function lastDays(endKey, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(addDays(endKey, -i));
  return out;
}

/** Timestamp at which the given day begins (04:00 local). */
export function dayStartTs(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, ROLLOVER_HOUR, 0, 0, 0).getTime();
}

/** Stopwatch text: 0:07, 18:42, 1:02:33. */
export function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Short words: 45 s, 18 min, 1 h 5 min. Rounded to the nearest minute. */
export function words(ms) {
  const value = Math.max(0, ms);
  if (value < 59_500) return `${Math.round(value / 1000)} s`;
  const mins = Math.max(1, Math.round(value / MIN));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Signed stopwatch difference: +2:10 or −0:45 (true minus sign). Under a second either way reads +0:00. */
export function signedClock(ms) {
  if (Math.abs(ms) < 1000) return '+0:00';
  return (ms < 0 ? '\u2212' : '+') + clock(Math.abs(ms));
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WD_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const weekdayName = (i) => WEEKDAYS[i];
export const weekdayShort = (i) => WD_SHORT[i];

/** How a past day reads relative to today: today, yesterday, last Tuesday, 12 Nov. */
export function relDay(key, todayKey) {
  const diff = daysBetween(key, todayKey);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff > 1 && diff < 7) return WEEKDAYS[weekdayOf(key)];
  if (diff >= 7 && diff < 14) return `last ${WEEKDAYS[weekdayOf(key)]}`;
  const d = dayDate(key);
  const sameYear = d.getFullYear() === dayDate(todayKey).getFullYear();
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${sameYear ? '' : ' ' + d.getFullYear()}`;
}

/** Compact date for lists: 'Tue 12 Nov'. */
export function shortDate(key) {
  const d = dayDate(key);
  return `${WD_SHORT[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** Wall-clock time of a timestamp: 14:05. */
export function timeOfDay(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
