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

/**
 * A sheet: slides up from the bottom on a phone, sits centred on a wide
 * screen. Closes on Escape, on the X, and on a tap outside it.
 */
export function Sheet({ title, eyebrow, onClose, children, id }) {
  const ref = useRef(null);
  useEffect(() => {
    const prev = document.activeElement;
    const el = ref.current;
    if (el) {
      const first = el.querySelector('[data-autofocus]') || el;
      first.focus({ preventScroll: true });
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab' && el) {
        const items = el.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      if (prev && prev.focus) prev.focus({ preventScroll: true });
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
