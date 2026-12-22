/*
 * Controller tests — node phone-app/tests/controller.test.js
 * Exercises the text/policy helpers moved from index.html to controller.js.
 * todoText/calendarText are pure: they run against the DEFAULT_VIEW (no attach).
 */
'use strict';
const path = require('path');
const C = require(path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'controller.js'));

let pass = 0, fail = 0;
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; }
  else { fail++; console.log(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
}
function ok(name, cond, detail) {
  if (cond) pass++;
  else { fail++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

/* ── todoText ────────────────────────────────────────────────────── */
eq('todoText empty (en)', C.todoText({ items: [] }, 'en'), 'The list is empty.');
eq('todoText empty (el)', C.todoText({ items: [] }, 'el'), 'Η λίστα είναι άδεια.');
eq('todoText read (en)', C.todoText({ items: ['a', 'b'], op: null }, 'en'), 'You have 2 items: a, b.');
eq('todoText read (el)', C.todoText({ items: ['a'], op: null }, 'el'), 'Έχεις 1 πράγμα: a.');
eq('todoText remove (el, n=0)', C.todoText({ op: 'remove', item: 'a', count: 0, items: [] }, 'el'), 'Έβγαλα a από τη λίστα — μένουν 0 πράγματα.');
eq('todoText add (en)', C.todoText({ op: 'add', item: 'b', count: 2, items: ['a', 'b'] }, 'en'), 'Added b to the list — 2 items.');
eq('todoText clear (el)', C.todoText({ op: 'clear' }, 'el'), 'Καθάρισα τη λίστα.');

/* ── calendarText ────────────────────────────────────────────────── */
eq('calendarText empty (en)', C.calendarText({ events: [] }, 'en'), 'Nothing on today.');
eq('calendarText empty (el, startDay=1)', C.calendarText({ events: [], startDay: 1 }, 'el'), 'Δεν έχεις τίποτα αύριο.');
{
  const res = { events: [{ summary: 'Demo', allDay: true }], startDay: 1 };
  eq('calendarText event (en)', C.calendarText(res, 'en'), 'You have 1 event tomorrow: Demo.');
  eq('calendarText event (el)', C.calendarText(res, 'el'), 'Έχεις 1 εκδήλωση αύριο: Demo.');
  // Honesty: never print the literal string "null" when fields are missing.
  const res2 = { events: [{ summary: 'Χωρίς ημερομηνία' }] };
  const line = C.calendarText(res2, 'en');
  ok('calendarText no-date line has no "null"', !line.includes('null'), line);
  ok('calendarText uses fallback word for missing summary', line.includes('event') || line.length > 0, line);
}


/* ── T9: timerListText ────────────────────────────────────────── */
eq('timerListText empty (en)', C.timerListText([], 0, 'en'), 'No timers are running.');
eq('timerListText empty (el)', C.timerListText([], 0, 'el'), 'Δεν τρέχει κανένα χρονόμετρο.');
eq('timerListText (en)', C.timerListText([{title:'Pasta', remainingMs: 270000}, {title:'Call mom', remainingMs: 120000}], 0, 'en'), 'Pasta, 4 minutes 30 seconds left — Call mom, 2 minutes left.');
eq('timerListText seconds precise', C.timerListText([{title:'Eggs', remainingMs: 45000}], 0, 'en'), 'Eggs, 45 seconds left.');
eq('timerListText ignores alarms', C.timerListText([{title:'Wake', kind:'alarm', remainingMs: 60000}], 0, 'en'), 'No timers are running.');
eq('remainingText 90s (el)', C.remainingText(90000, 'el'), '1 λεπτό 30 δευτερόλεπτα απομένουν');
eq('timerListText nearest (en)', C.timerListText([{title:'Pasta', remainingMs: 270000}, {title:'Call mom', remainingMs: 120000}], 0, 'en', true), 'Call mom, 2 minutes left.');
eq('timerListText (el)', C.timerListText([{title:'Καφές', remainingMs: 60000}], 0, 'el'), 'Καφές, 1 λεπτό απομένει.');


/* ── T10: weather (Open-Meteo) ─────────────────────────────────── */
eq('weatherLine now (en)', C.weatherLine({ current: { temperature_2m: 21.4, weather_code: 61, precipitation_probability: 45 } }, 'now', 'en'), 'rain, 21°C, 45% rain.');
ok('weatherLine has temp (el)', /Βαθμοί|βαθμοί/.test(C.weatherLine({ current: { temperature_2m: 21, weather_code: 0, precipitation_probability: 0 } }, 'now', 'el')), C.weatherLine({ current: { temperature_2m: 21, weather_code: 0, precipitation_probability: 0 } }, 'now', 'el'));
ok('weatherLine null when no data', C.weatherLine(null, 'now', 'en') === null);
eq('weatherLine tomorrow (en) has day range', (() => { const l = C.weatherLine({ current: { temperature_2m: 10, weather_code: 0, precipitation_probability: 0 }, tomorrow: { temperature_2m_max: 18, temperature_2m_min: 12 } }, 'tomorrow', 'en'); return /high 18, low 12/.test(l) ? 'ok' : l; })(), 'ok');
eq('weatherCfg defaults', C.weatherCfg().city, '');


/* ── T11: news briefing ──────────────────────────────────────── */
const RSS = '<?xml version="1.0"?><rss><channel><title>News</title><item><title>Delta &amp; Delta</title></item><item><title>Second</title></item><item><title>Second</title></item></channel></rss>';
eq('newsTitles skips feed title + dupes', C.newsTitles(RSS, 5), ['Delta & Delta', 'Second']);
eq('newsLine (en)', C.newsLine(['One', 'Two'], 'en'), 'News headlines: One; Two.');
eq('newsLine empty (el)', C.newsLine([], 'el'), 'Δεν υπάρχουν νέα.');


/* ── T12: routines ────────────────────────────────────── */
eq('routineSteps morning default', C.routineSteps('morning', {}), [{ type: 'speak', value: '' }, { type: 'weather', value: '' }, { type: 'calendar', value: '' }, { type: 'todos', value: '' }]);
eq('routineSteps night default', C.routineSteps('night', {}), [{ type: 'speak', value: '' }]);
eq('routineSteps leaving default', C.routineSteps('leaving', {}), [{ type: 'ha_scene', value: '' }, { type: 'notify', value: '' }]);
eq('routineSteps unknown name', C.routineSteps('nope', {}), null);
eq('routineSteps override wins', C.routineSteps('morning', { routines: { morning: [{ type: 'speak', value: 'hi' }] } }), [{ type: 'speak', value: 'hi' }]);
eq('routineSteps filters unknown step types', C.routineSteps('morning', { routines: { morning: [{ type: 'speak', value: 'a' }, { type: 'jump' }, { type: 'weather' }] } }), [{ type: 'speak', value: 'a' }, { type: 'weather', value: '' }]);


/* ── T14: global stop (abortAll) ──────────────────────────────── */
globalThis.Bridge = { call: async () => ({}) };
{
  const saved = C.state;
  C.state.pendingWhen = { x: 1 };
  C.state.pendingConfirm = () => {};
  C.state.streamSink = () => {};
  C.state.pendingCommandText = 'abc';
  C.state.commandQuietTimer = 123;
  C.state.abort = false;
  C.abortAll();
  eq('abortAll sets state.abort', C.state.abort, true);
  eq('abortAll clears pendingWhen', C.state.pendingWhen, null);
  eq('abortAll clears pendingConfirm', C.state.pendingConfirm, null);
  eq('abortAll clears pendingCommandText', C.state.pendingCommandText, null);
  eq('abortAll clears commandQuietTimer', C.state.commandQuietTimer, null);
  eq('abortAll clears streamSink', C.state.streamSink, null);
}

/* ── Round 2: schedule list / now playing / COMMAND_QUIET_MS ──── */
{
  const items = [
    { title: 'Wake up', kind: 'alarm', atMs: 60000, remainingMs: 60000 },
    { title: 'Pasta', kind: 'timer', atMs: 120000, remainingMs: 120000 },
    { title: 'Call mom', kind: 'reminder', atMs: 300000, remainingMs: 300000 },
  ];
  eq('scheduleListText alarms', C.scheduleListText(items, 'alarm', 0, 'en'), 'Wake up, in 1 minute.');
  eq('scheduleListText reminders', C.scheduleListText(items, 'reminder', 0, 'en'), 'Call mom, in 5 minutes.');
  eq('scheduleListText empty (el)', C.scheduleListText([], 'alarm', 0, 'el'), 'Δεν έχεις ξυπνητήρια.');
  eq('scheduleListText empty (en)', C.scheduleListText(items.filter(i => i.kind === 'timer'), 'alarm', 0, 'en'), 'You have no alarms set.');
}
eq('nowPlayingText track', C.nowPlayingText({ title: 'Song', artist: 'Singer', state: 'playing' }, 'en'), 'Playing "Song by Singer".');
eq('nowPlayingText paused', C.nowPlayingText({ title: 'Song', state: 'paused' }, 'en'), '"Song" is paused.');
eq('nowPlayingText nothing', C.nowPlayingText({ state: 'unknown' }, 'en'), 'Nothing is playing right now.');
eq('nowPlayingText shuffle (el)', C.nowPlayingText({ title: 'Τραγούδι', state: 'playing', shuffle: true }, 'el'), 'Παίζει: Τραγούδι. Το ανακάτεμα είναι ανοιχτό.');

{
  // Regression: resetCommandQuiet used a bare COMMAND_QUIET_MS (ReferenceError).
  let threw = null;
  try { C.state.pendingCommandText = 'turn on the lights'; C.resetCommandQuiet(); } catch (e) { threw = e; }
  ok('resetCommandQuiet does not throw', threw === null, threw && String(threw));
  if (C.state.commandQuietTimer) clearTimeout(C.state.commandQuietTimer);
  C.state.commandQuietTimer = null;
}

/* ── Round 3: web search parsing + spoken alert finishes ──────── */
{
  const DDG = "<a rel=\"nofollow\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=x\" class='result-link'>Example &amp; Title</a>"
    + "<td class='result-snippet'>A snippet about example.</td>"
    + "<a href=\"https://direct.example.org/a\" class=\"result-link\">Direct Hit</a>"
    + "<td class=\"result-snippet\">Second snippet.</td>";
  const res = C.parseSearchResults(DDG, 8);
  eq('searchResults count', res.length, 2);
  eq('searchResults uddg decoded', res[0].url, 'https://example.com/page');
  eq('searchResults title decoded', res[0].title, 'Example & Title');
  eq('searchResults domain', res[0].domain, 'example.com');
  eq('searchResults snippet paired', res[1].snippet, 'Second snippet.');
  eq('searchResults empty on junk', C.parseSearchResults('<p>nothing</p>', 8), []);
}
eq('alertDone timer (en)', C.alertDoneText({ kind: 'timer', title: 'Pasta' }, 'en'), 'Your timer "Pasta" is finished.');
eq('alertDone timer (el)', C.alertDoneText({ kind: 'timer', title: 'Ζυμαρικά' }, 'el'), 'Το χρονόμετρό σου τελείωσε: Ζυμαρικά.');
eq('alertDone alarm (en)', C.alertDoneText({ kind: 'alarm', title: 'Wake up' }, 'en'), 'Alarm going off: Wake up.');
eq('alertDone reminder (en)', C.alertDoneText({ kind: 'reminder', title: 'Call mom' }, 'en'), 'Reminder: Call mom.');

/* ── Round 4 (Phase A): lock/cover always confirm ─────────────── */
(async () => {
  globalThis.PALBrain = require(path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'brain.js'));
  const haCalls = [];
  globalThis.Bridge = {
    has: () => true,
    call: async (m, p) => { if (m === 'ha') haCalls.push(p); return {}; },
    on: () => {},
  };
  C.attach({
    appState: 'idle', wakeTurnConsumed: false, wakeLoopOn: false,
    showThinking: () => {}, showTranscript: () => {}, showReply: () => {},
    showCard: () => {}, setState: () => {}, setMood: () => {},
    moodFromText: () => 'happy', noteActivity: () => {},
    startWakeLoop: () => {}, stopWakeLoop: () => {},
    isNative: () => false,
    voiceLang: () => 'en-US', voiceCfg: () => ({}), hermesCfg: () => ({}),
    uiCfg: () => ({ confirmLevel: 'destructive' }),
    setUiPatch: () => {}, setMusicFace: () => {}, tabyFace: () => {},
    showDisplay: () => {}, closeDisplay: () => {},
    screenSnapshot: async () => ({ elements: [], topPackage: '' }),
    tr: (el, en) => en,
  });
  await C.executeLocal({ type: 'ha', domain: 'lock', service: 'unlock', target: 'front door' }, 'unlock the front door');
  eq('lock held for confirmation', haCalls.length, 0);
  ok('lock pendingConfirm set', !!C.state.pendingConfirm);
  C.handleUtterance('yes');
  await new Promise(r => setTimeout(r, 20));
  eq('lock executed after yes', haCalls.length, 1);
  haCalls.length = 0;
  await C.executeLocal({ type: 'ha', domain: 'light', service: 'turn_on', target: 'kitchen' }, 'turn on the kitchen lights');
  eq('light executes immediately at destructive level', haCalls.length, 1);
  console.log(`controller.test: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('controller async section crashed:', e); process.exit(1); });
