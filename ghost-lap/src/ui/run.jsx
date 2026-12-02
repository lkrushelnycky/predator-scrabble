// Home: the start screen. The layout is the same on a record week, in a bad
// stretch and after three weeks away. Only the numbers and one line of text
// change. Nothing on it counts what was missed, and nothing stands between
// opening the app and a running timer.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { tasks, focusRuns, habits, activeHabits, checkValue, taskElapsed, focusElapsed, hasFlag } from '../core/model.js';
import { dayKey, dayOf, calDay, clock, words, shortDate, relDay, weekdayShort, weekdayOf, timeOfDay, MIN } from '../core/time.js';
import { suggestions } from '../core/similarity.js';
import { targetSource, markStatus, marksBetween } from '../core/targets.js';
import { isDue } from '../core/stats.js';
import { statusLine, week, weekLine, totalLine, eased, queued, MIN_SAVED_MS } from '../core/game.js';
import { patternReady } from '../core/insights.js';
import { useApp } from './app.jsx';
import { Clock, useNow } from './bits.jsx';
import { Icon } from './icons.jsx';
import { sound, buzz } from './fx.js';
import { currentIndex, stepCounts } from '../core/steps.js';
import { StepsEditor, StepsPanel } from './steps.jsx';

export function Run() {
  const { state, actions } = useApp();
  const now = useNow(30_000);
  const a = state.active;
  const staleTask = a.task && actions.isStale('task', now);
  const staleFocus = a.focus && actions.isStale('focus', now);
  const taskRunning = a.task && !staleTask;
  const focusRunning = a.focus && !staleFocus;
  // Deleted entries stay in the state as markers; only live ones count.
  const entries = tasks(state).length + focusRuns(state).length;
  const empty = !entries && !habits(state).length;

  return (
    <div class="cols">
      <div class="col">
        <Status now={now} />
        {taskRunning ? <RunningTask /> : <TaskStart now={now} />}
        {focusRunning ? <RunningFocus /> : <FocusStart now={now} />}
        {(staleTask || staleFocus) && (
          <div class="sec">
            {staleTask && <StaleRow slot="task" />}
            {staleFocus && <StaleRow slot="focus" />}
          </div>
        )}
      </div>
      <div class="col">
        <TodayHabits now={now} />
        {!empty && entries < 3 && <HabitStarters />}
        <WeekFooter now={now} />
        {empty && <FirstRun />}
        {entries >= 3 && <HomeTip />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ status

function Status({ now }) {
  const { state, actions } = useApp();
  const isEased = eased(state, now);
  // The target named here is the one on the Start button, which is also
  // shown while a focus run that was left on waits to be resolved.
  const offer = state.active.focus && !actions.isStale('focus', now) ? null : actions.offerFocus(now);
  const ready = patternReady(state, now, { eased: isEased });
  const liveToday = liveActive(state, now, actions);
  const text = statusLine(state, now, {
    eased: isEased,
    focusTargetMs: offer ? offer.target.ms : 0,
    patternReady: Boolean(ready),
    liveToday,
  });
  return (
    <p class="status" id="status-line">
      {text}
    </p>
  );
}

// A running timer past two minutes makes today an active day already. Not
// one the app is asking about: until that is answered it may turn out to
// have ended yesterday, and a week shown as made must not be taken back.
const liveActive = (state, now, actions) =>
  (!actions.isStale('task', now) && taskElapsed(state.active.task, now) >= MIN_SAVED_MS) ||
  (!actions.isStale('focus', now) && focusElapsed(state.active.focus, now) >= MIN_SAVED_MS);

// Said when a new timer is started over one that was left running and there
// was no end time to go by. Undo puts the old timer back in place of the
// new one, so a run that was real is not lost to one tap.
const DROPPED = 'The timer left running had no end time to go by, so it was not logged.';
const droppedToast = (ui, actions, slot, old) =>
  ui.toast(DROPPED, { ms: 12_000, action: { label: 'Undo', run: () => actions.restoreActive(slot, old, Date.now(), true) } });

// A clock time with its calendar date when that is not today's. The date is
// the one on the calendar, not the app's day (which turns at 04:00).
const clockWhen = (ts) => (calDay(ts) === calDay(Date.now()) ? timeOfDay(ts) : `${shortDate(calDay(ts))}, ${timeOfDay(ts)}`);
// Said when a timer left running is logged with an end time given after the
// fact, whether the person picked it or a new start did.
const loggedText = (rec) => `Logged as ${clock(rec.ms)}, ending ${clockWhen(rec.end)}. It is tagged as edited.`;
// What a start returned (see actions.startTask): say what became of a timer
// that was left running under it.
const afterStart = (res, ui, actions, slot, old) => {
  if (res === 'dropped') droppedToast(ui, actions, slot, old);
  else if (res && res.closed) ui.toast(loggedText(res.closed));
};
// "Save anyway" on a timer that was too short to save by itself. If a card
// is open, it is not replaced: the entry is saved and the toast says where.
const saveAnyway = (ui, actions, slot, out) => {
  const saved = actions.saveShort(slot, out.undo, out.ms, Date.now(), out);
  if (document.querySelector('.scrim')) ui.toast('Saved. It is in the log on Boards.');
  else ui.openSheet({ type: 'result', fresh: true, ...saved });
};

// ------------------------------------------------------------------ starting a task

function TaskStart({ now }) {
  const { state, actions, ui } = useApp();
  const [desc, setDesc] = useState('');
  const [harder, setHarder] = useState(false);
  // Steps for the task about to start: 'auto' reuses the steps of the last
  // closely matching task, 'own' uses the list typed here, 'none' has none.
  const [stepsMode, setStepsMode] = useState('auto');
  const [ownSteps, setOwnSteps] = useState([]);
  const [editing, setEditing] = useState(false);
  const inputRef = useRef(null);
  const list = tasks(state);
  const text = desc.trim();
  const offer = useMemo(() => (text ? actions.offerTask(text, now) : null), [text, state.rev]);
  const chips = useMemo(() => suggestions(text, list, 4, now), [text, state.rev]);
  const queuedDesc = queued(state, now);

  // A keyboard is assumed on wide screens; on a phone, focusing the box
  // would pop the keyboard over the chips.
  useEffect(() => {
    if (window.matchMedia && window.matchMedia('(min-width: 860px) and (hover: hover)').matches && inputRef.current) {
      inputRef.current.focus({ preventScroll: true });
    }
  }, []);

  const reset = () => {
    setDesc('');
    setHarder(false);
    setStepsMode('auto');
    setOwnSteps([]);
    setEditing(false);
  };
  // Start from a chip: one tap, with the steps that task had last time.
  const start = (d, opts) => {
    const old = state.active.task;
    const res = actions.startTask(d, opts);
    if (res) reset();
    afterStart(res, ui, actions, 'task', old);
  };
  const startKnown = (d, steps) => {
    const names = steps || (actions.offerTask(d, now).steps || {}).names || null;
    start(d, { steps: names });
  };
  const useHarder = harder && offer && offer.harder;
  const target = offer ? (useHarder ? offer.harder : offer.target) : null;
  const today = dayKey(now);
  const suggested = offer && offer.steps ? offer.steps : null;
  const stepNames = stepsMode === 'own' ? ownSteps : stepsMode === 'auto' && suggested ? suggested.names : [];

  return (
    <section class="sec start" aria-labelledby="task-h">
      <form
        class="start-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (text) start(text, { target, steps: stepNames });
        }}
      >
        <label class="eyebrow" id="task-h" for="task-desc">
          Task
        </label>
        <div class="start-row">
          <input
            id="task-desc"
            ref={inputRef}
            class="field big"
            type="text"
            placeholder="What are you starting?"
            autocomplete="off"
            enterkeyhint="go"
            maxlength={200}
            value={desc}
            onInput={(e) => {
              setDesc(e.currentTarget.value);
              setHarder(false);
            }}
          />
          <button type="submit" class="btn primary go" id="task-start" disabled={!text}>
            Start
          </button>
        </div>
      </form>

      {offer && stepNames.length > 0 && !editing && (
        <div class="source" id="task-steps" aria-live="polite">
          <span>
            <strong>
              {stepNames.length} {stepNames.length === 1 ? 'step' : 'steps'}
            </strong>
            {stepsMode === 'auto' && suggested ? ` from ‘${suggested.from.desc}’, ${relDay(dayOf(suggested.from), today)}` : ''}
            {': '}
            {stepNames.slice(0, 3).join(', ')}
            {stepNames.length > 3 ? ', …' : ''}. Timed step by step, with no target to race.
          </span>
          <span class="links">
            <button type="button" class="link" id="steps-edit" onClick={() => setEditing(true)}>
              Edit steps
            </button>
            <button type="button" class="link" id="steps-none" onClick={() => setStepsMode('none')}>
              No steps this time
            </button>
          </span>
        </div>
      )}

      {offer && stepNames.length === 0 && !editing && (
        <div class="source" id="task-target" aria-live="polite">
          {offer.target.basis === 'first' ? (
            <span>
              {offer.matches ? 'No finished one of this kind to compare with yet.' : 'No similar task yet.'} This one sets the first time to beat.
            </span>
          ) : (
            <span>
              <strong class="num">Target {clock(target.ms)}</strong>
              {' · '}
              {targetSource(target, today)}
              {offer.count > 1 ? ` · ${offer.count} similar` : ''}
            </span>
          )}
          <span class="links">
            {offer.harder && (
              <button type="button" class="link" onClick={() => setHarder(!harder)}>
                {harder ? 'Back to the first target' : `Your usual time instead: ${clock(offer.harder.ms)}`}
              </button>
            )}
            {offer.target.ghostDesc && (
              <button
                type="button"
                class="link"
                onClick={() => {
                  ui.toast(
                    actions.markUnlike(text, offer.target.ghostDesc)
                      ? 'Noted. Those two will not be compared.'
                      : 'Those two read as the same task. Word one of them differently to keep them apart.',
                  );
                }}
              >
                Not the same kind
              </button>
            )}
            <button type="button" class="link" id="steps-open" onClick={() => setEditing(true)}>
              Break it into steps
            </button>
          </span>
        </div>
      )}

      {offer && editing && (
        <StepsEditor
          initial={stepNames.length ? stepNames : suggested ? suggested.names : []}
          onUse={(names) => {
            setOwnSteps(names);
            setStepsMode('own');
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      )}

      {(chips.length > 0 || queuedDesc) && (
        <div class="chips scroll" role="group" aria-label={text ? 'Matching earlier tasks' : 'Recent tasks, one tap to start'}>
          {queuedDesc && !text && (
            <button type="button" class="chip queued" onClick={() => startKnown(queuedDesc)}>
              <Icon name="play" size={12} />
              <span>{queuedDesc}</span>
              <span class="t">queued</span>
            </button>
          )}
          {chips
            .filter((c) => c.desc !== queuedDesc || text)
            .map((c) => (
              <button key={c.desc} type="button" class="chip" onClick={() => startKnown(c.desc, c.steps)}>
                <Icon name="play" size={12} />
                <span>{c.desc}</span>
                <span class="t">{c.steps ? `${c.steps.length} steps` : c.medianMs ? words(c.medianMs) : ''}</span>
              </button>
            ))}
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ starting focus

function FocusStart({ now }) {
  const { state, actions, ui } = useApp();
  const [harder, setHarder] = useState(false);
  const offer = useMemo(() => actions.offerFocus(now), [state.rev, Math.floor(now / MIN)]);
  const useHarder = harder && offer.harder;
  const target = useHarder ? offer.harder : offer.target;
  const today = dayKey(now);
  const on = state.active.task && !actions.isStale('task', now) ? state.active.task.desc : '';
  return (
    <section class="sec start" aria-labelledby="focus-h">
      <div class="eyebrow" id="focus-h">
        Focus run{on ? ` · on ‘${on.length > 36 ? `${on.slice(0, 34)}…` : on}’` : ''}
      </div>
      <button
        type="button"
        class="btn primary go block"
        id="focus-start"
        onClick={() => {
          const old = state.active.focus;
          afterStart(actions.startFocus(target), ui, actions, 'focus', old);
        }}
      >
        <Icon name="play" size={18} />
        <span>
          Start focus <span class="go-sub">{'·'} target {words(target.ms)}</span>
        </span>
      </button>
      <div class="source">
        <span>
          {targetSource(target, today)}. Stop it when something pulls you away.
        </span>
        <span class="links">
          {offer.harder && (
            <button type="button" class="link" onClick={() => setHarder(!harder)}>
              {harder ? 'Back to the first target' : `Your usual time instead: ${words(offer.harder.ms)}`}
            </button>
          )}
          {offer.target.ms > 8 * MIN && (
            <button
              type="button"
              class="link"
              id="focus-short"
              onClick={() => {
                const old = state.active.focus;
                afterStart(actions.startShortFocus(), ui, actions, 'focus', old);
              }}
            >
              Just 5 min
            </button>
          )}
        </span>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ running timers

function RunningTask() {
  const { state, actions, ui } = useApp();
  const a = state.active.task;
  const now = useNow(250, !a.pausedAt);
  const ms = taskElapsed(a, now);
  const marks = useMemo(() => actions.marksFor('task', now), [a.id, a.desc, state.rev]);
  const [editing, setEditing] = useState(false);
  const [breaking, setBreaking] = useState(false);
  const target = a.target && a.target.ms ? a.target : null;
  const today = dayKey(now);
  const stepped = Array.isArray(a.steps) && a.steps.length > 0;
  const cur = stepped ? currentIndex(a.steps) : -1;
  const counts = stepped ? stepCounts(a.steps) : null;
  // The last open step: closing it finishes the task.
  const onLast = stepped && (cur < 0 || !a.steps.slice(cur + 1).some((s) => s.ms === null && !s.skip));

  // One static line: the target, then the usual range, then nothing.
  let line = '';
  if (a.pausedAt) line = `Paused at ${timeOfDay(a.pausedAt)}.`;
  else if (stepped) line = '';
  else if (target && ms <= target.ms) line = `Target ${clock(target.ms)}. ${targetSource(target, today)}.`;
  else {
    const range = marks.find((m) => m.kind === 'range' && m.ms > ms);
    line = range ? `Inside your usual range until ${clock(range.ms)}.` : target ? '' : 'No similar task yet. This one sets the first time to beat.';
  }
  const pct = stepped ? ((counts.done + counts.skipped) / counts.total) * 100 : target ? Math.min(100, (ms / target.ms) * 100) : 0;

  const finish = () => {
    const out = actions.finishTask();
    if (!out) return;
    if (out.tooShort) {
      ui.toast('Under 20 seconds, so it was not saved.', {
        action: { label: 'Save anyway', run: () => saveAnyway(ui, actions, 'task', out) },
      });
      return;
    }
    ui.openSheet({ type: 'result', fresh: true, ...out });
  };

  return (
    <section class={`race ${a.pausedAt ? 'paused' : ''}`} aria-label="Running task timer">
      <div class="race-head">
        <span class="eyebrow">Task</span>
        {editing ? (
          <form
            class="rename"
            onSubmit={(e) => {
              e.preventDefault();
              actions.renameTask(e.currentTarget.elements.namedItem('desc').value);
              setEditing(false);
            }}
          >
            <input id="task-rename" name="desc" class="field" defaultValue={a.desc} maxlength={200} data-autofocus autoFocus />
            <button type="submit" class="btn small">
              Save
            </button>
          </form>
        ) : (
          <button type="button" class="race-title" onClick={() => setEditing(true)} title="Edit the description">
            <span>{a.desc}</span>
            <Icon name="edit" size={15} />
          </button>
        )}
      </div>
      <Clock ms={ms} label="Task time" />
      {(target || stepped) && (
        <div class={`track ${!stepped && ms > target.ms ? 'past' : ''}`} aria-hidden="true">
          <i style={{ width: `${pct}%` }} />
        </div>
      )}
      {(line || !stepped) && (
        <p class="mark-line" id="task-mark">
          {line || ' '}
        </p>
      )}

      {stepped && <StepsPanel a={a} ms={ms} />}

      <div class="race-actions">
        {a.pausedAt ? (
          <button type="button" class="btn" id="task-resume" onClick={() => actions.resumeTask()}>
            <Icon name="play" size={16} /> Resume
          </button>
        ) : (
          <button type="button" class="btn" id="task-pause" onClick={() => actions.pauseTask()}>
            <Icon name="pause" size={16} /> Pause
          </button>
        )}
        {stepped && !onLast ? (
          <button type="button" class="btn primary go" id="step-next" onClick={() => actions.nextStep()} disabled={Boolean(a.pausedAt)}>
            Next step <Icon name="right" size={18} />
          </button>
        ) : (
          <button type="button" class="btn primary go" id="task-finish" onClick={finish}>
            <Icon name="flag" size={18} /> Finish
          </button>
        )}
      </div>

      {breaking && (
        <StepsEditor
          id="break-steps"
          onUse={(names) => {
            actions.setSteps(names);
            setBreaking(false);
          }}
          onCancel={() => setBreaking(false)}
        />
      )}

      <div class="step-links">
        {!stepped && !breaking && (
          <button type="button" class="link" id="task-break" onClick={() => setBreaking(true)}>
            Break into steps
          </button>
        )}
        {stepped && !onLast && (
          <button type="button" class="link" id="task-finish-early" onClick={finish}>
            Finish now, without the remaining steps
          </button>
        )}
        <button
          type="button"
          class="link quiet"
          onClick={() => {
            const undo = state.active.task;
            actions.discard('task');
            ui.toast('Timer discarded. Nothing was logged.', { action: { label: 'Undo', run: () => actions.restoreActive('task', undo) } });
          }}
        >
          Discard this timer
        </button>
      </div>
    </section>
  );
}

function RunningFocus() {
  const { state, actions, ui } = useApp();
  const a = state.active.focus;
  const now = useNow(250);
  const ms = focusElapsed(a, now);
  const marks = useMemo(() => actions.marksFor('focus', now), [a.id, state.rev]);
  const { passed, next } = markStatus(marks, ms);
  const lastSeenMs = useRef(ms);
  const lastPassed = useRef(passed ? passed.ms : 0);
  const [whileAway, setWhileAway] = useState('');

  // A mark passed while the page is on screen gets a tick. Marks passed
  // while it was hidden are listed when it comes back.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        const cur = focusElapsed(a, Date.now());
        const got = marksBetween(marks, lastSeenMs.current, cur);
        if (got.length) setWhileAway(`Passed while you were away: ${got.map((m) => `${m.label} (${clock(m.ms)})`).join('; ')}.`);
        lastSeenMs.current = cur;
      } else {
        lastSeenMs.current = focusElapsed(a, Date.now());
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [a.id, marks]);

  useEffect(() => {
    const p = passed ? passed.ms : 0;
    if (p > lastPassed.current && document.visibilityState === 'visible' && ms - p < 3000) {
      sound('tick');
      buzz('tick');
    }
    lastPassed.current = p;
    if (document.visibilityState === 'visible') lastSeenMs.current = ms;
  }, [passed ? passed.ms : 0]);

  let line;
  if (next) {
    const lead = passed && passed.kind !== 'round' ? `Passed ${passed.label}. ` : '';
    line = `${lead}Next mark: ${clock(next.ms)}, ${next.label}.`;
  } else {
    line = passed ? `Passed ${passed.label}.` : '';
  }
  const from = passed ? passed.ms : 0;
  const pct = next ? Math.min(100, ((ms - from) / (next.ms - from)) * 100) : 100;

  const stop = () => {
    const out = actions.stopFocus();
    if (!out) return;
    if (out.tooShort) {
      ui.toast('Under 2 minutes, so it was not saved.', {
        action: { label: 'Save anyway', run: () => saveAnyway(ui, actions, 'focus', out) },
      });
      return;
    }
    ui.openSheet({ type: 'result', fresh: true, ...out });
  };

  return (
    <section class="race focus" aria-label="Running focus timer">
      <div class="race-head">
        <span class="eyebrow">Focus run</span>
        <span class="race-sub">since {timeOfDay(a.start)}</span>
      </div>
      <Clock ms={ms} label="Focus time" />
      <div class="track" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </div>
      <p class="mark-line" id="focus-mark">
        {line || ' '}
      </p>
      {whileAway && <p class="mark-line faint">{whileAway}</p>}
      <div class="race-actions">
        <button type="button" class="btn primary go" id="focus-stop" onClick={stop}>
          Stop
        </button>
      </div>
      <p class="hint">Stop when you get pulled away, or when the work is done.</p>
    </section>
  );
}

/** A timer left running too long: one row, below the start controls. */
function StaleRow({ slot }) {
  const { state, actions, ui } = useApp();
  const a = state.active[slot];
  const [picking, setPicking] = useState(false);
  const suggested = actions.suggestedEnd(slot);
  const canNow = actions.canEndNow(slot);
  const latest = actions.latestEnd(slot);
  const earliest = actions.earliestEnd(slot);
  const began = actions.startedAt(slot);
  const when = clockWhen;
  // After "Still going" the timer is back on screen: focus goes to its
  // main button, so the keyboard carries on from there.
  const stillGoing = () => {
    actions.keepGoing(slot);
    setTimeout(() => {
      const el = document.getElementById(slot === 'focus' ? 'focus-stop' : 'task-finish') || document.getElementById('step-next');
      if (el) el.focus();
    }, 60);
  };
  const what = slot === 'task' ? `‘${a.desc}’` : 'A focus run';
  // "Just now": it really did run until this moment. It is saved in full and
  // gets its card like any other.
  const endNow = () => {
    const out = slot === 'task' ? actions.finishTask() : actions.stopFocus();
    if (out && !out.tooShort) ui.openSheet({ type: 'result', fresh: true, ...out });
  };
  // An end time given after the fact gets no card: one line says what was saved.
  const logged = (rec) => {
    if (rec) ui.toast(loggedText(rec));
  };
  const pad = (n) => String(n).padStart(2, '0');
  const local = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  return (
    <div class="stale" id={`stale-${slot}`}>
      <p>
        {what} has been running since {when(began)}. When did it end?
      </p>
      <div class="chips">
        {suggested > 0 && (
          <button type="button" class="chip" id={`stale-${slot}-seen`} onClick={() => logged(actions.resolveStale(slot, suggested))}>
            <span>{when(suggested)}, when this was last on screen</span>
          </button>
        )}
        {canNow && (
          <button type="button" class="chip" id={`stale-${slot}-now`} onClick={endNow}>
            <span>Just now</span>
          </button>
        )}
        <button type="button" class="chip" aria-expanded={picking ? 'true' : 'false'} onClick={() => setPicking(!picking)}>
          <span>Pick a time</span>
        </button>
        {canNow && (
          <button type="button" class="chip" onClick={stillGoing}>
            <span>Still going</span>
          </button>
        )}
        <button
          type="button"
          class="chip"
          onClick={() => {
            const undo = state.active[slot];
            actions.discard(slot);
            ui.toast('Timer discarded. Nothing was logged.', { action: { label: 'Undo', run: () => actions.restoreActive(slot, undo) } });
          }}
        >
          <span>Discard</span>
        </button>
      </div>
      {picking && (
        <form
          class="start-row"
          onSubmit={(e) => {
            e.preventDefault();
            const v = e.currentTarget.elements.namedItem('end').value;
            const ts = v ? new Date(v).getTime() : 0;
            if (ts > earliest && ts <= latest) logged(actions.resolveStale(slot, ts));
            else if (earliest > began + MIN) ui.toast(`Pick a time after ${when(earliest)}, when it was last changed, and no later than ${when(latest)}.`);
            else ui.toast(latest < Date.now() - MIN ? `Pick a time after it started and no later than ${when(latest)}.` : 'Pick a time after it started and before now.');
          }}
        >
          <input
            id={`stale-end-${slot}`}
            name="end"
            type="datetime-local"
            class="field"
            aria-label="When it ended"
            data-autofocus
            min={local(earliest)}
            max={local(latest)}
            defaultValue={local(suggested || Math.min(latest, earliest + 20 * MIN))}
          />
          <button type="submit" class="btn">
            Set
          </button>
        </form>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ today

function TodayHabits({ now }) {
  const { state, actions, ui } = useApp();
  const today = dayKey(now);
  const list = activeHabits(state).filter((h) => isDue(h, today) || checkValue(state, h.id, today));
  const all = activeHabits(state);
  if (!all.length) return null;
  return (
    <section class="sec" aria-labelledby="today-h">
      <div class="sec-head">
        <h2 id="today-h">Today</h2>
        <button type="button" class="link" onClick={() => ui.go('habits')}>
          All habits
        </button>
      </div>
      {list.length ? (
        <div class="boxes">
          {list.map((h) => {
            const v = checkValue(state, h.id, today);
            return (
              <button
                key={h.id}
                type="button"
                class={`box ${v === 1 ? 'done' : v === 2 ? 'excused' : ''}`}
                role="checkbox"
                aria-checked={v === 1 ? 'true' : 'false'}
                id={`today-${h.id}`}
                onClick={() => {
                  const fb = actions.setHabitDay(h, today, v === 1 ? 0 : 1);
                  if (fb) ui.toast(fb.text);
                }}
              >
                <span class="tick" aria-hidden="true">
                  {v === 1 && <Icon name="check" size={18} />}
                </span>
                <span class="box-name">{h.name}</span>
                {v === 2 && <span class="t">not today</span>}
              </button>
            );
          })}
        </div>
      ) : (
        <p class="muted small">Nothing is scheduled for {weekdayShort(weekdayOf(today))}.</p>
      )}
    </section>
  );
}

function WeekFooter({ now }) {
  const { state, actions } = useApp();
  const wk = week(state, now, { liveToday: liveActive(state, now, actions) });
  const total = totalLine(state);
  return (
    <section class="sec weekfoot" aria-label="This week">
      <div class="dots" role="img" aria-label={weekLine(wk)}>
        {wk.cells.map((c) => (
          <span key={c.day} class={`dot-day ${c.active ? 'on' : ''} ${c.today ? 'today' : ''} ${c.future ? 'future' : ''}`}>
            <i />
            <b>{weekdayShort(weekdayOf(c.day)).slice(0, 1)}</b>
          </span>
        ))}
      </div>
      <p class="small" id="week-line">
        {weekLine(wk)}
        {wk.weeksMade > 0 && <span class="faint"> Weeks made so far: {wk.weeksMade}.</span>}
      </p>
      {total && (
        <p class="small muted" id="total-line">
          {total}
        </p>
      )}
    </section>
  );
}

// The two habits the request for this app named, one tap each.
export const HABIT_PRESETS = [
  { name: 'Class', days: [false, true, false, true, false, true, false] },
  { name: 'Gym', days: [false, true, true, true, true, true, false] },
];

/** Chips that open the habit editor: the presets not yet in use, then a blank one. */
export function StarterChips({ taken = [], other = true }) {
  const { ui } = useApp();
  const used = new Set(taken.map((n) => n.trim().toLowerCase()));
  return (
    <>
      {HABIT_PRESETS.filter((p) => !used.has(p.name.toLowerCase())).map((p) => (
        <button key={p.name} type="button" class="chip" onClick={() => ui.openSheet({ type: 'habit', preset: p })}>
          <Icon name="plus" size={14} />
          <span>{p.name}</span>
        </button>
      ))}
      {other && (
        <button type="button" class="chip" onClick={() => ui.openSheet({ type: 'habit' })}>
          <Icon name="plus" size={14} />
          <span>Something else</span>
        </button>
      )}
    </>
  );
}

/**
 * In the first days, after the first habit is added, the other starters
 * stay one tap away: until both are in use, there are three habits or
 * three logged entries, or the row is hidden.
 */
function HabitStarters() {
  const { state, actions } = useApp();
  const all = habits(state);
  const names = all.map((h) => h.name);
  const left = HABIT_PRESETS.filter((p) => !names.some((n) => n.trim().toLowerCase() === p.name.toLowerCase()));
  if (!all.length || all.length >= 3 || !left.length || hasFlag(state, 'tip:starters')) return null;
  return (
    <section class="sec" aria-label="More habits">
      <div class="chips" id="habit-starters">
        <StarterChips taken={names} />
        <button type="button" class="chip ghosty" onClick={() => actions.dismiss('tip:starters')}>
          <span>Hide</span>
        </button>
      </div>
    </section>
  );
}

function FirstRun() {
  const { actions, ui } = useApp();
  return (
    <section class="sec">
      <div class="empty">
        <p>
          <strong>Habits to tick off.</strong> Add the things you want a box for each day they happen, such as a class or the gym.
        </p>
        <div class="chips" style={{ marginTop: '10px' }}>
          <StarterChips />
        </div>
        <p class="small muted" style={{ marginTop: '12px' }}>
          Want to see the boards and charts filled in first?{' '}
          <button
            type="button"
            class="link"
            onClick={() => {
              actions.loadDemo();
              ui.toast('Example data added. Remove it any time from Progress.');
            }}
          >
            Load six weeks of example data
          </button>
        </p>
      </div>
    </section>
  );
}

/** Shown until dismissed, from the third entry on: the app cannot notify, so it has to live where work starts. */
function HomeTip() {
  const { state, actions } = useApp();
  if (hasFlag(state, 'tip:home')) return null;
  return (
    <section class="sec">
      <div class="empty">
        <p class="small">
          This app cannot send reminders. Put it where your work starts: add it to your phone’s home screen, and make it the page your laptop browser opens on.
        </p>
        <button type="button" class="link" onClick={() => actions.dismiss('tip:home')} style={{ marginTop: '6px' }}>
          Got it
        </button>
      </div>
    </section>
  );
}
