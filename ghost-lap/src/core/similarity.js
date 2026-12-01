// Which past tasks count as "similar" to a description.
//
// Descriptions are free text typed in a hurry, so matching is forgiving:
// "PS4 calc", "Calc problem set 5" and "calculus pset" should land together,
// while "read bio chapter" and "read email" should not.
//
// Method: reduce each description to a set of word stems (numbers dropped,
// common abbreviations expanded), weight rare words above common ones, and
// score the overlap. Two stems also count as a match, at a discount, when one
// is a typo of the other ("calclus") or a clipped form of it ("vocab").

export const MIN_SIMILAR = 0.34;
export const STRONG_MATCH = 0.6;

const STOP = new Set(`a an and are as at be but by do does doing done finish finished for from get go
going had has have i in into is it its just me my of on or out over some start started stuff task tasks
that the then thing things this to up via was with work working`.split(/\s+/));

// Abbreviations a student actually types. Values are the canonical stem.
const ALIAS = {
  hw: 'homework', hmwk: 'homework', hwk: 'homework',
  ps: 'problemset', pset: 'problemset', psets: 'problemset',
  ch: 'chapter', chap: 'chapter', chapt: 'chapter',
  lec: 'lecture', lect: 'lecture',
  asgn: 'assignment', assn: 'assignment', asst: 'assignment', assign: 'assignment',
  prob: 'problem', probs: 'problem',
  rdg: 'read', reading: 'read', readings: 'read',
  wk: 'week', calc: 'calculus', bio: 'biology', chem: 'chemistry', stats: 'statistics',
  stat: 'statistics', econ: 'economics', psych: 'psychology', orgo: 'organic',
  ochem: 'organic', phys: 'physics', eng: 'english', lit: 'literature',
  prep: 'prepare', rev: 'review', revise: 'review', revision: 'review',
  quiz: 'quiz', quizzes: 'quiz', pres: 'presentation', ppt: 'presentation',
  slides: 'presentation', deck: 'presentation', msg: 'message', msgs: 'message',
  email: 'email', emails: 'email', mail: 'email', inbox: 'email',
};

// Verbs that say how, not what. "Read chapter" and "read email" share only
// the verb, and that should not be enough to call them the same kind of task.
const GENERIC = new Set(`read writ study review watch mak clean prepar practic check edit updat fix plan
research draft learn organiz sort send call meet submit complet continu`.split(/\s+/));

const PHRASES = [
  [/\bproblem[\s-]+sets?\b/g, 'problemset'],
  [/\bp[\s-]sets?\b/g, 'problemset'],
  [/\bhome[\s-]+work\b/g, 'homework'],
  [/\blab[\s-]+reports?\b/g, 'labreport'],
  [/\bflash[\s-]+cards?\b/g, 'flashcard'],
  [/\bstudy[\s-]+guides?\b/g, 'studyguide'],
  [/\bto[\s-]+do\b/g, 'todo'],
];

/** Lowercased text with phrases joined and punctuation removed. */
export function normalize(desc) {
  let s = String(desc || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  s = s.replace(/['’]/g, '');
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  return s.replace(/[^a-z0-9#]+/g, ' ').trim();
}

// Reduce a word to its stem. An abbreviation is expanded first, and the
// expansion is stemmed the same way as if it had been typed in full, so
// "stats" and "statistics" end up identical.
function stem(w) {
  return plainStem(ALIAS[w] || w);
}

function plainStem(w) {
  let s = w;
  if (s.length > 4 && s.endsWith('ies')) s = s.slice(0, -3) + 'y';
  else if (s.length > 5 && s.endsWith('ing')) s = undouble(s.slice(0, -3));
  else if (s.length > 4 && s.endsWith('ed')) s = undouble(s.slice(0, -2));
  else if (s.length > 4 && /(s|x|z|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length >= 4 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

function undouble(s) {
  const n = s.length;
  if (n >= 3 && s[n - 1] === s[n - 2] && !'lsz'.includes(s[n - 1]) && !'aeiou'.includes(s[n - 1])) {
    return s.slice(0, -1);
  }
  return s;
}

/** The distinct stems of a description. Hashtags are kept whole ('#thesis'). */
export function tokens(desc) {
  const out = new Set();
  for (let w of normalize(desc).split(' ')) {
    if (!w) continue;
    if (w.startsWith('#')) {
      if (w.length > 1) out.add(w);
      continue;
    }
    w = w.replace(/#/g, '');
    w = dropInstanceNumber(w);
    if (!w || STOP.has(w)) continue;
    const s = stem(w);
    if (s && !STOP.has(s) && (s.length > 1 || ALIAS[w])) out.add(s);
  }
  return [...out];
}

// Drop bare numbers and trailing instance numbers ("ps4" -> "ps") but keep
// course codes ("cs101") whole: there the number is the identity.
function dropInstanceNumber(w) {
  if (/^\d+$/.test(w)) return '';
  return /^[a-z]{2,4}\d{3,4}[a-z]?$/.test(w) ? w : w.replace(/\d+[a-z]?$/, '');
}

function entryOf(desc) {
  const norm = normalize(desc);
  const toks = tokens(desc);
  return { norm, toks, set: new Set(toks), key: [...toks].sort().join(' ') };
}

// Edit distance with an early exit once it exceeds `max`.
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev[j - 1]);
      cur[j] = v;
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// How strongly two different stems match: 0 (not at all) to 0.8.
function fuzzy(a, b) {
  if (a.startsWith('#') || b.startsWith('#')) return 0;
  const short = Math.min(a.length, b.length);
  if (short >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.8;
  if (short >= 5 && editDistance(a, b, 1) <= 1) return 0.8;
  if (short >= 8 && editDistance(a, b, 2) <= 2) return 0.7;
  return 0;
}

/** Precompute what scoring needs for a list of tasks. */
export function makeIndex(taskList) {
  const df = new Map();
  const entries = taskList.map((task) => {
    const e = entryOf(task.desc);
    for (const t of e.set) df.set(t, (df.get(t) || 0) + 1);
    return { task, ...e };
  });
  return { n: entries.length, df, entries };
}

// Rare words say more about what a task is than common ones.
function weight(tok, index) {
  if (tok.startsWith('#')) return 3;
  const df = index.df.get(tok) || 0;
  return (GENERIC.has(tok) ? 0.5 : 1) * (1 + Math.log((index.n + 1) / (df + 1)));
}

function score(a, b, index) {
  if (a.key || b.key) {
    if (a.key === b.key) return 1;
  } else {
    // Neither description has a usable word ("do it", "42"): exact text only.
    return a.norm && a.norm === b.norm ? 1 : 0;
  }
  const wa = a.toks.map((t) => weight(t, index));
  const wb = b.toks.map((t) => weight(t, index));
  const sumA = wa.reduce((x, y) => x + y, 0);
  const sumB = wb.reduce((x, y) => x + y, 0);
  if (!sumA || !sumB) return 0;
  const used = new Set();
  let inter = 0;
  a.toks.forEach((t, i) => {
    let bestJ = -1;
    let bestF = 0;
    b.toks.forEach((u, j) => {
      if (used.has(j)) return;
      const f = t === u ? 1 : fuzzy(t, u);
      if (f > bestF) {
        bestF = f;
        bestJ = j;
      }
    });
    if (bestJ >= 0) {
      used.add(bestJ);
      inter += bestF * Math.min(wa[i], wb[bestJ]);
    }
  });
  if (inter <= 0) return 0;
  const union = sumA + sumB - inter;
  return Math.min(1, 0.7 * (inter / union) + 0.3 * (inter / Math.min(sumA, sumB)));
}

/** Similarity of two descriptions, 0..1, without a corpus. */
export function similarity(descA, descB) {
  return score(entryOf(descA), entryOf(descB), { n: 0, df: new Map() });
}

/**
 * Past tasks similar to a description, best match first (ties: most recent).
 * Options: limit (30), min (MIN_SIMILAR), excludeId, index (from makeIndex),
 * unlike (a Set of pair keys from unlikeKey(), pairs the person has marked
 * "not similar").
 * Returns [{ task, score }].
 */
export function similarTo(desc, taskList, opts = {}) {
  const { limit = 30, min = MIN_SIMILAR, excludeId = null, unlike = null } = opts;
  const index = opts.index || makeIndex(taskList);
  const q = entryOf(desc);
  if (!q.norm) return [];
  const out = [];
  for (const e of index.entries) {
    if (e.task.id === excludeId) continue;
    if (unlike && unlike.size && unlike.has(pairKey(q.key || q.norm, e.key || e.norm))) continue;
    const s = score(q, e, index);
    if (s >= min) out.push({ task: e.task, score: Math.round(s * 1000) / 1000 });
  }
  out.sort((x, y) => y.score - x.score || y.task.end - x.task.end);
  return out.slice(0, limit);
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * The key under which "these two descriptions are not the same kind of
 * task" is remembered. It is built from word stems, so it also covers later
 * tasks worded the same way.
 */
export function unlikeKey(descA, descB) {
  const a = entryOf(descA);
  const b = entryOf(descB);
  return pairKey(a.key || a.norm, b.key || b.norm);
}

/**
 * Past descriptions to offer while typing. Distinct by meaning (same stems),
 * ranked by how often and how recently they were used. With an empty prefix
 * this returns the most-used recent tasks.
 * Returns [{ desc, count, lastEnd, lastId, medianMs, fastestMs, steps }];
 * `steps` is the list of step names of the most recent one, or null.
 */
export function suggestions(prefix, taskList, limit = 6, now = Date.now()) {
  const groups = new Map();
  for (const task of taskList) {
    const e = entryOf(task.desc);
    const key = e.key || e.norm;
    if (!key) continue;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { desc: task.desc, norm: e.norm, toks: e.toks, count: 0, lastEnd: 0, lastId: task.id, times: [] }));
    g.count++;
    g.times.push(task.ms);
    if (task.end >= g.lastEnd) {
      g.lastEnd = task.end;
      g.lastId = task.id;
      g.desc = task.desc;
      g.norm = e.norm;
      g.steps = Array.isArray(task.steps) && task.steps.length ? task.steps.map((x) => x.name) : null;
    }
  }
  const p = normalize(prefix);
  const pToks = p ? p.split(' ') : [];
  const out = [];
  for (const g of groups.values()) {
    if (p) {
      const words = g.norm.split(' ');
      const hit = pToks.every((pt) => words.some((w) => w.startsWith(pt)) || g.toks.some((t) => t.startsWith(pt)));
      if (!hit) continue;
      if (g.norm === p) continue; // already typed exactly this
    }
    const ageDays = Math.max(0, (now - g.lastEnd) / 86_400_000);
    const rank = Math.log2(1 + g.count) + 2 / (1 + ageDays / 7);
    const sorted = [...g.times].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const medianMs = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    out.push({ desc: g.desc, count: g.count, lastEnd: g.lastEnd, lastId: g.lastId, medianMs, fastestMs: sorted[0], steps: g.steps || null, rank });
  }
  out.sort((a, b) => b.rank - a.rank);
  return out.slice(0, limit).map(({ rank, ...rest }) => rest);
}
