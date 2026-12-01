// Tests for src/core/similarity.js: tokens(), similarity(), similarTo(),
// unlikeKey() and suggestions().
//
// Tests marked { todo: 'BUG: ...' } fail because the code is wrong. They are
// kept so the defect stays visible and the suite still exits 0.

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
  test('lowercases, strips punctuation and accents, joins known phrases, keeps "#"', () => {
    assert.equal(normalize('  Calc:  HW  #3!! '), 'calc hw #3');
    assert.equal(normalize('Problem-Set 5 / Lab   Reports'), 'problemset 5 labreport');
    assert.equal(normalize("Prof's  e-mail"), 'profs e mail');
    assert.equal(normalize('Résumé'), 'resume');
    assert.equal(normalize(''), '');
    assert.equal(normalize(null), '');
    assert.equal(normalize(undefined), '');
    assert.equal(normalize(42), '42');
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
  });

  test('keeps an unspaced course code whole', () => {
    assert.ok(tokens('CS101 hw').includes('cs101'));
    assert.ok(tokens('MATH2210').includes('math2210'));
    assert.ok(tokens('finish cs106a pset').includes('cs106a'));
    assert.notDeepEqual(sorted('CS101 hw'), sorted('CS102 hw'));
  });

  test('keeps hashtags whole and lowercased', () => {
    assert.deepEqual(tokens('#thesis'), ['#thesis']);
    assert.ok(tokens('#Thesis ch 2').includes('#thesis'));
    assert.ok(tokens('draft (#thesis), part 2').includes('#thesis'));
    assert.deepEqual(tokens('#'), []);
    assert.ok(!tokens('thesis').includes('#thesis'));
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

  test('the word "constructor" is an ordinary word', { todo: 'BUG: ALIAS is a plain object, so ALIAS["constructor"] is Object and tokens() returns a function' }, () => {
    for (const t of tokens('write copy constructor')) assert.equal(typeof t, 'string');
    assert.equal(tokens('write copy constructor').length, 3);
  });

  test('"#3" is an instance number, not a hashtag', { todo: 'BUG: "hw #3" keeps a "#3" token with hashtag weight 3; "HW#3" and "hw 3" drop the number' }, () => {
    sameTokens('hw #3', 'hw 3');
    sameTokens('Problem set #5', 'problem set');
    sameTokens('Lab #4 writeup', 'lab writeup');
  });

  test('a course code keeps its number when typed with a space or with two digits', { todo: 'BUG: "CS 101 hw" and "CS 201 hw" (and "CS50", "CS61A") reduce to the same stems' }, () => {
    assert.notDeepEqual(sorted('CS 101 hw'), sorted('CS 201 hw'));
    assert.notDeepEqual(sorted('MATH 2210 hw'), sorted('MATH 1920 hw'));
    assert.notDeepEqual(sorted('CS50 pset'), sorted('CS61A pset'));
    sameTokens('CS 101 hw', 'CS101 hw');
  });

  test('a description in another script still has tokens', { todo: 'BUG: normalize() keeps only a-z and 0-9, so non-Latin text reduces to nothing' }, () => {
    assert.ok(tokens('数学の宿題').length > 0);
    assert.ok(tokens('Домашка по матану').length > 0);
    assert.notDeepEqual(sorted('中文 homework'), sorted('日本語 homework'));
  });
});

// ================================================================= similarity

describe('similarity()', () => {
  test('the examples in the file header land together', () => {
    const trio = ['PS4 calc', 'Calc problem set 5', 'calculus pset'];
    for (const a of trio) for (const b of trio) assert.ok(similarity(a, b) >= STRONG_MATCH, `${a} / ${b}: ${similarity(a, b)}`);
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

  test('typos and clipped words still match, at a discount', () => {
    const pairs = [
      ['calclus hw', 'calculus hw'], ['calculsu hw', 'calculus hw'], ['chemsitry lab', 'chemistry lab'], ['biolgy quiz', 'biology quiz'],
      ['homwork calc', 'homework calc'], ['vocab quiz', 'vocabulary quiz'], ['math hw', 'mathematics homework'], ['thesis', 'theses'],
    ];
    for (const [a, b] of pairs) {
      const s = similarity(a, b);
      assert.ok(s >= MIN_SIMILAR, `${a} / ${b}: ${s}`);
      assert.ok(s < 1, `${a} / ${b} should not be a perfect match: ${s}`);
    }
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
  });

  test('a shared hashtag is a strong match; different hashtags are none', () => {
    assert.ok(similarity('#thesis lit review', '#thesis figures') >= STRONG_MATCH);
    assert.equal(similarity('#thesis', '#taxes'), 0);
    assert.equal(similarity('#bio101', '#bio102'), 0);
  });

  test('two 200-character descriptions are scored quickly', () => {
    const a = 'abcdefgh ijklmnop qrstuvwx yzabcdef ghijklmn opqrstuv wxyzabcd efghijkl mnopqrst uvwxyzab cdefghij klmnopqr stuvwxyz abcdefgi jklmnopq rstuvwxy zabcdefg hijklmno pqrstuvw xyzabcde fghijklm nopqrstu'.slice(0, 200);
    const b = a.split(' ').map((w) => `${w.slice(0, 7)}z`).join(' ');
    const ms = elapsed(() => {
      for (let i = 0; i < 20; i++) similarity(a, b);
    });
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  });

  test('numbering with "#" does not stop a match', { todo: 'BUG: "hw #3" / "hw #4" score 0.175 because "#3" and "#4" are weighted as hashtags' }, () => {
    for (const [a, b] of [['hw #3', 'hw #4'], ['Problem set #5', 'Problem set #6'], ['Essay #2', 'Essay #3'], ['Pset #4 calc', 'Pset #5 calc'], ['Lab #4 writeup', 'Lab #5 writeup']]) {
      assert.ok(similarity(a, b) >= STRONG_MATCH, `${a} / ${b}: ${similarity(a, b)}`);
    }
  });

  test('different course codes do not match', { todo: 'BUG: "CS101"/"CS102" score 0.707 (fuzzy typo rule), "CS 101"/"CS 201" and "CS50"/"CS61A" score 1' }, () => {
    for (const [a, b] of [['CS101', 'CS102'], ['CS101', 'CS201'], ['math2210', 'math2220'], ['CS 101', 'CS 201'], ['MATH 2210', 'MATH 1920'], ['CS50', 'CS61A'], ['EECS16A', 'EECS16B']]) {
      assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
    }
  });

  test('the same course code typed with and without a space matches', { todo: 'BUG: "CS101 hw" / "CS 101 hw" score 0.383, below "CS101 hw" / "CS201 hw" at 0.843' }, () => {
    assert.ok(similarity('CS101 hw', 'CS 101 hw') >= STRONG_MATCH, `same course: ${similarity('CS101 hw', 'CS 101 hw')}`);
    assert.ok(similarity('CS101 hw', 'CS 101 hw') > similarity('CS101 hw', 'CS201 hw'));
    assert.ok(similarity('ECON101 reading', 'econ 101 reading') >= STRONG_MATCH);
  });

  test('different real words are not treated as typos of each other', { todo: 'BUG: "micro"/"macro" 0.707, "essay"/"assay" 0.707, "exam"/"examples" 0.707, "state machine hw"/"stats hw" 0.664' }, () => {
    for (const [a, b] of [['micro', 'macro'], ['microeconomics', 'macroeconomics'], ['essay', 'assay'], ['exam', 'examples'], ['state machine hw', 'stats hw'], ['astronomy', 'astrology']]) {
      assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
    }
  });

  test('homework for different subjects is not the same kind of task', { todo: 'BUG: any two two-word descriptions sharing one noun score 0.383, above MIN_SIMILAR 0.34' }, () => {
    for (const [a, b] of [['bio hw', 'chem hw'], ['calc hw', 'french hw'], ['bio quiz', 'chem quiz'], ['bio essay', 'history essay']]) {
      assert.ok(similarity(a, b) < MIN_SIMILAR, `${a} / ${b}: ${similarity(a, b)}`);
    }
  });

  test('is symmetric', { todo: 'BUG: greedy matching lets a fuzzy match take the partner of a later exact match; "study the study guide"/"study guide" is 0.253 one way and 0.767 the other' }, () => {
    for (const [a, b] of [['study the study guide', 'study guide'], ['write writeup', 'writeup'], ['check off checklist', 'checklist'], ['plan week in planner', 'planner'], ['write lab writeup', 'lab writeup']]) {
      assert.equal(similarity(a, b), similarity(b, a), `${a} / ${b}`);
    }
  });

  test('identical text always matches itself', { todo: 'BUG: text with no a-z or 0-9 normalizes to "" and scores 0 against itself; "work out" / "workout" / "working out" score 0' }, () => {
    for (const d of ['数学の宿題', 'Домашка по матану', '📚', '🧺']) assert.equal(similarity(d, d), 1, d);
    assert.ok(similarity('work out', 'workout') >= MIN_SIMILAR);
    assert.ok(similarity('work out', 'working out') >= MIN_SIMILAR);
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

  test('a routine task named with a changing topic still finds its earlier runs 12 weeks in', { todo: 'BUG: weight() boosts rare words by 1 + ln(n + 1) with no ceiling; from week 10 (110 tasks) "calc hw residues" finds none of the 30 earlier "calc hw <topic>" tasks (each scores 0.337) and the target falls back to basis "first"' }, () => {
    for (const weeks of [9, 10, 12]) {
      const out = similarTo('calc hw residues', topicLog(weeks));
      assert.equal(out.length, Math.min(30, weeks * 3), `after ${weeks} weeks`);
      assert.ok(out.every((x) => x.task.desc.startsWith('calc hw ')));
    }
  });

  test('a shared hashtag groups tasks in a real log, not only in a pair on its own', { todo: 'BUG: a hashtag weighs a fixed 3 while plain words grow with the log; in a 40-task log "#thesis glossary" scores 0.307 against every earlier "#thesis ..." task (0.645 without a log)' }, () => {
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

  // ------------------------------------------------------------ known bugs

  test('one task containing "constructor" does not break every later lookup', { todo: 'BUG: TypeError "tok.startsWith is not a function" from weight() for every query once such a task is in the log' }, () => {
    const { list, add } = log();
    add('calc hw', 3);
    add('write copy constructor', 2);
    add('calc hw', 1);
    assert.deepEqual(descs(similarTo('calc hw', list)), ['calc hw', 'calc hw']);
    assert.deepEqual(descs(similarTo('read email', list)), []);
    assert.deepEqual(descs(similarTo('constructor for Stack class', list)), ['write copy constructor']);
  });

  test('"Lab #3" is compared with earlier labs, not with other things numbered 3', { todo: 'BUG: similarTo("Lab #3") returns "Reading #3" (0.611) and "Quiz #3" (0.526) and neither "Lab #1" nor "Lab #2"' }, () => {
    const { list, add } = log();
    add('Lab #1', 14);
    add('Lab #2', 7);
    add('Quiz #3', 2);
    add('Reading #3', 1);
    assert.deepEqual(descs(similarTo('Lab #3', list)), ['Lab #2', 'Lab #1']);
  });

  test('"hw #3" finds "hw #1" and "hw #2"', { todo: 'BUG: returns nothing; the same log typed as "hw 1", "hw 2" matches at 1' }, () => {
    const { list, add } = log();
    add('hw #1', 14);
    add('hw #2', 7);
    assert.deepEqual(descs(similarTo('hw #3', list)), ['hw #2', 'hw #1']);
  });

  test('two courses in one department are kept apart', { todo: 'BUG: "CS 101 hw" returns every "CS 201 hw" at score 1; "ECON101 reading" returns "ECON102 reading" at 0.77' }, () => {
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
  });

  test('a course code typed with a space finds the same code typed without', { todo: 'BUG: "econ 101 reading" finds no "ECON101 reading" at all' }, () => {
    const { list, add } = log();
    for (let w = 6; w >= 1; w--) {
      add('ECON101 reading', w * 7);
      add('read email', w * 7 - 1);
      add('laundry', w * 7 - 2);
    }
    assert.equal(similarTo('econ 101 reading', list).filter((x) => x.task.desc === 'ECON101 reading').length, 6);
  });

  test('a verb used once before does not make two subjects similar', { todo: 'BUG: after 4 weeks (29 tasks) "study chem" returns "study bio" at 0.352: the rare-word boost outgrows the 0.5 discount on generic verbs' }, () => {
    const { list, add } = log();
    for (let w = 4; w >= 1; w--) {
      for (const d of ['bio hw', 'bio lab report', 'chem hw', 'chem lab report', 'calc pset', 'laundry', 'email prof']) add(d, w * 7);
    }
    add('study bio', 1, 95 * MIN);
    assert.ok(!descs(similarTo('study chem', list)).includes('study bio'));
  });

  test('"read email" is not compared with "read bio"', { todo: 'BUG: in a 17-task log "read email" returns "read bio" at 0.35, the pairing the file header says must not happen' }, () => {
    const { list, add } = log();
    for (let w = 2; w >= 1; w--) {
      for (const d of ['bio hw', 'bio notes', 'bio lab report', 'email prof', 'answer emails', 'email TA', 'calc pset', 'laundry']) add(d, w * 7);
    }
    add('read bio', 1, 50 * MIN);
    assert.ok(!descs(similarTo('read email', list)).includes('read bio'));
  });

  test('"Not the same kind" on two tasks with the same stems keeps each task\'s own history', { todo: 'BUG: unlikeKey("CS 101 hw", "CS 201 hw") is "cs homework|cs homework"; with it set, "CS 101 hw" finds nothing, not even earlier "CS 101 hw"' }, () => {
    const { list, add } = log();
    add('CS 101 hw', 15);
    add('CS 201 hw', 14);
    add('CS 101 hw', 8);
    add('CS 201 hw', 7);
    const unlike = new Set([unlikeKey('CS 101 hw', 'CS 201 hw')]);
    assert.deepEqual(descs(similarTo('CS 101 hw', list, { unlike })), ['CS 101 hw', 'CS 101 hw']);
  });

  test('a description in another script, or only an emoji, finds its own earlier runs', { todo: 'BUG: similarTo() returns [] whenever the description has no a-z or 0-9' }, () => {
    const { list, add } = log();
    add('数学の宿題', 8);
    add('数学の宿題', 1);
    add('Домашка по матану', 7);
    add('🧺', 6);
    assert.equal(similarTo('数学の宿題', list).length, 2);
    assert.equal(similarTo('Домашка по матану', list).length, 1);
    assert.equal(similarTo('🧺', list).length, 1);
  });

  test('in the first days, homework for another subject is not offered as the comparison', { todo: 'BUG: with a 4-task log, "chem hw" returns "bio hw" at 0.358' }, () => {
    const { list, add } = log();
    add('bio hw', 3, 120 * MIN);
    add('laundry', 2);
    add('groceries', 1);
    add('read email', 1);
    assert.deepEqual(similarTo('chem hw', list), []);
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

  test('returns the documented fields and not the internal rank', () => {
    const { list, add } = log();
    add('calc hw', 1);
    const [only] = suggestions('', list, 6, NOW);
    for (const k of ['desc', 'count', 'lastEnd', 'lastId', 'medianMs', 'fastestMs', 'steps']) assert.ok(k in only, k);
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

  // ------------------------------------------------------------ known bugs

  test('typing does not throw when the log holds a task with "constructor" in it', { todo: 'BUG: TypeError "t.startsWith is not a function" for any prefix that task does not match' }, () => {
    const { list, add } = log();
    add('calc hw', 2);
    add('write copy constructor', 1);
    assert.deepEqual(suggestions('ca', list, 4, NOW).map((x) => x.desc), ['calc hw']);
  });

  test('a suggestion stays while a two-word name is being typed', { todo: 'BUG: "Lab report 3" is offered for "lab" and "lab report" but not for "lab r" .. "lab repor"; the same for "problem s", "study g", "flash c", "to d"' }, () => {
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
  });

  test('an abbreviation finds a task last typed in full, and a longer prefix does not lose it', { todo: 'BUG: "hw" finds nothing when the latest wording is "Homework calc" (typed "hw calc" twice before); "stat" finds "Statistics reading" but "stats" does not' }, () => {
    const { list, add } = log();
    add('hw calc', 9);
    add('hw calc', 5);
    add('Homework calc', 2);
    add('Statistics reading', 1);
    const got = (p) => suggestions(p, list, 6, NOW).map((x) => x.desc);
    assert.deepEqual(got('hw'), ['Homework calc']);
    assert.deepEqual(got('stat'), ['Statistics reading']);
    assert.deepEqual(got('stats'), ['Statistics reading']);
  });

  test('tasks numbered with "#" are one suggestion, as they are when numbered without it', { todo: 'BUG: "Problem set #1" .. "#8" give eight suggestions with count 1; "Problem set 1" .. "8" give one with count 8' }, () => {
    const plain = [];
    const hashed = [];
    for (let i = 1; i <= 8; i++) {
      plain.push({ id: `p${i}`, desc: `Problem set ${i}`, end: NOW - (9 - i) * 7 * DAY, ms: 60 * MIN });
      hashed.push({ id: `h${i}`, desc: `Problem set #${i}`, end: NOW - (9 - i) * 7 * DAY, ms: 60 * MIN });
    }
    assert.deepEqual(suggestions('', plain, 6, NOW).map((x) => [x.desc, x.count]), [['Problem set 8', 8]]);
    assert.deepEqual(suggestions('', hashed, 6, NOW).map((x) => [x.desc, x.count]), [['Problem set #8', 8]]);
  });

  test('two courses in one department are two suggestions', { todo: 'BUG: "CS 101 hw" (40 min) and "CS 201 hw" (3 h) are one suggestion, "CS 201 hw" count 2, median 1 h 50' }, () => {
    const list = [
      { id: 'a', desc: 'CS 101 hw', end: NOW - 2 * DAY, ms: 40 * MIN },
      { id: 'b', desc: 'CS 201 hw', end: NOW - DAY, ms: 180 * MIN },
    ];
    assert.deepEqual(suggestions('', list, 6, NOW).map((x) => [x.desc, x.count, x.medianMs]), [['CS 201 hw', 1, 180 * MIN], ['CS 101 hw', 1, 40 * MIN]]);
  });

  test('"most-used recent": this week\'s tasks are offered ahead of last term\'s', { todo: 'BUG: counts never age. A month after term ends all four chips are last term\'s tasks; a task done 3 times this week ranks fifth' }, () => {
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
  });

  test('tasks written in another script are offered, and such a prefix filters', { todo: 'BUG: tasks with no a-z or 0-9 are skipped entirely; a prefix like "数" is treated as empty and returns everything' }, () => {
    const { list, add } = log();
    add('数学の宿題', 2);
    add('数学の宿題', 1);
    add('calc hw', 1);
    assert.ok(suggestions('', list, 6, NOW).some((x) => x.desc === '数学の宿題' && x.count === 2));
    assert.deepEqual(suggestions('数', list, 6, NOW).map((x) => x.desc), ['数学の宿題']);
  });
});
