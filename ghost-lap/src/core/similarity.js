// Which past tasks count as "similar" to a description.
//
// Descriptions are free text typed in a hurry, so matching is forgiving:
// "PS4 calc", "Calc problem set 5" and "calculus pset" should land together,
// while "read bio chapter" and "read email" should not, and neither should
// "chem hw" and "bio hw", or "CS101 hw" and "CS201 hw".
//
// Method: reduce each description to a set of word stems (instance numbers
// dropped, common abbreviations expanded), weight rare words above common
// ones, and score the overlap. Two stems also count as a match, at a
// discount, when one is a slip of the other ("calclus") or a clipped form
// of it ("vocab"). A wrong match costs more trust than a missed one, so the
// rules lean towards not matching.

export const MIN_SIMILAR = 0.4;
export const STRONG_MATCH = 0.6;

const STOP = new Set(`a an and are as at be but by do does doing done finish finished for from get go
going had has have i in into is it its just me my of on or out over some start started stuff task tasks
that the then thing things this to up via was with work working`.split(/\s+/));

// Abbreviations a student actually types, and what each stands for. No
// prototype, so a word such as "constructor" is just a word.
const ALIAS = Object.assign(Object.create(null), {
  hw: 'homework', hmwk: 'homework', hwk: 'homework',
  ps: 'problemset', pset: 'problemset', psets: 'problemset',
  ch: 'chapter', chap: 'chapter', chapt: 'chapter',
  lec: 'lecture', lect: 'lecture',
  asgn: 'assignment', assn: 'assignment', asst: 'assignment', assign: 'assignment',
  prob: 'problem', probs: 'problem',
  rdg: 'read', reading: 'read', readings: 'read',
  wk: 'week', calc: 'calculus', math: 'mathematics', maths: 'mathematics', bio: 'biology', chem: 'chemistry', stats: 'statistics',
  stat: 'statistics', econ: 'economics', psych: 'psychology', orgo: 'organic',
  ochem: 'organic', phys: 'physics', eng: 'english', lit: 'literature',
  prep: 'prepare', rev: 'review', revise: 'review', revision: 'review',
  quiz: 'quiz', quizzes: 'quiz', theses: 'thesis', pres: 'presentation', ppt: 'presentation',
  slides: 'presentation', deck: 'presentation', msg: 'message', msgs: 'message',
  email: 'email', emails: 'email', mail: 'email', inbox: 'email',
});

// Verbs that say how, not what. "Read chapter" and "read email" share only
// the verb, and that should not be enough to call them the same kind of task.
const GENERIC = new Set(`read writ study review watch mak clean prepar practic check edit updat fix plan
research draft learn organiz sort send call meet submit complet continu`.split(/\s+/));

// Words that are followed by an instance number rather than being part of
// a code: "hw12" is homework number 12, but "cs50" is a course.
const INSTANCE_WORDS = new Set(`hw hmwk hwk ps pset ch chap chapt chapter lec lect lecture lab quiz exam test wk week
day part set unit module problem prob ex exercise q question essay draft session assignment asgn assn reading
rdg worksheet ws midterm final paper project proj section sec step vol no run trial rep batch plate gel`.split(/\s+/));

const PHRASES = [
  [/\bproblem[\s-]+sets?\b/g, 'problemset'],
  [/\bp[\s-]sets?\b/g, 'problemset'],
  [/\bhome[\s-]+work\b/g, 'homework'],
  [/\blab[\s-]+reports?\b/g, 'labreport'],
  [/\bflash[\s-]+cards?\b/g, 'flashcard'],
  [/\bstudy[\s-]+guides?\b/g, 'studyguide'],
  [/\bto[\s-]+do\b/g, 'todo'],
  [/\bwork(?:ing|ed)?[\s-]+out\b/g, 'workout'],
];

const COMBINING = /[̀-ͯ]/g;
const lower = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(COMBINING, '');

/**
 * Lowercased text with phrases joined and punctuation removed. Letters and
 * digits of any script are kept, as are emoji, so a description in another
 * alphabet still matches itself.
 */
export function normalize(desc) {
  let s = lower(desc).replace(/['’]/g, '');
  // "#3" is a number; "#thesis" is a tag.
  s = s.replace(/#(?=\d)/g, ' ');
  // A course code typed with a space is the same code: "cs 101" -> "cs101".
  s = s.replace(/\b([a-z]{2,5})\s+(\d{3,4}[a-z]?)\b/g, (m, word, num) => (INSTANCE_WORDS.has(word) ? m : word + num));
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  // An emoji is its own word even when typed against one.
  s = s.replace(/\p{Extended_Pictographic}+/gu, ' $& ');
  return s.replace(/[^\p{L}\p{N}\p{Extended_Pictographic}#]+/gu, ' ').trim();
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

// Drop bare numbers and instance numbers ("ps4" -> "ps", "hw12" -> "hw")
// but keep course codes ("cs50", "cs101", "cs61a") whole: there the number
// is the identity.
function dropInstanceNumber(w) {
  if (/^\d+[a-z]?$/.test(w)) return '';
  const m = /^([a-z]+)(\d+)([a-z]?)$/.exec(w);
  if (!m) return w;
  if (INSTANCE_WORDS.has(m[1])) return m[1];
  return m[2].length >= 2 ? w : m[1];
}

const EMOJI_ONLY = /^\p{Extended_Pictographic}+$/u;

/**
 * The distinct stems of a description. Hashtags are kept whole ('#thesis').
 * Emoji beside words are decoration and are dropped; a description made
 * only of emoji keeps them, so it still matches itself.
 */
export function tokens(desc) {
  const out = new Set();
  const emoji = [];
  for (let w of normalize(desc).split(' ')) {
    if (!w) continue;
    if (EMOJI_ONLY.test(w)) {
      emoji.push(w);
      continue;
    }
    if (w.startsWith('#')) {
      if (w.length > 1) out.add(w);
      continue;
    }
    w = w.replace(/#/g, '');
    w = dropInstanceNumber(w);
    if (!w || STOP.has(w)) continue;
    const s = stem(w);
    // A single Latin letter says nothing; a single character in a script
    // without spaces can be a whole word.
    if (s && !STOP.has(s) && (s.length > 1 || ALIAS[w] || /[^\x00-\x7f]/.test(s))) out.add(s);
  }
  return out.size ? [...out] : [...new Set(emoji)];
}

function entryOf(desc) {
  // Text with nothing to normalize (only punctuation) still equals itself.
  const norm = normalize(desc) || String(desc || '').trim().toLowerCase();
  const toks = tokens(desc);
  return { norm, toks, set: new Set(toks), key: [...toks].sort().join(' ') };
}

// Edit distance (insert, delete, substitute, swap neighbours) with an early
// exit once it exceeds `max`.
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
      cur[j] = v;
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
}

// One letter dropped, added, or swapped with its neighbour: the slips that
// happen when typing fast. A changed letter is not one of them, because
// that is how different words differ ("micro" and "macro").
function isSlip(a, b) {
  if (a.length === b.length) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return i < a.length - 1 && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return Math.abs(a.length - b.length) === 1 && editDistance(a, b, 1) === 1;
}

// How strongly two different stems match: 0 (not at all) or 0.8. Only two
// things count: a clipped form ("vocab" for "vocabulary") and a typing slip
// (one letter dropped, added or swapped with its neighbour). A changed
// letter never counts, however long the word, because that is how real
// words differ: "microeconomics" and "macroeconomics", "astronomy" and
// "astrology".
function fuzzy(a, b) {
  if (a.startsWith('#') || b.startsWith('#')) return 0;
  // A code or anything else with a digit is exact or nothing.
  if (/\d/.test(a) || /\d/.test(b)) return 0;
  const short = Math.min(a.length, b.length);
  if (short < 5) return 0;
  if (a.startsWith(b) || b.startsWith(a)) return 0.8;
  if (a[0] === b[0] && isSlip(a, b)) return 0.8;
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

// Rare words say more about what a task is than common ones, up to a
// point: the weight is capped at twice that of a common word. Without the
// cap, the one new word in "calc hw residues" would outweigh "calc hw" as
// the log grows, and a routine task with a changing topic would stop
// finding its own earlier runs. A generic verb has a fixed low weight, and
// a hashtag a fixed high one, however rare they are in this log.
function weight(tok, index) {
  if (tok.startsWith('#')) return 4;
  if (GENERIC.has(tok)) return 0.5;
  const df = index.df.get(tok) || 0;
  return Math.min(2, 1 + Math.log((index.n + 1) / (df + 1)));
}

function overlap(a, b, wa, wb) {
  const used = new Set();
  let inter = 0;
  const rest = [];
  // Exact matches first, so a near match cannot take an exact match's partner.
  a.toks.forEach((t, i) => {
    const j = b.toks.indexOf(t);
    if (j >= 0 && !used.has(j)) {
      used.add(j);
      inter += Math.min(wa[i], wb[j]);
    } else {
      rest.push(i);
    }
  });
  for (const i of rest) {
    let bestJ = -1;
    let bestF = 0;
    b.toks.forEach((u, j) => {
      if (used.has(j)) return;
      const f = fuzzy(a.toks[i], u);
      if (f > bestF) {
        bestF = f;
        bestJ = j;
      }
    });
    if (bestJ >= 0) {
      used.add(bestJ);
      inter += bestF * Math.min(wa[i], wb[bestJ]);
    }
  }
  return inter;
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
  // The same either way round.
  const inter = Math.max(overlap(a, b, wa, wb), overlap(b, a, wb, wa));
  if (inter <= 0) return 0;
  const union = sumA + sumB - inter;
  return Math.min(1, 0.7 * (inter / union) + 0.3 * (inter / Math.min(sumA, sumB)));
}

/** Similarity of two descriptions, 0..1, without a corpus. */
export function similarity(descA, descB) {
  return score(entryOf(descA), entryOf(descB), { n: 0, df: new Map() });
}

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * The key under which "these two descriptions are not the same kind of
 * task" is remembered. It is built from word stems, so it also covers later
 * tasks worded the same way. Returns null when the two reduce to the same
 * stems: they cannot be told apart, and separating them would cut a task
 * off from its own history.
 */
export function unlikeKey(descA, descB) {
  const a = entryOf(descA);
  const b = entryOf(descB);
  const ka = a.key || a.norm;
  const kb = b.key || b.norm;
  return ka === kb ? null : pairKey(ka, kb);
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
  const qKey = q.key || q.norm;
  const out = [];
  for (const e of index.entries) {
    if (e.task.id === excludeId) continue;
    const eKey = e.key || e.norm;
    if (unlike && unlike.size && qKey !== eKey && unlike.has(pairKey(qKey, eKey))) continue;
    const s = score(q, e, index);
    if (s >= min) out.push({ task: e.task, score: Math.round(s * 1000) / 1000 });
  }
  out.sort((x, y) => y.score - x.score || y.task.end - x.task.end);
  return out.slice(0, limit);
}

/**
 * Past descriptions to offer while typing. Distinct by meaning (same stems),
 * ranked by how often they were used recently: each use counts for less the
 * older it is, so this week's tasks come before last term's. With an empty
 * prefix this returns the most-used recent tasks. A prefix matches the
 * start of any word in the description as it was typed, or of its stems, so
 * "lab r" finds "Lab report" and "hw" finds "Homework".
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
    if (!g) groups.set(key, (g = { desc: task.desc, norm: e.norm, toks: e.toks, count: 0, recent: 0, lastEnd: 0, lastId: task.id, times: [] }));
    g.count++;
    g.recent += 0.9 ** Math.max(0, (now - task.end) / 86_400_000);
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
  const typed = lower(prefix).split(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/u).filter(Boolean);
  const out = [];
  for (const g of groups.values()) {
    if (typed.length) {
      if (g.norm === p) continue; // already typed exactly this
      const words = lower(g.desc).split(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/u).filter(Boolean);
      const hit = typed.every((pt) => {
        const st = stem(pt);
        return words.some((w) => w.startsWith(pt)) || g.toks.some((t) => t.startsWith(pt) || (st.length >= 2 && t.startsWith(st)));
      });
      if (!hit) continue;
    }
    const sorted = [...g.times].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const medianMs = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    out.push({ desc: g.desc, count: g.count, lastEnd: g.lastEnd, lastId: g.lastId, medianMs, fastestMs: sorted[0], steps: g.steps || null, rank: g.recent });
  }
  out.sort((a, b) => b.rank - a.rank || b.lastEnd - a.lastEnd);
  return out.slice(0, limit).map(({ rank, ...rest }) => rest);
}
