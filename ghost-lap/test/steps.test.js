// Steps: breaking a task into parts that are timed one by one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSteps, newSteps, currentIndex, stepCounts, completeStep, skipStep, backStep, addStep, noteStep, closeSteps,
  stepUsuals, timeLeft, lastStepsFor, plannedMs, MAX_STEPS,
} from '../src/core/steps.js';
import { beatTarget, stepsTarget, difficulty, targetSource } from '../src/core/targets.js';
import { emptyState, putRec } from '../src/core/model.js';
import { taskResult } from '../src/core/result.js';
import { findFor, totals } from '../src/core/game.js';
import { similarTo } from '../src/core/similarity.js';

const MIN = 60_000;
const T0 = new Date(2026, 10, 18, 14, 0).getTime();

test('parseSteps strips list markers but keeps numbers that belong to the step', () => {
  const got = parseSteps(
    ['1. Thaw reagents on ice', '2) Master mix', '- [ ] Aliquot 18 µL', '* Add 1.5 µL primer', 'Step 4: Add polymerase last', '1.5 mL tubes: label', '-20 C freezer: return stocks', '', '   ', '(3) Run thermocycler'].join('\n'),
  );
  assert.deepEqual(got, [
    'Thaw reagents on ice', 'Master mix', 'Aliquot 18 µL', 'Add 1.5 µL primer', 'Add polymerase last', '1.5 mL tubes: label', '-20 C freezer: return stocks', 'Run thermocycler',
  ]);
});

test('parseSteps handles empty input, Windows line ends and the step limit', () => {
  assert.deepEqual(parseSteps(''), []);
  assert.deepEqual(parseSteps(null), []);
  assert.deepEqual(parseSteps('a\r\nb\r\n'), ['a', 'b']);
  assert.equal(parseSteps(Array.from({ length: 200 }, (_, i) => `step ${i}x`).join('\n')).length, MAX_STEPS);
});

test('moving through steps records the active time spent on each', () => {
  let t = { steps: newSteps(['A', 'B', 'C']), lapAt: 0 };
  assert.equal(currentIndex(t.steps), 0);
  t = completeStep(t, 5 * MIN, T0);
  assert.equal(t.steps[0].ms, 5 * MIN);
  assert.equal(t.steps[0].at, T0);
  assert.equal(currentIndex(t.steps), 1);
  t = completeStep(t, 12 * MIN, T0 + 1);
  assert.equal(t.steps[1].ms, 7 * MIN);
  t = completeStep(t, 13 * MIN, T0 + 2);
  assert.equal(currentIndex(t.steps), -1);
  assert.deepEqual(stepCounts(t.steps), { total: 3, done: 3, skipped: 0, left: 0 });
  assert.equal(t.steps.reduce((s, x) => s + x.ms, 0), 13 * MIN, 'step times add up to the task time');
  assert.equal(completeStep(t, 20 * MIN), t, 'nothing left to close');
});

test('a skipped step passes its time to the next one', () => {
  let t = { steps: newSteps(['A', 'B', 'C']), lapAt: 0 };
  t = completeStep(t, 4 * MIN);
  t = skipStep(t);
  assert.equal(t.steps[1].skip, 1);
  assert.equal(t.steps[1].ms, null);
  t = completeStep(t, 10 * MIN);
  assert.equal(t.steps[2].ms, 6 * MIN);
  assert.deepEqual(stepCounts(t.steps), { total: 3, done: 2, skipped: 1, left: 0 });
});

test('backStep undoes the last close or skip and puts the time back', () => {
  let t = { steps: newSteps(['A', 'B', 'C']), lapAt: 0 };
  assert.equal(backStep(t), t, 'nothing to undo at the start');
  t = completeStep(t, 4 * MIN);
  t = completeStep(t, 9 * MIN);
  t = backStep(t);
  assert.equal(currentIndex(t.steps), 1);
  assert.equal(t.steps[1].ms, null);
  assert.equal(t.lapAt, 4 * MIN);
  t = skipStep(t);
  t = backStep(t);
  assert.equal(currentIndex(t.steps), 1);
  assert.ok(!('skip' in t.steps[1]));
  t = completeStep(t, 9 * MIN);
  assert.equal(t.steps[1].ms, 5 * MIN);
});

test('addStep, noteStep and closeSteps', () => {
  let t = { steps: newSteps(['A', 'B']), lapAt: 0 };
  t = addStep(t, '  A2  ', 'next');
  assert.deepEqual(t.steps.map((s) => s.name), ['A', 'A2', 'B']);
  t = addStep(t, 'Z');
  assert.equal(t.steps[3].name, 'Z');
  assert.equal(addStep(t, '   '), t);
  t = noteStep(t, 0, 'lot 42');
  assert.equal(t.steps[0].note, 'lot 42');
  t = noteStep(t, 0, '');
  assert.ok(!('note' in t.steps[0]));
  t = completeStep(t, 3 * MIN);
  const closed = closeSteps(t, 8 * MIN, T0);
  assert.equal(closed[1].ms, 5 * MIN, 'the step in progress is closed with its time');
  assert.equal(closed[2].ms, null, 'later steps are not reached');
});

test('plannedMs reads a duration written in the step name', () => {
  assert.equal(plannedMs('Incubate 30 min at 37 C'), 30 * MIN);
  assert.equal(plannedMs('Spin 2 x 5 min'), 10 * MIN);
  assert.equal(plannedMs('1 h 30 min blocking'), 90 * MIN);
  assert.equal(plannedMs('Rest 45 seconds'), 45_000);
  assert.equal(plannedMs('Heat 2 min then cool 5 min'), 2 * MIN, 'only the first duration');
  for (const none of ['Add 1.5 mL buffer', 'Run at 120 V', 'Label 8 tubes', '5 M NaCl 200 mL', '', null]) {
    assert.equal(plannedMs(none), 0, String(none));
  }
});

test('stepUsuals and timeLeft draw on earlier runs of the same steps', () => {
  const earlier = [
    { end: 1, steps: [{ name: 'Thaw', ms: 5 * MIN }, { name: 'Mix', ms: 8 * MIN }] },
    { end: 2, steps: [{ name: 'thaw', ms: 7 * MIN }, { name: 'Mix', ms: null, skip: 1 }] },
    { end: 3, steps: [{ name: 'THAW ', ms: 6 * MIN }] },
  ];
  const steps = newSteps(['Thaw', 'Mix', 'Incubate 10 min', 'Image']);
  const u = stepUsuals(steps, earlier);
  assert.deepEqual(u[0], { n: 3, medianMs: 6 * MIN, lastMs: 6 * MIN });
  assert.equal(u[1].n, 1);
  assert.equal(u[2].n, 0);
  const left = timeLeft(steps, u, 2 * MIN);
  assert.equal(left.of, 4);
  assert.equal(left.known, 3, 'two from earlier runs, one from the name');
  assert.equal(left.ms, 4 * MIN + 8 * MIN + 10 * MIN);
});

test('lastStepsFor offers the steps of the most recent closely matching task', () => {
  const mk = (id, desc, day, steps) => ({ id, kind: 'task', desc, start: T0 + day * 86_400_000, end: T0 + day * 86_400_000 + 30 * MIN, ms: 30 * MIN, steps });
  const list = [
    mk('a', 'PCR setup', 0, newSteps(['Old 1', 'Old 2'])),
    mk('b', 'PCR setup', 2, newSteps(['Thaw', 'Mix', 'Load'])),
    mk('c', 'Read econ chapter', 3, newSteps(['Skim', 'Notes'])),
    mk('d', 'PCR setup', 4, undefined),
  ];
  const got = lastStepsFor('pcr setup', list);
  assert.deepEqual(got.names, ['Thaw', 'Mix', 'Load']);
  assert.equal(got.from.id, 'b');
  assert.equal(lastStepsFor('Write essay', list), null);
});

test('a task with steps is not raced', () => {
  const rec = { id: 't1', kind: 'task', desc: 'PCR setup', start: T0, end: T0 + 30 * MIN, ms: 30 * MIN, target: stepsTarget(), steps: [{ name: 'A', ms: 30 * MIN }] };
  assert.equal(beatTarget(rec), null, 'neither a win nor a miss');
  assert.equal(difficulty([rec, rec, rec]), difficulty([]), 'does not move later targets');
  assert.doesNotMatch(targetSource(stepsTarget(), '2026-11-18'), /beat|faster|record/i);
});

test('the result card for a task with steps counts steps and never ranks speed', () => {
  const st = emptyState();
  const mk = (i, ms, steps) => ({ id: `t${i}`, kind: 'task', desc: 'PCR setup', start: T0 + i * 86_400_000, end: T0 + i * 86_400_000 + ms, ms, pausedMs: 0, target: stepsTarget(), steps });
  for (let i = 0; i < 5; i++) putRec(st, mk(i, (40 + i) * MIN, [{ name: 'Thaw', ms: 10 * MIN }, { name: 'Mix', ms: (30 + i) * MIN }]), T0 + i);
  // The quickest of them all, with every step done.
  const fast = mk(6, 20 * MIN, [{ name: 'Thaw', ms: 8 * MIN }, { name: 'Mix', ms: 12 * MIN }]);
  const before = totals(st);
  putRec(st, fast, T0 + 10);
  const res = taskResult(st, fast);
  assert.equal(res.outcome, 'steps');
  assert.equal(res.compare, 'All 2 steps done.');
  assert.equal(res.rank, '', 'no "fastest of" line');
  assert.match(res.usual, /usually take you/);
  assert.equal(res.steps.usuals[0].n, 5);
  const find = findFor(st, fast, { before, away: 0, firstToday: false, similar: similarTo(fast.desc, [...st.log.values()], { excludeId: fast.id }) });
  assert.ok(!find || !/fastest|record/i.test(find.text), `no speed record for careful work, got ${find && find.text}`);

  // Finished early: some steps not reached.
  const part = mk(7, 9 * MIN, [{ name: 'Thaw', ms: 9 * MIN }, { name: 'Mix', ms: null }]);
  putRec(st, part, T0 + 11);
  assert.equal(taskResult(st, part).compare, '1 of 2 steps done.');
  const allSkipped = mk(8, 5 * MIN, [{ name: 'Thaw', ms: null, skip: 1 }]);
  putRec(st, allSkipped, T0 + 12);
  assert.doesNotMatch(taskResult(st, allSkipped).compare, /\b0 of/, 'never a zero count');
});
