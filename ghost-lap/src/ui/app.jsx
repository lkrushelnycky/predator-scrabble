// The shell: header, four tabs, the sheet and toast layers.

import { Component, createContext } from 'preact';
import { useContext, useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { stampFlag, taskElapsed, focusElapsed } from '../core/model.js';
import { dipChange, signals, totals } from '../core/game.js';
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

// One screen that throws while drawing must not take the header, the tab
// bar and the other tabs with it. The tab body is keyed by tab, so moving
// to another tab and back gives the screen a fresh try.
export class Guard extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  componentDidCatch(err) {
    console.error(err);
    this.setState({ failed: true });
    if (this.props.onFail) this.props.onFail();
  }

  render() {
    return this.state.failed ? this.props.fallback || null : this.props.children;
  }
}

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
    // Whatever the store did before it could be heard is drawn now.
    bump();
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Check on open whether targets should start or stop being eased: once
  // the person's data is here, and once more if the account's first full
  // answer added to it (see store.opened). Not on every change.
  // The first look goes by the copy on this device, which can be days
  // old on a device that is seldom opened. If it turned easing on and the
  // account's answer then shows no drop, the second look takes that back
  // (dipChange by itself would hold it for three days).
  const opened = store.opened;
  const easedHere = useRef(false);
  useEffect(() => {
    if (!opened) return;
    const now = Date.now();
    let change = dipChange(store.state, now);
    if (opened === 2 && easedHere.current && !change && signals(store.state, now).count < 2) change = 'off';
    easedHere.current = opened === 1 && change === 'on';
    if (change) store.commit(stampFlag(store.state, change === 'on' ? 'dip:on' : 'dip:off'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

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
        <header class="topbar">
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
            <Guard
              key={tab}
              fallback={
                <p class="muted" id="screen-error" role="alert">
                  This screen could not be drawn. Your data is kept.{tab === 'progress' ? '' : ' You can export a backup from Progress.'}
                </p>
              }
            >
              {tab === 'run' && <Run />}
              {tab === 'boards' && <Boards />}
              {tab === 'habits' && <Habits />}
              {tab === 'progress' && <Progress />}
            </Guard>
          )}
        </main>

        {sheet && (
          <Guard
            onFail={() => {
              setSheet(null);
              ui.toast('That could not be opened. Your data is kept.');
            }}
          >
            <SheetHost sheet={sheet} />
          </Guard>
        )}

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
