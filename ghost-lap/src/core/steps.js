// Steps: breaking one task into smaller parts that are timed one by one.
//
// A task can carry an ordered list of steps: the stages of a protocol, or
// the parts of a larger piece of work. While the task runs, exactly one step
// is current. "Next step" closes it, records how long it took, and moves on,
// so the screen always shows where you are and what is left.
//
// A task with steps is not raced. Work that has to be checked and done in a
// controlled way should not be hurried by a clock to beat, so it gets no
// target and no "fastest" records. Each step shows its usual time, from
// earlier runs of the same step, as information only.
//
// A step is { name, ms, at, skip, note }:
//   ms    active time spent on it, in milliseconds; null until it is done
//   at    the clock time at which it was closed (for the lab notebook)
//   skip  1 if it was skipped on purpose (ms stays null)
//   note  free text (an observation, a deviation, a lot number)
//
// A duration written in a step's name ("Incubate 30 min", "Spin 2 x 5 min")
// is read as the planned length of that step. It is shown beside the step's
// clock and marked when reached. It is not an alarm: the page cannot ring
// when it is closed.
// On a running task, `lapAt` is the task's active time at which the current
// step began. All functions here return new objects and change nothing.

import { normalize, similarTo, STRONG_MATCH } from './similarity.js';
import { median } from './stats.js';

export const MAX_STEPS = 60;
export const MAX_STEP_NAME = 120;

/**
 * Turn pasted or typed text into step names: one per line, with list
 * markers removed ("1.", "2)", "-", "*", "[ ]", "Step 3:").
 */
export function parseSteps(text) {
  // A marker only counts when a space follows it, so "1.5 mL tubes" and
  // "-20 C freezer" keep their numbers.
  const marker = /^\s*(?:[-*\u2022\u2013\u2014]+|\[[ xX]?\]|\(?\d{1,3}[.):]|step\s+\d{1,3}\s*[.):-]?)\s+/i;
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const name = raw
      .replace(marker, '')
      .replace(marker, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_STEP_NAME);
    if (name) out.push(name);
    if (out.length >= MAX_STEPS) break;
  }
  return out;
}

/** Fresh, untimed steps from a list of names. */
export function newSteps(names) {
  return names.slice(0, MAX_STEPS).map((name) => ({ name: String(name).slice(0, MAX_STEP_NAME), ms: null }));
}

const open = (s) => s.ms === null && !s.skip;

/** Index of the step in progress, or -1 when every step is done or skipped. */
export function currentIndex(steps) {
  return steps ? steps.findIndex(open) : -1;
}

/** Counts for a list of steps: { total, done, skipped, left }. */
export function stepCounts(steps) {
  const total = steps ? steps.length : 0;
  const done = steps ? steps.filter((s) => s.ms !== null).length : 0;
  const skipped = steps ? steps.filter((s) => s.skip).length : 0;
  return { total, done, skipped, left: total - done - skipped };
}

/** The key under which a step is matched with the same step in earlier runs. */
export function stepKey(name) {
  return normalize(name);
}

// ------------------------------------------------------------------ changes to a running task
// `task` is the running task ({ steps, lapAt, ... }); `activeMs` its active
// time now. Each returns the changed task, or the same task if nothing
// applies.

/** Close the current step and move to the next. `at` is the clock time. */
export function completeStep(task, activeMs, at = Date.now()) {
  const i = currentIndex(task.steps);
  if (i < 0) return task;
  const lapAt = task.lapAt || 0;
  const steps = task.steps.map((s, k) => (k === i ? { ...s, ms: Math.max(0, Math.round(activeMs - lapAt)), at } : s));
  return { ...task, steps, lapAt: Math.max(lapAt, activeMs) };
}

/** Skip the current step. Time already spent on it goes to the next one. */
export function skipStep(task) {
  const i = currentIndex(task.steps);
  if (i < 0) return task;
  return { ...task, steps: task.steps.map((s, k) => (k === i ? { ...s, skip: 1 } : s)) };
}

/**
 * Undo the last "Next step" or "Skip": that step becomes current again and
 * the time recorded for it goes back on its clock.
 */
export function backStep(task) {
  const steps = task.steps || [];
  const cur = currentIndex(steps);
  const i = (cur < 0 ? steps.length : cur) - 1;
  if (i < 0) return task;
  const s = steps[i];
  const next = steps.map((x, k) => {
    if (k !== i) return x;
    const { skip, at, ...rest } = x;
    return { ...rest, ms: null };
  });
  return { ...task, steps: next, lapAt: s.ms !== null ? Math.max(0, (task.lapAt || 0) - s.ms) : task.lapAt || 0 };
}

/** Add a step: right after the current one ('next') or at the end. */
export function addStep(task, name, where = 'end') {
  const text = String(name || '').replace(/\s+/g, ' ').trim().slice(0, MAX_STEP_NAME);
  const steps = task.steps || [];
  if (!text || steps.length >= MAX_STEPS) return task;
  const cur = currentIndex(steps);
  const at = where === 'next' && cur >= 0 ? cur + 1 : steps.length;
  return { ...task, steps: [...steps.slice(0, at), { name: text, ms: null }, ...steps.slice(at)], lapAt: task.lapAt || 0 };
}

/** Set or clear the note on a step. */
export function noteStep(task, index, note) {
  const text = String(note || '').trim().slice(0, 500);
  return {
    ...task,
    steps: task.steps.map((s, k) => {
      if (k !== index) return s;
      const { note: _old, ...rest } = s;
      return text ? { ...rest, note: text } : rest;
    }),
  };
}

/**
 * The steps as they are saved when the task finishes: the step in progress
 * is closed with its time; steps after it stay untimed ("not reached").
 */
export function closeSteps(task, activeMs, at = Date.now()) {
  return completeStep(task, activeMs, at).steps;
}

// ------------------------------------------------------------------ planned durations

const UNIT_MS = { h: 3_600_000, min: 60_000, s: 1000 };
const unitOf = (u) => (/^h/i.test(u) ? 'h' : /^m/i.test(u) ? 'min' : 's');
const DURATION = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|seconds?|secs?|s)\b/gi;

/**
 * The length of time named in a step ("Incubate 30 min" -> 30 minutes,
 * "1 h 30 min" -> 90 minutes, "Wash 3 x 5 min" -> 15 minutes), in
 * milliseconds, or 0 when the name gives none.
 */
export function plannedMs(name) {
  const text = String(name || '');
  let total = 0;
  let lastEnd = -1;
  let m;
  DURATION.lastIndex = 0;
  while ((m = DURATION.exec(text))) {
    // Only durations written together count ("1 h 30 min"); a second one
    // further along the name is a different thing.
    if (lastEnd >= 0 && m.index - lastEnd > 2) break;
    let ms = Number(m[1]) * UNIT_MS[unitOf(m[2])];
    if (lastEnd < 0) {
      const times = text.slice(0, m.index).match(/(\d+)\s*[x\u00d7]\s*$/i);
      if (times) ms *= Number(times[1]);
    }
    total += ms;
    lastEnd = m.index + m[0].length;
  }
  return total > 0 && total <= 24 * 3_600_000 ? Math.round(total) : 0;
}

// ------------------------------------------------------------------ usual times

/**
 * How long each step usually takes, from earlier tasks.
 *   steps      the steps to look up
 *   earlier    earlier finished tasks to draw on (similar tasks)
 * Returns one entry per step: { n, medianMs, lastMs }, n = 0 when the step
 * has not been timed before.
 */
export function stepUsuals(steps, earlier) {
  const byKey = new Map();
  for (const t of [...earlier].sort((a, b) => a.end - b.end)) {
    for (const s of t.steps || []) {
      if (s.ms === null || s.ms === undefined) continue;
      const k = stepKey(s.name);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(s.ms);
    }
  }
  return (steps || []).map((s) => {
    const times = byKey.get(stepKey(s.name)) || [];
    return { n: times.length, medianMs: times.length ? median(times) : 0, lastMs: times.length ? times[times.length - 1] : 0 };
  });
}

/**
 * Time left in the remaining steps, going by how long each took in earlier
 * runs, or by the time written in its name when it has not been run before.
 * Returns { ms, known, of }: `known` of the `of` remaining steps have such a
 * time. The step in progress counts for whatever is left of its own.
 */
export function timeLeft(steps, usuals, currentStepMs) {
  const cur = currentIndex(steps);
  if (cur < 0) return { ms: 0, known: 0, of: 0 };
  let ms = 0;
  let known = 0;
  let of = 0;
  for (let i = cur; i < steps.length; i++) {
    if (steps[i].skip || steps[i].ms !== null) continue;
    of++;
    const expect = usuals[i] && usuals[i].n ? usuals[i].medianMs : plannedMs(steps[i].name);
    if (!expect) continue;
    known++;
    ms += i === cur ? Math.max(0, expect - currentStepMs) : expect;
  }
  return { ms, known, of };
}

/**
 * The steps to offer for a task about to start: those of the most recent
 * closely matching task that had steps.
 * Returns { names, from } (from = that task) or null.
 */
export function lastStepsFor(desc, taskList, opts = {}) {
  const similar = similarTo(desc, taskList, { min: STRONG_MATCH, unlike: opts.unlike });
  const withSteps = similar.map((x) => x.task).filter((t) => Array.isArray(t.steps) && t.steps.length >= 2);
  if (!withSteps.length) return null;
  const from = withSteps.reduce((a, b) => (b.end > a.end ? b : a));
  return { names: from.steps.map((s) => s.name), from };
}
