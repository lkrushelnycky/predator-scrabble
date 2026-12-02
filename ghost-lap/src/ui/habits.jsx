// Habits: one row per habit, one box per day. Consistency is a rolling
// count, not a streak. A due day with nothing entered is a plain outline,
// the same weight as a day off: the app does not know what happened and
// does not call it missed.

import { useMemo, useState } from 'preact/hooks';
import { habits, checkValue, hasFlag } from '../core/model.js';
import { dayKey, addDays, weekStart, weekdayShort, weekdayOf, weekdayName, shortDate, relDay } from '../core/time.js';
import { habitSummary, habitGrid, isDue } from '../core/stats.js';
import { gapTest, openBoxes, activeToday, eased } from '../core/game.js';
import { useApp } from './app.jsx';
import { useNow } from './bits.jsx';
import { Icon } from './icons.jsx';
import { StarterChips } from './run.jsx';
import { pref, setPref } from './device.js';

const STATE_WORD = {
  done: 'done',
  excused: 'did not apply',
  open: 'due today, open',
  none: 'no entry',
  off: 'not due',
  before: 'not due',
  paused: 'paused',
  gap: 'nothing entered around then, left out of the count',
  future: 'coming up',
};

function Cell({ habit, cell, today, small = false }) {
  const { actions, ui } = useApp();
  const { day, state } = cell;
  const due = isDue(habit, day);
  const label = `${habit.name}, ${day === today ? 'today' : shortDate(day)}: ${STATE_WORD[state]}`;
  return (
    <button
      type="button"
      class={`cell ${state} ${due ? 'due' : ''} ${day === today ? 'today' : ''} ${small ? 'mini' : ''}`}
      disabled={state === 'future'}
      aria-label={label}
      title={label}
      onClick={() => {
        const fb = actions.cycleHabitDay(habit, day);
        if (fb && fb.text) ui.toast(fb.text, fb.prev === 0 ? {} : { ms: 2600 });
      }}
    >
      {state === 'done' && <Icon name="check" size={small ? 12 : 18} />}
    </button>
  );
}

/** Words for a habit's week that point forward and never show a zero count. */
function weekText(habit, valueOf, today) {
  const monday = weekStart(today);
  let done = 0;
  const open = [];
  for (let i = 0; i < 7; i++) {
    const day = addDays(monday, i);
    const v = valueOf(habit.id, day);
    if (v === 1) done++;
    else if (v !== 2 && isDue(habit, day) && day >= today) open.push(day === today ? 'today' : weekdayShort(weekdayOf(day)));
  }
  const openText = open.length ? `${open.join(open.length === 2 ? ' and ' : ', ').replace(/, ([^,]*)$/, ' and $1')} ${open.length === 1 ? 'is' : 'are'} open` : '';
  if (done && openText) return `${done} this week. ${openText[0].toUpperCase()}${openText.slice(1)}.`;
  if (done) return `${done} this week.`;
  if (openText) return `${openText[0].toUpperCase()}${openText.slice(1)} this week.`;
  return '';
}

export function Habits() {
  const { state, ui } = useApp();
  const now = useNow(60_000);
  const today = dayKey(now);
  // The earlier weeks are open from the start once a habit has a week of
  // history, so the grid is on the page without a tap. Opening or closing
  // them is remembered on this device.
  const [earlierPref, setEarlierPref] = useState(() => pref('habits-earlier', null));
  const setEarlier = (v) => {
    setEarlierPref(v);
    setPref('habits-earlier', v);
  };
  const inGap = gapTest(state, now);
  const valueOf = (id, d) => checkValue(state, id, d);
  const all = habits(state);
  const live = all.filter((h) => !h.archived);
  const paused = all.filter((h) => h.archived);
  const monday = weekStart(today);
  const cols = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  // Not while targets are being eased (a thin stretch, or the first days
  // back): the grid of earlier weeks is then one tap away, not the first
  // thing on the page.
  const earlier = earlierPref === null ? live.some((h) => dayKey(h.created) < monday) && !eased(state, now) : earlierPref;

  return (
    <>
      <section class="sec" aria-labelledby="habits-h">
        <div class="sec-head">
          <h2 id="habits-h">This week</h2>
          <button type="button" class="btn small" id="habit-add" onClick={() => ui.openSheet({ type: 'habit' })}>
            <Icon name="plus" size={14} /> Add habit
          </button>
        </div>

        {live.length === 0 ? (
          <div class="empty">
            <p>
              No habits yet. Add one for each thing you want to tick off on the days it happens: a class you attend, the gym. Each gets a row here and a box on Run on the days it is due.
            </p>
            <div class="chips" style={{ marginTop: '10px' }}>
              <StarterChips taken={all.map((h) => h.name)} other={false} />
            </div>
          </div>
        ) : (
          <div class="grid" role="table" aria-label="Habits this week">
            <div class="grid-row head" role="row">
              <span role="columnheader" class="sr">
                Habit
              </span>
              {cols.map((d) => (
                <span key={d} role="columnheader" class={`col-h ${d === today ? 'today' : ''}`} aria-label={weekdayName(weekdayOf(d))}>
                  {weekdayShort(weekdayOf(d)).slice(0, 2)}
                </span>
              ))}
            </div>
            {live.map((h) => {
              const sum = habitSummary(h, valueOf, today, { inGap });
              const week = habitGrid(h, valueOf, today, 1, inGap)[0];
              const wt = weekText(h, valueOf, today);
              return (
                <div class="habit" key={h.id} id={`habit-${h.id}`}>
                  <div class="habit-head">
                    <button type="button" class="habit-name" onClick={() => ui.openSheet({ type: 'habit', id: h.id })} title="Edit this habit">
                      <span>{h.name}</span>
                      <Icon name="edit" size={14} />
                    </button>
                    {/* Never a zero: with nothing ticked the week line below speaks instead. */}
                    <span class="habit-count num">
                      {sum.of >= 2 && sum.done > 0 ? `${sum.done} of last ${sum.of}` : ''}
                    </span>
                  </div>
                  <div class="grid-row" role="row">
                    {week.cells.map((c) => (
                      <Cell key={c.day} habit={h} cell={c} today={today} />
                    ))}
                  </div>
                  {wt && <p class="small muted habit-week">{wt}</p>}
                </div>
              );
            })}
          </div>
        )}

        {live.length > 0 && (
          <div class="legend">
            <span>
              <i class="key done" />
              done
            </span>
            <span>
              <i class="key none" />
              due
            </span>
            <span>
              <i class="key excused" />
              did not apply
            </span>
            <span>
              <i class="key off" />
              not due
            </span>
          </div>
        )}
        {live.length > 0 && <Backfill now={now} />}
        {live.length > 0 && (
          <p class="faint small">
            Tap a box to tick it. Tap again if it did not apply that day (class cancelled, away, ill): it is then left out of the count. A third tap clears it. After
            days with nothing entered here at all, only the first two count; the rest are left out.
          </p>
        )}
      </section>

      {live.length > 0 && (
        <section class="sec" aria-labelledby="earlier-h">
          <div class="sec-head">
            <h2 id="earlier-h">Earlier weeks</h2>
            <button type="button" class="link" id="habits-earlier" aria-expanded={earlier ? 'true' : 'false'} onClick={() => setEarlier(!earlier)}>
              {earlier ? 'Hide' : 'Show the last 8 weeks'}
            </button>
          </div>
          {earlier &&
            live.map((h) => {
              const weeks = habitGrid(h, valueOf, today, 9, inGap).slice(0, 8);
              const sum = habitSummary(h, valueOf, today, { inGap, window: 1000 });
              return (
                <div class="history" key={h.id}>
                  <div class="habit-head">
                    <span class="habit-name static">{h.name}</span>
                    <span class="habit-count num">
                      {[sum.done > 0 ? `${sum.done} of ${sum.of} due days` : '', sum.bestRun >= 3 ? `best: ${sum.bestRun} in a row` : ''].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <div class="heat" role="table" aria-label={`${h.name}, last 8 weeks`}>
                    {weeks.map((w) => {
                      const gapWeek = w.cells.every((c) => c.state === 'gap' || c.state === 'off' || c.state === 'paused');
                      return (
                        <div class="heat-row" role="row" key={w.start}>
                          <span class="heat-label">{shortDate(w.start).replace(/^\w+ /, '')}</span>
                          {gapWeek && w.cells.some((c) => c.state !== 'off') ? (
                            <span class="heat-gap">{w.cells.some((c) => c.state === 'gap') ? 'no entries' : 'paused'}</span>
                          ) : (
                            w.cells.map((c) => <Cell key={c.day} habit={h} cell={c} today={today} small />)
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
        </section>
      )}

      {paused.length > 0 && (
        <section class="sec" aria-labelledby="paused-h">
          <div class="sec-head">
            <h2 id="paused-h">Paused</h2>
          </div>
          <div class="rows">
            {paused.map((h) => (
              <button key={h.id} type="button" class="row" onClick={() => ui.openSheet({ type: 'habit', id: h.id })}>
                <span class="grow title">{h.name}</span>
                <span class="sub">Resume or delete</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

/**
 * Earlier open boxes from the last week, as chips: "tap any that happened,
 * leave the rest". It lives here, with the grid, and only shows once
 * something has been done today; the home screen never lists past boxes.
 */
function Backfill({ now }) {
  const { state, actions, ui } = useApp();
  const today = dayKey(now);
  const key = `hide-backfill:${today}`;
  const open = useMemo(() => openBoxes(state, now), [state.rev, today]);
  // The boxes of this week are already in the grid above.
  const monday = weekStart(today);
  const show = open.filter((o) => o.day < monday).slice(-6);
  if (!show.length || !activeToday(state, now) || hasFlag(state, key)) return null;
  return (
    <div id="backfill">
      <p class="muted small">Some days last week have open boxes. Tap any that happened and leave the rest.</p>
      <div class="chips">
        {show.map(({ habit, day }) => (
          <button
            key={habit.id + day}
            type="button"
            class="chip"
            onClick={() => {
              const fb = actions.setHabitDay(habit, day, 1);
              if (fb) ui.toast(fb.text);
            }}
          >
            {/* The day first: it is what tells two chips apart when a long name is cut. */}
            <span>
              {relDay(day, today)}: {habit.name}
            </span>
          </button>
        ))}
        <button type="button" class="chip ghosty" onClick={() => actions.dismiss(key)}>
          <span>Hide</span>
        </button>
      </div>
    </div>
  );
}
