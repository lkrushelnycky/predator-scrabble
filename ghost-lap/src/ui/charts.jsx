// Charts. Marks carry colour; all text uses the text tokens. Every value a
// tooltip shows is also in a list or table next to the chart.

import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { clock, words, shortDate, dayKey, dayOf, weekdayShort, weekdayOf, MIN, HOUR } from '../core/time.js';
import { useWidth } from './bits.jsx';

// Axis steps that read as clean times.
const STEPS = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR];

/**
 * An axis from 0 to at least `maxMs`, in at most `want` steps. The size of
 * the data never sets the number of ticks: a damaged entry can hold a time
 * of any size, and one tick per eight hours of it would be millions of
 * ticks, or more than an array can hold.
 */
function niceTicks(maxMs, want = 4) {
  // No usable maximum (NaN, zero) gives the shortest axis. An infinite one
  // is cut to a number that the steps below can still reach.
  const max = maxMs > 0 ? Math.min(maxMs, Number.MAX_VALUE / 8) : MIN;
  let step = STEPS.find((s) => max / s <= want);
  if (!step) {
    // Longer than the list covers. Doubling gets past any number in about
    // a thousand turns.
    step = STEPS[STEPS.length - 1];
    while (max / step > want) step *= 2;
  }
  const count = Math.max(1, Math.ceil(max / step));
  const ticks = [];
  for (let i = 0; i <= count; i++) ticks.push(i * step);
  return { step, ticks, top: count * step };
}

function axisLabel(ms) {
  if (ms === 0) return '0';
  if (ms % HOUR === 0) return `${ms / HOUR} h`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)} h ${Math.round((ms % HOUR) / MIN)}`;
  return `${Math.round(ms / MIN)} min`;
}

/**
 * The tooltip for a mark at (tip.x, tip.y), centred over the mark and kept
 * inside the chart, which is `width` wide. The tooltip's own width depends
 * on its text. So it is measured in the page and placed before the browser
 * paints. A transform that centres it would let the tooltip of the first or
 * last mark leave the chart and widen the page.
 */
function Tip({ tip, width }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !tip) return;
    const w = Math.ceil(el.getBoundingClientRect().width);
    el.style.left = `${Math.max(0, Math.min(width - w, tip.x - w / 2))}px`;
  }, [tip, width]);
  if (!tip) return null;
  return (
    <div class="tip" ref={ref} style={{ top: `${tip.y}px` }} role="status">
      <strong>{tip.value}</strong>
      <span>{tip.label}</span>
    </div>
  );
}

/**
 * One dot per similar task along a time axis. This task is the filled amber
 * dot; the ghost (if it is among them) is ringed; a tick marks the usual
 * (median) time.
 *   points    [{ id, desc, ms, end, isThis }]
 *   medianMs  0 for none
 *   ghostId   id of the run that was the target, or null
 */
export function StripChart({ points, medianMs = 0, ghostId = null }) {
  const ref = useRef(null);
  const width = useWidth(ref, 320);
  const [tip, setTip] = useState(null);
  const padL = 10;
  const padR = 14;
  const plotW = Math.max(120, width - padL - padR);
  const maxMs = Math.max(MIN, ...points.map((p) => p.ms), medianMs) * 1.06;
  const { ticks, top } = niceTicks(maxMs, width < 420 ? 3 : 5);
  const x = (ms) => padL + (ms / top) * plotW;

  // Dots that would overlap are stacked upward, like a small beeswarm.
  const R = 5;
  const placed = [];
  const sorted = [...points].sort((a, b) => a.ms - b.ms);
  let levels = 1;
  for (const p of sorted) {
    const px = x(p.ms);
    let level = 0;
    while (placed.some((q) => q.level === level && Math.abs(q.px - px) < R * 2 + 2)) level++;
    placed.push({ ...p, px, level });
    if (level + 1 > levels) levels = level + 1;
  }
  const rowH = R * 2 + 3;
  const top0 = 22;
  const plotH = Math.min(6, levels) * rowH + 8;
  const baseY = top0 + plotH;
  const height = baseY + 22;
  const yOf = (level) => baseY - 8 - Math.min(level, 5) * rowH;

  const show = (p) =>
    setTip({
      x: p.px,
      y: yOf(p.level) - 10,
      value: clock(p.ms),
      label: `${p.isThis ? 'This one' : p.desc} · ${shortDate(dayOf(p))}`,
    });

  return (
    <div class="chart" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={`Times of ${points.length} similar tasks`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={top0} y2={baseY} stroke="var(--grid)" stroke-width="1" />
            <text x={x(t)} y={baseY + 15} text-anchor={t === 0 ? 'start' : 'middle'} class="axis">
              {axisLabel(t)}
            </text>
          </g>
        ))}
        <line x1={padL} x2={padL + plotW} y1={baseY} y2={baseY} stroke="var(--line-strong)" stroke-width="1" />
        {medianMs > 0 && (
          <g>
            <line x1={x(medianMs)} x2={x(medianMs)} y1={top0 - 4} y2={baseY} stroke="var(--ink-2)" stroke-width="1.5" />
            <text
              x={x(medianMs)}
              y={top0 - 9}
              text-anchor={x(medianMs) > width - 70 ? 'end' : x(medianMs) < 60 ? 'start' : 'middle'}
              class="axis strong"
            >
              usual {clock(medianMs)}
            </text>
          </g>
        )}
        {placed
          .filter((p) => !p.isThis)
          .map((p) => (
            <circle
              key={p.id}
              cx={p.px}
              cy={yOf(p.level)}
              r={R}
              fill={p.id === ghostId ? 'var(--series-ghost)' : 'var(--series-rest)'}
              stroke="var(--surface)"
              stroke-width="2"
            />
          ))}
        {placed
          .filter((p) => p.isThis)
          .map((p) => (
            <circle key={p.id} cx={p.px} cy={yOf(p.level)} r={R + 2} fill="var(--series-you)" stroke="var(--surface)" stroke-width="2" />
          ))}
        {placed.map((p) => (
          <circle
            key={`hit-${p.id}`}
            cx={p.px}
            cy={yOf(p.level)}
            r={13}
            fill="transparent"
            tabIndex={0}
            role="img"
            aria-label={`${p.isThis ? 'This one' : p.desc}: ${clock(p.ms)}, ${shortDate(dayOf(p))}`}
            onPointerEnter={() => show(p)}
            onPointerLeave={() => setTip(null)}
            onFocus={() => show(p)}
            onBlur={() => setTip(null)}
          />
        ))}
      </svg>
      <Tip tip={tip} width={width} />
      <div class="legend">
        <span>
          <i class="sw you" />
          this one
        </span>
        {ghostId && placed.some((p) => p.id === ghostId) && (
          <span>
            <i class="sw ghost" />
            the target
          </span>
        )}
        <span>
          <i class="sw rest" />
          earlier ones
        </span>
      </div>
    </div>
  );
}

/**
 * Focus time per day as columns. Today is amber; earlier days are quiet.
 *   days  [{ day, focusMs, runCount }] oldest first
 */
export function DayColumns({ days, today }) {
  const ref = useRef(null);
  const width = useWidth(ref, 320);
  const [tip, setTip] = useState(null);
  const padL = 44;
  const padR = 6;
  const top0 = 10;
  const plotH = 120;
  const baseY = top0 + plotH;
  const height = baseY + 24;
  const maxMs = Math.max(10 * MIN, ...days.map((d) => d.focusMs));
  const { ticks, top } = niceTicks(maxMs * 1.02, 3);
  const band = (width - padL - padR) / days.length;
  const colW = Math.max(4, Math.min(24, band - 4));
  const y = (ms) => baseY - (ms / top) * plotH;
  const labelEvery = band < 26 ? 2 : 1;

  return (
    <div class="chart" ref={ref}>
      <svg width={width} height={height} role="img" aria-label={`Focus time per day, last ${days.length} days`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--line-strong)' : 'var(--grid)'} stroke-width="1" />
            <text x={padL - 8} y={y(t) + 4} text-anchor="end" class="axis">
              {axisLabel(t)}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const cx = padL + band * i + band / 2;
          const hgt = d.focusMs > 0 ? Math.max(3, (d.focusMs / top) * plotH) : 0;
          const r = Math.min(4, colW / 2, hgt);
          const x0 = cx - colW / 2;
          const yTop = baseY - hgt;
          const isToday = d.day === today;
          const showTip = () =>
            setTip({
              x: cx,
              y: Math.max(8, yTop - 8),
              value: d.focusMs ? words(d.focusMs) : 'No focus runs',
              label: `${shortDate(d.day)}${d.runCount ? ` · ${d.runCount} ${d.runCount === 1 ? 'run' : 'runs'}` : ''}`,
            });
          return (
            <g key={d.day}>
              {hgt > 0 && (
                <path
                  d={`M${x0},${baseY} V${yTop + r} Q${x0},${yTop} ${x0 + r},${yTop} H${x0 + colW - r} Q${x0 + colW},${yTop} ${x0 + colW},${yTop + r} V${baseY} Z`}
                  fill={isToday ? 'var(--series-you)' : 'var(--series-rest)'}
                />
              )}
              {i % labelEvery === (days.length - 1) % labelEvery && (
                <text x={cx} y={baseY + 16} text-anchor="middle" class={`axis ${isToday ? 'strong' : ''}`}>
                  {isToday ? 'today' : weekdayShort(weekdayOf(d.day)).slice(0, band < 34 ? 1 : 3)}
                </text>
              )}
              <rect
                x={padL + band * i}
                y={top0}
                width={band}
                height={plotH + 4}
                fill="transparent"
                tabIndex={0}
                role="img"
                aria-label={`${shortDate(d.day)}: ${d.focusMs ? words(d.focusMs) : 'no focus runs'}`}
                onPointerEnter={showTip}
                onPointerLeave={() => setTip(null)}
                onFocus={showTip}
                onBlur={() => setTip(null)}
              />
            </g>
          );
        })}
      </svg>
      <Tip tip={tip} width={width} />
    </div>
  );
}
