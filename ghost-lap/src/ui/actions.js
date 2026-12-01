// Everything the person can do, as functions that change the state, save
// it, and return what the screen needs to show next.

import {
  newId, putRec, removeRec, putHabit, removeHabit, setCheck, setSettings, setFlag, stampFlag, setActive, setPlan,
  tasks, focusRuns, checkValue, taskElapsed, focusElapsed, timerStart, wipeAll, activeHabits,
} from '../core/model.js';
import { dayKey, dayStartTs, weekStart, MIN, HOUR } from '../core/time.js';
import { taskTarget, focusTarget, shortStartTarget, stepsTarget, difficulty, recentRecord, beatTarget, taskMarks, focusMarks } from '../core/targets.js';
import * as Steps from '../core/steps.js';
import { similarTo, unlikeKey } from '../core/similarity.js';
import {
  eased, comeback, totals, daysAway, findFor, dipChange, checkFeedback, lastWeekRecap, MIN_SAVED_MS, hasFlag,
} from '../core/game.js';
import { patternReady } from '../core/insights.js';
import { unlikeSet } from '../core/result.js';
import { addDemo, removeDemo } from '../core/demo.js';
import { quantile, withDueDays, withPause } from '../core/stats.js';
import { noteAction, hovering, lastSeenBefore } from './device.js';
import { celebrate, sound, buzz } from './fx.js';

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
      missRun: recentRecord(list).missRun,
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

  // A timer left running far longer than is plausible. It is shown as a
  // small row asking when it really ended, and never blocks a new start.
  function isStale(slot, now = Date.now()) {
    const a = S().active[slot];
    if (!a) return false;
    // "Still going" restarts the clock on this check, not on the timer.
    const since = a.confirmed ? now - a.confirmed : Infinity;
    if (slot === 'focus') {
      const best = focusRuns(S()).reduce((m, r) => Math.max(m, r.ms), 0);
      const limit = Math.max(3 * HOUR, 2 * best);
      return focusElapsed(a, now) > limit && since > limit;
    }
    if (a.pausedAt) return false;
    const { pool } = offerTask(a.desc, now);
    const p90 = pool.length >= 3 ? quantile(pool.map((t) => t.ms), 0.9) : 0;
    const limit = Math.max(4 * HOUR, 3 * p90);
    return taskElapsed(a, now) > limit && since > limit;
  }

  /** "Still going": the timer is real; stop asking for a while. */
  function keepGoing(slot, now = Date.now()) {
    const a = S().active[slot];
    if (a) store.commit(setActive(S(), slot, { ...a, confirmed: now }, now));
  }

  /** Put back a timer that was just discarded (Undo). */
  function restoreActive(slot, a, now = Date.now()) {
    if (a && !S().active[slot]) store.commit(setActive(S(), slot, a, now), { urgent: true });
  }

  /** The end time to suggest for a stale timer: when the app was last on screen. */
  function suggestedEnd(slot) {
    const a = S().active[slot];
    if (!a) return 0;
    const seen = lastSeenBefore();
    return seen > a.start + MIN ? seen : 0;
  }

  // ---------------------------------------------------------------- starting

  /**
   * Start a task.
   *   opts.target  the target to store (default: what offerTask gives)
   *   opts.steps   step names; a task with steps is not raced, so its
   *                target is replaced by the "no target" marker
   */
  function startTask(desc, opts = {}, now = Date.now()) {
    const { target = null, steps = null } = opts;
    const text = String(desc || '').trim().slice(0, 200);
    if (!text) return false;
    const ids = [];
    if (S().active.task) {
      // Starting over an unresolved stale timer closes it at the suggested time.
      if (!isStale('task', now)) return false;
      ids.push(...closeStale('task', suggestedEnd('task') || S().active.task.start + MIN, now));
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
    return true;
  }

  function startFocus(target, now = Date.now()) {
    const ids = [];
    if (S().active.focus) {
      if (!isStale('focus', now)) return false;
      ids.push(...closeStale('focus', suggestedEnd('focus') || S().active.focus.start + MIN, now));
    }
    const t = target || offerFocus(now).target;
    ids.push(...setActive(S(), 'focus', { id: newId('f', now), start: now, target: t }, now));
    noteAction();
    sound('start');
    buzz('start');
    store.commit(ids, { urgent: true });
    return true;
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
    store.commit(setActive(S(), 'task', { ...a, pausedAt: null, pausedMs: (a.pausedMs || 0) + (now - a.pausedAt) }, now), { urgent: true });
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
  function saveFinished(rec, now) {
    const st = S();
    const today = dayKey(now);
    const before = totals(st);
    const away = daysAway(st, now);
    const isEased = eased(st, now);
    const all = [...tasks(st), ...focusRuns(st)];
    const firstToday = !all.some((r) => dayKey(r.end) === today && r.ms >= MIN_SAVED_MS);
    const firstThisWeek = !all.some((r) => r.end >= mondayStart(now) && r.ms >= MIN_SAVED_MS);
    const ready = rec.ms >= MIN_SAVED_MS ? patternReady(st, now, { eased: isEased }) : null;
    const ids = new Set();
    const add = (list) => list.forEach((id) => ids.add(id));

    add(putRec(st, rec, now));
    // Every similar task, not the best 30: a record find has to be true of them all.
    const similar = rec.kind === 'task' ? similarTo(rec.desc, tasks(st), { excludeId: rec.id, unlike: unlikeSet(st), limit: Infinity }) : [];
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

    let recap = null;
    if (firstThisWeek && rec.ms >= MIN_SAVED_MS) {
      const r = lastWeekRecap(st, now);
      if (r && !hasFlag(st, `recap:${r.monday}`)) {
        recap = r;
        add(setFlag(st, `recap:${r.monday}`, now));
      }
    }
    const won = beatTarget(saved);
    const tier = Math.max(find ? find.tier : 0, won ? 1 : 0);
    return { ids: [...ids], rec: saved, tier, recap };
  }

  const mondayStart = (now) => dayStartTs(weekStart(dayKey(now)));

  /**
   * Finish the running task. Returns { rec, tier, recap } for the result
   * card. Under 20 seconds it is not saved unless `force` is given; the
   * return is then { tooShort: true, ms, undo } and the caller offers
   * "Save anyway".
   */
  function finishTask({ force = false, endAt = 0, now = Date.now() } = {}) {
    const a = S().active.task;
    if (!a) return null;
    const end = endAt || a.pausedAt || now;
    // By this device's clock (see model.js timerStart).
    const start = timerStart(a);
    const ms = Math.max(0, end - start - (a.pausedMs || 0));
    if (ms < 20_000 && !force) {
      store.commit(setActive(S(), 'task', null, now), { urgent: true });
      return { tooShort: true, ms, undo: a };
    }
    const rec = { id: a.id, kind: 'task', desc: a.desc, start, end, ms, pausedMs: a.pausedMs || 0, target: a.target };
    if (a.steps && a.steps.length) rec.steps = Steps.closeSteps(a, ms, end);
    // A length worked out across two clocks is a best guess: tagged like
    // any other corrected entry, and left out of targets.
    if (endAt || start !== a.start) rec.edited = 1;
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
    const start = timerStart(a);
    const ms = Math.max(0, end - start);
    if (ms < MIN_SAVED_MS && !force) {
      store.commit(setActive(S(), 'focus', null, now), { urgent: true });
      return { tooShort: true, ms, undo: a };
    }
    const running = S().active.task;
    const rec = { id: a.id, kind: 'focus', start, end, ms, note: running ? running.desc : '', why: '', target: a.target };
    if (endAt || start !== a.start) rec.edited = 1;
    const out = saveFinished(rec, now);
    out.ids.push(...setActive(S(), 'focus', null, now));
    noteAction();
    store.commit(out.ids, { urgent: true });
    celebrate(out.tier);
    return out;
  }

  /** Save a timer that was dropped for being very short ("Save anyway"). */
  function saveShort(slot, a, ms, now = Date.now()) {
    const rec =
      slot === 'task'
        ? { id: a.id, kind: 'task', desc: a.desc, start: a.start, end: a.start + ms + (a.pausedMs || 0), ms, pausedMs: a.pausedMs || 0, target: a.target }
        : { id: a.id, kind: 'focus', start: a.start, end: a.start + ms, ms, note: '', why: '', target: a.target };
    if (slot === 'task' && a.steps && a.steps.length) rec.steps = Steps.closeSteps(a, ms, rec.end);
    const out = saveFinished(rec, now);
    store.commit(out.ids, { urgent: true });
    return out;
  }

  function closeStale(slot, endAt, now) {
    const a = S().active[slot];
    if (!a) return [];
    const end = Math.max(a.start + 1000, Math.min(endAt, now));
    const rec =
      slot === 'task'
        ? { id: a.id, kind: 'task', desc: a.desc, start: a.start, end, ms: Math.max(0, end - a.start - (a.pausedMs || 0)), pausedMs: a.pausedMs || 0, target: a.target, edited: 1 }
        : { id: a.id, kind: 'focus', start: a.start, end, ms: end - a.start, note: '', why: '', target: a.target, edited: 1 };
    if (slot === 'task' && a.steps && a.steps.length) rec.steps = Steps.closeSteps(a, rec.ms, end);
    return [...putRec(S(), rec, now), ...setActive(S(), slot, null, now)];
  }

  /** Answer the "when did this really end?" row. */
  function resolveStale(slot, endAt, now = Date.now()) {
    store.commit(closeStale(slot, endAt, now), { urgent: true });
  }

  // ---------------------------------------------------------------- editing

  const getRec = (id) => {
    const r = S().log.get(id);
    return r && !r.del ? r : null;
  };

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
    const next = { ...r, ms, end: r.end - (r.ms - ms), edited: 1, find: undefined };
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
    offerFocus, offerTask, marksFor, isStale, suggestedEnd, keepGoing, restoreActive,
    startTask, startFocus, startShortFocus, pauseTask, resumeTask, renameTask, discard,
    nextStep, skipStep, backStep, addStep, noteStep, setSteps,
    finishTask, stopFocus, saveShort, resolveStale,
    getRec, patchRec, shorten, deleteRec, restoreRec, markUnlike, queueNext,
    setHabitDay, cycleHabitDay, saveHabit, deleteHabit,
    setSetting, dismiss, loadDemo, clearDemo, eraseAll,
  };
}
