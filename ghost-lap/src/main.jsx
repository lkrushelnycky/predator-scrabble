// Entry point: create the store, then draw the app from whatever is cached
// on this device. The account copy, if there is one, arrives a moment later
// and the screen updates in place.

import { render } from 'preact';
import { App } from './ui/app.jsx';
import { createStore } from './platform/persist.js';
import { createActions } from './ui/actions.js';
import { startDeviceTracking } from './ui/device.js';

startDeviceTracking();

let onChange = () => {};
let onStatus = () => {};
const store = createStore({
  onChange: () => onChange(),
  onStatus: (s) => onStatus(s),
});
const actions = createActions(store);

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
