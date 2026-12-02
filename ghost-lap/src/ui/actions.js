// Everything the person can do, as functions that change the state, save
// it, and return what the screen needs to show next.

import {
  newId, putRec, removeRec, putHabit, removeHabit, setCheck, setSettings, setFlag, stampFlag, setActive, setPlan,
  tasks, focusRuns, checkValue, taskElapsed, focusElapsed, timerStart, timerGuessed, timerPausedAt, pauseClockShift, wipeAll, activeHabits,
} from '../core/model.js';
import { dayKey, dayKeyAt, dayOf, addDays, daysBetween, weekStart, MIN, HOUR, DAY } from '../core/time.js';
import { taskTarget, focusTarget, shortStartTarget, stepsTarget, difficulty, recentRecord, slide, beatTarget, taskMarks, focusMarks } from '../core/targets.js';
import * as Steps from '../core/steps.js';
import { similarTo, unlikeKey } from '../core/similarity.js';
import {
  eased, comeback, totals, daysAway, findFor, bestSince, veryShort, dipChange, checkFeedback, lastWeekRecap, MIN_SAVED_MS, hasFlag,
} from '../core/game.js';
import { patternReady } from '../core/insights.js';
import { unlikeSet } from '../core/result.js';
import { addDemo, removeDemo } from '../core/demo.js';
import { quantile, withDueDays, withPause } from '../core/stats.js';
import { noteAction, hovering, lastSeenBefore, leftAt, keepLeftAt } from './device.js';
import { celebrate, sound, buzz } from './fx.js';

// No focus run is taken to have lasted longer than this without a break.
const FOCUS_MAX = 5 * HOUR;

// The day a record is filed under, and the saving device's offset from UTC
// (so the day can be moved correctly if the end is edited elsewhere).
const dayFields = (end) => ({ day: dayKey(end), tzo: new Date(end).getTimezoneOffset() });

export function createActions(store) {
  const S = () => store.state;

  const lastGhost = (list) => {
    const last = list[list.length - 1];
    return last && last.target ? last.target.ghostId : null;
  };

  /** What the focus button offers right now. */
  function offerFocus(now = Date.now()) {
    const runs = focusRuns(S());
    return focusTarget(runs, now, {
      p: difficulty(runs),
      eased: eased(S(), now),
      missRun: recentRecord(runs).missRun,
      back: comeback(S(), now),
      hover: !S().active.task && !S().active.focus && hovering(now),
      lastGhostId: lastGhost(runs),
    });
  }

  /**
   * What a task with this description would be offered: the target, and
   * `steps` ({ names, from }) when a closely matching earlier task was
   * broken into steps.
   */
  function offerTask(desc, now = Date.now()) {
    const list = tasks(S());
    const unlike = unlikeSet(S());
    const offer = taskTarget(desc, list, now, {
      p: difficulty(list),
      eased: eased(S(), now),
      slide: slide(list),
      unlike,
      lastGhostId: lastGhost(list),
    });
    return { ...offer, steps: Steps.lastStepsFor(desc, list, { unlike }) };
  }

  /** Marks for the running timers. */
  function marksFor(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return [];
    if (slot === 'focus') return focusMarks(focusRuns(S()), now, a.target, { eased: eased(S(), now) });
    const { pool } = offerTask(a.desc, now);
    return taskMarks(a.target, pool);
  }

  // How long a timer may run before the app asks whether it was left on.
  // A focus run: twice the longest run of the last 30 days, never under 45
  // minutes and never over four hours (so one very long run, real or not,
  // cannot switch the question off for the runs after it); with fewer than
  // three runs to go by, three hours. A run whose end was set by hand does
  // not raise the limit. A task: three times the slow end of its kind, and
  // never under four hours.
  function staleLimit(slot, now) {
    if (slot === 'focus') {
      const own = focusRuns(S()).filter((r) => !r.edited);
      const recent = own.filter((r) => now - r.end < 30 * DAY);
      const from = recent.length >= 3 ? recent : own;
      if (from.length < 3) return 3 * HOUR;
      return Math.min(4 * HOUR, Math.max(45 * MIN, 2 * from.reduce((m, r) => Math.max(m, r.ms), 0)));
    }
    const { pool } = offerTask(S().active.task.desc, now);
    const p90 = pool.length >= 3 ? quantile(pool.map((t) => t.ms), 0.9) : 0;
    return Math.max(4 * HOUR, 3 * p90);
  }

  // A timer that has run far longer than is plausible for this person. It
  // is shown as a small row asking when it really ended, and never blocks a
  // new start. A long run is not ranked or celebrated until that is answered.
  function isStale(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return false;
    if (slot === 'task' && a.pausedAt) return false;
    // "Still going" restarts the clock on this check, not on the timer.
    const since = a.confirmed ? now - a.confirmed : Infinity;
    const limit = staleLimit(slot, now);
    const ms = slot === 'focus' ? focusElapsed(a, now) : taskElapsed(a, now);
    // Past five hours a focus run is asked about whatever was answered before.
    if (slot === 'focus' && ms > FOCUS_MAX) return true;
    return ms > limit && since > limit;
  }

  /**
   * May a stale timer be saved as having run until now ("Just now", "Still
   * going")? Not a focus run of more than five hours: nobody holds one that
   * long, so only a real end time is taken for it.
   */
  function canEndNow(slot, now = Date.now()) {
    const a = S().active[slot];
    return Boolean(a) && (slot !== 'focus' || focusElapsed(a, now) <= FOCUS_MAX);
  }

  /**
   * The earliest end a stale timer may be given. A task that has been
   * paused is only known in total (so much paused, so much worked), not
   * minute by minute: an end before its last change cannot be worked out.
   */
  function earliestEnd(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return now;
    const began = timerStart(a, now);
    return slot === 'task' && (a.pausedMs || 0) > 0 ? Math.max(began, S().active.taskU || 0) : began;
  }

  /** When a running timer started, by this device's clock (for the screen). */
  function startedAt(slot, now = Date.now()) {
    const a = S().active[slot];
    return a ? timerStart(a, now) : 0;
  }

  /** The latest end a stale timer may be given by hand. */
  function latestEnd(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return now;
    return slot === 'focus' ? Math.min(now, timerStart(a, now) + FOCUS_MAX) : now;
  }

  /** "Still going": the timer is real; stop asking for a while. */
  function keepGoing(slot, now = Date.now()) {
    const a = S().active[slot];
    if (a) store.commit(setActive(S(), slot, { ...a, confirmed: now }, now));
  }

  /**
   * Put back a timer that was just discarded (Undo). With `replace`, also
   * when another has been started in its place since: that one goes.
   */
  function restoreActive(slot, a, now = Date.now(), replace = false) {
    if (a && (replace || !S().active[slot])) store.commit(setActive(S(), slot, a, now), { urgent: true });
  }

  /**
   * The end time to suggest for a stale timer: when the app was last on
   * screen, if the timer was still within its limit then. The first such
   * time is remembered on this device, so a second visit does not offer the
   * first visit (when the app was already asking) as the end. 0 when there
   * is nothing to go by.
   */
  function suggestedEnd(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return 0;
    // After "Still going", only times later than that answer make sense.
    // The start is read on this device's clock, like the time it was last
    // on screen.
    const began = timerStart(a, now);
    const base = a.confirmed || began;
    const limit = staleLimit(slot, now);
    // Nothing earlier than the timer's last change on any device (a pause,
    // a resume, a step): the time on screen here says nothing about a
    // timer that was worked on elsewhere afterwards. Two seconds of slack,
    // since the change and the screen going dark are noted a moment apart.
    const changed = (S().active[slot + 'U'] || 0) - 2000;
    // Was the timer still plausible at that time? That is judged on the
    // time it had really run by then (a task's pauses left out), or on the
    // time since "Still going".
    const ran = (t) => (a.confirmed ? t - a.confirmed : slot === 'task' ? t - began - (a.pausedMs || 0) : t - began);
    const fits = (t) => t > base + MIN && t >= changed && ran(t) <= limit;
    // This device's own memory of the first time it offered, then the time
    // the timer itself carries (when any device last had it on screen),
    // then when this device last had the app on screen.
    const kept = leftAt(a.id);
    if (fits(kept)) return kept;
    const pick = Math.max(...[a.seen || 0, lastSeenBefore()].filter(fits), 0);
    if (!pick) return 0;
    keepLeftAt(a.id, pick);
    return pick;
  }

  /**
   * The page is going off screen: each running timer notes the time, so
   * that if it is left on, any device can offer this as when it ended.
   * A timer already past its limit keeps the time it has.
   */
  function noteSeen(now = Date.now()) {
    const ids = [];
    for (const slot of ['task', 'focus']) {
      const a = S().active[slot];
      if (!a || (slot === 'task' && a.pausedAt) || isStale(slot, now)) continue;
      ids.push(...setActive(S(), slot, { ...a, seen: now }, now));
    }
    if (ids.length) store.commit(ids, { urgent: true });
    return ids.length > 0;
  }

  // A new start over an unresolved stale timer: the old one is closed at the
  // suggested time (no later than a stale timer may end), or dropped when
  // there is nothing to go by. A guessed length is not logged.
  // Returns { ids, dropped, closedId }.
  function closeOrDrop(slot, now) {
    const id = S().active[slot].id;
    const end = suggestedEnd(slot, now);
    if (!end) return { ids: setActive(S(), slot, null, now), dropped: true, closedId: null };
    return { ids: closeStale(slot, Math.min(end, latestEnd(slot, now)), now), dropped: false, closedId: id };
  }

  // ---------------------------------------------------------------- starting

  /**
   * Start a task.
   *   opts.target  the target to store (default: what offerTask gives)
   *   opts.steps   step names; a task with steps is not raced, so its
   *                target is replaced by the "no target" marker
   * Returns false if nothing was started; 'dropped' if it started and a
   * timer left running was dropped with nothing logged; { closed: record }
   * if it started and a timer left running was logged at its suggested end;
   * else true.
   */
  function startTask(desc, opts = {}, now = Date.now()) {
    const { target = null, steps = null } = opts;
    const text = String(desc || '').trim().slice(0, 200);
    if (!text) return false;
    const ids = [];
    let over = null;
    if (S().active.task) {
      if (!isStale('task', now)) return false;
      over = closeOrDrop('task', now);
      ids.push(...over.ids);
    }
    const names = Array.isArray(steps) ? steps.filter(Boolean) : [];
    const active = { id: newId('t', now), desc: text, start: now, pausedAt: null, pausedMs: 0 };
    if (names.length) {
      active.target = stepsTarget();
      active.steps = Steps.newSteps(names);
      active.lapAt = 0;
    } else {
      active.target = target || offerTask(text, now).target;
    }
    ids.push(...setActive(S(), 'task', active, now));
    if (S().plan && S().plan.desc === text) ids.push(...setPlan(S(), null, now));
    noteAction();
    sound('start');
    buzz('start');
    store.commit(ids, { urgent: true });
    return startResult(over);
  }

  const startResult = (over) => {
    if (!over) return true;
    if (over.dropped) return 'dropped';
    const closed = getRec(over.closedId);
    return closed ? { closed } : true;
  };

  /** Start a focus run. Returns as startTask does. */
  function startFocus(target, now = Date.now()) {
    const ids = [];
    let over = null;
    if (S().active.focus) {
      if (!isStale('focus', now)) return false;
      over = closeOrDrop('focus', now);
      ids.push(...over.ids);
    }
    const t = target || offerFocus(now).target;
    ids.push(...setActive(S(), 'focus', { id: newId('f', now), start: now, target: t }, now));
    noteAction();
    sound('start');
    buzz('start');
    store.commit(ids, { urgent: true });
    return startResult(over);
  }

  const startShortFocus = (now = Date.now()) => startFocus(shortStartTarget(), now);

  function pauseTask(now = Date.now()) {
    const a = S().active.task;
    if (!a || a.pausedAt) return;
    store.commit(setActive(S(), 'task', { ...a, pausedAt: now }, now), { urgent: true });
  }

  function resumeTask(now = Date.now()) {
    const a = S().active.task;
    if (!a || !a.pausedAt) return;
    const ids = setActive(S(), 'task', { ...a, pausedAt: null, pausedMs: (a.pausedMs || 0) + (now - a.pausedAt) }, now);
    // The pause was written by another device's clock and the two could not
    // be compared, so it reads as ending before it began. No pause is taken
    // off for it, and from here on the length is a guess.
    const b = S().active.task;
    if (b && (b.pausedMs || 0) < (a.pausedMs || 0)) ids.push(...setActive(S(), 'task', { ...b, pausedMs: a.pausedMs || 0, guess: 1 }, now));
    store.commit(ids, { urgent: true });
  }

  function renameTask(desc, now = Date.now()) {
    const a = S().active.task;
    const text = String(desc || '').trim().slice(0, 200);
    if (!a || !text || text === a.desc) return;
    store.commit(setActive(S(), 'task', { ...a, desc: text }, now));
  }

  // ---------------------------------------------------------------- steps

  // Apply a change from core/steps.js to the running task.
  function changeSteps(fn, now = Date.now(), urgent = false) {
    const a = S().active.task;
    if (!a) return false;
    const next = fn(a, taskElapsed(a, now));
    if (next === a) return false;
    store.commit(setActive(S(), 'task', next, now), { urgent });
    return true;
  }

  /** Close the current step and move to the next one. */
  let lastNext = 0;
  function nextStep(now = Date.now()) {
    // A double tap must not close two steps.
    if (now - lastNext < 700) return false;
    lastNext = now;
    const ok = changeSteps((a, ms) => Steps.completeStep(a, ms, now), now, true);
    if (ok) {
      noteAction();
      sound('tick');
      buzz('tick');
    }
    return ok;
  }
  const skipStep = (now = Date.now()) => changeSteps((a) => Steps.skipStep(a), now, true);
  const backStep = (now = Date.now()) => changeSteps((a) => Steps.backStep(a), now, true);
  const addStep = (name, where = 'end', now = Date.now()) => changeSteps((a) => Steps.addStep(a, name, where), now);
  const noteStep = (index, note, now = Date.now()) => changeSteps((a) => Steps.noteStep(a, index, note), now);

  /**
   * Break a running task into steps. Time already on the clock goes to the
   * first step. From here on the task is not raced.
   */
  function setSteps(names, now = Date.now()) {
    const list = (names || []).filter(Boolean);
    if (!list.length) return false;
    return changeSteps((a) => ({ ...a, steps: Steps.newSteps(list), lapAt: 0, target: stepsTarget() }), now);
  }

  function discard(slot, now = Date.now()) {
    if (!S().active[slot]) return;
    store.commit(setActive(S(), slot, null, now), { urgent: true });
  }

  // ---------------------------------------------------------------- finishing

  // Save a finished record, work out its find and any pattern, and return
  // what the result card needs.
  function saveFinished(given, now) {
    let rec = given;
    const st = S();
    const today = dayKey(now);
    const before = totals(st);
    // A task paused days ago and finished now is filed on the day it was
    // paused. What is said of today (the first timer back, the first of the
    // week) is not said of it.
    const ofToday = dayOf(rec) === today;
    const away = ofToday ? daysAway(st, now) : 0;
    const isEased = eased(st, now);
    const all = [...tasks(st), ...focusRuns(st)];
    const firstToday = ofToday && !all.some((r) => dayOf(r) === today && r.ms >= MIN_SAVED_MS);
    const firstThisWeek = ofToday && !all.some((r) => weekStart(dayOf(r)) === weekStart(today) && r.ms >= MIN_SAVED_MS);
    const ready = rec.ms >= MIN_SAVED_MS ? patternReady(st, now, { eased: isEased }) : null;
    const ids = new Set();
    const add = (list) => list.forEach((id) => ids.add(id));

    // Every similar task, not the best 30: a record find has to be true of them all.
    const similar = rec.kind === 'task' ? similarTo(rec.desc, tasks(st), { excludeId: rec.id, unlike: unlikeSet(st), limit: Infinity }) : [];
    // A task far quicker than any earlier one of its kind may have been
    // stopped early. It is saved, and held out of records and comparisons
    // until the person says which (see confirmShort).
    if (rec.kind === 'task' && !rec.steps && !rec.why && !rec.edited && veryShort(rec, similar)) rec = { ...rec, ask: 'short' };
    add(putRec(st, rec, now));
    const find = findFor(st, rec, { before, away, firstToday, similar, eased: isEased });
    let saved = rec;
    if (find || ready) {
      saved = { ...rec };
      if (find) saved.find = find;
      if (ready) saved.pattern = { id: ready.id, kind: ready.kind, text: ready.text, basis: ready.basis };
      add(putRec(st, saved, now));
    }
    if (ready) add(stampFlag(st, `pat:${ready.id}`, now));
    const change = dipChange(st, now);
    if (change) add(stampFlag(st, change === 'on' ? 'dip:on' : 'dip:off', now));

    // Last week in totals, on the first timer of a new week. Not on the
    // first timer back after days away: that card has enough to say, and
    // the week before an absence is rarely one to be shown.
    let recap = null;
    if (firstThisWeek && rec.ms >= MIN_SAVED_MS && away < 3) {
      const r = lastWeekRecap(st, now);
      if (r && !hasFlag(st, `recap:${r.monday}`)) {
        recap = r;
        add(setFlag(st, `recap:${r.monday}`, now));
      }
    }
    const won = saved.ask ? null : beatTarget(saved);
    const tier = Math.max(find ? find.tier : 0, won ? 1 : 0);
    return { ids: [...ids], rec: saved, tier, recap };
  }

  /**
   * Answer "finished, or stopped partway?" on a task that came in very
   * short. Finished: it joins the comparisons, and any record it sets is
   * worked out now. Returns the strength of the feedback given (0 when it
   * was stopped partway).
   */
  function confirmShort(id, finished, now = Date.now()) {
    const r = getRec(id);
    if (!r || r.ask !== 'short') return 0;
    const st = S();
    const { ask, ...rest } = r;
    if (!finished) {
      store.commit(putRec(st, { ...rest, why: 'partway' }, now));
      return 0;
    }
    let next = rest;
    const ids = putRec(st, next, now);
    // Only the speed record is worked out now, against the tasks that had
    // ended when this one did. Everything else a card can say (a milestone,
    // the week) was settled when it was saved.
    const earlier = tasks(st).filter((t) => t.id !== next.id && t.end <= next.end);
    const find = bestSince(st, next, similarTo(next.desc, earlier, { unlike: unlikeSet(st), limit: Infinity }));
    if (find && (!next.find || find.tier > next.find.tier)) {
      next = { ...next, find };
      ids.push(...putRec(st, next, now));
    }
    store.commit(ids, { urgent: true });
    const tier = Math.max(next.find ? next.find.tier : 0, beatTarget(next) ? 1 : 0);
    celebrate(tier);
    return tier;
  }

  /**
   * Finish the running task. Returns { rec, tier, recap } for the result
   * card. Under 20 seconds it is not saved unless `force` is given; the
   * return is then { tooShort: true, ms, undo } and the caller offers
   * "Save anyway".
   */
  function finishTask({ force = false, endAt = 0, now = Date.now() } = {}) {
    const a = S().active.task;
    if (!a) return null;
    // Start and pause are read on one clock (see model.js timerStart), and
    // then both are moved onto this device's, so the entry is filed by the
    // clock of the device that saved it.
    const shift = endAt ? 0 : pauseClockShift(a);
    const end = (endAt || timerPausedAt(a) || now) + shift;
    const start = timerStart(a, now) + shift;
    const ms = Math.max(0, end - start - (a.pausedMs || 0));
    const guessed = timerGuessed(a) || Boolean(a.guess);
    // A guessed length is a lower bound, so it is not thrown away for being short.
    if (ms < 20_000 && !force && !(guessed && ms >= 1000)) {
      store.commit(setActive(S(), 'task', null, now), { urgent: true });
      return { tooShort: true, ms, undo: a, start, end, guessed };
    }
    const rec = { id: a.id, kind: 'task', desc: a.desc, start, end, ...dayFields(end), ms, pausedMs: a.pausedMs || 0, target: a.target };
    if (a.steps && a.steps.length) {
      rec.steps = Steps.closeSteps(a, ms, end);
      // Finished with steps still to come: stopped partway, by the person's
      // own tap. It can be unmarked on the card.
      if (Steps.currentIndex(rec.steps) >= 0) rec.why = 'partway';
    }
    // A length that had to be guessed (the two devices' clocks disagree and
    // could not be compared) is tagged like any other corrected entry, and
    // left out of targets. One worked out from measured clocks is exact.
    if (endAt || guessed) rec.edited = 1;
    const out = saveFinished(rec, now);
    out.ids.push(...setActive(S(), 'task', null, now));
    noteAction();
    store.commit(out.ids, { urgent: true });
    celebrate(out.tier);
    return out;
  }

  /**
   * Stop the running focus run. Under two minutes it is not saved unless
   * `force` is given; returns { tooShort: true, ms } in that case.
   */
  function stopFocus({ force = false, endAt = 0, now = Date.now() } = {}) {
    const a = S().active.focus;
    if (!a) return null;
    const end = endAt || now;
    const start = timerStart(a, now);
    const ms = Math.max(0, end - start);
    const guessed = timerGuessed(a);
    if (ms < MIN_SAVED_MS && !force && !(guessed && ms >= 1000)) {
      store.commit(setActive(S(), 'focus', null, now), { urgent: true });
      return { tooShort: true, ms, undo: a, start, end, guessed };
    }
    const running = S().active.task;
    const rec = { id: a.id, kind: 'focus', start, end, ...dayFields(end), ms, note: running ? running.desc : '', why: '', target: a.target };
    if (endAt || guessed) rec.edited = 1;
    const out = saveFinished(rec, now);
    out.ids.push(...setActive(S(), 'focus', null, now));
    noteAction();
    store.commit(out.ids, { urgent: true });
    celebrate(out.tier);
    return out;
  }

  /**
   * Save a timer that was dropped for being very short ("Save anyway").
   * `from` is what finishTask or stopFocus returned with tooShort: the start
   * and end on this device's clock, and whether the length was a guess.
   */
  function saveShort(slot, a, ms, now = Date.now(), from = null) {
    const start = from && from.start ? from.start : a.start;
    const end = from && from.end ? from.end : start + ms + (slot === 'task' ? a.pausedMs || 0 : 0);
    const rec =
      slot === 'task'
        ? { id: a.id, kind: 'task', desc: a.desc, start, end, ms, pausedMs: a.pausedMs || 0, target: a.target }
        : { id: a.id, kind: 'focus', start, end, ms, note: '', why: '', target: a.target };
    if (from && from.guessed) rec.edited = 1;
    Object.assign(rec, dayFields(rec.end));
    if (slot === 'task' && a.steps && a.steps.length) rec.steps = Steps.closeSteps(a, ms, rec.end);
    const out = saveFinished(rec, now);
    store.commit(out.ids, { urgent: true });
    return out;
  }

  function closeStale(slot, endAt, now) {
    const a = S().active[slot];
    if (!a) return [];
    const start = timerStart(a, now);
    const end = Math.max(start + 1000, earliestEnd(slot, now), Math.min(endAt, now));
    const rec =
      slot === 'task'
        ? { id: a.id, kind: 'task', desc: a.desc, start, end, ms: Math.max(0, end - start - (a.pausedMs || 0)), pausedMs: a.pausedMs || 0, target: a.target, edited: 1 }
        : { id: a.id, kind: 'focus', start, end, ms: end - start, note: '', why: '', target: a.target, edited: 1 };
    Object.assign(rec, dayFields(end));
    if (slot === 'task' && a.steps && a.steps.length) rec.steps = Steps.closeSteps(a, rec.ms, end);
    return [...putRec(S(), rec, now), ...setActive(S(), slot, null, now)];
  }

  /** Answer the "when did this really end?" row. Returns the saved record. */
  function resolveStale(slot, endAt, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return null;
    store.commit(closeStale(slot, Math.min(endAt, latestEnd(slot, now)), now), { urgent: true });
    return getRec(a.id);
  }

  // ---------------------------------------------------------------- editing

  const getRec = (id) => {
    const r = S().log.get(id);
    return r && !r.del ? r : null;
  };

  /**
   * Mark what was different about a task. Marked as stopped partway, it is
   * left out of comparisons, so a speed record on its card goes too.
   */
  function setWhy(id, why, now = Date.now()) {
    const r = getRec(id);
    if (!r) return;
    const next = { ...r, why };
    if (why === 'partway' && r.find && (r.find.type === 'record' || r.find.type === 'since')) next.find = undefined;
    store.commit(putRec(S(), next, now));
  }

  function patchRec(id, patch, now = Date.now()) {
    const r = getRec(id);
    if (!r) return;
    store.commit(putRec(S(), { ...r, ...patch }, now));
  }

  /** Move a record's end earlier. Marks it as edited. */
  function shorten(id, newMs, now = Date.now()) {
    const r = getRec(id);
    if (!r) return;
    const ms = Math.max(1000, Math.min(r.ms, Math.round(newMs)));
    if (ms === r.ms) return;
    const end = r.end - (r.ms - ms);
    // A question still open on the card ("finished, or stopped partway?")
    // stays open.
    const next = { ...r, ms, end, edited: 1, find: undefined };
    // If the new end falls on an earlier day, the entry moves with it: on
    // the clock of the device that saved it, when that is known.
    if (r.day) next.day = typeof r.tzo === 'number' ? dayKeyAt(end, r.tzo) : addDays(r.day, -daysBetween(dayKey(end), dayKey(r.end)));
    // With steps, the time comes off the last step that was timed: that is
    // the one that was left running.
    if (Array.isArray(r.steps) && r.steps.length) {
      let cut = r.ms - ms;
      const steps = r.steps.map((x) => ({ ...x }));
      for (let i = steps.length - 1; i >= 0 && cut > 0; i--) {
        if (steps[i].ms === null) continue;
        const take = Math.min(cut, steps[i].ms);
        steps[i].ms -= take;
        cut -= take;
      }
      next.steps = steps;
    }
    store.commit(putRec(S(), next, now));
  }

  function deleteRec(id, now = Date.now()) {
    const r = getRec(id);
    if (!r) return null;
    store.commit(removeRec(S(), id, now));
    return r;
  }

  function restoreRec(rec, now = Date.now()) {
    store.commit(putRec(S(), rec, now));
  }

  /**
   * "These two are not the same kind of task." Returns false when the two
   * read as the same task word for word, in which case nothing is stored.
   */
  function markUnlike(descA, descB, now = Date.now()) {
    const key = unlikeKey(descA, descB);
    if (!key) return false;
    store.commit(stampFlag(S(), `unlike:${key}`, now));
    return true;
  }

  function queueNext(desc, now = Date.now()) {
    const text = String(desc || '').trim().slice(0, 200);
    store.commit(setPlan(S(), text ? { desc: text } : null, now));
  }

  // ---------------------------------------------------------------- habits

  /**
   * Set a habit's value for a day (0 clear, 1 done, 2 didn't apply).
   * Returns { tier, text } describing the change, for the toast.
   */
  function setHabitDay(habit, day, v, now = Date.now()) {
    const prev = checkValue(S(), habit.id, day);
    if (prev === v) return null;
    store.commit(setCheck(S(), habit.id, day, v, now));
    if (v === 1) {
      noteAction();
      const fb = checkFeedback(S(), habit, day, now);
      const change = dipChange(S(), now);
      if (change) store.commit(stampFlag(S(), change === 'on' ? 'dip:on' : 'dip:off', now));
      celebrate(fb.tier);
      return fb;
    }
    sound('tick');
    return { tier: 0, text: v === 2 ? `${habit.name}: marked as not applying that day. It is left out of your count.` : `${habit.name}: cleared.` };
  }

  /** Tap on a cell: nothing -> done -> didn't apply -> nothing. */
  function cycleHabitDay(habit, day, now = Date.now()) {
    const prev = checkValue(S(), habit.id, day);
    const next = prev === 0 ? 1 : prev === 1 ? 2 : 0;
    return { prev, ...setHabitDay(habit, day, next, now) };
  }

  function saveHabit(habit, now = Date.now()) {
    const existing = habit.id ? S().habits.get(habit.id) : null;
    // Deleted on another device while its editor was open here: there is
    // nothing left to change, and a deleted habit is not brought back.
    if (habit.id && (!existing || existing.del)) return null;
    let rec;
    if (existing) {
      // Changes to the due days and pauses take effect from today; the
      // boxes of earlier days stay as they were (see core/stats.js).
      const today = dayKey(now);
      const { days, archived, ...rest } = habit;
      rec = { ...existing, ...rest };
      if (Array.isArray(days)) rec = withDueDays(rec, days, today);
      if (typeof archived === 'boolean' && archived !== Boolean(existing.archived)) rec = withPause(rec, archived, today);
    } else {
      rec = { id: newId('h', now), created: now, order: activeHabits(S()).length, archived: false, ...habit };
    }
    store.commit(putHabit(S(), rec, now));
    return rec;
  }

  function deleteHabit(id, now = Date.now()) {
    store.commit(removeHabit(S(), id, now));
  }

  // ---------------------------------------------------------------- settings and data

  const setSetting = (patch) => store.commit(setSettings(S(), patch));
  const dismiss = (name) => store.commit(setFlag(S(), name));
  const loadDemo = () => store.commit(addDemo(S()));
  const clearDemo = () => store.commit(removeDemo(S()));
  const eraseAll = () => store.commit(wipeAll(S()), { urgent: true });

  return {
    offerFocus, offerTask, marksFor, isStale, suggestedEnd, canEndNow, earliestEnd, latestEnd, startedAt, noteSeen, keepGoing, restoreActive,
    startTask, startFocus, startShortFocus, pauseTask, resumeTask, renameTask, discard,
    nextStep, skipStep, backStep, addStep, noteStep, setSteps,
    finishTask, stopFocus, saveShort, resolveStale, confirmShort,
    getRec, patchRec, setWhy, shorten, deleteRec, restoreRec, markUnlike, queueNext,
    setHabitDay, cycleHabitDay, saveHabit, deleteHabit,
    setSetting, dismiss, loadDemo, clearDemo, eraseAll,
  };
}
