// Line icons, drawn on a 24px grid. Decorative unless given a title.

const base = (size, props) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 2,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
  focusable: 'false',
  ...props,
});

const PATHS = {
  play: <path d="M7 4.5v15l12-7.5z" fill="currentColor" />,
  pause: <path d="M8 5v14M16 5v14" stroke-width="3" />,
  flag: <path d="M5 21V4m0 1h11l-2 4 2 4H5" />,
  check: <path d="M4.5 12.5l5 5L20 7" stroke-width="2.6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  right: <path d="M9 5l7 7-7 7" />,
  left: <path d="M15 5l-7 7 7 7" />,
  down: <path d="M5 9l7 7 7-7" />,
  run: <><circle cx="12" cy="13" r="8" /><path d="M12 13V9M9.5 2.5h5M12 2.5V5" /></>,
  boards: <path d="M5 20V10M12 20V4M19 20v-7" stroke-width="3" />,
  habits: <><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><path d="M14 17l2.2 2.2L20.5 15" /></>,
  progress: <><path d="M4 19h16" /><path d="M5 15l4.5-5 4 3L19 6" /><path d="M15 6h4v4" /></>,
  edit: <path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v6M14 11v6" />,
  swap: <path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5" />,
  undo: <path d="M8 5L4 9l4 4M4 9h9a6 6 0 0 1 0 12h-3" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></>,
  save: <path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14" />,
  load: <path d="M12 15V4m0 0L8 8m4-4l4 4M5 19h14" />,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8" /></>,
  cloud: <path d="M7 18a4 4 0 0 1-.5-7.97A6 6 0 0 1 18 9.5a4.25 4.25 0 0 1-.25 8.5z" />,
  device: <><rect x="7" y="3" width="10" height="18" rx="2" /><path d="M11 17.5h2" /></>,
  dot: <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />,
  low: <path d="M12 3v10m0 0l-4-4m4 4l4-4M5 20h14" />,
};

export function Icon({ name, size = 20, ...rest }) {
  return <svg {...base(size, rest)}>{PATHS[name]}</svg>;
}

/** The mark: a ghost, the past run you race against. */
export function GhostMark({ size = 22, ...rest }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...rest}>
      <path
        d="M4.5 21.5V10.2a7.5 7.5 0 0 1 15 0v11.3l-2.6-2.2-2.5 2.2-2.4-2.2-2.4 2.2-2.5-2.2z"
        fill="currentColor"
      />
      <circle cx="9.3" cy="10.6" r="1.5" fill="var(--bg)" />
      <circle cx="14.7" cy="10.6" r="1.5" fill="var(--bg)" />
    </svg>
  );
}
