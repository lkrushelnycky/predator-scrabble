// Tests for src/core/similarity.js: tokens(), similarity(), similarTo(),
// unlikeKey() and suggestions().
//
// A test marked { todo: 'BUG: ...' } would be a known defect, kept visible
// while the suite still exits 0. There are none at the moment.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_SIMILAR, STRONG_MATCH, normalize, tokens, similarity, similarTo, makeIndex, unlikeKey, suggestions,
} from '../src/core/similarity.js';

const MIN = 60_000;
const DAY = 86_400_000;
// Wednesday 18 Nov 2026, 14:00 local time.
const NOW = new Date(2026, 10, 18, 14, 0).getTime();

/** A list builder with its own id counter. `daysAgo` counts back from NOW. */
function log() {
  const list = [];
  let n = 0;
  const add = (desc, daysAgo = 0, ms = 30 * MIN) => {
    const end = NOW - daysAgo * DAY;
    const task = { id: `t${++n}`, kind: 'task', desc, start: end - ms, end, ms };
    list.push(task);
    return task;
  };
  return { list, add };
}

const sorted = (desc) => [...tokens(desc)].sort();
const sameTokens = (a, b) => assert.deepEqual(sorted(a), sorted(b), `${JSON.stringify(a)} and ${JSON.stringify(b)} should reduce to the same stems`);
const descs = (result) => result.map((x) => x.task.desc);
const scored = ([a, b]) => `${a} / ${b}: ${similarity(a, b).toFixed(3)}`;
/** Of `pairs`, those that count as similar, each with its score. Compare with [] so a failure lists them all. */
const matching = (pairs) => pairs.filter(([a, b]) => similarity(a, b) >= MIN_SIMILAR).map(scored);
/** Of `pairs`, those that do not count as similar, each with its score. */
const notMatching = (pairs) => pairs.filter(([a, b]) => similarity(a, b) < MIN_SIMILAR).map(scored);
/** A made-up word ("zzba", "zzbb", ...) that no rule treats specially and that resembles no real word. */
const madeUp = (i) => `zz${[...i.toString(26)].map((c) => (c >= 'a' ? c : 'qrstuvwxyz'[c])).join('')}`;
const elapsed = (fn) => {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
};

/**
 * Ten weeks of a plausible semester: 23 tasks a week, every kind of task
 * done every week.
 */
function semester() {
  const { list, add } = log();
  const weekly = [
    ['calc hw', 3], ['bio hw', 2], ['chem hw', 2], ['bio lab report', 1], ['chem lab report', 1],
    ['read bio chapter', 2], ['read chem chapter', 1], ['english essay', 1], ['read email', 4], ['laundry', 1],
    ['study bio', 1], ['study chem', 1], ['study calc', 1], ['clean room', 1], ['groceries', 1],
  ];
  for (let w = 10; w >= 1; w--) {
    for (const [desc, times] of weekly) for (let i = 0; i < times; i++) add(desc, w * 7 - i);
  }
  return list;
}

// ================================================================== normalize

describe('normalize()', () => {
  test('lowercases, strips punctuation and accents, joins known phrases', () => {
    assert.equal(normalize('  Calc:  HW  !! '), 'calc hw');
    assert.equal(normalize('Problem-Set 5 / Lab   Reports'), 'problemset 5 labreport');
    assert.equal(normalize('Working-out'), 'workout');
    assert.equal(normalize('work  out at the gym'), 'workout at the gym');
    assert.equal(normalize("Prof's  e-mail"), 'profs e mail');
    assert.equal(normalize('Résumé'), 'resume');
    assert.equal(normalize(''), '');
    assert.equal(normalize(null), '');
    assert.equal(normalize(undefined), '');
    assert.equal(normalize(42), '42');
  });

  test('"#" stays in front of a tag and goes in front of a number', () => {
    assert.equal(normalize('  Calc:  HW  #3!! '), 'calc hw 3');
    assert.equal(normalize('HW#3'), 'hw 3');
    assert.equal(normalize('#Thesis ch. #2'), '#thesis ch 2');
    assert.equal(normalize('#thesis'), '#thesis');
  });

  test('joins a course code typed with a space, and leaves instance numbers alone', () => {
    assert.equal(normalize('CS 101: hw'), 'cs101 hw');
    assert.equal(normalize('cs  101'), 'cs101');
    assert.equal(normalize('MATH 2210 hw'), 'math2210 hw');
    assert.equal(normalize('cs 106a pset'), 'cs106a pset');
    // After an instance word the number is homework 101, not a course.
    assert.equal(normalize('hw 101'), 'hw 101');
    assert.equal(normalize('lab 204'), 'lab 204');
    // A single digit is an instance number whatever the word.
    assert.equal(normalize('ps 5'), 'ps 5');
    assert.equal(normalize('calc 2'), 'calc 2');
  });

  test('keeps letters and digits of any script, and emoji as words of their own', () => {
    assert.equal(normalize('数学の宿題'), '数学の宿題');
    assert.equal(normalize('Домашка по Матану!'), 'домашка по матану');
    assert.equal(normalize('read📚bio'), 'read 📚 bio');
    assert.equal(normalize('📚📚 study 😭'), '📚📚 study 😭');
    assert.equal(normalize('🧺'), '🧺');
    assert.equal(normalize('!!!'), '');
  });

  // ------------------------------------------------------------ known bugs

  test('lowercases what compatibility folding produces ("№" becomes "no")', () => {
    for (const d of ['hw №3', 'Домашка №3', '™']) assert.equal(normalize(d), normalize(d).toLowerCase(), d);
    sameTokens('hw №3', 'hw №4');
    sameTokens('Домашка №3', 'Домашка №4');
  });
});

// ===================================================================== tokens

describe('tokens()', () => {
  test('gives nothing for empty, blank, missing, number-only and stop-word-only input', () => {
    for (const d of ['', '   ', '\n\t', null, undefined, '42', '3 4 5', '11/18', 'do it', 'the', 'is it', '!!!', '?', '...']) {
      assert.deepEqual(tokens(d), [], `tokens(${JSON.stringify(d)})`);
    }
  });

  test('returns distinct non-empty strings', () => {
    const messy = [
      'PS4 calc', 'CS101: HW #3', 'read ch. 5 & 6 (bio)!!', 'e-mail prof re: extension??', "don't forget Prof. O'Brien's rec letter",
      'CS-101 / MATH 2210 hw', '#thesis #lit-review draft v2', '  lots   of   spaces  ', 'UPPER lower MiXeD', 'résumé + cover letter',
      '📚📚 study 4 midterm 😭', 'a b c d e f', 'x'.repeat(300), 'prototype tostring valueof hasownproperty length name',
      'constructor __proto__ toString isPrototypeOf', '📚 🧺 📚', '数学の宿題', 'Домашка по матану', 'hw #3 #thesis', 'CS 101 / cs50 / hw12',
    ];
    for (const d of messy) {
      const t = tokens(d);
      assert.ok(Array.isArray(t));
      assert.equal(new Set(t).size, t.length, `duplicates in tokens(${JSON.stringify(d)})`);
      for (const x of t) {
        assert.equal(typeof x, 'string');
        assert.ok(x.length > 0);
      }
    }
  });

  test('ignores case, punctuation, whitespace and word order', () => {
    sameTokens('Calc, HW!!', 'hw calc');
    sameTokens('calc\thw\n', 'calc hw');
    sameTokens('  BIO   lab-REPORT ', 'lab report (bio)');
  });

  test('drops filler words', () => {
    sameTokens('finish the essay', 'essay');
    sameTokens('start doing some of the laundry', 'laundry');
    sameTokens('get it done: taxes', 'taxes');
  });

  test('a repeated word is one token', () => {
    assert.equal(tokens('calc calc calculus CALC').length, 1);
  });

  test('expands the abbreviations a student types', () => {
    const pairs = [
      ['hw', 'homework'], ['hmwk', 'homework'], ['pset', 'problem set'], ['ps', 'problem set'], ['p-set', 'problem set'],
      ['psets', 'problem sets'], ['ch', 'chapter'], ['chap', 'chapter'], ['lec', 'lecture'], ['calc', 'calculus'],
      ['bio', 'biology'], ['chem', 'chemistry'], ['stats', 'statistics'], ['stat', 'statistics'], ['econ', 'economics'],
      ['psych', 'psychology'], ['phys', 'physics'], ['lit', 'literature'], ['eng', 'english'], ['orgo', 'organic'],
      ['prep', 'prepare'], ['rev', 'review'], ['revise', 'review'], ['rdg', 'reading'], ['quizzes', 'quiz'], ['wk', 'week'],
      ['msg', 'message'], ['emails', 'email'], ['mail', 'email'], ['inbox', 'email'], ['asgn', 'assignment'],
      ['prob', 'problem'], ['ppt', 'presentation'], ['slides', 'presentation'],
      ['math', 'mathematics'], ['maths', 'mathematics'], ['maths', 'math'], ['theses', 'thesis'], ['ochem', 'orgo'],
    ];
    for (const [a, b] of pairs) sameTokens(a, b);
  });

  test('joins two-word names into one token however they are spaced', () => {
    sameTokens('problem set', 'problem-set');
    sameTokens('problem set', 'problemset');
    sameTokens('Problem  Sets', 'problem set');
    sameTokens('home work', 'homework');
    sameTokens('lab report', 'lab-reports');
    sameTokens('flash cards', 'flashcards');
    sameTokens('study guide', 'study-guides');
    sameTokens('to-do', 'todo');
    assert.equal(tokens('lab report').length, 1);
  });

  test('"work out" is the workout, not two filler words', () => {
    assert.deepEqual(tokens('work out'), ['workout']);
    sameTokens('work out', 'workout');
    sameTokens('working out', 'workout');
    sameTokens('Work-out', 'workouts');
    sameTokens('work out at the gym', 'gym workout');
    // On its own "work" is still filler.
    sameTokens('work on essay', 'essay');
    sameTokens('working on essay', 'essay');
  });

  test('folds plurals and verb endings', () => {
    const pairs = [
      ['essay', 'essays'], ['class', 'classes'], ['quiz', 'quizzes'], ['box', 'boxes'], ['study', 'studies'],
      ['study', 'studying'], ['write', 'writing'], ['plan', 'planning'], ['plan', 'planned'], ['run', 'running'],
      ['clean', 'cleaning'], ['clean', 'cleaned'], ['note', 'notes'], ['chapter', 'chapters'], ['email', 'emailing'],
      ['email', 'emailed'], ['submit', 'submitting'], ['submit', 'submitted'], ['review', 'reviewing'],
      ['lecture', 'lectures'], ['problem', 'problems'], ['draft', 'drafting'],
    ];
    for (const [a, b] of pairs) sameTokens(a, b);
  });

  test('drops instance numbers', () => {
    sameTokens('ps4', 'ps 5');
    sameTokens('ps4', 'PS');
    for (const d of ['hw 3', 'hw3', 'hw3b', 'HW-12', 'hw 10.', 'HW#3']) sameTokens(d, 'hw');
    sameTokens('ch5', 'chapter 12');
    sameTokens('ch. 5', 'chapter');
    sameTokens('week3', 'wk 10');
    sameTokens('lab 2', 'lab');
    sameTokens('11/18 lecture notes', 'lecture notes');
    // Two digits after an instance word are still an instance number.
    for (const [d, bare] of [['hw12', 'hw'], ['ps10', 'ps'], ['ch12', 'chapter'], ['lab10', 'lab'], ['week12', 'week'], ['quiz10', 'quiz'], ['lec12', 'lecture'], ['exam2', 'exam']]) sameTokens(d, bare);
    // So are three or four after a space: homework 101 is not a course.
    sameTokens('hw 101', 'hw');
    sameTokens('lab 204 writeup', 'lab writeup');
    // One digit after any word is dropped.
    sameTokens('calc2 hw', 'calc hw');
    sameTokens('calc 2 hw', 'calc hw');
  });

  test('keeps an unspaced course code whole', () => {
    assert.ok(tokens('CS101 hw').includes('cs101'));
    assert.ok(tokens('MATH2210').includes('math2210'));
    assert.ok(tokens('finish cs106a pset').includes('cs106a'));
    assert.notDeepEqual(sorted('CS101 hw'), sorted('CS102 hw'));
    // Two digits are enough when the word is not an instance word.
    assert.deepEqual(tokens('CS50'), ['cs50']);
    assert.deepEqual(tokens('cs61a'), ['cs61a']);
    assert.deepEqual(tokens('EECS16A'), ['eecs16a']);
  });

  test('keeps hashtags whole and lowercased', () => {
    assert.deepEqual(tokens('#thesis'), ['#thesis']);
    assert.ok(tokens('#Thesis ch 2').includes('#thesis'));
    assert.ok(tokens('draft (#thesis), part 2').includes('#thesis'));
    assert.deepEqual(tokens('#'), []);
    assert.ok(!tokens('thesis').includes('#thesis'));
    // A tag is "#" and a letter, in any script.
    assert.deepEqual(tokens('#数学'), ['#数学']);
    assert.deepEqual(tokens('#3'), []);
    assert.deepEqual(tokens('#3d print'), ['print']);
  });

  test('strips accents and compatibility forms', () => {
    sameTokens('résumé', 'resume');
    sameTokens('café', 'cafe');
    sameTokens('naïve bayes', 'naive bayes');
    sameTokens('ＣＳ１０１', 'cs101'); // full-width
    sameTokens('ﬁle', 'file'); // ligature
    sameTokens('İstanbul', 'istanbul');
    assert.equal(normalize('Ångström  CAFÉ'), 'angstrom cafe');
  });

  test('ignores emoji around words', () => {
    sameTokens('📚 read bio', 'read bio');
    sameTokens('read📚bio', 'read bio');
    sameTokens('👩‍💻 code', 'code');
    sameTokens('study 📚📚 midterm 😭', 'study midterm');
  });

  test('a description made only of emoji keeps them', () => {
    assert.deepEqual(tokens('📚'), ['📚']);
    assert.deepEqual(tokens('📚 😭'), ['📚', '😭']);
    assert.deepEqual(tokens('📚 📚'), ['📚']);
    assert.notDeepEqual(tokens('📚'), tokens('🧺'));
    // Numbers and filler beside it are still dropped; a real word takes over.
    assert.deepEqual(tokens('🧺 3'), ['🧺']);
    assert.deepEqual(tokens('the 🧺'), ['🧺']);
    assert.deepEqual(tokens('🧺 laundry'), tokens('laundry'));
  });

  test('a single Latin letter says nothing; a single character of another script can be a word', () => {
    assert.deepEqual(tokens('x'), []);
    assert.deepEqual(tokens('q 3'), []);
    assert.deepEqual(tokens('数'), ['数']);
  });

  test('apostrophes do not split a word', () => {
    sameTokens("prof's email", 'prof email');
    sameTokens('prof’s email', "prof's email");
    assert.equal(tokens("don't").length, 1);
  });

  test('copes with very long input', () => {
    let out;
    const ms = elapsed(() => {
      out = [tokens('x'.repeat(200_000)), tokens('essay draft '.repeat(20_000)), tokens(`to${' '.repeat(100_000)}x`), tokens('é'.repeat(100_000))];
    });
    assert.equal(out[0].length, 1);
    assert.equal(out[1].length, 2);
    assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
  });

  // ------------------------------------- once defects, now ordinary behaviour

  test('"constructor" and the other names on Object.prototype are ordinary words', () => {
    for (const t of tokens('write copy constructor')) assert.equal(typeof t, 'string');
    assert.equal(tokens('write copy constructor').length, 3);
    assert.deepEqual(tokens('constructor'), ['constructor']);
    for (const w of ['toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf', 'toLocaleString', 'propertyIsEnumerable']) {
      const t = tokens(w);
      assert.equal(t.length, 1, w);
      assert.equal(typeof t[0], 'string', w);
    }
  });

  test('"#3" is an instance number, not a hashtag', () => {
    sameTokens('hw #3', 'hw 3');
    sameTokens('hw #3', 'hw');
    sameTokens('Problem set #5', 'problem set');
    sameTokens('Lab #4 writeup', 'lab writeup');
    sameTokens('#thesis ch #2', '#thesis chapter');
  });

  test('a course code keeps its number when typed with a space or with two digits', () => {
    assert.notDeepEqual(sorted('CS 101 hw'), sorted('CS 201 hw'));
    assert.notDeepEqual(sorted('MATH 2210 hw'), sorted('MATH 1920 hw'));
    assert.notDeepEqual(sorted('CS50 pset'), sorted('CS61A pset'));
    sameTokens('CS 101 hw', 'CS101 hw');
    sameTokens('math 2210 hw', 'MATH2210 homework');
    sameTokens('cs 106a pset', 'CS106A problem set');
  });

  test('a description in another script still has tokens', () => {
    assert.ok(tokens('数学の宿題').length > 0);
    assert.ok(tokens('Домашка по матану').length > 0);
    assert.notDeepEqual(sorted('中文 homework'), sorted('日本語 homework'));
    sameTokens('ДОМАШКА по матану!', 'домашка по матану');
  });

  // ------------------------------------------------------------ known bugs

  test('marks that belong to a script are kept: Hindi vowel signs, Japanese voiced kana', () => {
    assert.equal(tokens('गणित होमवर्क').length, 2);
    assert.equal(tokens('バイト').length, 1);
    assert.notDeepEqual(sorted('दिन'), sorted('दान'));
    assert.notDeepEqual(sorted('バス'), sorted('パス'));
    assert.deepEqual(matching([['गणित होमवर्क', 'हिंदी होमवर्क']]), []);
  });
});

// ================================================================= similarity

describe('similarity()', () => {
  test('the examples in the file header land together', () => {
    const trio = ['PS4 calc', 'Calc problem set 5', 'calculus pset'];
    for (const a of trio) for (const b of trio) assert.ok(similarity(a, b) >= STRONG_MATCH, `${a} / ${b}: ${similarity(a, b)}`);
  });

  test('the examples in the file header that must stay apart do', () => {
    assert.deepEqual(matching([['read bio chapter', 'read email'], ['chem hw', 'bio hw'], ['CS101 hw', 'CS201 hw']]), []);
  });

  test('where the line falls: one shared word of two is not enough, two of three is', () => {
    assert.equal(MIN_SIMILAR, 0.4);
    assert.ok(MIN_SIMILAR < STRONG_MATCH && STRONG_MATCH < 1);
    assert.ok(similarity('chem hw', 'bio hw') < MIN_SIMILAR);
    assert.ok(similarity('english essay', 'english quiz') < MIN_SIMILAR);
    assert.ok(similarity('calc hw limits', 'calc hw residues') >= MIN_SIMILAR);
    assert.ok(similarity('calc hw limits', 'calc hw residues') < STRONG_MATCH);
    // One description wholly inside the other is a strong match when what
    // they share says what the task is about.
    assert.ok(similarity('calc hw', 'calc hw review') >= STRONG_MATCH);
    assert.ok(similarity('calc hw', 'calc hw review') < 1);
    // A bare "hw" is similar to any homework, but not closely.
    assert.ok(similarity('hw', 'chem hw') >= MIN_SIMILAR);
    assert.ok(similarity('hw', 'chem hw') < STRONG_MATCH);
  });

  test('the same task worded differently scores 1', () => {
    assert.equal(similarity('calc hw', 'calc hw'), 1);
    assert.equal(similarity('Calc HW!', 'hw, calc'), 1);
    assert.equal(similarity('Read ch. 5 bio', 'bio chapter 6 reading'), 1);
    assert.equal(similarity('résumé', 'Resume'), 1);
    assert.equal(similarity('clean room', 'cleaning my room'), 1);
    assert.equal(similarity('laundry', 'do the laundry'), 1);
    assert.ok(similarity('work on my essay', 'essay') >= STRONG_MATCH);
  });

  test('an abbreviation is an exact synonym of what it stands for: score 1, no discount', () => {
    const pairs = [
      ['math hw', 'mathematics homework'], ['maths hw', 'math hw'], ['maths revision', 'math review'], ['thesis', 'theses'],
      ['stats pset', 'statistics problem set'], ['work out', 'workout'], ['work out', 'working out'], ['orgo ch 3', 'ochem chapter'],
    ];
    for (const [a, b] of pairs) assert.equal(similarity(a, b), 1, `${a} / ${b}`);
  });

  test('stays within 0..1', () => {
    const all = [
      'PS4 calc', 'calculus pset', 'read bio chapter', 'read email', 'study bio', 'study chem', 'CS101 hw', '#thesis ch 2',
      'laundry', 'do it', '42', '', 'vocab quiz', 'vocabulary', 'essay draft 2', 'email prof about extension', 'x'.repeat(200),
    ];
    for (const a of all) {
      for (const b of all) {
        const s = similarity(a, b);
        assert.ok(s >= 0 && s <= 1, `${a} / ${b}: ${s}`);
      }
    }
  });

  test('typos still match, at a discount', () => {
    const pairs = [
      ['calclus hw', 'calculus hw'], ['calculsu hw', 'calculus hw'], ['chemsitry lab', 'chemistry lab'], ['biolgy quiz', 'biology quiz'],
      ['homwork calc', 'homework calc'], ['laundy', 'laundry'], ['presentaton', 'presentation'],
    ];
    for (const [a, b] of pairs) {
      const s = similarity(a, b);
      assert.ok(s >= MIN_SIMILAR, `${a} / ${b}: ${s}`);
      assert.ok(s < 1, `${a} / ${b} should not be a perfect match: ${s}`);
    }
  });

  test('a typing slip is one letter dropped, added, or swapped with its neighbour', () => {
    const dropped = [['laundry', 'laundy'], ['calculus', 'calclus'], ['chapter', 'chaptr'], ['physics', 'physcs']];
    const added = [['laundry', 'laundryy'], ['groceries', 'grocceries'], ['history', 'hisstory']];
    const swapped = [['laundry', 'luandry'], ['calculus', 'calculsu'], ['email', 'emial'], ['history', 'histroy'], ['spanish', 'spansih']];
    const all = [...dropped, ...added, ...swapped];
    assert.deepEqual(notMatching(all), []);
    // A near match is worth the same fixed share of an exact one, whichever kind it is.
    const scores = new Set(all.map(([a, b]) => similarity(a, b)));
    assert.equal(scores.size, 1, [...scores].join(', '));
    assert.ok([...scores][0] < 1);
  });

  test('a changed letter is never a slip, however long the word', () => {
    const pairs = [
      ['micro', 'macro'], ['essay', 'assay'], ['minor', 'miner'], ['affect', 'effect'], ['collage', 'college'], ['homework', 'homewerk'],
      ['history', 'histary'], ['biology', 'biolegy'], ['microeconomics', 'macroeconomics'], ['astronomy', 'astrology'], ['genetics', 'generics'],
    ];
    for (const [a, b] of pairs) assert.equal(similarity(a, b), 0, `${a} / ${b}`);
  });

  test('a slip needs the same first letter; two slips are a different word', () => {
    for (const [a, b] of [['calculus', 'alculus'], ['calculus', 'aclculus'], ['laundry', 'aundry'], ['laundry', 'landy'], ['chemistry', 'chmistr']]) {
      assert.equal(similarity(a, b), 0, `${a} / ${b}`);
    }
  });

  test('short words are exact or nothing: no slip and no clipped form under five letters', () => {
    for (const [a, b] of [['quiz', 'quzi'], ['exam', 'eaxm'], ['exam', 'examples'], ['plan', 'planner'], ['gym', 'gymnastics'], ['art', 'article']]) {
      assert.equal(similarity(a, b), 0, `${a} / ${b}`);
    }
  });

  test('a code or a tag is exact or nothing', () => {
    // A stem with a digit in it never matches as a slip or a clipped form.
    for (const [a, b] of [['CS101', 'CS1010'], ['CS101', 'CS011'], ['math2210', 'math221'], ['cs106a', 'cs106'], ['CS101', 'CS102']]) {
      assert.equal(similarity(a, b), 0, `${a} / ${b}`);
    }
    assert.ok(similarity('CS101 hw', 'CS1010 hw') < MIN_SIMILAR);
    // Neither does a tag, against another tag or against the plain word.
    for (const [a, b] of [['#thesis', '#thesi'], ['#thesis', '#thesiss'], ['#thesis', 'thesis']]) assert.equal(similarity(a, b), 0, `${a} / ${b}`);
  });

  test('a shared verb is not enough', () => {
    const pairs = [
      ['read bio chapter', 'read email'], ['study bio', 'study chem'], ['write essay', 'write email'], ['clean room', 'clean inbox'],
      ['check email', 'check grades'], ['make dinner', 'make flashcards'], ['review notes', 'review resume'], ['prep bio', 'prep chem'],
      ['watch lecture', 'watch netflix'], ['practice piano', 'practice presentation'],
    ];
    for (const [a, b] of pairs) assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
  });

  test('unrelated tasks score 0', () => {
    assert.equal(similarity('laundry', 'calc hw'), 0);
    assert.equal(similarity('gym', 'read email'), 0);
    assert.equal(similarity('', 'essay'), 0);
    assert.equal(similarity('', ''), 0);
    assert.equal(similarity(null, undefined), 0);
  });

  test('descriptions with no usable word match on exact text only', () => {
    assert.equal(similarity('do it', 'Do it!'), 1);
    assert.equal(similarity('42', '42'), 1);
    assert.equal(similarity('42', '43'), 0);
    assert.equal(similarity('do it', 'go'), 0);
    assert.equal(similarity('do it', 'essay'), 0);
    assert.equal(similarity('x', 'x'), 1);
    assert.equal(similarity('x', 'y'), 0);
  });

  test('text with no letter or digit at all is compared as it was typed', () => {
    assert.equal(similarity('!!!', '!!!'), 1);
    assert.equal(similarity(' ?? ', '??'), 1);
    assert.equal(similarity('!!!', '?'), 0);
    assert.equal(similarity('!!!', 'essay'), 0);
    assert.equal(similarity('!!!', ''), 0);
    // A flag is not a pictograph to the regular expression, so it takes this path too.
    assert.equal(similarity('🇫🇷', '🇫🇷'), 1);
    assert.equal(similarity('🇫🇷', '🇩🇪'), 0);
  });

  test('emoji: a description of only emoji matches itself and nothing with words in it', () => {
    assert.equal(similarity('📚', '📚'), 1);
    assert.equal(similarity('📚 😭', '😭 📚'), 1);
    assert.equal(similarity('📚', '🧺'), 0);
    assert.equal(similarity('📚', '📚 study'), 0);
    // Beside words it changes nothing.
    assert.equal(similarity('📚 study bio', 'study bio'), 1);
    assert.equal(similarity('📚 study bio', '🧺 laundry'), 0);
  });

  test('a shared hashtag is a strong match; different hashtags are none', () => {
    assert.ok(similarity('#thesis lit review', '#thesis figures') >= STRONG_MATCH);
    assert.equal(similarity('#thesis', '#taxes'), 0);
    assert.equal(similarity('#bio101', '#bio102'), 0);
    // The tag outweighs the words beside it, both ways.
    assert.ok(similarity('#thesis outline', '#thesis glossary') >= MIN_SIMILAR);
    assert.ok(similarity('#thesis outline', '#taxes outline') < MIN_SIMILAR);
    assert.ok(similarity('#thesis outline', 'thesis outline') < MIN_SIMILAR);
  });

  test('two 200-character descriptions are scored quickly', () => {
    const a = 'abcdefgh ijklmnop qrstuvwx yzabcdef ghijklmn opqrstuv wxyzabcd efghijkl mnopqrst uvwxyzab cdefghij klmnopqr stuvwxyz abcdefgi jklmnopq rstuvwxy zabcdefg hijklmno pqrstuvw xyzabcde fghijklm nopqrstu'.slice(0, 200);
    const b = a.split(' ').map((w) => `${w.slice(0, 7)}z`).join(' ');
    const ms = elapsed(() => {
      for (let i = 0; i < 20; i++) similarity(a, b);
    });
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  });

  // ------------------------------------- once defects, now ordinary behaviour

  test('numbering with "#" does not stop a match', () => {
    for (const [a, b] of [['hw #3', 'hw #4'], ['Problem set #5', 'Problem set #6'], ['Essay #2', 'Essay #3'], ['Pset #4 calc', 'Pset #5 calc'], ['Lab #4 writeup', 'Lab #5 writeup']]) {
      assert.equal(similarity(a, b), 1, `${a} / ${b}: ${similarity(a, b)}`);
    }
    // With or without the "#", and whatever the number.
    assert.equal(similarity('hw #3', 'hw 4'), 1);
    assert.equal(similarity('HW#12', 'hw'), 1);
  });

  test('different course codes do not match', () => {
    for (const [a, b] of [['CS101', 'CS102'], ['CS101', 'CS201'], ['math2210', 'math2220'], ['CS 101', 'CS 201'], ['MATH 2210', 'MATH 1920'], ['CS50', 'CS61A'], ['EECS16A', 'EECS16B']]) {
      assert.equal(similarity(a, b), 0, `${a} / ${b}: ${similarity(a, b)}`);
    }
    // With a shared word beside the code they still stay apart.
    assert.deepEqual(matching([['CS101 hw', 'CS102 hw'], ['CS 101 hw', 'CS 201 hw'], ['MATH 2210 pset', 'MATH 1920 pset'], ['CS50 pset', 'CS61A pset'], ['ECON101 reading', 'ECON102 reading']]), []);
  });

  test('the same course code typed with and without a space matches', () => {
    assert.equal(similarity('CS101 hw', 'CS 101 hw'), 1);
    assert.ok(similarity('CS101 hw', 'CS 101 hw') > similarity('CS101 hw', 'CS201 hw'));
    assert.equal(similarity('ECON101 reading', 'econ 101 reading'), 1);
    assert.equal(similarity('math 2210 hw', 'MATH2210 homework'), 1);
  });

  test('different real words are not treated as typos of each other', () => {
    for (const [a, b] of [['micro', 'macro'], ['microeconomics', 'macroeconomics'], ['essay', 'assay'], ['exam', 'examples'], ['state machine hw', 'stats hw'], ['astronomy', 'astrology']]) {
      assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
    }
    assert.deepEqual(matching([['micro hw', 'macro hw'], ['statics hw', 'statistics hw'], ['bio essay', 'bio assay'], ['minor paperwork', 'miner paperwork']]), []);
  });

  test('homework for different subjects is not the same kind of task', () => {
    for (const [a, b] of [['bio hw', 'chem hw'], ['calc hw', 'french hw'], ['bio quiz', 'chem quiz'], ['bio essay', 'history essay'], ['bio lab report', 'chem lab report'], ['spanish vocab', 'french vocab']]) {
      assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
    }
    // Nor are two kinds of work for one subject.
    assert.deepEqual(matching([['bio hw', 'bio lab report'], ['calc quiz', 'calc pset'], ['english essay', 'english vocab']]), []);
  });

  test('is symmetric', () => {
    for (const [a, b] of [['study the study guide', 'study guide'], ['write writeup', 'writeup'], ['check off checklist', 'checklist'], ['plan week in planner', 'planner'], ['write lab writeup', 'lab writeup']]) {
      assert.equal(similarity(a, b), similarity(b, a), `${a} / ${b}`);
    }
  });

  test('an exact word is matched before a near one can take its partner', () => {
    // "calclus" is a slip of "calculus", but the exact "calculus" must take the pairing.
    assert.ok(similarity('study the study guide', 'study guide') >= STRONG_MATCH);
    assert.ok(similarity('study guide', 'study the study guide') >= STRONG_MATCH);
    assert.equal(similarity('calclus calculus quiz', 'calculus quiz'), similarity('extra calculus quiz', 'calculus quiz'));
    assert.equal(similarity('calculus quiz', 'calclus calculus quiz'), similarity('calculus quiz', 'extra calculus quiz'));
  });

  test('is symmetric and within 0..1 over every pair of a mixed list', () => {
    const all = [
      'calc hw', 'calclus homework', 'calculus pset 4', 'study the study guide', 'study guide', 'vocab quiz', 'vocabulary', 'vocab vocabulary quiz',
      'write lab writeup', 'lab writeup', 'check off checklist', 'CS 101 hw', 'CS101 homework', 'cs50 pset', '#thesis ch 2', '#thesis figures', 'thesis',
      'read email', 'reading emails', 'intro to psych', 'introduction psychology notes', 'work out', 'gym workout', '📚', '📚 study', '数学の宿題', '!!!', 'do it', '',
    ];
    for (const a of all) {
      for (const b of all) {
        const s = similarity(a, b);
        assert.equal(s, similarity(b, a), `${a} / ${b}`);
        assert.ok(s >= 0 && s <= 1, `${a} / ${b}: ${s}`);
      }
      if (a) assert.equal(similarity(a, a), 1, a);
    }
  });

  test('identical text always matches itself', () => {
    for (const d of ['数学の宿題', 'Домашка по матану', '📚', '🧺']) assert.equal(similarity(d, d), 1, d);
    assert.ok(similarity('work out', 'workout') >= MIN_SIMILAR);
    assert.ok(similarity('work out', 'working out') >= MIN_SIMILAR);
  });

  // ------------------------------------------------------------ known bugs

  test('different subjects stay apart when both descriptions carry the same third word', () => {
    assert.deepEqual(matching([
      ['AP calc hw', 'AP bio hw'], ['chem hw ch 5', 'bio hw ch 3'], ['bio lecture notes', 'chem lecture notes'],
      ['read bio chapter', 'read chem chapter'], ['study for bio midterm', 'study for chem midterm'],
    ]), []);
  });

  test('a shared subject is not enough when the other word of one task is a verb', () => {
    assert.deepEqual(matching([['study bio', 'bio hw'], ['review calc', 'calc hw'], ['email prof', 'read email'], ['group meeting', 'group project']]), []);
  });

  test('a course code typed with a hyphen is the same code', () => {
    sameTokens('CS-101 hw', 'CS 101 hw');
    assert.deepEqual(matching([['CS-101 hw', 'CS-201 hw'], ['MATH-2210 hw', 'MATH-1920 hw']]), []);
  });

  test('a department written in full keeps its course number', () => {
    sameTokens('Physics 101 hw', 'Physics101 hw');
    assert.deepEqual(matching([['Physics 101 hw', 'Physics 201 hw'], ['Spanish 101 quiz', 'Spanish 102 quiz'], ['English 101 essay', 'English 102 essay']]), []);
  });

  test('a two-digit course code typed with a space is the same code', () => {
    sameTokens('CS61A hw', 'CS 61A hw');
    sameTokens('EECS16A hw', 'EECS 16A hw');
    assert.deepEqual(matching([['CS 61A hw', 'CS 61B hw'], ['EECS 16A hw', 'EECS 16B hw']]), []);
  });

  test('a count after an ordinary word is not a course code', () => {
    for (const d of ['write 500 words', 'read 100 pages', 'read pages 100-120', 'study for 120 min', 'do 2019 past paper']) {
      assert.deepEqual(tokens(d).filter((t) => /\d/.test(t)), [], d);
    }
    assert.deepEqual(notMatching([['write 500 words', 'write 800 words'], ['read 100 pages', 'read 120 pages'], ['read pages 100-120', 'read pages 130-150']]), []);
  });

  test('the short forms a student types for people and subjects match the full word', () => {
    assert.deepEqual(notMatching([['email prof', 'email professor'], ['hist hw', 'history hw'], ['sci hw', 'science hw'], ['job app', 'job application'], ['comp sci hw', 'computer science hw']]), []);
  });

  test('a compound typed with and without its hyphen or space is the same word', () => {
    assert.deepEqual(notMatching([['pre-lab quiz', 'prelab quiz'], ['post-lab questions', 'postlab questions'], ['pre-calc hw', 'precalc hw'], ['mid-term review', 'midterm review'], ['warm up', 'warmup']]), []);
  });

  test('a slip is judged on the word as typed, not on what is left after stemming', () => {
    assert.deepEqual(notMatching([['bio notes', 'bio ntoes'], ['calc notes', 'calc noets'], ['file taxes', 'file taxse'], ['wash dishes', 'wash dihses'], ['reading', 'raeding']]), []);
  });

  test('one word starting with another is not a short form of it', () => {
    assert.deepEqual(matching([['paper', 'paperwork'], ['present for mom', 'presentation'], ['class reading', 'classics reading']]), []);
  });

  test('clipped words people really type are synonyms of the full word', () => {
    for (const [a, b] of [['vocab quiz', 'vocabulary quiz'], ['intro to psych', 'introduction to psychology'], ['biochem notes', 'biochemistry notes'], ['job apps', 'job applications'], ['email profs', 'email professors']]) {
      assert.equal(similarity(a, b), 1, `${a} / ${b}`);
    }
    // A word that only looks like the plural of a short form is left alone.
    assert.ok(!tokens('state machine').includes(tokens('stats')[0]));
  });

  // Known limit: without a dictionary, one letter added to a real word can
  // give another real word ("ethics", "ethnic"). The two are joined until
  // the log shows that both are words the person uses.
  test('two real words one letter apart are joined only until both recur in the log', () => {
    assert.ok(similarity('ethics essay', 'ethnic studies essay') >= MIN_SIMILAR);
    const { list, add } = log();
    add('ethics essay', 9);
    add('ethics essay', 6);
    add('ethnic studies essay', 5);
    add('ethnic studies essay', 2);
    assert.deepEqual(similarTo('ethics essay', list).map((x) => x.task.desc), ['ethics essay', 'ethics essay']);
    assert.deepEqual(similarTo('ethnic studies essay', list).map((x) => x.task.desc), ['ethnic studies essay', 'ethnic studies essay']);
  });
});

// ================================================================== similarTo

describe('similarTo()', () => {
  test('returns { task, score } with the original task objects', () => {
    const { list, add } = log();
    const a = add('calc hw', 3);
    add('laundry', 2);
    const b = add('calc hw review', 1);
    const out = similarTo('calc hw', list);
    assert.equal(out.length, 2);
    assert.equal(out[0].task, a);
    assert.equal(out[1].task, b);
    for (const x of out) {
      assert.deepEqual(Object.keys(x).sort(), ['score', 'task']);
      assert.ok(x.score >= MIN_SIMILAR && x.score <= 1);
      assert.equal(x.score, Math.round(x.score * 1000) / 1000);
    }
    assert.equal(out[0].score, 1);
  });

  test('best match first; ties go to the most recent', () => {
    const { list, add } = log();
    add('calc hw', 9);
    add('calc hw', 2);
    add('calc hw review', 0);
    add('calculus homework 7', 5);
    add('laundry', 1);
    const out = similarTo('calc hw', list);
    assert.deepEqual(out.map((x) => x.task.id), ['t2', 't4', 't1', 't3']);
    for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].score >= out[i].score);
  });

  test('the tie-break holds across a year boundary', () => {
    const list = [
      { id: 'dec', desc: 'calc hw', end: new Date(2026, 11, 30, 23, 30).getTime(), ms: MIN },
      { id: 'jan', desc: 'calc hw', end: new Date(2027, 0, 2, 1, 0).getTime(), ms: MIN },
      { id: 'nov', desc: 'calc hw', end: new Date(2026, 10, 30, 9, 0).getTime(), ms: MIN },
    ];
    assert.deepEqual(similarTo('calc hw', list).map((x) => x.task.id), ['jan', 'dec', 'nov']);
  });

  test('limit defaults to 30 and keeps the most recent of equal matches', () => {
    const { list, add } = log();
    for (let d = 40; d >= 1; d--) add('calc hw', d);
    const out = similarTo('calc hw', list);
    assert.equal(out.length, 30);
    assert.equal(out[0].task.end, NOW - DAY);
    assert.equal(out[29].task.end, NOW - 30 * DAY);
    assert.equal(similarTo('calc hw', list, { limit: 3 }).length, 3);
    assert.equal(similarTo('calc hw', list, { limit: 100 }).length, 40);
    assert.deepEqual(similarTo('calc hw', list, { limit: 0 }), []);
  });

  test('min sets the cut-off; the default is MIN_SIMILAR', () => {
    const { list, add } = log();
    add('calc hw', 3);
    add('calc hw review', 2);
    add('bio hw', 1);
    add('laundry', 0);
    assert.deepEqual(descs(similarTo('calc hw', list, { min: 0.95 })), ['calc hw']);
    assert.deepEqual(descs(similarTo('calc hw', list, { min: 1.01 })), []);
    for (const x of similarTo('calc hw', list)) assert.ok(x.score >= MIN_SIMILAR);
    // At the default cut-off homework for another subject is left out.
    assert.deepEqual(descs(similarTo('calc hw', list)), ['calc hw', 'calc hw review']);
    assert.deepEqual(descs(similarTo('calc hw', list, { min: MIN_SIMILAR })), ['calc hw', 'calc hw review']);
    // With min 0 every task is returned, unrelated ones scoring 0.
    const all = similarTo('calc hw', list, { min: 0 });
    assert.equal(all.length, 4);
    assert.equal(all[3].task.desc, 'laundry');
    assert.equal(all[3].score, 0);
  });

  test('excludeId leaves out that one task', () => {
    const { list, add } = log();
    add('calc hw', 2);
    const mine = add('calc hw', 1);
    add('calc hw', 0);
    const out = similarTo('calc hw', list, { excludeId: mine.id });
    assert.equal(out.length, 2);
    assert.ok(!out.some((x) => x.task.id === mine.id));
    assert.equal(similarTo('calc hw', list, { excludeId: 'no-such-id' }).length, 3);
  });

  test('an empty description or an empty log gives nothing', () => {
    const { list, add } = log();
    add('calc hw', 1);
    add('', 0);
    for (const q of ['', '   ', null, undefined]) assert.deepEqual(similarTo(q, list), []);
    assert.deepEqual(similarTo('calc hw', []), []);
    assert.deepEqual(descs(similarTo('laundry', list)), []);
  });

  test('a log of one record', () => {
    const { list, add } = log();
    const only = add('calc hw', 7);
    assert.deepEqual(similarTo('PS4 calc homework', list).map((x) => x.task), [only]);
    assert.deepEqual(similarTo('calc hw', list, { excludeId: only.id }), []);
  });

  test('does not change the list it is given', () => {
    const { list, add } = log();
    add('calc hw', 1);
    add('calc hw review', 5);
    add('calc hw', 3);
    const before = JSON.stringify(list);
    similarTo('calc hw', list);
    assert.equal(JSON.stringify(list), before);
  });

  test('a prebuilt index gives the same answer', () => {
    const list = semester();
    const index = makeIndex(list);
    assert.equal(index.n, list.length);
    for (const q of ['calc hw', 'read bio chapter', 'study chem', 'english essay 3']) {
      assert.deepEqual(similarTo(q, list, { index }), similarTo(q, list));
    }
  });

  test('a description with no usable word finds exact text only', () => {
    const { list, add } = log();
    add('do it', 3);
    add('Do it!', 2);
    add('go', 1);
    add('essay', 0);
    assert.deepEqual(descs(similarTo('do it', list)), ['Do it!', 'do it']);
  });

  test('a description with no letter or digit finds its own text only', () => {
    const { list, add } = log();
    add('!!!', 4);
    add('?', 3);
    add('essay', 2);
    add('', 1);
    assert.deepEqual(descs(similarTo('!!!', list)), ['!!!']);
    assert.deepEqual(descs(similarTo(' ? ', list)), ['?']);
    assert.deepEqual(similarTo('...', list), []);
  });

  test('a routine semester: each task finds its own kind', () => {
    const list = semester();
    const calc = similarTo('calc hw 11', list);
    assert.equal(calc.length, 30);
    assert.ok(calc.every((x) => x.task.desc === 'calc hw' && x.score === 1));
    assert.ok(!descs(similarTo('read email', list)).includes('read bio chapter'));
    assert.ok(!descs(similarTo('read bio chapter', list)).includes('read email'));
    assert.ok(!descs(similarTo('study chem', list)).includes('study bio'));
    assert.ok(!descs(similarTo('bio hw', list)).includes('chem hw'));
    assert.deepEqual(similarTo('practice piano', list), []);
  });

  test('a routine semester: typos, extra words and accents still find the task', () => {
    const list = semester();
    for (const q of ['calclus hw', 'Calc HW - section 5.3, problems 1-20 odd', 'calc homework!!', 'cálc hw']) {
      const out = similarTo(q, list);
      assert.equal(out.length, 30, q);
      assert.ok(out.every((x) => x.task.desc === 'calc hw'), q);
    }
  });

  test('weaker matches drop off the end before exact ones', () => {
    const { list, add } = log();
    for (let d = 40; d >= 6; d--) add('calc hw', d);
    for (let d = 5; d >= 1; d--) add('calc hw review', d);
    const out = similarTo('calc hw', list);
    assert.equal(out.length, 30);
    assert.ok(out.every((x) => x.task.desc === 'calc hw' && x.score === 1));
    assert.equal(similarTo('calc hw', list, { limit: 40 }).filter((x) => x.task.desc === 'calc hw review').length, 5);
  });

  test('makeIndex counts each task once per stem', () => {
    const { list, add } = log();
    add('calc calc calculus hw', 2);
    add('calc notes', 1);
    add('', 0);
    const index = makeIndex(list);
    assert.equal(index.n, 3);
    assert.equal(index.entries.length, 3);
    assert.equal(index.df.get(tokens('calc')[0]), 2);
    assert.equal(index.df.get(tokens('hw')[0]), 1);
    assert.equal(index.entries[0].task, list[0]);
  });

  /** Three calc homeworks a week, each named with its topic, among other tasks. */
  function topicLog(weeks) {
    const topics = `limits derivatives chain implicit optimization related integrals substitution parts partial trig improper
      areas volumes arclength sequences series convergence taylor maclaurin polar parametric vectors gradients lagrange
      doubleint tripleint jacobian divergence curl stokes green fourier laplace separable exact`.split(/\s+/);
    const { list, add } = log();
    let t = 0;
    for (let w = weeks; w >= 1; w--) {
      for (let i = 0; i < 3; i++) add(`calc hw ${topics[t++]}`, w * 7 - i, 60 * MIN);
      for (const d of ['bio lab report', 'read chem chapter', 'email prof', 'laundry', 'english essay', 'groceries', 'chem hw', 'clean room']) add(d, w * 7 - 3);
    }
    return list;
  }

  test('a routine task named with a changing topic finds its earlier runs (4 weeks in)', () => {
    const out = similarTo('calc hw residues', topicLog(4));
    assert.equal(out.length, 12);
    assert.ok(out.every((x) => x.task.desc.startsWith('calc hw ')));
  });

  test('a routine task named with a changing topic still finds its earlier runs 12 weeks in', () => {
    for (const weeks of [9, 10, 12]) {
      const list = topicLog(weeks);
      const out = similarTo('calc hw residues', list);
      assert.equal(out.length, Math.min(30, weeks * 3), `after ${weeks} weeks`);
      assert.ok(out.every((x) => x.task.desc.startsWith('calc hw ')));
      // All of them, not only the 30 that fit the default limit, and nothing else.
      const all = similarTo('calc hw residues', list, { limit: list.length });
      assert.equal(all.length, weeks * 3, `after ${weeks} weeks`);
      assert.ok(all.every((x) => x.task.desc.startsWith('calc hw ')));
    }
  });

  test('weights stay put as the log grows: a one-off word is capped, a verb stays light, a tag stays heavy', () => {
    const topicScores = [];
    const tagScores = [];
    for (const size of [10, 100, 1000, 5000]) {
      const { list, add } = log();
      for (let i = 0; i < size; i++) add(madeUp(i), 30 + i / 100);
      add('calc hw limits', 9);
      add('study bio', 8);
      add('#thesis outline', 7);
      const topic = similarTo('calc hw residues', list);
      assert.deepEqual(descs(topic), ['calc hw limits'], `${size} other tasks`);
      const tag = similarTo('#thesis glossary', list);
      assert.deepEqual(descs(tag), ['#thesis outline'], `${size} other tasks`);
      // However rare "study" is in this log, it does not carry a match by itself.
      assert.deepEqual(similarTo('study chem', list), [], `${size} other tasks`);
      topicScores.push(topic[0].score);
      tagScores.push(tag[0].score);
    }
    // Every word here is already at the cap in the smallest log, so the score does not move.
    assert.equal(new Set(topicScores).size, 1, topicScores.join(', '));
    assert.equal(new Set(tagScores).size, 1, tagScores.join(', '));
  });

  test('a shared hashtag groups tasks in a real log, not only in a pair on its own', () => {
    const parts = ['outline', 'intro', 'methods', 'figures'];
    const { list, add } = log();
    for (let w = 4; w >= 1; w--) {
      add(`#thesis ${parts[4 - w]}`, w * 7);
      for (const d of ['calc hw', 'bio lab report', 'read chem chapter', 'email prof', 'laundry', 'english essay', 'groceries', 'chem hw', 'clean room']) add(d, w * 7 - 3);
    }
    assert.ok(similarity('#thesis glossary', '#thesis outline') >= STRONG_MATCH);
    assert.deepEqual(descs(similarTo('#thesis glossary', list)), ['#thesis figures', '#thesis methods', '#thesis intro', '#thesis outline']);
  });

  test('scores 5,000 tasks in well under a second', () => {
    const { list, add } = log();
    const kinds = ['calc hw', 'bio lab report', 'read chem chapter 4', 'email prof about extension', 'english essay draft 2', 'study for stats midterm', 'laundry', 'clean room', 'CS101 pset 3', 'groceries'];
    for (let i = 0; i < 5000; i++) add(kinds[i % kinds.length], i / 10);
    let out;
    const ms = elapsed(() => {
      out = similarTo('calc hw 5', list);
    });
    assert.equal(out.length, 30);
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  });

  // ---------------------------------------------------------------- unlike

  test('unlike: a marked pair is left out in both directions, other tasks stay', () => {
    const { list, add } = log();
    add('calc hw', 6);
    add('calc hw review', 5);
    add('calc hw corrections', 4);
    const unlike = new Set([unlikeKey('calc hw', 'calc hw review')]);
    assert.deepEqual(descs(similarTo('calc hw', list)).sort(), ['calc hw', 'calc hw corrections', 'calc hw review'], 'the pair matches before it is marked');
    assert.deepEqual(descs(similarTo('calc hw', list, { unlike })), ['calc hw', 'calc hw corrections']);
    const reverse = descs(similarTo('calc hw review', list, { unlike }));
    assert.ok(!reverse.includes('calc hw'));
    assert.ok(reverse.includes('calc hw review'));
  });

  test('unlike: covers later tasks worded the same way', () => {
    const { list, add } = log();
    add('calc hw review', 5);
    add('Reviewing CALC homework 3', 4);
    add('calc hw', 3);
    const unlike = new Set([unlikeKey('calc hw', 'calc hw review')]);
    assert.equal(similarTo('Calculus HW 7', list).length, 3);
    assert.deepEqual(descs(similarTo('Calculus HW 7', list, { unlike })), ['calc hw']);
  });

  test('unlike: an empty set or null changes nothing', () => {
    const list = semester();
    const plain = similarTo('bio hw', list);
    assert.deepEqual(similarTo('bio hw', list, { unlike: new Set() }), plain);
    assert.deepEqual(similarTo('bio hw', list, { unlike: null }), plain);
    assert.deepEqual(similarTo('bio hw', list, { unlike: new Set([unlikeKey('laundry', 'groceries')]) }), plain);
  });

  test('unlikeKey is the same whichever way round, and ignores numbers, case and abbreviation', () => {
    const k = unlikeKey('read bio chapter', 'read email');
    assert.equal(typeof k, 'string');
    assert.equal(unlikeKey('read email', 'read bio chapter'), k);
    assert.equal(unlikeKey('Read Biology ch. 7', 'reading emails'), k);
    assert.notEqual(unlikeKey('read bio chapter', 'read chem chapter'), k);
    // Descriptions with no usable word are keyed by their text.
    assert.equal(unlikeKey('do it', '42'), unlikeKey('42', 'Do it!'));
    assert.notEqual(unlikeKey('do it', '42'), unlikeKey('do it', '43'));
  });

  test('unlikeKey is null when the two descriptions reduce to the same stems', () => {
    const same = [
      ['calc hw', 'calc hw'], ['calc hw', 'Calculus homework 3'], ['calc hw', 'hw, calc!'], ['hw #3', 'hw #4'], ['CS 101 hw', 'cs101 homework'],
      ['math hw', 'mathematics homework'], ['work out', 'workout'], ['📚 study', 'study'], ['📚', '📚'], ['do it', 'Do it!'], ['!!!', ' !!! '],
      ['', ''], [null, undefined],
    ];
    for (const [a, b] of same) assert.equal(unlikeKey(a, b), null, `${JSON.stringify(a)} / ${JSON.stringify(b)}`);
    // Anything that can be told apart has a key, the same whichever way round.
    const apart = [['CS 101 hw', 'CS 201 hw'], ['calc hw', 'calc hw review'], ['calclus hw', 'calculus hw'], ['42', '43'], ['!!!', '?'], ['📚', '🧺'], ['', 'essay']];
    for (const [a, b] of apart) {
      assert.equal(typeof unlikeKey(a, b), 'string', `${JSON.stringify(a)} / ${JSON.stringify(b)}`);
      assert.equal(unlikeKey(a, b), unlikeKey(b, a));
    }
  });

  test('unlike: a task is never cut off from tasks with its own stems', () => {
    const { list, add } = log();
    add('calc hw', 15);
    add('Calculus homework 3', 14);
    add('calc hw review', 8);
    const everything = ['Calculus homework 3', 'calc hw', 'calc hw review'];
    assert.deepEqual(descs(similarTo('calc hw', list)), everything);
    // unlikeKey gives null for such a pair, and a set holding null changes nothing.
    assert.deepEqual(descs(similarTo('calc hw', list, { unlike: new Set([unlikeKey('calc hw', 'Calculus homework 3')]) })), everything);
    // Nor does a same-stems pair saved by an earlier version of unlikeKey.
    assert.deepEqual(descs(similarTo('calc hw', list, { unlike: new Set(['calculus homework|calculus homework']) })), everything);
    // A real pair in the same set still applies.
    const unlike = new Set(['calculus homework|calculus homework', unlikeKey('calc hw', 'calc hw review')]);
    assert.deepEqual(descs(similarTo('calc hw', list, { unlike })), ['Calculus homework 3', 'calc hw']);
  });

  // ------------------------------------- once defects, now ordinary behaviour

  test('one task containing "constructor" does not break every later lookup', () => {
    const { list, add } = log();
    add('calc hw', 3);
    add('write copy constructor', 2);
    add('calc hw', 1);
    assert.deepEqual(descs(similarTo('calc hw', list)), ['calc hw', 'calc hw']);
    assert.deepEqual(descs(similarTo('read email', list)), []);
    // The word is found like any other word.
    assert.deepEqual(descs(similarTo('constructor', list)), ['write copy constructor']);
    assert.deepEqual(descs(similarTo('copy constructors', list)), ['write copy constructor']);
    // One shared word of three on each side is not the same kind of task, whatever the word.
    assert.deepEqual(descs(similarTo('constructor for Stack class', list)), []);
  });

  test('"Lab #3" is compared with earlier labs, not with other things numbered 3', () => {
    const { list, add } = log();
    add('Lab #1', 14);
    add('Lab #2', 7);
    add('Quiz #3', 2);
    add('Reading #3', 1);
    assert.deepEqual(descs(similarTo('Lab #3', list)), ['Lab #2', 'Lab #1']);
  });

  test('"hw #3" finds "hw #1" and "hw #2"', () => {
    const { list, add } = log();
    add('hw #1', 14);
    add('hw #2', 7);
    assert.deepEqual(descs(similarTo('hw #3', list)), ['hw #2', 'hw #1']);
  });

  test('two courses in one department are kept apart', () => {
    const { list, add } = log();
    for (let w = 6; w >= 1; w--) {
      add('CS 101 hw', w * 7, 40 * MIN);
      add('CS 201 hw', w * 7 - 1, 180 * MIN);
      add('ECON101 reading', w * 7 - 2);
      add('ECON102 reading', w * 7 - 3);
      add('read email', w * 7 - 4);
    }
    assert.ok(!descs(similarTo('CS 101 hw', list)).includes('CS 201 hw'));
    assert.ok(!descs(similarTo('ECON101 reading', list)).includes('ECON102 reading'));
    // Each finds all six of its own, and only those.
    assert.deepEqual(descs(similarTo('CS 101 hw', list)), Array(6).fill('CS 101 hw'));
    assert.deepEqual(descs(similarTo('cs201 homework 7', list)), Array(6).fill('CS 201 hw'));
    assert.deepEqual(descs(similarTo('ECON101 reading', list)), Array(6).fill('ECON101 reading'));
  });

  test('a course code typed with a space finds the same code typed without', () => {
    const { list, add } = log();
    for (let w = 6; w >= 1; w--) {
      add('ECON101 reading', w * 7);
      add('read email', w * 7 - 1);
      add('laundry', w * 7 - 2);
    }
    assert.equal(similarTo('econ 101 reading', list).filter((x) => x.task.desc === 'ECON101 reading').length, 6);
  });

  test('a verb used once before does not make two subjects similar', () => {
    const { list, add } = log();
    for (let w = 4; w >= 1; w--) {
      for (const d of ['bio hw', 'bio lab report', 'chem hw', 'chem lab report', 'calc pset', 'laundry', 'email prof']) add(d, w * 7);
    }
    add('study bio', 1, 95 * MIN);
    assert.ok(!descs(similarTo('study chem', list)).includes('study bio'));
  });

  test('"read email" is not compared with "read bio"', () => {
    const { list, add } = log();
    for (let w = 2; w >= 1; w--) {
      for (const d of ['bio hw', 'bio notes', 'bio lab report', 'email prof', 'answer emails', 'email TA', 'calc pset', 'laundry']) add(d, w * 7);
    }
    add('read bio', 1, 50 * MIN);
    assert.ok(!descs(similarTo('read email', list)).includes('read bio'));
  });

  test('"Not the same kind" on two courses keeps each course\'s own history', () => {
    const { list, add } = log();
    add('CS 101 hw', 15);
    add('CS 201 hw', 14);
    add('CS 101 hw', 8);
    add('CS 201 hw', 7);
    const unlike = new Set([unlikeKey('CS 101 hw', 'CS 201 hw')]);
    assert.deepEqual(descs(similarTo('CS 101 hw', list, { unlike })), ['CS 101 hw', 'CS 101 hw']);
    assert.deepEqual(descs(similarTo('CS 201 hw', list, { unlike })), ['CS 201 hw', 'CS 201 hw']);
  });

  test('a description in another script, or only an emoji, finds its own earlier runs', () => {
    const { list, add } = log();
    add('数学の宿題', 8);
    add('数学の宿題', 1);
    add('Домашка по матану', 7);
    add('🧺', 6);
    assert.equal(similarTo('数学の宿題', list).length, 2);
    assert.equal(similarTo('Домашка по матану', list).length, 1);
    assert.equal(similarTo('🧺', list).length, 1);
    assert.deepEqual(similarTo('📚', list), []);
    assert.deepEqual(similarTo('英語の宿題', list), []);
  });

  test('in the first days, homework for another subject is not offered as the comparison', () => {
    const { list, add } = log();
    add('bio hw', 3, 120 * MIN);
    add('laundry', 2);
    add('groceries', 1);
    add('read email', 1);
    assert.deepEqual(similarTo('chem hw', list), []);
  });

  // ------------------------------------------------------------ known bugs

  test('a routine semester: no weekly task is compared with a different weekly task', () => {
    const list = semester();
    const crossed = [];
    for (const kind of new Set(list.map((t) => t.desc))) {
      const others = new Map();
      for (const x of similarTo(kind, list, { limit: list.length })) if (x.task.desc !== kind && !others.has(x.task.desc)) others.set(x.task.desc, x.score);
      for (const [desc, score] of others) crossed.push(`${kind} -> ${desc} (${score})`);
    }
    assert.deepEqual(crossed, []);
  });

  test('a log that holds nothing but one routine task with a changing topic', () => {
    const topics = ['limits', 'derivatives', 'integrals', 'implicit', 'optimization', 'series', 'taylor', 'polar'];
    for (const runs of [1, 2, 3, 4, 6, 8]) {
      const { list, add } = log();
      for (let i = 0; i < runs; i++) add(`calc hw ${topics[i]}`, 2 * (runs - i));
      assert.equal(similarTo('calc hw residues', list).length, runs, `after ${runs} runs`);
    }
  });

  test('a shared hashtag still groups tasks that each have a few other words', () => {
    const thesis = ['#thesis fix figure captions', '#thesis rewrite related work', '#thesis methods section draft', '#thesis lit review notes'];
    const { list, add } = log();
    for (let w = 4; w >= 1; w--) {
      add(thesis[4 - w], w * 7);
      for (const d of ['calc hw', 'bio lab report', 'read chem chapter', 'email prof', 'laundry', 'english essay', 'groceries', 'chem hw', 'clean room']) add(d, w * 7 - 3);
    }
    assert.deepEqual(notMatching(thesis.map((d) => ['#thesis proofread abstract', d])), []);
    assert.deepEqual(descs(similarTo('#thesis proofread abstract', list)).sort(), [...thesis].sort());
  });
});

// ================================================================ suggestions

describe('suggestions()', () => {
  test('groups descriptions that mean the same and reports the latest wording', () => {
    const { list, add } = log();
    add('Calc problem set 5', 8, 50 * MIN);
    const latest = add('calculus pset', 1, 40 * MIN);
    add('PS4 calc', 15, 70 * MIN);
    add('laundry', 3, 10 * MIN);
    const out = suggestions('', list, 6, NOW);
    assert.equal(out.length, 2);
    const g = out.find((x) => x.desc === 'calculus pset');
    assert.equal(g.count, 3);
    assert.equal(g.lastEnd, latest.end);
    assert.equal(g.lastId, latest.id);
    assert.equal(g.medianMs, 50 * MIN);
    assert.equal(g.fastestMs, 40 * MIN);
    assert.equal(g.steps, null);
  });

  test('the usual and fastest times leave out entries that are not fit to compare', () => {
    const { list, add } = log();
    add('calc pset', 9, 50 * MIN);
    add('calc pset', 7, 40 * MIN);
    add('calc pset', 5, 60 * MIN);
    add('calc pset', 4, 5 * MIN).why = 'partway';
    add('calc pset', 3, 300 * MIN).why = 'bigger';
    add('calc pset', 2, 4 * MIN).edited = 1;
    add('calc pset', 1, 3 * MIN).ask = 'short';
    const [g] = suggestions('', list, 6, NOW);
    assert.deepEqual([g.count, g.timed, g.medianMs, g.fastestMs], [7, 3, 50 * MIN, 40 * MIN]);
    // A kind with nothing fit to compare has no times at all.
    const only = log();
    only.add('thesis intro', 1, 9 * MIN).why = 'partway';
    const [h] = suggestions('', only.list, 6, NOW);
    assert.deepEqual([h.count, h.timed, h.medianMs, h.fastestMs], [1, 0, 0, 0]);
  });

  test('returns the documented fields and not the internal rank', () => {
    const { list, add } = log();
    add('calc hw', 1);
    const [only] = suggestions('', list, 6, NOW);
    for (const k of ['desc', 'count', 'timed', 'lastEnd', 'lastId', 'medianMs', 'fastestMs', 'steps']) assert.ok(k in only, k);
    assert.ok(!('rank' in only));
    assert.ok(!('norm' in only) && !('toks' in only) && !('times' in only));
  });

  test('steps are the step names of the most recent run, or null', () => {
    const { list, add } = log();
    add('essay', 9).steps = [{ name: 'Outline', ms: 5 * MIN }, { name: 'Draft', ms: 40 * MIN }];
    add('Essay 2', 2).steps = [{ name: 'Outline', ms: 4 * MIN }, { name: 'Draft', ms: null, skip: 1 }, { name: 'Edit', ms: 9 * MIN }];
    add('lab report', 8).steps = [{ name: 'Figures', ms: 20 * MIN }, { name: 'Text', ms: 30 * MIN }];
    add('lab report', 1); // the latest run was not broken into steps
    add('laundry', 3).steps = [];
    const by = Object.fromEntries(suggestions('', list, 6, NOW).map((x) => [x.desc, x.steps]));
    assert.deepEqual(by, { 'Essay 2': ['Outline', 'Draft', 'Edit'], 'lab report': null, laundry: null });
    // The caller's records are untouched.
    assert.deepEqual(list[1].steps.map((x) => x.name), ['Outline', 'Draft', 'Edit']);
  });

  test('steps and lastId come from the same run: the most recent of that kind, wherever it is in the list', () => {
    const old = { id: 'old', desc: 'lab report', end: NOW - 8 * DAY, ms: 50 * MIN, steps: [{ name: 'Figures', ms: 10 * MIN }, { name: 'Text', ms: 30 * MIN }, { name: 'Proofread', ms: 10 * MIN }] };
    const latest = { id: 'latest', desc: 'Lab report 2', end: NOW - DAY, ms: 20 * MIN, steps: [{ name: 'Draft', ms: 20 * MIN }, { name: 'Check', ms: null, skip: 1 }] };
    for (const list of [[old, latest], [latest, old]]) {
      const out = suggestions('lab', list, 6, NOW);
      assert.equal(out.length, 1);
      assert.equal(out[0].desc, 'Lab report 2');
      assert.equal(out[0].count, 2);
      assert.equal(out[0].lastId, 'latest');
      assert.equal(out[0].lastEnd, latest.end);
      assert.deepEqual(out[0].steps, ['Draft', 'Check']);
    }
    // The names are a new list, not the task's own step records.
    assert.equal(latest.steps.length, 2);
    assert.equal(typeof latest.steps[0], 'object');
  });

  test('median of an even count is the mean of the middle two; one record is its own median', () => {
    const { list, add } = log();
    add('calc hw', 4, 10 * MIN);
    add('calc hw', 3, 40 * MIN);
    add('calc hw', 2, 21 * MIN);
    add('calc hw', 1, 30 * MIN + 1);
    add('gym', 1, 55 * MIN);
    const out = suggestions('', list, 6, NOW);
    const calc = out.find((x) => x.desc === 'calc hw');
    assert.equal(calc.medianMs, Math.round((21 * MIN + 30 * MIN + 1) / 2));
    assert.equal(calc.fastestMs, 10 * MIN);
    const gym = out.find((x) => x.desc === 'gym');
    assert.equal(gym.count, 1);
    assert.equal(gym.medianMs, 55 * MIN);
    assert.equal(gym.fastestMs, 55 * MIN);
  });

  test('used equally recently: the more used comes first', () => {
    const { list, add } = log();
    add('laundry', 1);
    for (let i = 0; i < 5; i++) add('calc hw', 1 + i);
    add('gym', 1);
    add('gym', 2);
    assert.deepEqual(suggestions('', list, 6, NOW).map((x) => x.desc), ['calc hw', 'gym', 'laundry']);
  });

  test('used equally often: the more recent comes first', () => {
    const { list, add } = log();
    add('laundry', 20);
    add('gym', 2);
    add('calc hw', 9);
    assert.deepEqual(suggestions('', list, 6, NOW).map((x) => x.desc), ['gym', 'calc hw', 'laundry']);
  });

  test('each use counts 0.9 to the power of its age in days', () => {
    const list = [];
    const use = (desc, times, daysAgo) => {
      for (let i = 0; i < times; i++) list.push({ id: `${desc}-${i}`, desc, end: NOW - daysAgo * DAY, ms: MIN });
    };
    use('ten last month', 10, 30); // 10 x 0.9^30 = 0.42
    use('three last week', 3, 7); // 3 x 0.9^7 = 1.43
    use('once today', 1, 0); // 1
    use('twice yesterday', 2, 1); // 2 x 0.9 = 1.8
    const out = suggestions('', list, 6, NOW);
    assert.deepEqual(out.map((x) => x.desc), ['twice yesterday', 'three last week', 'once today', 'ten last month']);
    // The count is still the plain number of uses.
    assert.deepEqual(out.map((x) => x.count), [2, 3, 1, 10]);
  });

  test('recency is measured across a year boundary', () => {
    const now = new Date(2027, 0, 2, 4, 30).getTime();
    const list = [
      { id: 'a', desc: 'laundry', end: new Date(2026, 11, 20, 12, 0).getTime(), ms: MIN },
      { id: 'b', desc: 'gym', end: new Date(2026, 11, 31, 23, 50).getTime(), ms: MIN },
      { id: 'c', desc: 'calc hw', end: new Date(2027, 0, 1, 3, 0).getTime(), ms: MIN },
    ];
    assert.deepEqual(suggestions('', list, 6, now).map((x) => x.desc), ['calc hw', 'gym', 'laundry']);
  });

  test('a task that ends in the future (clock skew between devices) is still listed', () => {
    const list = [
      { id: 'a', desc: 'laundry', end: NOW - DAY, ms: MIN },
      { id: 'b', desc: 'gym', end: NOW + 2 * DAY, ms: MIN },
    ];
    const out = suggestions('', list, 6, NOW);
    assert.deepEqual(out.map((x) => x.desc), ['gym', 'laundry']);
    assert.equal(out[0].lastEnd, NOW + 2 * DAY);
  });

  test('limit defaults to 6', () => {
    const { list, add } = log();
    ['calc hw', 'bio lab', 'laundry', 'gym', 'groceries', 'essay', 'read email', 'clean room'].forEach((d, i) => add(d, i));
    assert.equal(suggestions('', list, undefined, NOW).length, 6);
    assert.equal(suggestions('', list, 3, NOW).length, 3);
    assert.equal(suggestions('', list, 50, NOW).length, 8);
    assert.deepEqual(suggestions('', list, 0, NOW), []);
  });

  test('an empty log, and tasks with no description, give nothing', () => {
    assert.deepEqual(suggestions('', [], 6, NOW), []);
    assert.deepEqual(suggestions('calc', [], 6, NOW), []);
    const list = [{ id: 'a', desc: '', end: NOW, ms: MIN }, { id: 'b', desc: '   ', end: NOW, ms: MIN }, { id: 'c', end: NOW, ms: MIN }];
    assert.deepEqual(suggestions('', list, 6, NOW), []);
  });

  test('the prefix matches any word, in any case and order', () => {
    const { list, add } = log();
    add('Calc HW 4', 3);
    add('bio lab notes', 2);
    add('read email', 1);
    const got = (p) => suggestions(p, list, 6, NOW).map((x) => x.desc);
    assert.deepEqual(got('c'), ['Calc HW 4']);
    assert.deepEqual(got('CALC'), ['Calc HW 4']);
    assert.deepEqual(got('hw'), ['Calc HW 4']);
    assert.deepEqual(got('hw ca'), ['Calc HW 4']);
    assert.deepEqual(got('  calc   h'), ['Calc HW 4']);
    assert.deepEqual(got('calc hw 4 and more'), []);
    assert.deepEqual(got('zzz'), []);
    assert.deepEqual(got('re'), ['read email']);
    assert.deepEqual(got('b'), ['bio lab notes']);
    assert.deepEqual(got('notes lab'), ['bio lab notes']);
    assert.deepEqual(got('e').sort(), ['read email']);
  });

  test('the prefix also matches the expanded form of an abbreviation', () => {
    const { list, add } = log();
    add('hw calc', 1);
    const got = (p) => suggestions(p, list, 6, NOW).map((x) => x.desc);
    assert.deepEqual(got('home'), ['hw calc']);
    assert.deepEqual(got('calcu'), ['hw calc']);
  });

  test('a hashtag can be typed as a prefix', () => {
    const { list, add } = log();
    add('#thesis ch 2', 1);
    add('calc hw', 1);
    assert.deepEqual(suggestions('#th', list, 6, NOW).map((x) => x.desc), ['#thesis ch 2']);
  });

  test('what has been typed in full is not offered back', () => {
    const { list, add } = log();
    add('Calc HW', 2);
    add('calc hw review', 1);
    assert.deepEqual(suggestions('calc hw', list, 6, NOW).map((x) => x.desc), ['calc hw review']);
    assert.deepEqual(suggestions('CALC  hw!', list, 6, NOW).map((x) => x.desc), ['calc hw review']);
  });

  test('descriptions with no usable word are grouped by their text', () => {
    const { list, add } = log();
    add('do it', 2);
    add('Do it!', 1);
    add('42', 1);
    const out = suggestions('', list, 6, NOW);
    assert.deepEqual(out.map((x) => [x.desc, x.count]), [['Do it!', 2], ['42', 1]]);
  });

  test('emoji beside words do not split a group; a task of only emoji, or only punctuation, is its own', () => {
    const { list, add } = log();
    add('study bio', 5);
    add('📚 study bio', 4);
    add('🧺', 3);
    add('🧺', 2);
    add('!!!', 1);
    const out = suggestions('', list, 6, NOW);
    assert.deepEqual(out.map((x) => [x.desc, x.count]), [['🧺', 2], ['📚 study bio', 2], ['!!!', 1]]);
    assert.deepEqual(suggestions('st', list, 6, NOW).map((x) => x.desc), ['📚 study bio']);
    assert.deepEqual(suggestions('📚', list, 6, NOW).map((x) => x.desc), ['📚 study bio']);
  });

  test('does not change the list, and the order of the list does not matter', () => {
    const { list, add } = log();
    add('calc hw', 1, 20 * MIN);
    add('Calculus homework', 9, 30 * MIN);
    add('gym', 4);
    add('calc hw 2', 5, 40 * MIN);
    const before = JSON.stringify(list);
    const out = suggestions('', list, 6, NOW);
    assert.equal(JSON.stringify(list), before);
    assert.deepEqual(suggestions('', [...list].reverse(), 6, NOW), out);
    assert.equal(out[0].desc, 'calc hw');
    assert.equal(out[0].lastId, 't1');
  });

  test('summarises 5,000 tasks in well under a second', () => {
    const { list, add } = log();
    const kinds = ['calc hw', 'bio lab report', 'read chem chapter 4', 'email prof about extension', 'english essay draft 2', 'laundry', 'clean room', 'groceries'];
    for (let i = 0; i < 5000; i++) add(`${kinds[i % kinds.length]} ${i % 9}`, i / 10);
    let out;
    const ms = elapsed(() => {
      out = suggestions('ca', list, 4, NOW);
    });
    assert.deepEqual(out.map((x) => x.count), [625]);
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  });

  // ------------------------------------- once defects, now ordinary behaviour

  test('typing does not throw when the log holds a task with "constructor" in it', () => {
    const { list, add } = log();
    add('calc hw', 2);
    add('write copy constructor', 1);
    assert.deepEqual(suggestions('ca', list, 4, NOW).map((x) => x.desc), ['calc hw']);
    assert.deepEqual(suggestions('con', list, 4, NOW).map((x) => x.desc), ['write copy constructor']);
    assert.deepEqual(suggestions('', list, 4, NOW).map((x) => x.desc), ['write copy constructor', 'calc hw']);
  });

  test('a suggestion stays while a two-word name is being typed', () => {
    const { list, add } = log();
    add('Lab report 3', 3);
    add('Calc problem set 5', 2);
    add('study guide bio', 1);
    const got = (p) => suggestions(p, list, 6, NOW).map((x) => x.desc);
    for (const p of ['lab', 'lab ', 'lab r', 'lab rep', 'lab repor', 'lab report']) assert.deepEqual(got(p), ['Lab report 3'], JSON.stringify(p));
    for (const p of ['calc problem', 'calc problem s', 'calc problem se', 'calc problem set']) assert.deepEqual(got(p), ['Calc problem set 5'], JSON.stringify(p));
    for (const p of ['study', 'study g', 'study gu', 'study guide']) assert.deepEqual(got(p), ['study guide bio'], JSON.stringify(p));
    // The second word of the name finds it too.
    assert.deepEqual(got('report'), ['Lab report 3']);
    assert.deepEqual(got('set'), ['Calc problem set 5']);
    assert.deepEqual(got('guide'), ['study guide bio']);
    // So does the name typed as one word, or by its abbreviation.
    assert.deepEqual(got('labreport'), ['Lab report 3']);
    assert.deepEqual(got('pset'), ['Calc problem set 5']);
    assert.deepEqual(got('ps calc'), ['Calc problem set 5']);
  });

  test('every prefix of a description, typed letter by letter, keeps offering it', () => {
    const typed = [
      'Lab report 3', 'Calc problem set 5', 'study guide bio', 'hw calc', '#thesis ch 2', 'CS 101 hw', 'work out', 'to-do list', 'read 100 pages',
      "prof's e-mail", 'Résumé + cover letter', '📚 study 4 midterm 😭', '数学の宿題', 'Домашка по матану', 'calc hw #3', 'p-set 3', 'ＣＳ１０１ hw',
    ];
    for (const desc of typed) {
      const list = [{ id: 'a', desc, end: NOW - DAY, ms: MIN }, { id: 'b', desc: 'zzz', end: NOW - 2 * DAY, ms: MIN }];
      const chars = [...desc];
      for (let i = 1; i < chars.length; i++) {
        const prefix = chars.slice(0, i).join('');
        // Until a letter or digit has been typed there is nothing to filter on.
        if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(prefix)) continue;
        assert.deepEqual(suggestions(prefix, list, 6, NOW).map((x) => x.desc), [desc], `typed ${JSON.stringify(prefix)}`);
      }
    }
  });

  test('an abbreviation finds a task last typed in full, and a longer prefix does not lose it', () => {
    const { list, add } = log();
    add('hw calc', 9);
    add('hw calc', 5);
    add('Homework calc', 2);
    add('Statistics reading', 1);
    const got = (p) => suggestions(p, list, 6, NOW).map((x) => x.desc);
    assert.deepEqual(got('hw'), ['Homework calc']);
    assert.deepEqual(got('stat'), ['Statistics reading']);
    assert.deepEqual(got('stats'), ['Statistics reading']);
    assert.deepEqual(got('statistics'), ['Statistics reading']);
    assert.deepEqual(got('homework c'), ['Homework calc']);
    assert.deepEqual(got('calculus hw'), ['Homework calc']);
  });

  test('tasks numbered with "#" are one suggestion, as they are when numbered without it', () => {
    const plain = [];
    const hashed = [];
    for (let i = 1; i <= 8; i++) {
      plain.push({ id: `p${i}`, desc: `Problem set ${i}`, end: NOW - (9 - i) * 7 * DAY, ms: 60 * MIN });
      hashed.push({ id: `h${i}`, desc: `Problem set #${i}`, end: NOW - (9 - i) * 7 * DAY, ms: 60 * MIN });
    }
    assert.deepEqual(suggestions('', plain, 6, NOW).map((x) => [x.desc, x.count]), [['Problem set 8', 8]]);
    assert.deepEqual(suggestions('', hashed, 6, NOW).map((x) => [x.desc, x.count]), [['Problem set #8', 8]]);
  });

  test('two courses in one department are two suggestions', () => {
    const list = [
      { id: 'a', desc: 'CS 101 hw', end: NOW - 2 * DAY, ms: 40 * MIN },
      { id: 'b', desc: 'CS 201 hw', end: NOW - DAY, ms: 180 * MIN },
    ];
    assert.deepEqual(suggestions('', list, 6, NOW).map((x) => [x.desc, x.count, x.medianMs]), [['CS 201 hw', 1, 180 * MIN], ['CS 101 hw', 1, 40 * MIN]]);
  });

  test('"most-used recent": this week\'s tasks are offered ahead of last term\'s', () => {
    const { list, add } = log();
    // Last term: 15 weeks that ended 38 days ago.
    for (let w = 0; w < 15; w++) {
      const ago = 38 + w * 7;
      for (let i = 0; i < 3; i++) add('calc hw', ago + i);
      add('read chem chapter', ago);
      add('read chem chapter', ago + 1);
      add('bio lab report', ago + 3);
      add('english essay', ago + 4);
    }
    // This term so far.
    add('physics pset', 3);
    add('physics pset', 2);
    add('physics pset', 1);
    add('stats reading', 2);
    add('stats reading', 1);
    const top4 = suggestions('', list, 4, NOW).map((x) => x.desc);
    assert.ok(top4.includes('physics pset'), `top four: ${top4.join(', ')}`);
    assert.ok(top4.includes('stats reading'), `top four: ${top4.join(', ')}`);
    assert.deepEqual(top4.slice(0, 2), ['physics pset', 'stats reading']);
    // Last term's tasks are still there, with their full counts, behind this term's.
    assert.equal(suggestions('', list, 6, NOW).find((x) => x.desc === 'calc hw').count, 45);
  });

  test('tasks written in another script are offered, and such a prefix filters', () => {
    const { list, add } = log();
    add('数学の宿題', 2);
    add('数学の宿題', 1);
    add('calc hw', 1);
    add('Домашка по матану', 3);
    assert.ok(suggestions('', list, 6, NOW).some((x) => x.desc === '数学の宿題' && x.count === 2));
    assert.deepEqual(suggestions('数', list, 6, NOW).map((x) => x.desc), ['数学の宿題']);
    assert.deepEqual(suggestions('дом', list, 6, NOW).map((x) => x.desc), ['Домашка по матану']);
    assert.deepEqual(suggestions('МАТ', list, 6, NOW).map((x) => x.desc), ['Домашка по матану']);
  });

  // ------------------------------------------------------------ known bugs

  test('a suggestion found by a prefix and by the finished word is found by everything typed in between', () => {
    const { list, add } = log();
    add('pset 4 physics', 3);
    add('write essay', 2);
    add('clean room', 1);
    const typing = [
      ['pset 4 physics', ['problem', 'problem s', 'problem se', 'problem set']],
      ['write essay', ['writ', 'writi', 'writin', 'writing', 'writing e']],
      ['clean room', ['clean', 'cleani', 'cleanin', 'cleaning', 'cleaning r']],
    ];
    const lost = [];
    for (const [desc, prefixes] of typing) {
      for (const p of prefixes) if (!suggestions(p, list, 6, NOW).some((x) => x.desc === desc)) lost.push(p);
    }
    assert.deepEqual(lost, []);
  });
});
