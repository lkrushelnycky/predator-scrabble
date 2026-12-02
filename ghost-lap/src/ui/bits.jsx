// Small shared pieces: the stopwatch digits, meters, stamps, sheets.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { clock } from '../core/time.js';
import { Icon } from './icons.jsx';

/** Re-render on a timer. Returns the current time in ms. */
export function useNow(intervalMs = 1000, enabled = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, intervalMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [intervalMs, enabled]);
  return now;
}

/** Width in CSS pixels of the element behind `ref`, kept current. */
export function useWidth(ref, initial = 320) {
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/**
 * Stopwatch digits. Each digit sits in a fixed-width cell so the text does
 * not shift as numbers change.
 */
export function Clock({ ms, class: cls = '', label }) {
  const text = clock(ms);
  return (
    <span class={`clock ${cls}`} role="timer" aria-label={label ? `${label}: ${text}` : text}>
      {[...text].map((ch, i) => (
        <span key={i} class={ch === ':' ? 'c' : 'd'} aria-hidden="true">
          {ch}
        </span>
      ))}
    </span>
  );
}

export function Meter({ value, max = 1, kind = '', label }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      class={`meter ${kind}`}
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={Math.round(pct)}
      aria-label={label}
    >
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Stamp({ kind = '', children }) {
  return <span class={`stamp ${kind}`}>{children}</span>;
}

export function Seg({ options, value, onChange, label }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={String(o.value === value)} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// What Tab stops on inside a sheet.
const TAB_STOPS =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const tabStops = (el) => [...el.querySelectorAll(TAB_STOPS)].filter((x) => x.getClientRects().length > 0);
// True when `a` comes later in the page than `b`.
const comesAfter = (a, b) => Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);

/**
 * Where Tab goes when nothing has focus: to the stop after the place where
 * focus last was in the sheet (`back`: the stop before it). The control at
 * that place can be disabled by now, or gone. If it is gone, the place is
 * found from the nearest stop of that time that is still in the sheet. With
 * no place to go on from, Tab starts at the first stop (`back`: the last).
 */
function nextStop(el, items, place, back) {
  const seq = back ? [...items].reverse() : items;
  if (!place) return seq[0];
  const beyond = (a, b) => (back ? comesAfter(b, a) : comesAfter(a, b));
  const here = (x) => el.contains(x);
  let from = place.at;
  let itself = false; // `from` is a stop to land on, not the place focus left
  if (!here(from)) {
    const was = back ? [...place.stops].reverse() : place.stops;
    const i = was.indexOf(from);
    const ahead = i < 0 ? null : was.slice(i + 1).find(here);
    itself = Boolean(ahead);
    from = ahead || (i < 0 ? null : was.slice(0, i).reverse().find(here));
  }
  return (from && seq.find((x) => (itself && x === from) || beyond(x, from))) || seq[0];
}

/**
 * A sheet: slides up from the bottom on a phone, sits centred on a wide
 * screen. Closes on Escape, on the X, and on a tap outside it. While it is
 * open, keyboard focus stays inside it. When it closes, focus returns to
 * where it was.
 */
export function Sheet({ title, eyebrow, onClose, children, id }) {
  const ref = useRef(null);
  // A layout effect, so the key handler is there from the first moment the
  // sheet is in the page: Escape pressed at once closes it, and Tab pressed
  // at once does not reach the page behind.
  useLayoutEffect(() => {
    // Where focus goes back to when the sheet closes: the control that had
    // it when the sheet opened, or one behind the sheet that asked for it
    // since (the task box does, when a finished task gives way to it).
    let back = document.activeElement;
    const el = ref.current;
    // The control in the sheet that last had focus, with the sheet's Tab
    // stops at that moment. A control can disable or remove itself when it
    // is used (Shorten, Queue, "Not the same kind"). Focus is then nowhere,
    // and the next Tab must go on from that place, not from the top. The
    // stops are kept because a control that is gone has no place of its own.
    // When the sheet itself takes focus there is no such place: Tab starts
    // at the top, as on a sheet that has just opened.
    let place = null;
    const remember = (t) => {
      place = el && t && t !== el && el.contains(t) ? { at: t, stops: tabStops(el) } : null;
    };
    if (el) {
      const first = el.querySelector('[data-autofocus]') || el;
      first.focus({ preventScroll: true });
      remember(document.activeElement);
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab' && el && !e.ctrlKey && !e.altKey && !e.metaKey) {
        // Tab goes round inside the sheet. The browser's own order would
        // reach the page behind in four cases, and each is turned back:
        //   Tab from the last control
        //   Shift+Tab from the first control, or from the sheet itself (it
        //   holds focus when it opens)
        //   either key when focus is on a control outside the sheet
        //   either key when nothing has focus
        const items = tabStops(el);
        const active = document.activeElement;
        const nowhere = !active || active === document.body || active === document.documentElement;
        const outside = !nowhere && !el.contains(active);
        const first = items[0];
        const last = items[items.length - 1];
        let to = null;
        if (!items.length) to = el;
        else if (nowhere) to = nextStop(el, items, place, e.shiftKey);
        else if (e.shiftKey && (active === first || active === el || outside)) to = last;
        else if (!e.shiftKey && (active === last || outside)) to = first;
        if (to) {
          e.preventDefault();
          to.focus();
        }
      }
    };
    // Focus put on the page behind by anything other than Tab (a script, the
    // browser) comes straight back. Toasts sit in front of the sheet and are
    // left alone.
    const onFocusIn = (e) => {
      const t = e.target;
      if (!el || !(t instanceof Element)) return;
      if (el.contains(t)) remember(t);
      else if (!t.closest('.toasts')) {
        back = t;
        el.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      document.body.style.overflow = prevOverflow;
      // If that control is gone (the Finish button of a task that is now
      // finished), focus goes to the current tab's button: a place on the
      // page, and one that does not open a phone's keyboard.
      const to = back && back.isConnected && back !== document.body ? back : document.querySelector('.tab[aria-current="page"]');
      if (to && to.focus) to.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div class="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1} ref={ref} id={id}>
        <div class="sheet-head">
          <div>
            {eyebrow && <div class="eyebrow">{eyebrow}</div>}
            <h2 id={`${id}-title`}>{title}</h2>
          </div>
          <button type="button" class="btn icon quiet" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** A button that asks "sure?" in place before doing something permanent. */
export function ConfirmButton({ label, confirmLabel = 'Tap again to confirm', onConfirm, class: cls = 'btn danger', id }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      id={id}
      class={cls}
      onClick={() => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}
