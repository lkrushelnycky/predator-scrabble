// Sheets: the result card shown when a timer stops (and when an old entry
// is opened from a list), and the habit editor.

import { useEffect, useState } from 'preact/hooks';
import { dayKey, dayOf, calDay, clock, words, shortDate, timeOfDay, weekdayShort, MIN } from '../core/time.js';
import { taskResult, focusResult, nextTargetLine } from '../core/result.js';
import { withinReach, eased, longStretch, todayLine, queued } from '../core/game.js';
import { WHY_LABEL } from '../core/insights.js';
import { heldBack } from '../core/rules.js';
import { useApp } from './app.jsx';
import { Sheet, Stamp, ConfirmButton } from './bits.jsx';
import { StripChart } from './charts.jsx';
import { StepsTable } from './steps.jsx';
import { Icon } from './icons.jsx';

export function SheetHost({ sheet }) {
  if (sheet.type === 'result') return <ResultSheet sheet={sheet} />;
  if (sheet.type === 'habit') return <HabitSheet sheet={sheet} />;
  return null;
}

const TASK_WHY = [
  ['bigger', 'Bigger job than usual'],
  ['interrupted', 'Got interrupted'],
  ['hard', 'Hard material'],
  ['low', 'Low energy'],
  ['partway', 'Stopped partway'],
];
const FOCUS_WHY = ['phone', 'person', 'tired', 'stuck', 'done'];

// The card fills in over about a second and a half, in a fixed order, so
// there is a short wait before each line. Any tap shows the rest at once.
const STEPS = [0, 450, 800, 1150, 1500];

function ResultSheet({ sheet }) {
  const { state, actions, ui } = useApp();
  const id = sheet.rec ? sheet.rec.id : sheet.id;
  const rec = actions.getRec(id);
  const fresh = Boolean(sheet.fresh);
  const reduce = !state.settings.motion || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [step, setStep] = useState(fresh && !reduce ? 0 : STEPS.length);
  const [more, setMore] = useState(false);
  const [queueText, setQueueText] = useState('');

  useEffect(() => {
    if (step >= STEPS.length) return undefined;
    const timers = STEPS.slice(1).map((ms, i) => setTimeout(() => setStep((s) => Math.max(s, i + 1)), ms));
    const done = setTimeout(() => setStep(STEPS.length), STEPS[STEPS.length - 1] + 100);
    return () => {
      timers.forEach(clearTimeout);
      clearTimeout(done);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!rec) return null;
  const isTask = rec.kind === 'task';
  const now = Date.now();
  const today = dayKey(now);
  const res = isTask ? taskResult(state, rec) : focusResult(state, rec, now);
  const isEased = eased(state, now);
  // A task's speed find is read again against the log as it is now, so the
  // card never repeats one that has stopped being true.
  const find = isTask ? res.find : rec.find;
  const show = (n) => step >= n;
  const skip = () => setStep(STEPS.length);

  // What is next: only offered on a card for a timer that just stopped.
  const quiet = fresh && longStretch(state, now);
  const reach = fresh && !quiet ? withinReach(state, now, { eased: isEased }) : null;
  const focusOffer = fresh && !state.active.focus ? actions.offerFocus(now) : null;
  const stepped = isTask && Array.isArray(rec.steps) && rec.steps.length > 0;
  // A task with steps is not raced, so it has no next target to print.
  const kindOffer = fresh && isTask && !stepped && !heldBack(rec) ? actions.offerTask(rec.desc, now) : null;
  const queuedNow = queued(state, now);

  const close = () => ui.closeSheet();
  const startFocus = () => {
    close();
    actions.startFocus(focusOffer.target);
  };

  // A clock time goes with its calendar date, not with the app's day
  // (which turns at 04:00).
  const dated = (ts) => (calDay(ts) === calDay(now) ? `today, ${timeOfDay(ts)}` : `${shortDate(calDay(ts))}, ${timeOfDay(ts)}`);
  const when = dated(rec.end);
  // The answer to "finished, or stopped partway?" takes the two buttons
  // away. Focus goes to the row that replaces them, so the keyboard and a
  // screen reader carry on from there.
  const answer = (finished) => {
    actions.confirmShort(rec.id, finished);
    setTimeout(() => {
      const el = document.querySelector('#result .why .chip') || document.getElementById('result');
      if (el) el.focus();
    }, 60);
  };

  return (
    <Sheet id="result" eyebrow={isTask ? 'Task' : 'Focus run'} title={isTask ? rec.desc : fresh ? 'Stopped' : when} onClose={close}>
      <div class="result" onClick={step < STEPS.length ? skip : undefined}>
        <div class="result-time">
          <CountUp ms={rec.ms} animate={fresh && !reduce} />
          {rec.edited ? <Stamp>edited</Stamp> : null}
        </div>
        {!fresh && isTask && <p class="faint small">{when}</p>}

        <p class={`result-line ${show(1) ? 'in' : ''}`} id="result-compare" aria-live="polite">
          {res.compare}
        </p>

        {isTask && rec.ask === 'short' && (
          <div class={`why result-line ${show(2) ? 'in' : ''}`} id="result-ask" role="group" aria-labelledby="result-ask-q">
            <p class="label" id="result-ask-q">
              Finished, or stopped partway?
            </p>
            <div class="chips">
              <button type="button" class="chip" id="ask-finished" onClick={() => answer(true)}>
                <span>Finished</span>
              </button>
              <button type="button" class="chip" id="ask-partway" onClick={() => answer(false)}>
                <span>Stopped partway</span>
              </button>
            </div>
            <p class="faint small">Until you say, it is left out of your records and targets.</p>
          </div>
        )}

        {isTask && res.usual && (
          <p class={`result-line ${show(2) ? 'in' : ''}`} id="result-usual">
            {res.usual}
          </p>
        )}

        {isTask
          ? res.rank && (
              <p class={`result-line ${show(2) ? 'in' : ''}`} id="result-rank">
                {res.rank}
              </p>
            )
          : res.placing && (
              <p class={`result-line ${show(2) ? 'in' : ''}`} id="result-placing">
                {res.placing}
              </p>
            )}

        {find && (
          <p class={`result-line find t${find.tier} ${show(3) ? 'in' : ''}`} id="result-find" aria-live="polite">
            {find.type === 'hours' || find.type === 'tasks' ? (
              <Stamp kind="good">Milestone</Stamp>
            ) : find.type === 'week' ? (
              <Stamp kind="good">Week made</Stamp>
            ) : find.tier >= 3 ? (
              <Stamp kind="you">Record</Stamp>
            ) : (
              <i class="pip" aria-hidden="true" />
            )}
            <span>{find.text}</span>
          </p>
        )}

        {rec.pattern && (
          <div class={`pattern result-line ${show(3) ? 'in' : ''}`} id="result-pattern">
            <div class="eyebrow">A pattern in your log {'·'} {rec.pattern.kind}</div>
            <p>{rec.pattern.text}</p>
            <p class="faint small">Based on {rec.pattern.basis}.</p>
          </div>
        )}
      </div>

      <div class={`result-rest ${show(4) ? 'in' : ''}`}>
        {stepped && res.steps && (
          <div class="sec">
            <StepsTable rec={rec} usuals={res.steps.usuals} />
          </div>
        )}
        {isTask && res.cmp.n >= 1 && !heldBack(rec) && (
          <div class="sec">
            {/* The numbers cover every similar task; the dots show the latest 60. */}
            <StripChart points={res.cmp.points.slice(-61)} medianMs={res.cmp.n >= 3 ? res.cmp.medianMs : 0} ghostId={rec.target ? rec.target.ghostId : null} />
            {res.cmp.points.length > 61 && <p class="faint small">The dots show the latest 60.</p>}
            <p class="faint small">{res.basis}</p>
          </div>
        )}

        {fresh && sheet.recap && <Recap recap={sheet.recap} />}

        {/* The same optional row on every task card, quick or slow. While the
            card is still asking whether the task was finished, that question
            stands in for it. */}
        {isTask
          ? rec.ask !== 'short' && (
              <WhyRow
                label="Anything different about this one?"
                options={TASK_WHY}
                value={rec.why}
                onPick={(why) => actions.setWhy(rec.id, why)}
                note={rec.why === 'bigger' || rec.why === 'partway' ? 'Noted. It stays in your log and is not used for targets.' : ''}
              />
            )
          : rec.ms >= 2 * MIN && (
              <WhyRow label="What ended it?" options={FOCUS_WHY.map((k) => [k, WHY_LABEL[k]])} value={rec.why} onPick={(why) => actions.patchRec(rec.id, { why })} />
            )}

        {fresh && (
          <div class="next" id="result-next">
            {quiet ? (
              <p class="result-line in">{todayLine(state, now)}</p>
            ) : (
              <>
                {kindOffer && kindOffer.target.ms > 0 && <p class="result-line in">{nextTargetLine(kindOffer.target, 'task')}</p>}
                {reach && <p class="result-line in">{reach.text}</p>}
                {!reach && !kindOffer && !isTask && focusOffer && <p class="result-line in">{nextTargetLine(focusOffer.target, 'focus')}</p>}
              </>
            )}
            <div class="sheet-actions">
              {focusOffer && (
                <button type="button" class="btn primary" id="result-start-focus" onClick={startFocus}>
                  <Icon name="play" size={16} />
                  {isTask ? 'Start focus' : 'Start another'} {'·'} {words(focusOffer.target.ms)}
                </button>
              )}
              {!state.active.task && (
                <button
                  type="button"
                  class="btn"
                  id="result-new-task"
                  onClick={() => {
                    close();
                    setTimeout(() => {
                      const el = document.getElementById('task-desc');
                      if (el) el.focus();
                    }, 60);
                  }}
                >
                  New task
                </button>
              )}
              <button type="button" class="btn quiet" id="result-done" onClick={close}>
                Done for now
              </button>
            </div>
            {!state.active.task && (
              <form
                class="queue"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!queueText.trim()) return;
                  actions.queueNext(queueText);
                  setQueueText('');
                  ui.toast('Queued. It will be the first chip next time.');
                }}
              >
                <label class="label" for="queue-next">
                  Know what you will start with next time? {queuedNow ? `Queued now: ‘${queuedNow}’.` : ''}
                </label>
                <div class="start-row">
                  <input id="queue-next" class="field" type="text" placeholder="First thing next time (optional)" maxlength={200} value={queueText} onInput={(e) => setQueueText(e.currentTarget.value)} />
                  <button type="submit" class="btn" disabled={!queueText.trim()}>
                    Queue
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        <div class="sec">
          <button type="button" class="link" aria-expanded={more ? 'true' : 'false'} onClick={() => setMore(!more)} id="result-more">
            {more ? 'Hide details' : isTask && res.cmp.n ? 'Details, similar tasks and corrections' : 'Details and corrections'}
          </button>
          {more && <Details rec={rec} res={res} isTask={isTask} onDeleted={close} />}
        </div>
      </div>
    </Sheet>
  );
}

function CountUp({ ms, animate }) {
  const [shown, setShown] = useState(animate ? 0 : ms);
  useEffect(() => {
    if (!animate) {
      setShown(ms);
      return undefined;
    }
    const t0 = performance.now();
    let raf = 0;
    const tick = (t) => {
      const k = Math.min(1, (t - t0) / 400);
      setShown(Math.round(ms * (1 - (1 - k) ** 3)));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [ms, animate]);
  return (
    <span class="clock result-clock" role="img" aria-label={clock(ms)}>
      {[...clock(shown)].map((ch, i) => (
        <span key={i} class={ch === ':' ? 'c' : 'd'} aria-hidden="true">
          {ch}
        </span>
      ))}
    </span>
  );
}

function WhyRow({ label, options, value, onPick, note }) {
  return (
    <div class="sec why" role="group" aria-label={label}>
      <p class="label">{label} <span class="faint">Optional.</span></p>
      <div class="chips">
        {options.map(([key, text]) => (
          <button key={key} type="button" class="chip" aria-pressed={value === key ? 'true' : 'false'} onClick={() => onPick(value === key ? '' : key)}>
            <span>{text}</span>
          </button>
        ))}
      </div>
      {note && <p class="faint small">{note}</p>}
    </div>
  );
}

function Recap({ recap }) {
  const parts = [];
  if (recap.focusMs) parts.push(`${words(recap.focusMs)} of focus`);
  if (recap.tasks) parts.push(`${recap.tasks} ${recap.tasks === 1 ? 'task' : 'tasks'}`);
  if (recap.checks) parts.push(`${recap.checks} habit ${recap.checks === 1 ? 'check' : 'checks'}`);
  return (
    <div class="pattern" id="result-recap">
      <div class="eyebrow">Last week</div>
      <p>
        {parts.join(', ')} across {recap.activeDays} active days.
        {recap.bestRunMs ? ` Longest focus run ${clock(recap.bestRunMs)}.` : ''}
      </p>
    </div>
  );
}

/** The table behind the chart, plus corrections: rename, shorten, delete. */
function Details({ rec, res, isTask, onDeleted }) {
  const { actions, ui } = useApp();
  const [mins, setMins] = useState('');
  const today = dayKey(Date.now());
  const maxCut = Math.max(0, Math.floor((rec.ms - 1000) / MIN));
  return (
    <div class="details">
      {isTask && res.similar.length > 0 && (
        <div class="rows" id="similar-list">
          {res.similar.slice(0, 12).map(({ task }) => (
            <div class="row" key={task.id}>
              <div class="grow">
                <div class="title small">{task.desc}</div>
                <div class="sub">{shortDate(dayOf(task))}</div>
              </div>
              <span class="num">{clock(task.ms)}</span>
              <button
                type="button"
                class="link"
                onClick={() => {
                  ui.toast(
                    actions.markUnlike(rec.desc, task.desc)
                      ? 'Noted. Those two will not be compared.'
                      : 'Those two read as the same task. Rename one of them to keep them apart.',
                  );
                }}
              >
                Not the same kind
              </button>
            </div>
          ))}
        </div>
      )}

      <dl class="facts">
        <div>
          <dt>Started</dt>
          <dd>
            {calDay(rec.start) === calDay(Date.now()) ? 'today' : shortDate(calDay(rec.start))}, {timeOfDay(rec.start)}
          </dd>
        </div>
        <div>
          <dt>Ended</dt>
          <dd>{timeOfDay(rec.end)}</dd>
        </div>
        {isTask && rec.pausedMs > 0 && (
          <div>
            <dt>Paused for</dt>
            <dd>{words(rec.pausedMs)}</dd>
          </div>
        )}
        {rec.target && rec.target.ms > 0 && (
          <div>
            <dt>Target</dt>
            <dd class="num">{clock(rec.target.ms)}</dd>
          </div>
        )}
        {!isTask && rec.note && (
          <div>
            <dt>While on</dt>
            <dd>{rec.note}</dd>
          </div>
        )}
      </dl>

      {isTask && (
        <form
          class="start-row"
          onSubmit={(e) => {
            e.preventDefault();
            const v = e.currentTarget.elements.namedItem('desc').value.trim();
            if (v && v !== rec.desc) {
              actions.patchRec(rec.id, { desc: v.slice(0, 200) });
              ui.toast('Description changed.');
            }
          }}
        >
          <input id="edit-desc" name="desc" class="field" defaultValue={rec.desc} maxlength={200} aria-label="Description" />
          <button type="submit" class="btn">
            Rename
          </button>
        </form>
      )}

      {maxCut >= 1 && (
        <div>
          <label class="label" for="edit-cut">
            Left it running? Minutes to take off the end
          </label>
          <form
            class="start-row"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Math.floor(Number(mins));
              if (!n || n < 1 || n > maxCut) {
                ui.toast(`Enter a number of minutes from 1 to ${maxCut}.`);
                return;
              }
              actions.shorten(rec.id, rec.ms - n * MIN);
              setMins('');
              ui.toast('End time moved earlier. The entry is marked as edited.');
            }}
          >
            <input
              id="edit-cut"
              class="field"
              type="number"
              inputmode="numeric"
              min="1"
              max={maxCut}
              placeholder="Minutes"
              value={mins}
              onInput={(e) => setMins(e.currentTarget.value)}
            />
            <button type="submit" class="btn" disabled={!mins}>
              Shorten
            </button>
          </form>
        </div>
      )}
      <p class="faint small">An end time can only be moved earlier. Edited entries stay on the boards with a tag and are not used to set targets.</p>

      <ConfirmButton
        id="edit-delete"
        label="Delete this entry"
        confirmLabel="Tap again to delete"
        class="btn danger small"
        onConfirm={() => {
          const gone = actions.deleteRec(rec.id);
          onDeleted();
          if (gone) ui.toast('Entry deleted.', { action: { label: 'Undo', run: () => actions.restoreRec(gone) } });
        }}
      />
    </div>
  );
}

// ------------------------------------------------------------------ habit editor

const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

function HabitSheet({ sheet }) {
  const { state, actions, ui } = useApp();
  const found = sheet.id ? state.habits.get(sheet.id) : null;
  const existing = found && !found.del ? found : null;
  const gone = Boolean(sheet.id) && !existing;
  const preset = sheet.preset || {};
  const [name, setName] = useState(existing ? existing.name : preset.name || '');
  const [days, setDays] = useState(existing ? existing.days : preset.days || [false, true, true, true, true, true, false]);
  const close = () => ui.closeSheet();
  const anyDay = days.some(Boolean);
  return (
    <Sheet id="habit" eyebrow="Habit" title={existing ? 'Edit habit' : 'New habit'} onClose={close}>
      <form
        class="sec"
        onSubmit={(e) => {
          e.preventDefault();
          const text = name.trim().slice(0, 60);
          if (!text || !anyDay) return;
          const saved = gone ? null : actions.saveHabit({ ...(existing ? { id: existing.id } : {}), name: text, days });
          close();
          if (!saved) ui.toast('That habit has been deleted, so there was nothing to save.');
          else ui.toast(existing ? 'Habit saved.' : `${text} added. Its boxes are on Run each day it is due.`);
        }}
      >
        <div>
          <label class="label" for="habit-name">
            What do you want a box for?
          </label>
          <input id="habit-name" class="field" type="text" placeholder="Stats lecture, gym, ..." maxlength={60} value={name} onInput={(e) => setName(e.currentTarget.value)} data-autofocus />
        </div>
        <div>
          <p class="label">Which days is it due?</p>
          <div class="chips" role="group" aria-label="Days it is due">
            {DAY_ORDER.map((d) => (
              <button
                key={d}
                type="button"
                class="chip day"
                aria-pressed={days[d] ? 'true' : 'false'}
                onClick={() => setDays(days.map((v, i) => (i === d ? !v : v)))}
              >
                <span>{weekdayShort(d)}</span>
              </button>
            ))}
          </div>
          <p class="faint small" style={{ marginTop: '8px' }}>
            Only due days count. A day off is not a gap, and you can still tick an extra one.
          </p>
        </div>
        <div class="sheet-actions">
          <button type="submit" class="btn primary" disabled={!name.trim() || !anyDay}>
            {existing ? 'Save' : 'Add habit'}
          </button>
          <button type="button" class="btn quiet" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
      {existing && (
        <div class="sec">
          <div class="sheet-actions">
            <button
              type="button"
              class="btn small"
              onClick={() => {
                actions.saveHabit({ id: existing.id, archived: !existing.archived });
                close();
                ui.toast(existing.archived ? `${existing.name} is back on your list.` : `${existing.name} paused. Its history is kept.`);
              }}
            >
              {existing.archived ? 'Resume this habit' : 'Pause this habit'}
            </button>
            <ConfirmButton
              label="Delete habit and its history"
              confirmLabel="Tap again to delete"
              class="btn danger small"
              onConfirm={() => {
                actions.deleteHabit(existing.id);
                close();
                ui.toast('Habit deleted.');
              }}
            />
          </div>
          <p class="faint small">Pause it when a course ends or over a break, so it stops asking for a box.</p>
        </div>
      )}
    </Sheet>
  );
}

