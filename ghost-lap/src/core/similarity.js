// Which past tasks count as "similar" to a description.
//
// Descriptions are free text typed in a hurry, so matching is forgiving:
// "PS4 calc", "Calc problem set 5" and "calculus pset" should land together,
// while "read bio chapter" and "read email" should not, and neither should
// "chem hw" and "bio hw", or "CS101 hw" and "CS201 hw".
//
// Method: reduce each description to a set of word stems (instance numbers
// dropped, common abbreviations expanded) and score the overlap. Words do
// not count equally:
//   - form words (verbs like "read", nouns like "homework") say what shape a
//     task has, and weigh little;
//   - words that recur in the log, school subjects and course codes say
//     what the task is about, and weigh most;
//   - a word seen once or never ("residues" in "calc hw residues") is the
//     detail of one instance, and weighs little.
// Two tasks about different things ("AP calc hw", "AP bio hw") or of
// different form ("study bio", "bio hw") are marked down even when most of
// their words agree. Two words also count as a match, at a discount, when
// one is a typing slip of the other ("calclus", "ntoes"). A wrong match
// costs more trust than a missed one, so the rules lean towards not
// matching.

import { comparable } from './rules.js';

export const MIN_SIMILAR = 0.4;
export const STRONG_MATCH = 0.6;

const STOP = new Set(`a an and are as at be but by do does doing done finish finished for from get go
going had has have i in into is it its just me my of on or out over some start started stuff task tasks
that the then thing things this to up via was with work working no nr num number`.split(/\s+/));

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
  prof: 'professor', hist: 'history', sci: 'science',
  vocab: 'vocabulary', intro: 'introduction', biochem: 'biochemistry', precalc: 'precalculus',
  trig: 'trigonometry', alg: 'algebra', geom: 'geometry', neuro: 'neuroscience', anat: 'anatomy',
  app: 'application', info: 'information', mtg: 'meeting', appt: 'appointment', examination: 'exam',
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

// Words that count things. A number after one of these is an amount, not
// a course code ("pages 100", "read 500 words").
const COUNT_WORDS = new Set(`page pages pp word words min mins minute minutes hour hours hr hrs ml ul mg kg km rep reps
line lines slide slides card cards item items rows row col cols sample samples tube tubes well wells cycle cycles`.split(/\s+/));

const PHRASES = [
  [/\bproblem[\s-]+sets?\b/g, 'problemset'],
  [/\bp[\s-]sets?\b/g, 'problemset'],
  [/\bhome[\s-]+work\b/g, 'homework'],
  [/\blab[\s-]+reports?\b/g, 'labreport'],
  [/\bflash[\s-]+cards?\b/g, 'flashcard'],
  [/\bstudy[\s-]+guides?\b/g, 'studyguide'],
  [/\bto[\s-]+do[\s-]+lists?\b/g, 'todo list'],
  [/\bto-do\b/g, 'todo'],
  [/\bwork(?:ing|ed)?[\s-]+out\b/g, 'workout'],
  [/\bwarm(?:ing|ed)?[\s-]+up\b/g, 'warmup'],
  [/\bcomp(?:uter)?[\s-]+sci(?:ence)?\b/g, 'compsci'],
];

// Accents on Latin letters are dropped ("resume" for "résumé"). Marks in
// other scripts are part of the word and are kept.
const COMBINING = /[\u0300-\u036f]/g;
const lower = (text) => String(text || '').normalize('NFKD').replace(COMBINING, '').toLowerCase();
const WORD_BREAK = /[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}]+/u;

// Is "word number" a course code ("physics 101", "cs 61a") and not an
// amount, a year, or a numbered instance ("week 10", "write 500 words")?
function isCourseCode(word, num) {
  if (STOP.has(word) || INSTANCE_WORDS.has(word) || COUNT_WORDS.has(word)) return false;
  if (GENERIC.has(plainStem(ALIAS[word] || word))) return false;
  return !/^(19|20)\d\d$/.test(num);
}

/**
 * Lowercased text with phrases joined and punctuation removed. Letters and
 * digits of any script are kept, as are emoji, so a description in another
 * alphabet still matches itself.
 */
export function normalize(desc) {
  let s = lower(desc).replace(/['\u2019]/g, '');
  // "#3" is a number; "#thesis" is a tag.
  s = s.replace(/#(?=\d)/g, ' ');
  // Course numbers written with a point ("18.06", "6.006") are codes.
  s = s.replace(/(^|[^\d.])(\d{1,2})\.(\d{2,3})(?![\d.])/g, '$1n$2x$3');
  // "pre-lab", "pre lab" and "prelab" are one word; so with post- and mid-.
  s = s.replace(/\b(pre|post|mid)[\s-]+(?=[a-z]{3})/g, '$1');
  // A course code typed with a space or hyphen is the same code: "cs 101",
  // "cs-101" and "cs101"; "cs 61a" and "cs61a". Not when the number is an
  // amount ("500 words", "100-120") or follows a word that counts things.
  s = s.replace(
    /\b([a-z]{2,12})[\s-]+(\d{3,4}[a-z]?|\d{2}[a-z])\b(?![\s-]*(?:\d|[a-z]+))|\b([a-z]{2,12})[\s-]+(\d{3,4}[a-z]?|\d{2}[a-z])\b(?=[\s-]+([a-z]+))/g,
    (m, w1, n1, w2, n2, after) => {
      const word = w1 || w2;
      const num = n1 || n2;
      if (after && COUNT_WORDS.has(after)) return m;
      return isCourseCode(word, num) ? word + num : m;
    },
  );
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  // An emoji is its own word even when typed against one.
  s = s.replace(/\p{Extended_Pictographic}+/gu, ' $& ');
  return s.replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}#]+/gu, ' ').trim();
}

// Reduce a word to its stem. An abbreviation is expanded first, and the
// expansion is stemmed the same way as if it had been typed in full, so
// "stats" and "statistics" end up identical.
function stem(w) {
  if (ALIAS[w]) return plainStem(ALIAS[w]);
  // The plural of a short form is the short form: "profs", "apps".
  if (w.length > 3 && w.endsWith('s') && ALIAS[w.slice(0, -1)]) return plainStem(ALIAS[w.slice(0, -1)]);
  return plainStem(w);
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

// Nouns that name the form of a task. With the generic verbs they are the
// "form words".
const TYPE = new Set(`homework problemset quiz essay labreport lab notes lecture chapter midterm exam final project
presentation paper report assignment worksheet flashcard studyguide outline email message slides meeting
reading test exercise problem`.split(/\s+/).map((w) => plainStem(ALIAS[w] || w)));
const isForm = (tok) => GENERIC.has(tok) || TYPE.has(tok);

// School subjects: a difference here means a different task.
const SUBJECTS = new Set(`calculus mathematics algebra geometry statistics biology chemistry organic physics
economics psychology sociology philosophy history geography english literature spanish french german latin
chinese japanese korean italian russian arabic music art anatomy physiology genetics biochemistry
neuroscience astronomy geology accounting finance marketing law politics science compsci programming
linguistics anthropology engineering nursing medicine precalculus trigonometry`.split(/\s+/).map((w) => plainStem(w)));

// Drop bare numbers and instance numbers ("ps4" -> "ps", "hw12" -> "hw",
// "L10" -> "l") but keep course codes ("cs50", "cs101", "cs61a") whole:
// there the number is the identity.
function dropInstanceNumber(w) {
  if (/^\d+[a-z]?$/.test(w)) return '';
  const m = /^([a-z]+)(\d+)([a-z]?)$/.exec(w);
  if (!m) return w;
  if (m[1].length === 1 || INSTANCE_WORDS.has(m[1])) return m[1];
  return m[2].length >= 2 ? w : m[1];
}

const EMOJI_ONLY = /^\p{Extended_Pictographic}+$/u;

// The distinct stems of a description, each with the word it was typed as.
function stemsOf(desc) {
  const out = new Map();
  const emoji = [];
  for (let w of normalize(desc).split(' ')) {
    if (!w) continue;
    if (EMOJI_ONLY.test(w)) {
      emoji.push(w);
      continue;
    }
    if (w.startsWith('#')) {
      if (w.length > 1 && !out.has(w)) out.set(w, w);
      continue;
    }
    w = w.replace(/#/g, '');
    w = dropInstanceNumber(w);
    if (!w || STOP.has(w)) continue;
    const s = stem(w);
    // A single Latin letter says nothing; a single character in a script
    // without spaces can be a whole word.
    if (s && !STOP.has(s) && (s.length > 1 || ALIAS[w] || /[^\x00-\x7f]/.test(s)) && !out.has(s)) out.set(s, w);
  }
  if (!out.size) for (const e of emoji) out.set(e, e);
  return out;
}

/**
 * The distinct stems of a description. Hashtags are kept whole ('#thesis').
 * Emoji beside words are decoration and are dropped; a description made
 * only of emoji keeps them, so it still matches itself.
 */
export function tokens(desc) {
  return [...stemsOf(desc).keys()];
}

function entryOf(desc) {
  // Text with nothing to normalize (only punctuation) still equals itself.
  const norm = normalize(desc) || String(desc || '').trim().toLowerCase();
  const stems = stemsOf(desc);
  const toks = [...stems.keys()];
  return { norm, toks, raws: [...stems.values()], set: new Set(toks), key: [...toks].sort().join(' ') };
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

// How strongly two different stems match: 0 (not at all) or 0.8. Only a
// typing slip counts: one letter dropped, added or swapped with its
// neighbour. A changed letter never counts, however long the word, because
// that is how real words differ: "microeconomics" and "macroeconomics",
// "astronomy" and "astrology". Nor does one word starting with the other
// ("paper" and "paperwork"); short forms people really type are in ALIAS.
// And two stems that both recur in the log are two words of the person's
// own, not one typed two ways.
//
// rawA and rawB are the words as typed. A swapped pair of letters is also
// looked for there, because stemming a mistyped word goes wrong: "notes"
// has the stem "not" and "ntoes" the stem "ntoe".
function fuzzy(a, b, index, rawA = a, rawB = b) {
  if (a.startsWith('#') || b.startsWith('#')) return 0;
  // A code or anything else with a digit is exact or nothing.
  if (/\d/.test(a) || /\d/.test(b)) return 0;
  if ((index.df.get(a) || 0) >= 2 && (index.df.get(b) || 0) >= 2) return 0;
  if (Math.min(a.length, b.length) >= 5 && a[0] === b[0] && isSlip(a, b)) return 0.8;
  if (rawA.length === rawB.length && rawA.length >= 5 && rawA[0] === rawB[0] && rawA !== rawB && isSlip(rawA, rawB)) return 0.8;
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

// Does this stem say what a task is about? A subject, a code, or a word
// that recurs in the log and is not a form word.
function isMarker(tok, index) {
  if (tok.startsWith('#') || isForm(tok)) return false;
  return SUBJECTS.has(tok) || /\d/.test(tok) || (index.df.get(tok) || 0) >= 2;
}

// How much a stem counts (see the note at the top of the file).
function weight(tok, index) {
  if (tok.startsWith('#')) return 4;
  if (isForm(tok)) return 0.5;
  if (SUBJECTS.has(tok) || /\d/.test(tok)) return 1.5;
  if (!index.n) return 1; // no log to judge by
  const df = index.df.get(tok) || 0;
  if (df <= 1) return 0.5; // the detail of one instance
  return Math.min(2, 1 + Math.log((index.n + 1) / (df + 1)));
}

// Pair up a's stems with b's: exact matches first, so a near match cannot
// take an exact match's partner, then near matches among what is left.
// Returns [{ i, j, f }] with f = 1 for exact and 0.8 for near.
function pairUp(a, b, index) {
  const usedA = new Set();
  const usedB = new Set();
  const pairs = [];
  a.toks.forEach((t, i) => {
    const j = b.toks.indexOf(t);
    if (j >= 0 && !usedB.has(j)) {
      usedA.add(i);
      usedB.add(j);
      pairs.push({ i, j, f: 1 });
    }
  });
  a.toks.forEach((t, i) => {
    if (usedA.has(i)) return;
    let bestJ = -1;
    let bestF = 0;
    b.toks.forEach((u, j) => {
      if (usedB.has(j)) return;
      const f = fuzzy(t, u, index, a.raws[i], b.raws[j]);
      if (f > bestF) {
        bestF = f;
        bestJ = j;
      }
    });
    if (bestJ >= 0) {
      usedA.add(i);
      usedB.add(bestJ);
      pairs.push({ i, j: bestJ, f: bestF });
    }
  });
  return pairs;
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
  // The same either way round: pair from both sides and keep the fuller one.
  let pairs = pairUp(a, b, index);
  const back = pairUp(b, a, index).map(({ i, j, f }) => ({ i: j, j: i, f }));
  const total = (list) => list.reduce((sum, x) => sum + x.f, 0);
  if (total(back) > total(pairs)) pairs = back;
  if (!pairs.length) return 0;
  // A near match is the same word typed two ways, so both sides take the
  // weight of the better-known spelling.
  let inter = 0;
  for (const { i, j, f } of pairs) {
    const w = Math.max(wa[i], wb[j]);
    wa[i] = w;
    wb[j] = w;
    inter += f * w;
  }
  const sumA = wa.reduce((x, y) => x + y, 0);
  const sumB = wb.reduce((x, y) => x + y, 0);
  if (!sumA || !sumB || inter <= 0) return 0;
  const union = sumA + sumB - inter;
  let s = 0.7 * (inter / union) + 0.3 * (inter / Math.min(sumA, sumB));

  const usedA = new Set(pairs.map((x) => x.i));
  const usedB = new Set(pairs.map((x) => x.j));
  const restA = a.toks.filter((t, i) => !usedA.has(i) && !t.startsWith('#'));
  const restB = b.toks.filter((t, j) => !usedB.has(j) && !t.startsWith('#'));
  // A tag is the person's own grouping, so two tasks under one tag are
  // never marked down for what else they say.
  const sharedTag = pairs.some((x) => a.toks[x.i].startsWith('#'));
  if (!sharedTag && restA.length && restB.length) {
    // About different things: each side names something the other does not.
    const aboutDiffers = restA.some((t) => isMarker(t, index)) && restB.some((t) => isMarker(t, index));
    // Of different form: each side has words of its own and they have no
    // form word in common ("study bio" and "bio hw"; "PCR setup" and
    // "PCR gel"). With a shared form word, the leftovers are the detail of
    // one instance ("calc hw limits" and "calc hw residues").
    const sharedForm = pairs.some((x) => isForm(a.toks[x.i]) || isForm(b.toks[x.j]));
    if (aboutDiffers || !sharedForm) s *= 0.6;
  }
  // Rounded so that the order the words came in cannot change the result.
  return Math.min(1, Math.round(s * 1e6) / 1e6);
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
 * Returns [{ desc, count, timed, lastEnd, lastId, medianMs, fastestMs,
 * steps }]. `count` is every task of the kind; `timed` is how many of them
 * the usual (medianMs) and fastest times are taken from, which leaves out
 * entries that were edited, marked as a bigger job, or stopped partway (0
 * for both times when none is left). `steps` is the list of step names of
 * the most recent one, or null.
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
    // The usual and fastest times leave out what the result card leaves out.
    if (comparable(task)) g.times.push(task.ms);
    if (task.end >= g.lastEnd) {
      g.lastEnd = task.end;
      g.lastId = task.id;
      g.desc = task.desc;
      g.norm = e.norm;
      g.steps = Array.isArray(task.steps) && task.steps.length ? task.steps.map((x) => x.name) : null;
    }
  }
  const p = normalize(prefix);
  const typed = lower(prefix).split(WORD_BREAK).filter(Boolean);
  const run = typed.join('');
  const out = [];
  for (const g of groups.values()) {
    if (typed.length) {
      if (g.norm === p) continue; // already typed exactly this
      const words = lower(g.desc).split(WORD_BREAK).filter(Boolean);
      // Each typed word starts a word of the description or one of its
      // stems ("hw" finds "Homework"), or runs a little past a stem
      // ("writi" for "write"). Failing that, the typed words run together
      // start a stem: "problem s" for "pset", whose stem is "problemset".
      const each = typed.every((pt) => {
        const st = stem(pt);
        return (
          words.some((w) => w.startsWith(pt)) ||
          g.toks.some((t) => t.startsWith(pt) || (st.length >= 2 && t.startsWith(st)) || (t.length >= 3 && pt.startsWith(t) && pt.length - t.length <= 3))
        );
      });
      const hit = each || (typed.length > 1 && g.toks.some((t) => t.startsWith(run)));
      if (!hit) continue;
    }
    const sorted = [...g.times].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const medianMs = !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    out.push({ desc: g.desc, count: g.count, timed: sorted.length, lastEnd: g.lastEnd, lastId: g.lastId, medianMs, fastestMs: sorted[0] || 0, steps: g.steps || null, rank: g.recent });
  }
  out.sort((a, b) => b.rank - a.rank || b.lastEnd - a.lastEnd);
  return out.slice(0, limit).map(({ rank, ...rest }) => rest);
}
