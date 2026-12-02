// The actions (src/ui/actions.js), called the way the screens call them,
// through test/helpers/app-harness.mjs: a fake store, a fake localStorage
// and a clock the test sets. These are the cases where a rule only shows
// once several steps have happened in order: a timer left running, a task
// dropped early and answered later, a slide across every kind of task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, setNow, setVisible, pageLoad, at, MIN, HOUR, DAY, mem, model, time, game, targets, result, demo } from './helpers/app-harness.mjs';

const { tasks, focusRuns } = model;
const { beatTarget, targetSource } = targets;

/** A fresh app on a fresh device. */
function fresh(t0) {
  mem.clear();
  setNow(t0);
  pageLoad();
  return makeApp();
}
/** Type a task, take the offered target, finish it `minutes` later. */
function runTask(app, desc, minutes, startAt, opts = {}) {
  setNow(startAt);
  const offer = app.actions.offerTask(desc, startAt);
  app.actions.startTask(desc, { target: offer.target, ...opts }, startAt);
  app.note();
  const end = startAt + Math.round(minutes * MIN);
  setNow(end);
  return { offer, out: app.actions.finishTask({ now: end }) };
}
function runFocus(app, minutes, startAt) {
  setNow(startAt);
  const offer = app.actions.offerFocus(startAt);
  app.actions.startFocus(offer.target, startAt);
  app.note();
  const end = startAt + Math.round(minutes * MIN);
  setNow(end);
  return { offer, out: app.actions.stopFocus({ now: end }) };
}
/** Close the page at `from`, open it again at `to`. */
function away(from, to) {
  setNow(from);
  setVisible(false);
  setNow(to);
  pageLoad();
}

// ------------------------------------------------------------------ timers left running

test('a task paused for hours and then left running still offers the time it was last on screen', () => {
  const t0 = at(2026, 11, 16, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  A.startTask('Essay draft', {}, t0);
  app.note();
  setNow(at(2026, 11, 16, 10, 0));
  A.pauseTask(at(2026, 11, 16, 10, 0));
  away(at(2026, 11, 16, 10, 0), at(2026, 11, 16, 14, 0));
  A.resumeTask(at(2026, 11, 16, 14, 0));
  away(at(2026, 11, 16, 14, 30), at(2026, 11, 17, 9, 0));
  const now = at(2026, 11, 17, 9, 0);
  assert.equal(A.isStale('task', now), true);
  // Five and a half hours on the wall clock by 14:30, but 90 minutes of work.
  assert.equal(A.suggestedEnd('task', now), at(2026, 11, 16, 14, 30));
  // Starting something else closes it there instead of dropping it, and
  // says which entry it logged.
  const res = A.startTask('Reply to emails', {}, now);
  const [rec] = tasks(app.state);
  assert.deepEqual([rec.desc, rec.ms, rec.edited], ['Essay draft', 90 * MIN, 1]);
  assert.equal(res.closed.id, rec.id);
});

test('a focus run is asked about at twice the longest of the last 30 days, never under 45 minutes, never over four hours', () => {
  const t0 = at(2026, 11, 2, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (let i = 0; i < 3; i++) runFocus(app, 10 + i, t0 + i * DAY);
  const start = at(2026, 11, 6, 9, 0);
  setNow(start);
  A.startFocus(null, start);
  assert.equal(A.isStale('focus', start + 44 * MIN), false, 'twice 12 minutes is 24, but the limit is never under 45');
  assert.equal(A.isStale('focus', start + 46 * MIN), true);
  // "Still going" stops the question for another 45 minutes.
  A.keepGoing('focus', start + 46 * MIN);
  assert.equal(A.isStale('focus', start + 60 * MIN), false);
  assert.equal(A.isStale('focus', start + 92 * MIN), true);
  // A person whose runs are long: the limit stops at four hours.
  const long = fresh(t0);
  for (let i = 0; i < 3; i++) runFocus(long, 170, t0 + i * DAY);
  setNow(start);
  long.actions.startFocus(null, start);
  assert.equal(long.actions.isStale('focus', start + 239 * MIN), false);
  assert.equal(long.actions.isStale('focus', start + 241 * MIN), true);
});

test('a focus run of more than five hours cannot be saved as "just now", and its end is held to five hours', () => {
  const t0 = at(2026, 11, 2, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (let i = 0; i < 5; i++) runFocus(app, 4 + (i % 3), t0 + i * DAY);
  const start = at(2026, 11, 12, 13, 4);
  setNow(start);
  A.startFocus(null, start);
  app.note();
  away(start + 20_000, start + 22 * HOUR);
  const now = start + 22 * HOUR;
  assert.equal(A.isStale('focus', now), true);
  assert.equal(A.canEndNow('focus', now), false);
  assert.equal(A.latestEnd('focus', now), start + 5 * HOUR);
  const rec = A.resolveStale('focus', now, now); // "now" is asked for, five hours is given
  assert.deepEqual([rec.ms, rec.edited, rec.find], [5 * HOUR, 1, undefined]);
  // A plausible one can be: 100 minutes against recent runs of 4 to 6.
  const ok = fresh(t0);
  for (let i = 0; i < 5; i++) runFocus(ok, 4 + (i % 3), t0 + i * DAY);
  setNow(start);
  ok.actions.startFocus(null, start);
  assert.equal(ok.actions.isStale('focus', start + 100 * MIN), true);
  assert.equal(ok.actions.canEndNow('focus', start + 100 * MIN), true);
});

test('a new start over a left-running timer with nothing to go by drops it, and Undo puts it back', () => {
  const t0 = at(2026, 11, 2, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (let i = 0; i < 3; i++) runFocus(app, 10 + i, t0 + i * DAY);
  const start = at(2026, 11, 6, 9, 52);
  setNow(start);
  A.startFocus(null, start);
  app.note();
  const now = start + 47 * MIN; // the page never left the screen
  setNow(now);
  assert.equal(A.suggestedEnd('focus', now), 0);
  const old = app.state.active.focus;
  assert.equal(A.startFocus(null, now), 'dropped');
  assert.equal(focusRuns(app.state).length, 3, 'a guessed length is not logged');
  assert.notEqual(app.state.active.focus.id, old.id);
  A.restoreActive('focus', old, now + 2000, true);
  assert.equal(app.state.active.focus.id, old.id, 'the 47-minute run is back, in place of the new one');
  const out = A.stopFocus({ now: now + 3000 });
  assert.ok(out.rec.ms > 47 * MIN && !out.rec.edited);
});

test('the time first offered for a left-running timer is offered again on a later visit', () => {
  const t0 = at(2026, 11, 18, 14, 0);
  const app = fresh(t0);
  const A = app.actions;
  A.startFocus(null, t0);
  app.note();
  away(t0 + 13 * MIN, t0 + 9 * HOUR + 13 * MIN); // 23:13: the row is shown, nothing is tapped
  assert.equal(A.suggestedEnd('focus', t0 + 9 * HOUR + 13 * MIN), t0 + 13 * MIN);
  away(t0 + 9 * HOUR + 14 * MIN, t0 + 18 * HOUR + 13 * MIN); // 08:13 the next day
  const now = t0 + 18 * HOUR + 13 * MIN;
  assert.equal(A.suggestedEnd('focus', now), t0 + 13 * MIN, 'not 23:14, when the app was already asking');
  const res = A.startFocus(null, now);
  const [rec] = focusRuns(app.state);
  assert.deepEqual([rec.ms, rec.edited], [13 * MIN, 1]);
  assert.equal(res.closed.id, rec.id);
});

// ------------------------------------------------------------------ a task dropped early

/** Four ordinary runs of a kind, then one in a fraction of the time. */
function withShort(app, t0, minutes = 9) {
  [41, 43, 40, 44].forEach((m, i) => runTask(app, 'Stats problem set', m, t0 + i * DAY));
  return runTask(app, 'Stats problem set', minutes, t0 + 4 * DAY).out;
}

test('a very short task: nothing is celebrated, and each answer does what it says', () => {
  const t0 = at(2026, 11, 3, 10, 0);
  const a = fresh(t0);
  const short = withShort(a, t0);
  assert.equal(short.rec.ask, 'short');
  assert.equal(short.tier, short.rec.find ? short.rec.find.tier : 0, 'beating the target adds nothing while the question is open');
  assert.ok(!short.rec.find || short.rec.find.type !== 'record');
  assert.equal(a.actions.confirmShort(short.rec.id, false, t0 + 5 * DAY), 0);
  assert.deepEqual([a.actions.getRec(short.rec.id).why, a.actions.getRec(short.rec.id).ask], ['partway', undefined]);

  const b = fresh(t0);
  const again = withShort(b, t0);
  const tier = b.actions.confirmShort(again.rec.id, true, t0 + 5 * DAY);
  const rec = b.actions.getRec(again.rec.id);
  assert.equal(rec.ask, undefined);
  assert.deepEqual(rec.find, { type: 'record', tier: 2, text: 'Fastest of your 5 tasks of this kind.' });
  assert.equal(tier, 2);
});

test('answering "Finished" days later gives the speed record and nothing that belongs to another day', () => {
  const t0 = at(2026, 11, 3, 10, 0); // Tue 3 to Fri 6 Nov
  const app = fresh(t0);
  const A = app.actions;
  [41, 43, 40, 44].forEach((m, i) => runTask(app, 'Stats problem set', m, t0 + i * DAY));
  runFocus(app, 10, at(2026, 11, 12, 10, 0));
  runFocus(app, 10, at(2026, 11, 13, 10, 0));
  runFocus(app, 10, at(2026, 11, 13, 12, 0));
  // Monday: the short one, first entry of its week, left unanswered.
  const monday = runTask(app, 'Stats problem set', 15, at(2026, 11, 16, 10, 0)).out;
  assert.equal(monday.rec.ask, 'short');
  runFocus(app, 10, at(2026, 11, 17, 10, 0));
  const wed = runFocus(app, 10, at(2026, 11, 18, 10, 0)).out;
  assert.equal(wed.rec.find.type, 'week', 'Wednesday made the week');
  A.confirmShort(monday.rec.id, true, at(2026, 11, 20, 9, 0));
  const rec = A.getRec(monday.rec.id);
  assert.equal(rec.find.text, 'Fastest of your 5 tasks of this kind.');
  // The week of the 16th has one "week made", and it is Wednesday's.
  const weekFinds = [...tasks(app.state), ...focusRuns(app.state)].filter((r) => r.find && r.find.type === 'week' && r.end >= at(2026, 11, 16, 4, 0));
  assert.deepEqual(weekFinds.map((r) => r.id), [wed.rec.id]);
});

test('a later card stops saying "fastest" once an earlier, quicker task is confirmed as finished', () => {
  const t0 = at(2026, 11, 2, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  [40, 42, 44, 41, 45, 43].forEach((m, i) => runTask(app, 'Stats problem set', m, t0 + i * DAY));
  const held = runTask(app, 'Stats problem set', 12, t0 + 6 * DAY).out;
  const next = runTask(app, 'Stats problem set', 36, t0 + 7 * DAY).out;
  assert.equal(next.rec.find.text, 'Fastest of your 7 tasks of this kind.');
  assert.equal(result.taskResult(app.state, A.getRec(next.rec.id)).findStale, false);
  A.confirmShort(held.rec.id, true, t0 + 8 * DAY);
  const card = result.taskResult(app.state, A.getRec(next.rec.id));
  assert.equal(card.findStale, true, 'the stored find is no longer true and the card drops it');
  assert.equal(card.rank, '2nd fastest of your 8 similar tasks.');
});

test('marking a record-setting task as stopped partway takes the record off its card', () => {
  const t0 = at(2026, 11, 2, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  [40, 42, 44].forEach((m, i) => runTask(app, 'Stats problem set', m, t0 + i * DAY));
  const big = runTask(app, 'Stats problem set', 90, t0 + 3 * DAY).out;
  A.setWhy(big.rec.id, 'bigger');
  const quick = runTask(app, 'Stats problem set', 35, t0 + 4 * DAY).out;
  // Three compared tasks and this one: the find and the card give the same number.
  assert.equal(quick.rec.find.text, 'Fastest of your 4 tasks of this kind.');
  assert.equal(result.taskResult(app.state, A.getRec(quick.rec.id)).basis, '3 similar tasks since 2 Nov.');
  A.setWhy(quick.rec.id, 'partway');
  const rec = A.getRec(quick.rec.id);
  assert.equal(rec.find, undefined);
  assert.equal(result.taskResult(app.state, rec).compare, 'Stopped partway. Logged, and left out of comparisons.');
});

test('shortening a task whose card is still asking keeps the question, and an edited time is not ranked', () => {
  const t0 = at(2026, 11, 16, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  [30, 28, 32].forEach((m, i) => runTask(app, 'Write lab notes', m, t0 + i * DAY));
  const short = runTask(app, 'Write lab notes', 6, t0 + 3 * DAY).out;
  assert.equal(short.rec.ask, 'short');
  A.shorten(short.rec.id, 4 * MIN, t0 + 3 * DAY + HOUR);
  const rec = A.getRec(short.rec.id);
  assert.deepEqual([rec.ms, rec.edited, rec.ask], [4 * MIN, 1, 'short']);
  assert.equal(result.taskResult(app.state, rec).outcome, 'ask');
  // An ordinary task that is shortened: no "under the target", no rank.
  const plain = runTask(app, 'Write lab notes', 29, t0 + 4 * DAY).out;
  A.shorten(plain.rec.id, 20 * MIN, t0 + 4 * DAY + HOUR);
  const card = result.taskResult(app.state, A.getRec(plain.rec.id));
  assert.doesNotMatch(card.compare, /under the target/);
  assert.equal(card.rank, '');
});

test('a task with steps finished before its last steps is saved as stopped partway; finished on its last step it is not', () => {
  const t0 = at(2026, 11, 16, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  const steps = ['Thaw reagents', 'Mix', 'Load', 'Run'];
  setNow(t0);
  A.startTask('PCR setup', { steps }, t0);
  A.nextStep(t0 + 5 * MIN);
  const early = A.finishTask({ now: t0 + 9 * MIN });
  assert.equal(early.rec.why, 'partway');
  assert.equal(result.taskResult(app.state, early.rec).compare, '2 of 4 steps done. Stopped before the rest, so it is left out of comparisons.');
  const t1 = t0 + DAY;
  setNow(t1);
  A.startTask('PCR setup', { steps }, t1);
  for (let i = 1; i <= 3; i++) A.nextStep(t1 + i * 5 * MIN);
  const whole = A.finishTask({ now: t1 + 20 * MIN });
  assert.equal(whole.rec.why, undefined);
  assert.equal(result.taskResult(app.state, whole.rec).compare, 'All 4 steps done.');
});

// ------------------------------------------------------------------ the start screen and the card agree

test('the count before Start is the count on the card, and a task raced against a named entry is compared with it', () => {
  // Saving a task changes the word statistics; the card must match against
  // the log as it was when the target was offered.
  const t0 = at(2026, 11, 9, 10, 0);
  const app = fresh(t0);
  const names = ['stats problem set final', 'stats problem set verbs', 'bio hw cells', 'bio reading limits', 'stats reading limits'];
  names.forEach((d, i) => runTask(app, d, 30 + i, t0 + i * DAY));
  const { offer, out } = runTask(app, 'stats reading cells', 35, t0 + 5 * DAY);
  assert.match(targetSource(offer.target, time.dayKey(t0 + 5 * DAY)), /stats reading limits/);
  const card = result.taskResult(app.state, out.rec);
  assert.equal(card.cmp.n, offer.count);
  assert.notEqual(card.compare, 'Nothing similar logged before.');
  // Over many tasks with loosely overlapping names, the two never differ.
  const words = 'stats bio chem essay reading problem set lab notes review draft outline quiz slides data plots'.split(' ');
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = () => words[Math.floor(rand() * words.length)];
  const many = fresh(t0);
  for (let i = 0; i < 400; i++) {
    const desc = rand() < 0.5 ? `${pick()} ${pick()}` : `${pick()} ${pick()} ${pick()}`;
    const r = runTask(many, desc, 20 + Math.floor(rand() * 30), t0 + i * 3 * HOUR);
    const shown = result.taskResult(many.state, many.actions.getRec(r.out.rec.id));
    assert.equal(shown.cmp.n, r.offer.count, `task ${i} "${desc}": ${r.offer.count} before Start, ${shown.cmp.n} on the card`);
  }
});

test('a kind whose earlier entries were all stopped partway is not called new', () => {
  const t0 = at(2026, 11, 16, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (const [i, m] of [[0, 12], [1, 9]]) A.setWhy(runTask(app, 'Tidy the desk', m, t0 + i * DAY).out.rec.id, 'partway');
  const offer = A.offerTask('Tidy the desk', t0 + 2 * DAY);
  assert.deepEqual([offer.target.basis, offer.count, offer.matches], ['first', 0, 2]);
  const third = runTask(app, 'Tidy the desk', 11, t0 + 2 * DAY).out;
  assert.equal(result.taskResult(app.state, third.rec).compare, 'No finished one of this kind to compare with yet.');
  assert.equal(result.taskResult(fresh(t0).state, { ...third.rec }).compare, 'Nothing similar logged before.');
});

test('"your usual time instead" is the usual time Boards shows for the kind', () => {
  const t0 = at(2026, 10, 5, 10, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (let i = 0; i < 12; i++) runTask(app, 'Reply to emails', 12 + (i % 5), t0 + i * DAY);
  // Two slow ones push the target up and the pool into the last 14 days.
  runTask(app, 'Reply to emails', 31, t0 + 30 * DAY);
  runTask(app, 'Reply to emails', 35, t0 + 30 * DAY + 2 * HOUR);
  const offer = A.offerTask('Reply to emails', t0 + 30 * DAY + 4 * HOUR);
  const sorted = tasks(app.state).map((t) => t.ms).sort((x, y) => x - y);
  assert.equal(offer.harder.ms, (sorted[6] + sorted[7]) / 2, 'the median of all fourteen, not of the last few');
  assert.ok(offer.target.ms > offer.harder.ms);
});

// ------------------------------------------------------------------ targets across kinds and over time

test('the newest tasks of a kind count even when there are more than thirty and their wording has drifted', () => {
  const t0 = at(2026, 9, 1, 9, 0);
  const app = fresh(t0);
  for (let i = 0; i < 32; i++) runTask(app, 'Calc hw', 40 + (i % 6), t0 + i * DAY);
  const topics = ['limits', 'derivatives', 'chain', 'integrals', 'series', 'vectors'];
  const offered = [];
  const won = [];
  topics.forEach((topic, k) => {
    const { offer, out } = runTask(app, `Calc hw ${topic}`, 90 + k, t0 + (32 + k) * DAY);
    offered.push(offer.target.ms);
    won.push(beatTarget(out.rec));
  });
  const line = offered.map((ms, k) => `${(ms / MIN).toFixed(0)}${won[k] ? '' : ' (not reached)'}`).join(', ');
  for (let k = 1; k < offered.length; k++) {
    if (!won[k - 1]) assert.ok(offered[k] >= offered[k - 1], `target ${k + 1} is harder than the one just missed: ${line}`);
  }
  assert.ok(offered[2] >= 100 * MIN, `after two misses the third target is a little over the slower of the last two: ${line}`);
  // Once two of the kind have taken 90 minutes, no target goes back to 45.
  for (let k = 2; k < offered.length; k++) assert.ok(offered[k] >= 0.75 * 90 * MIN, `target ${k + 1} is from the old, faster stretch: ${line}`);
  assert.ok(won.filter((w) => !w).length <= 3, `targets in minutes: ${line}`);
});

test('one slow afternoon moves other kinds to the slow end of their own times; a second day lifts them further', () => {
  const t0 = at(2026, 11, 2, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  // The email sessions end on quick ones, so the kind itself is not held.
  for (let i = 0; i < 12; i++) runTask(app, 'Reply to emails', [14, 12, 15, 11, 13, 10][i % 6], t0 + i * DAY);
  for (const kind of ['Laundry', 'Spanish vocab', 'Chem lab report']) for (let i = 0; i < 3; i++) runTask(app, kind, 32 - i, t0 + i * DAY + 5 * HOUR);
  const slowest = Math.max(...tasks(app.state).filter((t) => t.desc === 'Reply to emails').map((t) => t.ms));
  const day = t0 + 14 * DAY;
  const before = A.offerTask('Reply to emails', day).target;
  assert.equal(before.basis, 'ghost');
  // The afternoon: three kinds, each far past its target.
  ['Laundry', 'Spanish vocab', 'Chem lab report'].forEach((kind, i) => runTask(app, kind, 80, day + i * 90 * MIN));
  assert.deepEqual(Object.keys(targets.slide(tasks(app.state))), ['by', 'days', 'since']);
  assert.equal(targets.slide(tasks(app.state)).days, 1);
  const same = A.offerTask('Reply to emails', day + 6 * HOUR).target;
  assert.ok(same.ms >= before.ms && same.ms <= slowest, `${same.ms / MIN} min: at the slow end, and no longer than the slowest email session on record (${slowest / MIN})`);
  assert.equal(same.ms, slowest, 'the slowest of its own recent times');
  assert.equal(same.basis, 'ghost', 'still one of the person’s own entries');
  // The next day goes the same way.
  runTask(app, 'Laundry', 85, day + DAY);
  assert.equal(targets.slide(tasks(app.state)).days, 2);
  const lifted = A.offerTask('Reply to emails', day + DAY + 3 * HOUR).target;
  assert.ok(lifted.ms > slowest, `${lifted.ms / MIN} min`);
  assert.equal(targetSource(lifted, time.dayKey(day + DAY)), 'Set from your last few tasks, of any kind');
  // A kind that has been done since the slide began is set from its own
  // latest time, by name, not from the other kinds.
  const laundry = A.offerTask('Laundry', day + DAY + 3 * HOUR).target;
  assert.equal(laundry.ms, Math.round(1.15 * 85 * MIN));
  assert.equal(targetSource(laundry, time.dayKey(day + DAY)), 'A little over \u2018Laundry\u2019, today');
  // One win under an eased target does not end it: that says the easing fits.
  const won = runTask(app, 'Reply to emails', 30, day + DAY + 4 * HOUR);
  assert.equal(beatTarget(won.out.rec), true);
  assert.ok(targets.slide(tasks(app.state)), 'still sliding after one win');
  // It ends when the times come back.
  for (let i = 0; i < 4; i++) runTask(app, ['Spanish vocab', 'Laundry', 'Chem lab report', 'Reply to emails'][i], [31, 30, 32, 12][i], day + 2 * DAY + i * 2 * HOUR);
  assert.equal(targets.slide(tasks(app.state)), null);
});

test('when every kind of task slows down at once, long runs of misses stay rare', () => {
  // Four kinds in rotation, three a day, every time doubling on day 30.
  const kinds = [['Stats problem set', 45], ['Reply to emails', 15], ['Read bio chapter', 35], ['Spanish vocab', 20]];
  const longest = [];
  for (let seed = 1; seed <= 30; seed++) {
    let a = seed >>> 0;
    const rand = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const gauss = () => {
      let u = 0;
      while (u === 0) u = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    };
    const app = fresh(at(2026, 1, 5, 9, 0));
    let k = 0;
    let best = 0;
    let cur = 0;
    for (let d = 0; d < 44; d++) {
      let t = at(2026, 1, 5 + d, 9, 0);
      for (let i = 0; i < 3; i++) {
        const [desc, med] = kinds[k++ % kinds.length];
        const minutes = Math.max(1, (d >= 30 ? 2 : 1) * med * Math.exp(0.3 * gauss()));
        const { out } = runTask(app, desc, minutes, t);
        let rec = out.rec;
        if (rec.ask === 'short') {
          app.actions.confirmShort(rec.id, true, rec.end + 1000);
          rec = app.actions.getRec(rec.id);
        }
        if (d >= 30) {
          const won = beatTarget(rec);
          if (won === false) best = Math.max(best, ++cur);
          else if (won === true) cur = 0;
        }
        t = rec.end + 10 * MIN;
      }
    }
    longest.push(best);
  }
  const mean = longest.reduce((s, v) => s + v, 0) / longest.length;
  const sixPlus = longest.filter((n) => n >= 6).length;
  assert.ok(mean <= 4.2, `mean longest run of misses ${mean.toFixed(2)}: ${longest.join(' ')}`);
  assert.ok(sixPlus <= 4, `${sixPlus} of 30 people had six or more misses in a row: ${longest.join(' ')}`);
});

// ------------------------------------------------------------------ the week, the day, example data

test('someone with one timer on each of three days hears "week made" every week', () => {
  const app = fresh(at(2026, 10, 5, 9, 0));
  const said = [];
  for (let w = 0; w < 8; w++) {
    for (const d of [0, 2, 4]) {
      const { out } = runFocus(app, 3 + (w % 2), at(2026, 10, 5 + w * 7 + d, 9, 0));
      if (d === 4) said.push(out.rec.find ? out.rec.find.type : null);
    }
  }
  assert.deepEqual(said, Array(8).fill('week'));
});

test('records carry their day and the saving clock’s offset; shortening moves the day on that clock', () => {
  const t0 = at(2026, 11, 16, 22, 0);
  const app = fresh(t0);
  const { out } = runTask(app, 'Essay draft', 100, t0); // ends 23:40 on Monday
  const rec = out.rec;
  assert.equal(rec.day, time.dayKey(rec.end));
  assert.equal(rec.tzo, new Date(rec.end).getTimezoneOffset());
  // Read on a device five hours further east than the one that saved it:
  // there the end is 04:40 on Tuesday, but the entry stays on Monday.
  const moved = { ...rec, tzo: rec.tzo + 300 };
  assert.equal(time.dayKeyAt(moved.end, moved.tzo), rec.day);
  model.putRec(app.state, moved, rec.end);
  app.actions.shorten(rec.id, 40 * MIN, rec.end + HOUR);
  assert.equal(app.actions.getRec(rec.id).day, rec.day, 'an hour off the end is still Monday evening where it was saved');
  // Across the 04:00 line on the saving clock, the day does move.
  const late = fresh(at(2026, 11, 17, 3, 0));
  const r2 = runTask(late, 'Essay draft', 90, at(2026, 11, 17, 3, 0)).out.rec; // ends 04:30 Tuesday
  assert.equal(r2.day, '2026-11-17');
  late.actions.shorten(r2.id, 30 * MIN, r2.end + HOUR); // now ends 03:30: still Monday's day
  assert.equal(late.actions.getRec(r2.id).day, '2026-11-16');
});

test('removing the example data also removes what it made true of the person’s own entries', () => {
  const t0 = at(2026, 11, 18, 9, 0);
  const app = fresh(t0);
  demo.addDemo(app.state, t0);
  const run = runFocus(app, 62, t0).out;
  const task = runTask(app, 'Reply to emails', 4, t0 + 2 * HOUR).out;
  assert.ok(run.rec.find || task.rec.find, 'something was said that leans on the example data');
  demo.removeDemo(app.state, t0 + 3 * HOUR);
  const mine = [...tasks(app.state), ...focusRuns(app.state)];
  assert.equal(mine.length, 2);
  assert.ok(mine.every((r) => !r.find && !r.pattern));
  assert.equal(result.taskResult(app.state, app.actions.getRec(task.rec.id)).compare, 'Nothing similar logged before.');
});

test('with thirty kinds of task, a slowdown of everything still leaves most targets within reach', () => {
  // Each kind comes round every ten days, so no kind can lean on its own
  // recent times: the easing has to come from the other kinds and must not
  // end with one win.
  const med = [45, 15, 35, 20, 70, 25, 18, 40, 30, 55, 22, 12, 16, 50, 65, 48, 35, 42, 14, 60, 75, 18, 24, 20, 6, 10, 28, 8, 9, 26];
  const names = med.map((_, i) => `Kind ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? 'x' : ''} ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'][i % 6]}${i}`);
  let won = 0;
  let total = 0;
  const longest = [];
  for (let seed = 1; seed <= 6; seed++) {
    let a = (seed * 104729) >>> 0;
    const rand = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const gauss = () => {
      let u = 0;
      while (u === 0) u = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    };
    const t0 = at(2026, 1, 5, 9, 0);
    const app = fresh(t0);
    let k = 0;
    let best = 0;
    let cur = 0;
    for (let d = 0; d < 70; d++) {
      let t = t0 + d * DAY;
      for (let i = 0; i < 3; i++) {
        const j = k++ % 30;
        const minutes = Math.max(1, (d >= 60 ? 2 : 1) * med[j] * Math.exp(0.3 * gauss()));
        let rec = runTask(app, names[j], minutes, t).out.rec;
        if (rec.ask === 'short') {
          app.actions.confirmShort(rec.id, true, rec.end + 1000);
          rec = app.actions.getRec(rec.id);
        }
        const beat = beatTarget(rec);
        if (d >= 60 && beat !== null) {
          total++;
          if (beat) {
            won++;
            cur = 0;
          } else best = Math.max(best, ++cur);
        }
        t = rec.end + 10 * MIN;
      }
    }
    longest.push(best);
  }
  assert.ok(won / total >= 0.5, `${won} of ${total} targets beaten in the ten days after everything slowed down`);
  assert.ok(Math.max(...longest) <= 7, `longest runs of misses: ${longest.join(' ')}`);
});

// ------------------------------------------------------------------ from the final check of the merged app

test('a timer notes when it was last on screen, and another device offers that time', () => {
  // The laptop starts a focus run, shows it for ten minutes and is closed.
  const t0 = at(2026, 11, 17, 22, 30);
  const laptop = fresh(t0);
  laptop.actions.startFocus(null, t0);
  laptop.note();
  setNow(t0 + 10 * MIN);
  assert.equal(laptop.actions.noteSeen(t0 + 10 * MIN), true);
  assert.equal(laptop.state.active.focus.seen, t0 + 10 * MIN);
  // The phone has never had the app on screen with this timer: all it has is what the timer carries.
  const doc = JSON.parse(JSON.stringify(model.docBody(laptop.state, 'active')));
  const morning = at(2026, 11, 18, 10, 0);
  const phone = fresh(morning);
  model.mergeDoc(phone.state, 'active', doc);
  phone.note();
  assert.equal(phone.actions.isStale('focus', morning), true);
  assert.equal(phone.actions.suggestedEnd('focus', morning), t0 + 10 * MIN);
  const res = phone.actions.startFocus(null, morning);
  assert.deepEqual([res.closed.ms, res.closed.edited], [10 * MIN, 1]);
});

test('a timer already past its limit keeps the time it has when the page is hidden again', () => {
  const t0 = at(2026, 11, 18, 14, 0);
  const app = fresh(t0);
  app.actions.startFocus(null, t0);
  app.note();
  setNow(t0 + 13 * MIN);
  app.actions.noteSeen(t0 + 13 * MIN);
  away(t0 + 13 * MIN, t0 + 9 * HOUR);
  assert.equal(app.actions.noteSeen(t0 + 9 * HOUR + MIN), false, 'nothing to note: the app is already asking about it');
  assert.equal(app.state.active.focus.seen, t0 + 13 * MIN);
});

test('a time on screen from before the timer was changed on another device is not offered, and no end can leave nothing worked', () => {
  // Phone starts 09:00 and is last on screen 09:40. The laptop pauses it at
  // 10:00 and resumes at 12:00. The phone is opened at 17:00.
  const t0 = at(2026, 11, 16, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  A.startTask('Write lab report', {}, t0);
  app.note();
  away(t0 + 40 * MIN, at(2026, 11, 16, 17, 0));
  const a = app.state.active.task;
  model.setActive(app.state, 'task', { ...a, pausedAt: null, pausedMs: 120 * MIN }, t0 + 180 * MIN); // as merged from the laptop
  const now = at(2026, 11, 16, 17, 0);
  setNow(now);
  assert.equal(A.isStale('task', now), true);
  assert.equal(A.suggestedEnd('task', now), 0, '09:40 says nothing about a timer that was worked on after it');
  assert.equal(A.earliestEnd('task', now), t0 + 180 * MIN);
  // An end before the last change is moved to it.
  const rec = A.resolveStale('task', t0 + 40 * MIN, now);
  assert.ok(rec.ms >= 60 * MIN, `${rec.ms / MIN} min worked, not none`);
});

test('a focus run is asked about past five hours whatever was answered before, and a new start over it logs five hours at most', () => {
  const t0 = at(2026, 11, 2, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (const [i, m] of [40, 50, 60].entries()) runFocus(app, m, t0 + i * DAY);
  const start = at(2026, 11, 6, 9, 0);
  setNow(start);
  A.startFocus(null, start);
  app.note();
  A.noteSeen(start + 20 * MIN);
  away(start + 20 * MIN, start + 270 * MIN);
  A.keepGoing('focus', start + 270 * MIN); // "Still going" at four and a half hours
  assert.equal(A.isStale('focus', start + 290 * MIN), false);
  assert.equal(A.isStale('focus', start + 301 * MIN), true, 'past five hours it asks again');
  A.noteSeen(start + 330 * MIN);
  away(start + 330 * MIN, start + 540 * MIN);
  const res = A.startFocus(null, start + 540 * MIN);
  assert.ok(res.closed.ms <= 5 * HOUR, `${res.closed.ms / HOUR} h logged`);
});

test('a task paused days ago and finished now is not called the first timer back, and the run after it is', () => {
  const t0 = at(2026, 10, 19, 7, 0);
  const app = fresh(t0);
  const A = app.actions;
  for (let d = 0; d < 15; d++) runFocus(app, 20, t0 + d * DAY); // daily runs up to Monday 2 Nov, 07:00
  const mon = at(2026, 11, 2, 14, 0);
  setNow(mon);
  A.startTask('Essay draft', {}, mon);
  app.note();
  A.pauseTask(mon + 30 * MIN);
  const fri = at(2026, 11, 6, 10, 0);
  away(mon + 31 * MIN, fri);
  const task = A.finishTask({ now: fri });
  assert.equal(task.rec.day, '2026-11-02', 'filed on the day it was paused');
  assert.ok(!task.rec.find || task.rec.find.type !== 'back', `got "${task.rec.find && task.rec.find.text}"`);
  assert.equal(task.recap, null);
  const run = runFocus(app, 5, fri + 10 * MIN).out;
  assert.equal(run.rec.find.text, 'First timer since Monday.');
  assert.equal(run.recap, null, 'no recap of the week before on the first card back');
});

test('"Save anyway" files the entry as the stop worked it out, and a guessed length is tagged', () => {
  const t0 = at(2026, 11, 16, 9, 0);
  const app = fresh(t0);
  const A = app.actions;
  A.startTask('Quick note', {}, t0);
  app.note();
  const out = A.finishTask({ now: t0 + 15_000 });
  assert.deepEqual([out.tooShort, out.ms, out.start, out.end, out.guessed], [true, 15_000, t0, t0 + 15_000, false]);
  const saved = A.saveShort('task', out.undo, out.ms, t0 + 20_000, out);
  assert.deepEqual([saved.rec.start, saved.rec.end, saved.rec.edited], [t0, t0 + 15_000, undefined]);
  // A start on another clock, 12 minutes ahead of this one and not comparable:
  // the length is counted from first sight, and saved as a guess.
  const b = fresh(t0);
  model.setActive(b.state, 'focus', { id: 'f_other', start: t0 + 12 * MIN, target: null }, t0);
  b.note(); // first seen at 09:00
  const stop = b.actions.stopFocus({ now: t0 + 90_000 });
  assert.deepEqual([stop.rec.ms, stop.rec.edited], [90_000, 1], 'a guessed length is kept, short as it is, and tagged');
});
