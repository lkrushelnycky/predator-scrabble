// Boards: the longest focus runs and the biggest focus days, in windows
// that open on this week; then the tasks by kind; then the whole log, where
// every entry can be opened and corrected.

import { useMemo, useState } from 'preact/hooks';
import { tasks, focusRuns } from '../core/model.js';
import { dayKey, dayOf, calDay, clock, words, shortDate, relDay, timeOfDay } from '../core/time.js';
import { boards, dayBoards } from '../core/stats.js';
import { sinceDay } from '../core/game.js';
import { suggestions } from '../core/similarity.js';
import { useApp } from './app.jsx';
import { Seg, Stamp, useNow } from './bits.jsx';

// An empty board is an open top spot, not a count of nothing.
const EMPTY = {
  week: 'This week’s board is open. The next focus run takes the top spot.',
  d30: 'The 30-day board is open. The next focus run takes the top spot.',
  all: 'Start a focus run from Run: it stops when you get pulled away, and lands here.',
  since: 'This board is open. The next focus run takes the top spot.',
};
const LOG_STEP = 30;

export function Boards() {
  const { state, ui, actions } = useApp();
  const now = useNow(60_000);
  const today = dayKey(now);
  const runs = focusRuns(state);
  const since = sinceDay(state, now);
  // Always opens on this week. The "since" window is one tap away.
  const [period, setPeriod] = useState('week');
  const [mode, setMode] = useState('runs');
  const [full, setFull] = useState(false);
  const active = period === 'since' && !since ? 'week' : period;

  const run = useMemo(() => boards(runs, now, { sinceDay: since, limit: 10 }), [state.rev, today, since]);
  const day = useMemo(() => dayBoards(runs, now, { sinceDay: since, limit: 10 }), [state.rev, today, since]);
  const rowsAll = mode === 'runs' ? run[active] : day[active];
  const rows = rowsAll.slice(0, full ? 10 : 5);
  const top = rowsAll.length ? rowsAll[0].run ? rowsAll[0].run.ms : rowsAll[0].ms : 0;

  const periods = [
    ...(since ? [{ value: 'since', label: `Since ${shortDate(since).replace(/^\w+ /, '')}` }] : []),
    { value: 'week', label: 'This week' },
    { value: 'd30', label: '30 days' },
    { value: 'all', label: 'All time' },
  ];

  const taskList = tasks(state);
  const kinds = useMemo(() => suggestions('', taskList, 40, now).sort((a, b) => b.count - a.count || b.lastEnd - a.lastEnd), [state.rev]);
  // Every entry, newest first: the one place from which any of them can be
  // opened, corrected or deleted.
  const log = useMemo(() => [...taskList, ...runs].sort((a, b) => b.end - a.end), [state.rev]);
  const [shown, setShown] = useState(8);

  return (
    <>
      <section class="sec" aria-labelledby="board-h">
        <div class="sec-head">
          <h2 id="board-h">Focus boards</h2>
          <span class="aside">Longest time before something pulled you away</span>
        </div>
        <div class="filters">
          <Seg label="Window" options={periods} value={active} onChange={setPeriod} />
          <Seg
            label="Board"
            options={[
              { value: 'runs', label: 'Single runs' },
              { value: 'days', label: 'Whole days' },
            ]}
            value={mode}
            onChange={setMode}
          />
        </div>
        {rows.length === 0 ? (
          <div class="empty">{EMPTY[active]}</div>
        ) : (
          <ol class="board" id="board">
            {rows.map((row) => {
              const ms = mode === 'runs' ? row.run.ms : row.ms;
              const isNew = mode === 'runs' && now - row.run.end < 20 * 60_000;
              const inner = (
                <>
                  <span class="rank num">{row.rank}</span>
                  <span class="grow">
                    <span class="board-top">
                      <strong class="num board-time">{mode === 'runs' ? clock(ms) : words(ms)}</strong>
                      {isNew && <Stamp kind="you">new</Stamp>}
                      {mode === 'runs' && row.run.edited ? <Stamp>edited</Stamp> : null}
                    </span>
                    <span class="bar" aria-hidden="true">
                      <i style={{ width: `${Math.max(2, (ms / top) * 100)}%` }} />
                    </span>
                    <span class="sub">
                      {mode === 'runs'
                        ? `${relDay(dayOf(row.run), today)}${row.run.note ? ` · on ‘${row.run.note}’` : ''}`
                        : `${relDay(row.day, today)} · ${row.runs} ${row.runs === 1 ? 'run' : 'runs'}`}
                    </span>
                  </span>
                </>
              );
              return mode === 'runs' ? (
                <li key={row.run.id}>
                  <button type="button" class={`board-row ${isNew ? 'new' : ''}`} onClick={() => ui.openSheet({ type: 'result', id: row.run.id })}>
                    {inner}
                  </button>
                </li>
              ) : (
                <li key={row.day}>
                  <div class="board-row">{inner}</div>
                </li>
              );
            })}
          </ol>
        )}
        {rowsAll.length > 5 && (
          <button type="button" class="link" onClick={() => setFull(!full)}>
            {full ? 'Show the top 5' : `Show the top ${Math.min(10, rowsAll.length)}`}
          </button>
        )}
      </section>

      <section class="sec" aria-labelledby="kinds-h">
        <div class="sec-head">
          <h2 id="kinds-h">Tasks by kind</h2>
          <span class="aside">Grouped by wording</span>
        </div>
        {kinds.length === 0 ? (
          <div class="empty">
            No tasks yet. Type what you are starting on Run and press Start. When you finish, it is compared with earlier tasks that are worded alike.
          </div>
        ) : (
          <div class="rows">
            {kinds.slice(0, 15).map((k) => (
              <button key={k.lastId} type="button" class="row" onClick={() => ui.openSheet({ type: 'result', id: k.lastId })}>
                <span class="grow">
                  <span class="title">{k.desc}</span>
                  <span class="sub" style={{ display: 'block' }}>
                    {k.count} logged, most recently {relDay(dayOf(state.log.get(k.lastId) || { end: k.lastEnd }), today)}
                    {k.steps ? `, in ${k.steps.length} steps` : ''}
                  </span>
                </span>
                {/* Times come from the entries fit to compare (see core/rules.js).
                    A task done in steps is not raced, so it shows no fastest. */}
                {k.timed > 0 && (
                  <span class="kind-times">
                    <span>
                      <b class="num">{clock(k.medianMs)}</b>
                      <i>{k.timed >= 3 ? 'usual' : k.timed === 1 ? 'only time' : 'average'}</i>
                    </span>
                    {k.timed >= 2 && !k.steps && (
                      <span>
                        <b class="num">{clock(k.fastestMs)}</b>
                        <i>fastest</i>
                      </span>
                    )}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </section>

      {log.length > 0 && (
        <section class="sec" aria-labelledby="log-h">
          <div class="sec-head">
            <h2 id="log-h">Log</h2>
            <span class="aside">Every entry, newest first. Tap one to open or correct it.</span>
          </div>
          <div class="rows" id="log">
            {log.slice(0, shown).map((r) => (
              <button key={r.id} type="button" class="row" onClick={() => ui.openSheet({ type: 'result', id: r.id })}>
                <span class="grow">
                  <span class="title small">{r.kind === 'task' ? r.desc : r.note ? `Focus run, on ‘${r.note}’` : 'Focus run'}</span>
                  <span class="sub" style={{ display: 'block' }}>
                    {relDay(calDay(r.end), calDay(now))}, {timeOfDay(r.end)}
                    {r.kind === 'task' && r.why === 'partway' ? ' · stopped partway' : ''}
                    {r.ask === 'short' ? ' · finished, or stopped partway? Open it to say' : ''}
                  </span>
                </span>
                {r.edited ? <Stamp>edited</Stamp> : null}
                <span class="num">{clock(r.ms)}</span>
              </button>
            ))}
          </div>
          {log.length > shown && (
            <button type="button" class="link" id="log-more" onClick={() => setShown(shown + LOG_STEP)}>
              Show {Math.min(LOG_STEP, log.length - shown)} more of {log.length}
            </button>
          )}
        </section>
      )}
      {!log.length && (
        <p class="muted small">
          Nothing here yet.{' '}
          <button type="button" class="link" onClick={() => actions.loadDemo()}>
            Load example data
          </button>{' '}
          to see how the boards look once they fill in.
        </p>
      )}
    </>
  );
}
