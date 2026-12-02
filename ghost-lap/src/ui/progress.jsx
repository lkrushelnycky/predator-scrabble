// Progress: totals that only go up, focus per day, patterns found in the
// log, what ends focus runs, and the settings and backup controls.
//
// Nothing here is put into words as a drop. The focus-per-day chart shows
// each day at its true height; a number that is down is given as its value
// alone, and only an improvement is called out.

import { useRef, useState } from 'preact/hooks';
import { tasks, focusRuns } from '../core/model.js';
import { dayKey, addDays, words, shortDate, HOUR } from '../core/time.js';
import { dailyTotals, weekSummary, whyBreakdown } from '../core/stats.js';
import { totals, nextHourMark, week, eased } from '../core/game.js';
import { shownPatterns, patternReady, WHY_LABEL } from '../core/insights.js';
import { hasDemo } from '../core/demo.js';
import { saveTextFile, readTextFile, copyText } from '../platform/files.js';
import { useApp, Guard } from './app.jsx';
import { useNow, ConfirmButton, Meter } from './bits.jsx';
import { DayColumns } from './charts.jsx';
import { Icon } from './icons.jsx';

export function Progress() {
  const { state, store, actions, ui, status } = useApp();
  const now = useNow(60_000);
  const today = dayKey(now);
  const [how, setHow] = useState(false);
  const fileRef = useRef(null);
  const exportBackup = async () => {
    const text = JSON.stringify(store.backup(), null, 1);
    const res = await saveTextFile(`ghost-lap-backup-${today}.json`, text);
    if (res === 'saved') ui.toast('Backup file saved.');
    else if (res === 'declined') ui.toast('Nothing was saved.');
    else if (res === 'busy') ui.toast('A save prompt is already waiting for your answer. Answer it, or try again in a moment.');
    else if (res === 'refused') ui.toast('The backup could not be saved from this view. Open the page in a browser to export.');
    else if (await copyText(text)) ui.toast('This view cannot save files, so the backup was copied. Paste it into a note to keep it.');
    else ui.toast('This view cannot save files. Open the page in a browser to export.');
  };

  const importBackup = async (file) => {
    try {
      const data = JSON.parse(await readTextFile(file));
      const res = store.restore(data);
      if (!res) ui.toast('That file is not a Ghost Lap backup.');
      else ui.toast(res.changed ? 'Backup brought in. Nothing you already had was removed.' : 'Everything in that backup is already here.');
    } catch {
      ui.toast('That file could not be read as a Ghost Lap backup.');
    }
  };

  return (
    <div class="cols">
      <div class="col">
        {/* The totals, the chart and the patterns are worked out from the
            whole log. If one of them cannot be drawn, the backup and erase
            controls in the other column must still be there. The guard is
            keyed on what is in the log, so the figures get a fresh try when
            an entry is added, removed or everything is erased. */}
        <Guard
          key={`${tasks(state).length}:${focusRuns(state).length}:${state.flags.wipedAt || 0}`}
          fallback={
            <p class="muted" id="figures-error" role="alert">
              These figures could not be drawn. Your data is kept, and a backup can still be exported.
            </p>
          }
        >
          <Figures now={now} />
        </Guard>
      </div>

      <div class="col">
        <section class="sec" aria-labelledby="how-h">
          <div class="sec-head">
            <h2 id="how-h">How targets are chosen</h2>
            <button type="button" class="link" aria-expanded={how ? 'true' : 'false'} onClick={() => setHow(!how)}>
              {how ? 'Hide' : 'Read'}
            </button>
          </div>
          {how && (
            <div class="prose">
              <p>
                Before each timer you get one target. Wherever possible it is a real entry of your own, from about a week ago, shown with its name and date. It is an ordinary one, never your best.
              </p>
              <p>
                It is picked so that you beat it about seven times in ten. A miss makes the next target easier by more than twice what a win makes it harder. After two misses in a row, and for the first few runs after several days away, the target is held to what your last few runs actually reached. The line under the Start button always says where the number came from.
              </p>
              <p>
                For a task, beating the target means finishing in that time or less. For a focus run, it means lasting at least that long. Use the Harder link when you want more, and Just 5 min when you want less. Neither changes later targets against you.
              </p>
              <p>
                A task broken into steps is not raced. Work that has to be checked as it goes should not be hurried, so it gets no target and no fastest-time records. Each step shows what it took in earlier runs, as information.
              </p>
              <p>
                Tasks are matched by their wording. If two are matched that should not be, use Not the same kind and they will no longer be compared.
              </p>
            </div>
          )}
        </section>

        <section class="sec" aria-labelledby="set-h">
          <div class="sec-head">
            <h2 id="set-h">Feedback</h2>
          </div>
          <div class="rows">
            {[
              ['sound', 'Sounds', 'A tick when a timer stops, more for a record'],
              ['haptics', 'Vibration', 'On phones that support it'],
              ['motion', 'Animation', 'Confetti and the staged result card'],
            ].map(([key, label, sub]) => (
              <label class="row switch" key={key} for={`set-${key}`}>
                <span class="grow">
                  <span class="title">{label}</span>
                  <span class="sub" style={{ display: 'block' }}>
                    {sub}
                  </span>
                </span>
                <input id={`set-${key}`} type="checkbox" checked={Boolean(state.settings[key])} onChange={(e) => actions.setSetting({ [key]: e.currentTarget.checked })} />
              </label>
            ))}
          </div>
        </section>

        <section class="sec" aria-labelledby="data-h">
          <div class="sec-head">
            <h2 id="data-h">Your data</h2>
          </div>
          <p class="small" id="save-status">
            <Icon name={status.mode === 'account' ? 'cloud' : 'device'} size={16} style={{ verticalAlign: '-3px', marginRight: '6px' }} />
            {status.mode === 'account'
              ? status.state === 'saving'
                ? 'Saving to your Claude account.'
                : status.state === 'starting'
                  ? 'Connecting to your Claude account.'
                  : status.state === 'saved'
                    ? 'Saved to your Claude account. It follows you to any device where you open this page signed in.'
                    : ''
              : status.state === 'starting'
                ? 'Loading.'
                : status.state === 'saved'
                  ? 'Saved in this browser on this device only. Export a backup now and then.'
                  : ''}
            {status.detail ? ` ${status.detail}` : ''}
          </p>
          <div class="sheet-actions">
            <button type="button" class="btn small" id="data-export" onClick={exportBackup}>
              <Icon name="save" size={15} /> Export a backup
            </button>
            <button type="button" class="btn small" id="data-import" onClick={() => fileRef.current && fileRef.current.click()}>
              <Icon name="load" size={15} /> Import a backup
            </button>
            <input
              ref={fileRef}
              id="data-file"
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const f = e.currentTarget.files && e.currentTarget.files[0];
                if (f) importBackup(f);
                e.currentTarget.value = '';
              }}
            />
          </div>
          <div class="sheet-actions">
            {hasDemo(state) ? (
              <ConfirmButton
                id="demo-remove"
                label="Remove the example data"
                confirmLabel="Tap again to remove it"
                class="btn small"
                onConfirm={() => {
                  actions.clearDemo();
                  ui.toast('Example data removed. Your own entries were not touched.');
                }}
              />
            ) : (
              <button
                type="button"
                class="btn small"
                id="demo-add"
                onClick={() => {
                  actions.loadDemo();
                  ui.toast('Six weeks of example data added.');
                }}
              >
                Add example data
              </button>
            )}
            <ConfirmButton
              id="data-erase"
              label="Erase everything"
              confirmLabel="Tap again: this cannot be undone"
              class="btn small danger"
              onConfirm={() => {
                actions.eraseAll();
                ui.toast('Everything erased.');
              }}
            />
          </div>
          <p class="faint small">Importing merges a backup into what is here; it never removes anything. Example data is marked and can be removed without touching your own entries.</p>
        </section>
      </div>
    </div>
  );
}

// "This week so far: 40 min of focus, 2 tasks." Only what there is: a week
// with no focus run yet says nothing about focus, and an empty week nothing
// at all.
function weekSoFar(ws) {
  const parts = [];
  if (ws.thisWeek.focusMs) parts.push(`${words(ws.thisWeek.focusMs)} of focus`);
  if (ws.thisWeek.taskCount) parts.push(`${ws.thisWeek.taskCount} ${ws.thisWeek.taskCount === 1 ? 'task' : 'tasks'}`);
  return parts.length ? `This week so far: ${parts.join(', ')}.` : '';
}

/** Everything on Progress that is worked out from the log. */
function Figures({ now }) {
  const { state } = useApp();
  const today = dayKey(now);
  const t = totals(state);
  const wk = week(state, now);
  const runs = focusRuns(state);
  const taskList = tasks(state);
  const days = dailyTotals(taskList, runs, today, 14);
  const [table, setTable] = useState(false);
  const ws = weekSummary(taskList, runs, today);
  const isEased = eased(state, now);
  const seen = shownPatterns(state);
  const ready = patternReady(state, now, { eased: isEased });
  const why = whyBreakdown(runs, addDays(today, -30));
  const whyTotal = why.reduce((s, w) => s + w.count, 0);
  const nextHour = t.runs ? nextHourMark(t.focusMs) : 0;
  const ahead = ws.thisWeek.focusMs - ws.lastWeekSameDays.focusMs;

  const tiles = [
    { label: 'Focus time', value: t.runs ? words(t.focusMs) : 'None yet', sub: nextHour ? `${words(nextHour - t.focusMs)} to ${nextHour / HOUR} h` : 'Starts with your first run' },
    { label: 'Focus runs', n: t.runs, sub: '2 minutes or longer' },
    { label: 'Tasks finished', n: t.tasks, sub: 'timed start to finish' },
    { label: 'Habit checks', n: t.checks, sub: 'boxes ticked' },
    { label: 'Active days', n: t.activeDays, sub: 'a timer or a tick' },
    { label: 'Weeks made', n: wk.weeksMade, sub: '3 or more active days' },
  ]
    // A total is shown from its first one on; none is printed as a zero.
    .filter((x) => x.value || x.n > 0)
    .map((x) => (x.value ? x : { ...x, value: String(x.n) }));

  return (
    <>
        <section class="sec" aria-labelledby="totals-h">
          <div class="sec-head">
            <h2 id="totals-h">Totals</h2>
            <span class="aside">These only go up</span>
          </div>
          <div class="tiles">
            {tiles.map((x) => (
              <div class="tile" key={x.label}>
                <div class="tile-label">{x.label}</div>
                <div class="tile-value">{x.value}</div>
                <div class="tile-sub">{x.sub}</div>
              </div>
            ))}
          </div>
        </section>

        <section class="sec" aria-labelledby="days-h">
          <div class="sec-head">
            <h2 id="days-h">Focus per day</h2>
            <span class="aside">Last 14 days</span>
          </div>
          {t.runs === 0 ? (
            <div class="empty">Your focus time per day will be drawn here once you have stopped your first focus run.</div>
          ) : (
            <>
              <DayColumns days={days} today={today} />
              <p class="small muted">
                {weekSoFar(ws)}
                {ahead > 0 && ws.lastWeekSameDays.focusMs > 0 ? ` That is ${words(ahead)} more than by this point last week.` : ''}
              </p>
              <button type="button" class="link" aria-expanded={table ? 'true' : 'false'} onClick={() => setTable(!table)}>
                {table ? 'Hide the table' : 'Show as a table'}
              </button>
              {table && (
                <div class="table-wrap">
                  <table class="table" id="days-table">
                    <thead>
                      <tr>
                        <th scope="col">Day</th>
                        <th scope="col">Focus</th>
                        <th scope="col">Runs</th>
                        <th scope="col">Tasks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...days].reverse().map((d) => (
                        <tr key={d.day}>
                          <th scope="row">{d.day === today ? 'Today' : shortDate(d.day)}</th>
                          <td class="num">{d.focusMs ? words(d.focusMs) : '–'}</td>
                          <td class="num">{d.runCount || '–'}</td>
                          <td class="num">{d.taskCount || '–'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>

        <section class="sec" aria-labelledby="patterns-h">
          <div class="sec-head">
            <h2 id="patterns-h">Patterns in your log</h2>
          </div>
          {ready && <p class="status minor">A pattern is ready. It shows after your next finished timer.</p>}
          {seen.length === 0 ? (
            <div class="empty">
              Patterns appear here as the log grows: when your focus runs last longest, what happens after a short one, what tends to end them. Each needs at least five entries on both sides of a comparison, so the first usually takes two or three weeks.
            </div>
          ) : (
            <div class="rows" id="patterns">
              {seen.map((p) => (
                <div class="row align-top" key={p.id}>
                  <div class="grow">
                    <div class="eyebrow">{p.kind}</div>
                    <div>{p.text}</div>
                    <div class="sub">
                      Based on {p.basis}, as of {shortDate(dayKey(p.at))}.
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {whyTotal >= 3 && (
          <section class="sec" aria-labelledby="why-h">
            <div class="sec-head">
              <h2 id="why-h">What ended your focus runs</h2>
              <span class="aside">Last 30 days, {whyTotal} with a reason</span>
            </div>
            <div class="meters" id="why-list">
              {why.map((w) => (
                <div class="meter-row" key={w.why}>
                  <span class="meter-name">{WHY_LABEL[w.why] || w.why}</span>
                  <Meter value={w.count} max={why[0].count} label={`${WHY_LABEL[w.why] || w.why}: ${w.count}`} />
                  <span class="num meter-val">{w.count}</span>
                </div>
              ))}
            </div>
          </section>
        )}
    </>
  );
}
