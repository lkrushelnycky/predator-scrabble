// Entry point: create the store, then draw the app from whatever is cached
// on this device. The account copy, if there is one, arrives a moment later
// and the screen updates in place.

import { render } from 'preact';
import { App } from './ui/app.jsx';
import { createStore } from './platform/persist.js';
import { createActions } from './ui/actions.js';
import { startDeviceTracking } from './ui/device.js';
import { noteTimer } from './core/model.js';

startDeviceTracking();

let onChange = () => {};
let onStatus = () => {};
// When this device first sees each running timer (see model.js timerStart).
const noteTimers = () => {
  const now = Date.now();
  noteTimer(store.state.active.task, now);
  noteTimer(store.state.active.focus, now);
};
const store = createStore({
  onChange: () => {
    noteTimers();
    onChange();
  },
  onStatus: (s) => onStatus(s),
});
noteTimers();
const actions = createActions(store);

// When the page goes off screen, each running timer notes the time, so that
// any device can later offer it as the moment a left-on timer really ended.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && actions.noteSeen()) store.flushNow();
});

// For the console and for automated tests: window.ghostLap.store.state
window.ghostLap = { store, actions };

render(
  <App
    store={store}
    actions={actions}
    bind={(change, status) => {
      onChange = change;
      onStatus = status;
    }}
  />,
  document.getElementById('app'),
);
