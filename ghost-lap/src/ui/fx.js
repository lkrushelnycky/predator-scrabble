// Feedback: sound, vibration and confetti. Four strengths, matched to how
// rare the event is, so the big celebration stays worth something.
//
//   0  every stop and every habit check: a tick
//   1  target beaten, a small find, all of today's habits done: two notes
//   2  a find that reaches back a week or more, a milestone, the week made,
//      the first timer back: three notes and a small burst
//   3  rare: a record, the best in a month, a ten-hour mark: full confetti
//
// Sound only plays after the person has tapped something (browsers require
// it), and everything here can be switched off in Progress.

let audio = null;
let prefs = { sound: true, haptics: true, motion: true };

export function setFxPrefs(next) {
  prefs = { ...prefs, ...next };
}

function ctx() {
  if (!prefs.sound) return null;
  try {
    if (!audio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audio = new AC();
    }
    if (audio.state === 'suspended') audio.resume();
    return audio;
  } catch {
    return null;
  }
}

function note(ac, freq, at, dur, gain = 0.12, type = 'triangle') {
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, at);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

const TUNES = {
  start: [[330, 0, 0.09, 0.08, 'sine']],
  tick: [[880, 0, 0.07, 0.07, 'sine']],
  0: [[660, 0, 0.1]],
  1: [[660, 0, 0.12], [880, 0.1, 0.18]],
  2: [[660, 0, 0.12], [880, 0.1, 0.12], [1320, 0.2, 0.26]],
  3: [[523, 0, 0.14], [659, 0.12, 0.14], [784, 0.24, 0.14], [1047, 0.36, 0.4]],
};

export function sound(name) {
  const ac = ctx();
  const tune = TUNES[name];
  if (!ac || !tune) return;
  const t0 = ac.currentTime + 0.01;
  for (const [f, at, dur, gain, type] of tune) note(ac, f, t0 + at, dur, gain, type);
}

const BUZZ = { start: 15, tick: 20, 0: 30, 1: [40, 60, 40], 2: [40, 50, 40, 50, 60], 3: [60, 60, 60, 60, 160] };

export function buzz(name) {
  if (!prefs.haptics) return;
  try {
    if (navigator.vibrate) navigator.vibrate(BUZZ[name] ?? 20);
  } catch {
    /* not available here */
  }
}

// ------------------------------------------------------------------ confetti

const reduceMotion = () =>
  !prefs.motion || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

let parts = [];
let raf = 0;

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Throw confetti. size: 'small' (a burst from one point) or 'full'. */
export function confetti(size = 'small', origin = null) {
  if (reduceMotion()) return;
  const canvas = document.getElementById('fx');
  if (!canvas) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = window.innerWidth;
  const h = window.innerHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const colors = [cssVar('--accent', '#ffb21f'), cssVar('--ghost', '#7f90f0'), cssVar('--good', '#2fc987'), cssVar('--ink', '#ffffff')];
  const count = size === 'full' ? 150 : 36;
  const ox = origin ? origin.x : w / 2;
  const oy = origin ? origin.y : h * 0.42;
  for (let i = 0; i < count; i++) {
    const full = size === 'full';
    const angle = full ? -Math.PI / 2 + (Math.random() - 0.5) * 2.2 : Math.random() * Math.PI * 2;
    const speed = full ? 7 + Math.random() * 11 : 3 + Math.random() * 6;
    parts.push({
      x: full ? w * (0.15 + Math.random() * 0.7) : ox,
      y: full ? h + 10 : oy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed * (full ? 1.5 : 1),
      w: 5 + Math.random() * 6,
      h: 8 + Math.random() * 8,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.4,
      color: colors[i % colors.length],
      life: 0,
      max: full ? 130 + Math.random() * 60 : 50 + Math.random() * 25,
    });
  }
  if (!raf) raf = requestAnimationFrame(() => step(canvas, dpr));
}

function step(canvas, dpr) {
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  parts = parts.filter((p) => p.life < p.max);
  for (const p of parts) {
    p.life++;
    p.vy += 0.22;
    p.vx *= 0.99;
    p.x += p.vx;
    p.y += p.vy;
    p.rot += p.vr;
    g.save();
    g.globalAlpha = Math.max(0, 1 - p.life / p.max) ** 0.6;
    g.translate(p.x, p.y);
    g.rotate(p.rot);
    g.fillStyle = p.color;
    g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.life / 6)));
    g.restore();
  }
  if (parts.length) {
    raf = requestAnimationFrame(() => step(canvas, dpr));
  } else {
    raf = 0;
    g.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/** All the feedback for one tier at once. */
export function celebrate(tier, origin = null) {
  sound(tier);
  buzz(tier);
  if (tier === 2) confetti('small', origin);
  if (tier >= 3) confetti('full');
}
