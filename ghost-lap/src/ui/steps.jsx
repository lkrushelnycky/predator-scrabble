// Steps on screen: the editor for laying them out, the panel on a running
// task that shows where you are, and the table on the result card.
//
// Nothing here is raced. A step shows the time it took and, where earlier
// runs exist, the time it usually takes, as two plain numbers.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { clock, words, timeOfDay, shortDate, dayKey, dayOf } from '../core/time.js';
import { parseSteps, currentIndex, stepCounts, stepUsuals, timeLeft, plannedMs, MAX_STEPS } from '../core/steps.js';
import { copyText } from '../platform/files.js';
import { useApp } from './app.jsx';
import { Icon } from './icons.jsx';
import { sound, buzz } from './fx.js';

/**
 * A box for typing or pasting steps, one per line.
 *   initial   step names to start from
 *   onUse(names), onCancel()
 */
export function StepsEditor({ initial = [], onUse, onCancel, id = 'steps-text', useLabel = 'Use these steps' }) {
  const [text, setText] = useState(initial.join('\n'));
  const names = parseSteps(text);
  return (
    <div class="steps-editor">
      <label class="label" for={id}>
        Steps, one per line. Paste a protocol or type the parts.
      </label>
      <textarea
        id={id}
        class="field area"
        rows={Math.min(10, Math.max(4, names.length + 1))}
        placeholder={'Thaw reagents on ice\nLabel tubes\nMaster mix\n…'}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        data-autofocus
      />
      <div class="sheet-actions">
        <button type="button" class="btn small primary" id={`${id}-use`} disabled={!names.length} onClick={() => onUse(names)}>
          {useLabel}
          {names.length ? ` (${names.length})` : ''}
        </button>
        <button type="button" class="btn small quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {names.length >= MAX_STEPS && <p class="faint small">Up to {MAX_STEPS} steps are kept.</p>}
    </div>
  );
}

const usualText = (u) => (u && u.n ? `${u.n >= 3 ? 'usual' : 'last time'} ${clock(u.n >= 3 ? u.medianMs : u.lastMs)}` : '');
// What to show for a step that has not started: how long it took before,
// or failing that the time written in its name.
const expectText = (u, name) => usualText(u) || (plannedMs(name) ? `planned ${clock(plannedMs(name))}` : '');

/**
 * The steps of the running task: the current one large, the list around
 * it, and the controls for moving through them.
 *   a    the running task
 *   ms   its active time now
 */
export function StepsPanel({ a, ms }) {
  const { state, actions } = useApp();
  const [all, setAll] = useState(false);
  const [form, setForm] = useState(null); // 'add' | 'note' | null
  const [draft, setDraft] = useState('');
  const steps = a.steps;
  const cur = currentIndex(steps);
  const counts = stepCounts(steps);
  const stepMs = Math.max(0, ms - (a.lapAt || 0));
  const namesKey = steps.map((s) => s.name).join('\n');
  const usuals = useMemo(() => {
    const { similar } = actions.offerTask(a.desc);
    return stepUsuals(steps, similar.map((x) => x.task));
  }, [a.desc, namesKey, state.log.size]);
  const left = timeLeft(steps, usuals, stepMs);

  const anchor = cur < 0 ? steps.length - 1 : cur;
  let from = 0;
  let to = steps.length;
  if (!all && steps.length > 7) {
    from = Math.max(0, Math.min(anchor - 2, steps.length - 6));
    to = Math.min(steps.length, from + 6);
  }
  const closed = counts.done + counts.skipped;
  const here = cur >= 0 ? steps[cur] : null;
  const planned = here ? plannedMs(here.name) : 0;
  const reached = planned > 0 && stepMs >= planned;

  // One tick when the time written in the step's name is reached, if the
  // page is on screen to hear it.
  const ticked = useRef(`${cur}:${reached}`);
  useEffect(() => {
    const key = `${cur}:${reached}`;
    if (reached && ticked.current === `${cur}:false` && document.visibilityState === 'visible' && stepMs - planned < 3000) {
      sound('tick');
      buzz('tick');
    }
    ticked.current = key;
  }, [cur, reached]);

  const openForm = (kind) => {
    setDraft(kind === 'note' && here ? here.note || '' : '');
    setForm(form === kind ? null : kind);
  };

  return (
    <div class="steps" id="steps-panel">
      {here ? (
        <div class="step-now" aria-live="polite">
          <div class="eyebrow">
            Step {cur + 1} of {steps.length}
          </div>
          <div class="step-name" id="step-current">
            {here.name}
          </div>
          <div class="step-meta" id="step-meta">
            <span class="num step-clock">{clock(stepMs)}</span> on this step
            {planned ? ` · planned ${clock(planned)}${reached ? ', reached' : ''}` : ''}
            {usualText(usuals[cur]) ? ` · ${usualText(usuals[cur])}` : ''}
          </div>
          {here.note && <div class="step-note">Note: {here.note}</div>}
        </div>
      ) : (
        <div class="step-now">
          <div class="eyebrow">Steps</div>
          <div class="step-name">All {steps.length} steps are closed. Finish when you are ready.</div>
        </div>
      )}

      <ol class="step-list" start={from + 1}>
        {steps.slice(from, to).map((s, k) => {
          const i = from + k;
          const state2 = s.ms !== null ? 'done' : s.skip ? 'skip' : i === cur ? 'cur' : 'is-next';
          return (
            <li key={i} class={`step ${state2}`} aria-current={i === cur ? 'step' : undefined}>
              <span class="step-i num">{s.ms !== null ? <Icon name="check" size={14} /> : i + 1}</span>
              <span class="step-n">{s.name}</span>
              <span class="step-t num">
                {s.ms !== null ? clock(s.ms) : s.skip ? 'skipped' : i === cur ? clock(stepMs) : expectText(usuals[i], s.name)}
              </span>
            </li>
          );
        })}
      </ol>
      {steps.length > 7 && (
        <button type="button" class="link" onClick={() => setAll(!all)}>
          {all ? 'Show fewer steps' : `Show all ${steps.length} steps`}
        </button>
      )}
      {left.of > 0 && left.known === left.of && left.ms >= 60_000 && (
        <p class="hint" id="steps-left">
          About {words(left.ms)} of steps left, going by earlier runs and planned times.
        </p>
      )}

      <div class="step-links">
        {closed > 0 && (
          <button type="button" class="link" id="step-back" onClick={() => actions.backStep()}>
            Back a step
          </button>
        )}
        {here && (
          <button type="button" class="link" id="step-skip" onClick={() => actions.skipStep()}>
            Skip this step
          </button>
        )}
        <button type="button" class="link" id="step-add" aria-expanded={form === 'add' ? 'true' : 'false'} onClick={() => openForm('add')}>
          Add a step
        </button>
        {here && (
          <button type="button" class="link" id="step-note" aria-expanded={form === 'note' ? 'true' : 'false'} onClick={() => openForm('note')}>
            {here.note ? 'Edit note' : 'Note on this step'}
          </button>
        )}
      </div>

      {form === 'add' && (
        <form
          class="start-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!draft.trim()) return;
            actions.addStep(draft, e.submitter && e.submitter.value === 'end' ? 'end' : 'next');
            setDraft('');
            setForm(null);
          }}
        >
          <input id="step-add-name" class="field" type="text" placeholder="Name of the new step" maxlength={120} value={draft} onInput={(e) => setDraft(e.currentTarget.value)} autoFocus />
          <button type="submit" class="btn small" value="next" disabled={!draft.trim()}>
            Next
          </button>
          <button type="submit" class="btn small" value="end" disabled={!draft.trim()}>
            At the end
          </button>
        </form>
      )}
      {form === 'note' && here && (
        <form
          class="start-row"
          onSubmit={(e) => {
            e.preventDefault();
            actions.noteStep(cur, draft);
            setForm(null);
          }}
        >
          <input id="step-note-text" class="field" type="text" placeholder="What you saw, changed or want on record" maxlength={500} value={draft} onInput={(e) => setDraft(e.currentTarget.value)} autoFocus />
          <button type="submit" class="btn small">
            Save
          </button>
        </form>
      )}
    </div>
  );
}

/** A finished task's steps as plain text, for pasting into a lab notebook. */
export function stepsAsText(rec) {
  const lines = [`${rec.desc} — ${shortDate(dayOf(rec))}, ${timeOfDay(rec.start)} to ${timeOfDay(rec.end)}, ${clock(rec.ms)} in total`];
  rec.steps.forEach((s, i) => {
    const time = s.ms !== null ? `${clock(s.ms)}${s.at ? `, done ${timeOfDay(s.at)}` : ''}` : s.skip ? 'skipped' : 'not reached';
    lines.push(`${i + 1}. ${s.name} — ${time}`);
    if (s.note) lines.push(`   Note: ${s.note}`);
  });
  return lines.join('\n');
}

/**
 * The steps of a finished task: what each took, when it was closed, and
 * what it took in earlier runs.
 *   rec      the finished task
 *   usuals   from stepUsuals(), one per step
 */
export function StepsTable({ rec, usuals }) {
  const { ui } = useApp();
  const steps = rec.steps;
  const max = Math.max(1, ...steps.map((s) => s.ms || 0), ...usuals.map((u) => (u && u.n ? u.medianMs : 0)));
  const anyUsual = usuals.some((u) => u && u.n);
  return (
    <div class="table-wrap">
      <table class="table steps-table" id="steps-table">
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">Time</th>
            {anyUsual && <th scope="col">Earlier</th>}
          </tr>
        </thead>
        <tbody>
          {steps.map((s, i) => {
            const u = usuals[i];
            return (
              <tr key={i} class={s.ms === null ? 'open' : ''}>
                <th scope="row">
                  <span class="st-name">
                    <span class="st-i num">{i + 1}</span>
                    <span>{s.name}</span>
                  </span>
                  {s.ms !== null && (
                    <span class="bar" aria-hidden="true">
                      <i style={{ width: `${Math.max(1.5, (s.ms / max) * 100)}%` }} />
                    </span>
                  )}
                  {s.ms !== null && s.at ? <span class="st-note">Done at {timeOfDay(s.at)}</span> : null}
                  {s.note && <span class="st-note">Note: {s.note}</span>}
                </th>
                <td class="num">{s.ms !== null ? clock(s.ms) : s.skip ? 'skipped' : 'not reached'}</td>
                {anyUsual && <td class="num faint">{u && u.n ? clock(u.n >= 3 ? u.medianMs : u.lastMs) : '–'}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      <button
        type="button"
        class="link"
        id="steps-copy"
        style={{ marginTop: '10px' }}
        onClick={async () => {
          ui.toast((await copyText(stepsAsText(rec))) ? 'Steps copied as text, with times and notes.' : 'Copying is not available in this view.');
        }}
      >
        Copy these steps as text
      </button>
    </div>
  );
}
