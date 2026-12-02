# Ghost Lap

A personal tracker with four parts:

- **Task timer.** Type what you are starting, press Start, press Finish when
  it is done. The result is compared with earlier tasks that are worded
  alike.
- **Steps.** A task can be broken into steps: the stages of a protocol, or
  the parts of a larger job. Each step is timed on its own, the screen shows
  which step you are on and what is left, and the next run of the same task
  offers the same steps again.
- **Focus run.** A stopwatch that runs until something pulls you away.
  Longest runs go on a leaderboard.
- **Habit boxes.** One box per habit per day it is due (a class, the gym),
  shown as a grid.

Before each timer you get a target taken from your own log, usually a real
entry from about a week ago. That past run is the "ghost" you race.

It is a single web page with no server. It lives in its own folder and does
not touch the Predator Scrabble game in the rest of this repository.

## Using it

Open `dist/index.html` in a browser, or serve the `dist` folder from any
static host. Data is kept in that browser's local storage. Use
**Progress > Export a backup** now and then.

`dist/ghost-lap.html` is the same page without the outer document tags. It
is the file published as a Claude artifact. Opened there while signed in,
the data is saved to your account (in the page's private per-person store)
and follows you between phone and laptop; a timer started on one can be
stopped on the other. The page reads the account copy before it writes
anything to it, and reads each document again just before replacing it, so
a device that was asleep cannot overwrite what another one saved in the
meantime. It keeps changes on the device while the connection is down, and
says so under **Progress > Your data** when something is not saved.

If the page cannot confirm who is signed in, it does not show the last
person's data. It starts empty, says so under Progress > Your data, and
keeps what is logged on that device; reload to try again. What was logged
is added to the account of the next person who signs in on that browser.
It only adds: nothing in the account is erased or replaced by it, and a
timer that was still running is not carried over.

The two devices' clocks do not have to agree. When the page opens signed
in, it asks the account store the time once and works out how far this
device's clock is off. A running timer carries the offset of the device
that started it (and of the one that paused it), so the device that stops
it gets the right length even when the clocks differ by minutes. Where
that is not known (the store did not answer, or the timer was started
before it did), the clocks are trusted: if the start then lies in the
stopping device's own future, the page counts from when it first saw the
timer and tags the entry "edited".

None of the account saving has been run against the real store yet, only
against a stand-in written from its documentation (`test/e2e/sync.e2e.cjs`).

Known limits between two devices:

- A device that was offline can stop a timer that another device has
  already stopped and replaced. Its stop then wins: the newer timer is
  cleared and the earlier run takes the later length. The run can be
  shortened on its card; the cleared timer cannot be brought back.
- If the store never answered the clock question, a task paused on one
  device and resumed on another is off by the difference between their
  clocks, and is tagged "edited" where the page can tell.
- While a card is open, the button on a toast above it (Undo, Save anyway)
  can be tapped but not reached with the Tab key.

The app cannot send notifications. Put it where work starts: on the phone's
home screen, and as the page the laptop browser opens on.

## Building

```
npm install
npm run build     # writes dist/index.html and dist/ghost-lap.html
npm test          # unit tests for the rules in src/core
npm run test:e2e  # browser tests (needs Playwright and Chromium)
npm run dev       # rebuild on change
```

## How it is put together

```
src/core/         rules, as pure functions over the log (no browser needed)
  time.js         day keys (a day rolls over at 04:00), durations
  model.js        records, documents, merging two copies of the data
  similarity.js   which past tasks count as "similar"
  stats.js        comparisons, boards, habit counts, totals
  targets.js      choosing the target before a timer starts
  steps.js        breaking a task into steps and timing each
  game.js         finds, the week, easing when things drop off
  insights.js     patterns in the log
  result.js       the words on a result card
  demo.js         example data
src/platform/     saving: local storage, the artifact's document store, files
src/ui/           screens (Preact)
build.mjs         bundles everything into one HTML file
```

Totals, boards, the week and every count are recomputed from the log each
time, so two devices work from the same data. A few things are kept with a
record because they describe the moment it was saved and must read the same
later: the target it was given, the find and the pattern shown on its card,
and the day it belongs to. That day is set by the device that saved the
timer (a day runs from 04:00 to 04:00 on its clock), so a late-night run
stays on the same day when the log is read in another time zone, and totals
and weeks made do not shift after a trip. Entries saved by older versions
have no stored day and are read on the clock of the device showing them.

## Design rules

The brief was that the app must still get opened in a bad week. These are
the rules the code follows, and the tests in `test/` check several of them
against simulated bad histories.

**The first screen is the same in every state.** Home is the start screen:
one line of text, the task box, the focus button, today's habit boxes.
After a record week, in a slump, or after three weeks away, the controls
are in the same place and one tap starts a timer. Only numbers and that one
line change. Nothing on it counts missed days, shows a drop, or lists past
empty boxes.

**Targets come down to meet you.** A target is a real past entry wherever
one fits, never your best, picked so you beat it about seven times in ten.
Where no entry sits near the right time, the target is a number worked out
from your recent times, and the line under it says so. A miss eases the
next one by more than twice what a win tightens it, and the target after a
miss is never harder than the one just missed. After two misses in a row on
the same kind of task, the target is set a little over the slower of your
last two of that kind, and names it. Misses on other kinds of task do not
trigger this. When the last few tasks, whatever their kind, have run well
over their usual times (three misses in a row start it), the next target
of any kind comes from the slow end of that kind's own recent times. If
the slow tasks run into a second day it is lifted further: to a little
over that kind's own latest time if it has been done since, by name, and
otherwise by how far the other kinds ran over, and the line under it says
so. This does not end with one win; it ends when the times come back.
After two misses
in a row on focus runs, the target comes down to what your last few runs
reached. After three or more days away the first focus target is five
minutes or less. "Away" is measured against your own rhythm: the regular
gap in a Tuesday-and-Thursday week is a schedule, not an absence.

Focus targets are whole minutes, so the Start button shows exactly what is
raced. They do not go under five minutes, with these exceptions, all of
which only make them easier: for someone whose runs are shorter than that
they come down as far as two minutes; after two misses in a row, or a run
that has just ended well short, the target can come down to a little over
that last run; the first run back after a week or more away is three
minutes, or two after three weeks, and the next few stay small; and after
the app has been opened several times with nothing started, the target is
two minutes. The line
under the button always says where the number came from; it names a source,
never a cause.

**Nothing is taken away.** There are no points, levels or streaks that
reset. Totals only go up and are the same after an absence as before it.
Habit consistency is a rolling count ("6 of last 8"), where one day is
always worth one box, and which is not shown at all while it would be zero. After days with nothing entered at all, only the
first two count as empty boxes and the rest are left out, so a long absence
never costs more than a short one and never less. Changing a habit's due
days or pausing it applies from that day on and leaves earlier boxes as
they were. A week with three active days is "made" and joins a count that
never drops; a week that will not reach three just shows its days.

**Every finished timer counts.** A focus run of two minutes or more is
saved, ranked and added to the totals. A slow task is stated once as a
range ("Tasks like this usually take you 35 to 58 min") in the same type
and colour as any other result, and the card moves on to the next target.

**The reward that varies is a true fact.** When a timer stops, the card may
show one find: "Longest focus run since 12 Nov", a milestone, the first
timer since Friday, or that this timer made the week. About half of timers have none, so one that appears
means something. Every few timers a pattern from the log is revealed (when
runs last longest, what follows a short one, what ends them). No dice, no
prizes.

**Careful work is not raced.** A task broken into steps gets no target and
no fastest-time records, because work that has to be checked as it goes
should not be hurried by a clock. Each step shows what it took in earlier
runs, as two plain numbers. A duration written in a step's name ("Incubate
30 min") is shown as that step's planned time. Each step records the clock
time it was closed and can carry a note, and a finished run can be copied
as text for a lab notebook.

**Boards open on this week.** The top spot is open every Monday. Thirty
days and all time are one tap away and are never the default, and all-time
marks appear during a run only once you are within reach of them. After a
week or more away there is also a window that starts on the day you came
back, named by its date; it is one tap away as well.

**The data stays honest.** A timer that has run far longer than is
plausible for you is not saved as it stands: a row asks when it really
ended, and offers the time the app was last on screen. For a focus run
"far longer" is twice your longest run of the last 30 days, at least 45
minutes and at most four hours; this stopwatch ends when you get
distracted, which is exactly when nobody presses Stop. Until the row is
answered the timer does not count as activity today. A focus run of more
than five hours is only saved with a real end time, whatever was answered
before. When the page goes off screen a running timer notes the time, so
another device that finds it left on can offer the same end. A task that comes in at under half your quickest of
its kind is saved, but its card asks whether it was finished or stopped
partway, and until that is answered it sets no record and is left out of
comparisons and targets. A task with steps that is finished before its
last steps is marked as stopped partway. End times can only be moved
earlier, and edited entries are tagged and left out of targets. Any task
can be marked as a bigger job than usual or stopped partway (the same
optional row is on every task card), which keeps it out of comparisons and
targets. Two tasks matched by mistake can be separated with "Not the same
kind". Every entry is in the log on Boards, where it can be opened,
corrected or deleted.

## Data model

Records are documents in weekly buckets (`log-w2970`), habit checks in
monthly ones (`checks-2026-11`), plus `meta` (habits, settings) and `active`
(running timers). Each record carries the time it last changed; when two
copies meet, the newer copy of each record wins, and two copies with the
same change time are settled the same way on every device. Deletions are
kept as tombstones, and "erase everything" sets a watermark that makes
older records dead wherever they turn up. See the comment at the top of
`src/core/model.js`.

Every record is checked on the way in (the local copy, the account, a
backup file): a field of the wrong shape is dropped and the rest of the
record is kept, and a record whose times or length no clock could have
produced is refused. If one screen still cannot be drawn, the other tabs
stay usable and a backup can be exported from Progress. The account
collection also holds one scratch document, `clock`, used only to ask the
store the time.
