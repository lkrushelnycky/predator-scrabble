// The shell: header, four tabs, the sheet and toast layers.

import { createContext } from 'preact';
import { useContext, useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { stampFlag, taskElapsed, focusElapsed } from '../core/model.js';
import { dipChange, totals } from '../core/game.js';
import { words, clock } from '../core/time.js';
import { setFxPrefs } from './fx.js';
import { Icon, GhostMark } from './icons.jsx';
import { Run } from './run.jsx';
import { Boards } from './boards.jsx';
import { Habits } from './habits.jsx';
import { Progress } from './progress.jsx';
import { SheetHost } from './sheets.jsx';

const Ctx = createContext(null);
export const useApp = () => useContext(Ctx);

const TABS = [
  { id: 'run', label: 'Run', icon: 'run' },
  { id: 'boards', label: 'Boards', icon: 'boards' },
  { id: 'habits', label: 'Habits', icon: 'habits' },
  { id: 'progress', label: 'Progress', icon: 'progress' },
];

const tabFromHash = () => {
  const h = (window.location.hash || '').replace('#', '');
  return TABS.some((t) => t.id === h) ? h : 'run';
};

export function App({ store, actions, bind }) {
  const [tick, bump] = useReducer((x) => x + 1, 0);
  const [status, setStatus] = useState(store.status);
  const [tab, setTabState] = useState(tabFromHash);
  const [sheet, setSheet] = useState(null);
  const [toasts, setToasts] = useState([]);
  const toastId = useRef(0);

  useEffect(() => {
    bind(bump, setStatus);
    setStatus(store.status);
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    // Check once on open whether targets should start or stop being eased.
    const change = dipChange(store.state, Date.now());
    if (change) store.commit(stampFlag(store.state, change === 'on' ? 'dip:on' : 'dip:off'));
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const state = store.state;
  setFxPrefs(state.settings);

  // In a browser tab, the title carries the running time so it can be read
  // without switching back to the page. The focus run wins if both run.
  const focus = state.active.focus;
  const task = state.active.task;
  const titleKey = focus ? `f${focus.id}` : task ? `t${task.id}:${task.pausedAt || 0}:${task.pausedMs || 0}` : '';
  useEffect(() => {
    if (!titleKey) return undefined;
    const paint = () => {
      const a = store.state.active;
      const ms = a.focus ? focusElapsed(a.focus, Date.now()) : taskElapsed(a.task, Date.now());
      document.title = `${clock(ms)} \u00b7 Ghost Lap`;
    };
    paint();
    const id = setInterval(paint, 1000);
    return () => {
      clearInterval(id);
      document.title = 'Ghost Lap';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [titleKey]);

  const ui = useMemo(() => {
    const closeToast = (id) => setToasts((list) => list.filter((t) => t.id !== id));
    return {
      go(id) {
        setTabState(id);
        try {
          window.history.replaceState(null, '', `#${id}`);
        } catch {
          window.location.hash = id;
        }
        window.scrollTo(0, 0);
      },
      openSheet: (s) => setSheet(s),
      closeSheet: () => setSheet(null),
      toast(text, opts = {}) {
        if (!text) return;
        const id = ++toastId.current;
        setToasts((list) => [...list.slice(-2), { id, text, action: opts.action }]);
        setTimeout(() => closeToast(id), opts.ms || (opts.action ? 7000 : 3800));
      },
      closeToast,
    };
  }, []);

  const t = totals(state);
  const value = { store, state, actions, ui, status, tick, tab };

  return (
    <Ctx.Provider value={value}>
      <div class="app">
        <header class="top">
          <div class="top-in">
            <button type="button" class="brand" onClick={() => ui.go('run')} aria-label="Ghost Lap, go to Run">
              <GhostMark />
              <span>Ghost Lap</span>
            </button>
            <nav class="tabs" aria-label="Sections">
              <div class="tabs-in">
                {TABS.map((x) => (
                  <button key={x.id} type="button" class="tab" aria-current={tab === x.id ? 'page' : undefined} onClick={() => ui.go(x.id)}>
                    <Icon name={x.icon} size={22} />
                    <span>{x.label}</span>
                  </button>
                ))}
              </div>
            </nav>
            <div class="top-spacer" />
            {status.state === 'problem' ? (
              <button type="button" class="total-chip warn" onClick={() => ui.go('progress')}>
                <Icon name="info" size={16} />
                <span>Saving problem</span>
              </button>
            ) : (
              t.runs > 0 && (
                <button type="button" class="total-chip" onClick={() => ui.go('progress')} aria-label={`${words(t.focusMs)} of focus in total. Open Progress.`}>
                  <strong class="num">{words(t.focusMs)}</strong>
                  <span>focus</span>
                </button>
              )
            )}
          </div>
        </header>

        <main class={`view ${tab === 'run' || tab === 'progress' ? 'wide' : ''}`} id="main">
          {store.loading ? (
            <p class="muted" id="loading" role="status">
              Loading your data.
            </p>
          ) : (
            <>
              {tab === 'run' && <Run />}
              {tab === 'boards' && <Boards />}
              {tab === 'habits' && <Habits />}
              {tab === 'progress' && <Progress />}
            </>
          )}
        </main>

        {sheet && <SheetHost sheet={sheet} />}

        <div class="toasts" aria-live="polite">
          {toasts.map((x) => (
            <div key={x.id} class="toast">
              <span>{x.text}</span>
              {x.action && (
                <button
                  type="button"
                  onClick={() => {
                    ui.closeToast(x.id);
                    x.action.run();
                  }}
                >
                  {x.action.label}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </Ctx.Provider>
  );
}
