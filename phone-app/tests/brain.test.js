/*
 * Loona brain tests — node tests/brain.test.js
 */
'use strict';
const path = require('path');
const B = require(path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'brain.js'));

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

const NOW = new Date('2026-11-17T14:05:00').getTime();

/* ── wake split ─────────────────────────────────────────────────── */
eq('splitWake plain', B.splitWake('hello there'), { wake: false, rest: 'hello there' });
eq('splitWake command', B.splitWake('loona put a reminder'), { wake: true, rest: 'put a reminder' });
ok('splitWake detects luna typo', B.splitWake('luna what time is it').wake === true);

/* ── when parsing ───────────────────────────────────────────────── */
eq('when in 10 minutes', B.parseWhen('put a reminder to water plants in 10 minutes', NOW), NOW + 10 * 60000);
eq('when in an hour', B.parseWhen('remind me in an hour', NOW), NOW + 3600000);
eq('when in half an hour', B.parseWhen('remind me in half an hour', NOW), NOW + 30 * 60000);
eq('when in 30 seconds', B.parseWhen('timer in 30 seconds', NOW), NOW + 30000);

const clock = B.parseClock('set an alarm at 7:30 pm');
ok('clock 7:30 pm → 19:30', clock && clock.h === 19 && clock.min === 30, JSON.stringify(clock));
const clock2 = B.parseClock('at 19:05');
ok('clock 19:05 stays 24h', clock2 && clock2.h === 19 && clock2.min === 5, JSON.stringify(clock2));

const tomorrow = B.parseWhen('set an alarm tomorrow at 8 am', NOW);
{
  const d = new Date(tomorrow);
  ok('tomorrow 8am', d.getDate() === 18 && d.getHours() === 8, d.toString());
}
// today at a later hour → today; at an earlier hour → tomorrow
{
  const later = B.parseWhen('set an alarm at 20:00', NOW);
  const d = new Date(later);
  ok('today 20:00 (today, not past-rolled)', d.getDate() === 17 && d.getHours() === 20, d.toString());
}

/* ── intents ────────────────────────────────────────────────────── */

let a = B.parseIntent('put a reminder to water plants in 10 minutes', NOW);
eq('reminder kind', a && a.type, 'reminder');
eq('reminder when', a && a.atMs, NOW + 600000);
ok('reminder title', a && /water plants/i.test(a.title), a && a.title);

a = B.parseIntent('set a reminder to call mom at 7 pm', NOW);
eq('reminder at clock', a && a.type, 'reminder');
ok('reminder at clock time', a && new Date(a.atMs).getHours() === 19, a && String(a && a.atMs));
ok('reminder title stripped of time', a && !/7 pm|at 7/.test(a.title), a && a.title);

a = B.parseIntent('remind me to stretch my back', NOW);
eq('bare remind me needs when', a && a.needWhen, true);
eq('bare remind me title', a && a.partial.title, 'Stretch my back');

a = B.parseIntent('put a reminder to take the pizza out in 25 minutes', NOW);
eq('second reminder', a && a.atMs, NOW + 25 * 60000);

a = B.parseIntent('set an alarm for 7 am', NOW);
eq('alarm kind', a && a.type, 'alarm');
ok('alarm time 7:00', a && new Date(a.atMs).getHours() === 7, a && String(a.atMs));

a = B.parseIntent('set an alarm', NOW);
eq('alarm needs when', a && a.needWhen, true);

a = B.parseIntent('start a timer for 5 minutes', NOW);
eq('timer kind', a && a.type, 'timer');
eq('timer ms', a && a.ms, 5 * 60000);

a = B.parseIntent('turn on the flashlight', NOW);
eq('torch on', a, { type: 'torch', on: true });
a = B.parseIntent('turn off flashlight', NOW);
eq('torch off', a, { type: 'torch', on: false });

a = B.parseIntent('set brightness to 40%', NOW);
eq('brightness 40%', a && a.value, 0.4);
a = B.parseIntent('brightness down', NOW);
eq('brightness down', a, { type: 'brightness', op: 'down' });

a = B.parseIntent('set volume to 60%', NOW);
eq('volume 60%', a && a.value, 0.6);
a = B.parseIntent('volume up', NOW);
eq('volume up', a, { type: 'volume', op: 'up' });

a = B.parseIntent('open whatsapp', NOW);
eq('open app', a && a.type, 'openApp');
ok('open app query', a && a.query === 'whatsapp', a && a.query);

a = B.parseIntent('open wifi settings', NOW);
eq('settings wifi', a, { type: 'settings', panel: 'wifi' });

a = B.parseIntent('what time is it', NOW);
eq('time', a && a.type, 'time');
a = B.parseIntent("what's the date", NOW);
eq('date', a && a.type, 'date');
a = B.parseIntent('how is my battery', NOW);
eq('battery', a && a.type, 'battery');

a = B.parseIntent('cancel all my reminders', NOW);
eq('cancel reminders', a && a.type, 'cancel');
eq('cancel kind', a && a.kind, 'reminder');

a = B.parseIntent('loona put a reminder to drink water in 30 minutes', NOW);
eq('wake-tail reminder', a && a.type, 'reminder');
eq('wake-tail when', a && a.atMs, NOW + 30 * 60000);

eq('chat passthrough', B.parseIntent('tell me a story about the sea', NOW), null);
eq('empty passthrough', B.parseIntent('', NOW), null);

/* ── confirmations ──────────────────────────────────────────────── */
ok('confirm reminder mentions when',
  /in 10 minutes/.test(B.confirmText({ type: 'reminder', title: 'Water plants', atMs: NOW + 600000 }, NOW)),
  B.confirmText({ type: 'reminder', title: 'Water plants', atMs: NOW + 600000 }, NOW));
ok('confirm torch', B.confirmText({ type: 'torch', on: true }) === 'Flashlight on.');

/* ── hermes request ─────────────────────────────────────────────── */
{
  const req = B.buildRequest({ url: 'http://hermes.test:8642/', key: 'SECRET', model: 'hermes-agent', pathPrefix: '' },
    [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }, { role: 'user', text: 'and now?' }]);
  eq('req url', req.url, 'http://hermes.test:8642/v1/chat/completions');
  eq('req auth', req.headers['Authorization'], 'Bearer SECRET');
  const body = JSON.parse(req.body);
  eq('req model', body.model, 'hermes-agent');
  eq('req system first', body.messages[0].role, 'system');
  eq('req history len', body.messages.length, 4);
  eq('req last message', body.messages[3].content, 'and now?');
}
{
  const r = B.parseReply(401, '{"error":{"message":"Invalid gateway API key"}}');
  eq('401 → key fallback', r.ok, false);
  ok('401 mentions key', /key/i.test(r.text), r.text);
  const r2 = B.parseReply(500, 'boom');
  eq('500 → unreachable', r2.ok, false);
  const r3 = B.parseReply(200, JSON.stringify({ choices: [{ message: { content: 'Hi Nick!' } }] }));
  eq('200 reply', r3, { ok: true, text: 'Hi Nick!' });
  const r4 = B.parseReply(200, 'not json');
  eq('garbled', r4.ok, false);
}

/* ── hermes fast profile ────────────────────────────────────────── */
{
  const fast = B.buildRequest({
    url: 'http://hermes.test:8642/', key: 'ROOT', keyFast: 'FAST',
    pathPrefix: '/p/loona-fast/', model: 'hermes-agent', modelFast: 'hermes-agent'
  }, [{ role: 'user', text: 'hi' }]);
  eq('fast url', fast.url, 'http://hermes.test:8642/p/loona-fast/v1/chat/completions');
  eq('fast auth', fast.headers['Authorization'], 'Bearer FAST');
}
{
  const root = B.buildRequest({
    url: 'http://hermes.test:8642/', key: 'ROOT', model: 'hermes-agent', pathPrefix: ''
  }, [{ role: 'user', text: 'hi' }]);
  eq('root url', root.url, 'http://hermes.test:8642/v1/chat/completions');
  eq('root auth', root.headers['Authorization'], 'Bearer ROOT');
}
{
  const noFastKey = B.buildRequest({
    url: 'http://hermes.test:8642/', key: 'ROOT',
    pathPrefix: '/p/loona-fast/', model: 'hermes-agent'
  }, [{ role: 'user', text: 'hi' }]);
  eq('no fast key uses root key', noFastKey.headers['Authorization'], 'Bearer ROOT');
  eq('no fast key url still prefixed', noFastKey.url, 'http://hermes.test:8642/p/loona-fast/v1/chat/completions');
}

/* ── buildRequest: HA entity + note injection ───────────────────── */
const plainReq = B.buildRequest({ url: 'http://h:8642/', pathPrefix: '' }, [{ role: 'user', text: 'hi' }]);
const sysHac = B.buildRequest({ url: 'http://h:8642/', pathPrefix: '' }, [{ role: 'user', text: 'hi' }],
  { haContext: 'Φως Κουζίνας (light) = on\nΧαλάκι (switch) = off' });
const hacSys = JSON.parse(sysHac.body).messages[0].content;
eq('no opts → system untouched', JSON.parse(plainReq.body).messages[0].content, B.DEFAULT_CONFIG.system);
ok('haContext appended', hacSys.indexOf('Live Home Assistant entities') > -1 &&
   hacSys.indexOf('Φως Κουζίνας (light) = on') > -1);
ok('haContext after default system', hacSys.indexOf('Φως Κουζίνας') > hacSys.indexOf('You are Loona'));
const sysNote = B.buildRequest({ url: 'http://h:8642/', pathPrefix: '' }, [{ role: 'user', text: 'hi' }],
  { note: 'Your last action failed: no light matched "kouzina".' });
ok('note appended', JSON.parse(sysNote.body).messages[0].content.indexOf('no light matched') > -1);
const sysBoth = B.buildRequest({ url: 'http://h:8642/', pathPrefix: '' }, [{ role: 'user', text: 'hi' }],
  { haContext: 'A = on', note: 'N1' });
const bothSys = JSON.parse(sysBoth.body).messages[0].content;
ok('haContext before note', bothSys.indexOf('A = on') < bothSys.indexOf('N1'));
eq('url untouched by opts', sysHac.url, 'http://h:8642/v1/chat/completions');

/* haPrompt formatting */
eq('haPrompt formats', B.haPrompt([
  { name: 'Φως Κουζίνας', domain: 'light', state: 'on' },
  { name: 'Thermostat', domain: 'climate', state: '21.5' },
]), 'Φως Κουζίνας (light) = on\nThermostat (climate) = 21.5');
eq('haPrompt drops noise domains', B.haPrompt([
  { name: 'Phone tracker', domain: 'device_tracker', state: 'home' },
  { name: 'Unlock routine', domain: 'automation', state: 'on' },
  { name: 'Πρίζα', domain: 'switch', state: 'off' },
]), 'Πρίζα (switch) = off');
eq('haPrompt null safe', B.haPrompt(null), '');
ok('haPrompt caps at 100', B.haPrompt(Array.from({ length: 150 }, (_, i) =>
  ({ name: 'N' + i, domain: 'light', state: 'on' }))).split('\n').length === 100);

/* ── regression: local intents still route locally (no Hermes) ─────── */
{
  // harmless commands execute locally, Hermes not involved
  ok('volume up is local intent', B.parseIntent('volume up', NOW) !== null);
  ok('torch on is local intent', B.parseIntent('turn on the flashlight', NOW) !== null);
  ok('media play is local intent', B.parseIntent('pause the music', NOW) !== null);
  ok('battery is local intent', B.parseIntent('how is my battery', NOW) !== null);
  // destructive commands are local intents too
  ok('alarm is local intent', B.parseIntent('set an alarm for 7 am', NOW) !== null);
  ok('timer is local intent', B.parseIntent('start a timer for 5 minutes', NOW) !== null);
  ok('cancel is local intent', B.parseIntent('cancel all my reminders', NOW) !== null);
  // Greek commands are local intents
  ok('Greek timer', B.parseIntent('βαλε χρονόμετρο 10 λεπτά', NOW) !== null);
  ok('Greek alarm', B.parseIntent('Ξυπνητήρι στα 7 το απόγευμα', NOW) !== null);
  // non-commands still go to Hermes
  eq('chat passthrough to Hermes', B.parseIntent('tell me a story about the sea', NOW), null);
}

/* ── device-based recovery tests (run on instrumented device/emulator) ──
   WS1 Hermes auth: fast 401 → root fallback; fast 403 → root fallback;
   both down → "can't reach brain"; max 2 attempts, no endless loop.
   WS2 Automation: task cancellation aborts remaining steps; per-step timeout;
   password field rejected for typeText.
   WS3 Media: no active session → key-event fallback; multiple sessions → no
   crash, connects to preferred; unknown op → error, no crash.
   WS4 Confirmations: harmless (volume/torch/media) → no card; destructive
   (alarm/timer/cancel/reminder) → card at default tier; confirmLevel=none →
   no confirmations.
   WS5 Background: app backgrounded → wake word still fires; mic failure →
   recovery banner + Google fallback; BrainService starts with microphone type.
   Latency: [Lat] timestamps logged per turn; whisper endpointing config
   values applied; low-battery chip at <20%.
*/

/* ── named music app + "play" routing ───────────────────────────── */
{
  // The app the user named is kept, instead of silently opening YT Music.
  eq('open spotify and play → spotify', B.parseIntent('open spotify and play', NOW),
    { type: 'music', app: 'spotify' });
  eq('play music on spotify → spotify', B.parseIntent('play music on spotify', NOW),
    { type: 'music', app: 'spotify' });
  eq('greek spotify + play', B.parseIntent('άνοιξε το spotify και παίξε μουσική', NOW),
    { type: 'music', app: 'spotify' });

  // "play some music" on YouTube must play something, not just search.
  eq('greek youtube music', B.parseIntent('άνοιξε το youtube και παίξε οποιαδήποτε μουσική', NOW),
    { type: 'music', app: 'youtube' });
  eq('youtube generic music', B.parseIntent('open youtube and play any kind of music', NOW),
    { type: 'music', app: 'youtube' });

  // A named track goes to YouTube search WITH autoplay.
  eq('play lofi on youtube', B.parseIntent('play lofi on youtube', NOW),
    { type: 'youtube', query: 'lofi', play: true });
  eq('open youtube and play lofi', B.parseIntent('open youtube and play lofi', NOW),
    { type: 'youtube', query: 'lofi', play: true });
  // "search" explicitly means: do not autoplay.
  eq('open youtube and search for lofi', B.parseIntent('open youtube and search for lofi', NOW),
    { type: 'youtube', query: 'lofi', play: false });
  // "play some lofi music" names content — it is a search, not the music app.
  eq('play some lofi music', B.parseIntent('play some lofi music', NOW),
    { type: 'youtube', query: 'some lofi music', play: true });
}

/* ── spoken error lines ─────────────────────────────────────────── */
eq('banned spoken el', B.spokenError('Home Assistant has banned 192.168.1.13 (retry in 30 min). Clear ip_bans.yaml', 'el-GR'),
  'Το Home Assistant με έκλεισε για λίγο — ξεμπλόκαρέ το.');
eq('banned spoken en', B.spokenError('Home Assistant has banned 192.168.1.13 (retry in 30 min)', 'en-US'),
  'Home Assistant blocked this phone for a while.');
eq('no match spoken el', B.spokenError('no light matched "kouzina"', 'el-GR'), 'Δεν βρήκα αυτή τη συσκευα.');
eq('no match spoken en', B.spokenError('no light matched "kouzina"', 'en-US'), "I couldn't find that device.");
eq('not configured spoken en', B.spokenError('home assistant not configured', 'en-US'), "Home Assistant isn't set up yet.");
eq('not signed in spoken en', B.spokenError('not signed in — enter your Home Assistant account', 'en-US'), 'Home Assistant sign-in needed.');
eq('unknown host spoken en', B.spokenError('cannot find homeassistant.local — use the home assistant IP', 'en-US'), "I can't reach Home Assistant.");
eq('unhandled error → null', B.spokenError('something entirely new', 'en-US'), null);
eq('empty error → null', B.spokenError('', 'en-US'), null);
eq('token rejected spoken el', B.spokenError('token rejected — create a new long-lived token', 'el-GR'), 'Το token δεν αποδέχεται — βάλε καινούργιο.');

/* ── ha state action ────────────────────────────────────────────── */
let s = B.normalizeAction({ type: 'ha', action: 'state', target: 'kouzina' }, NOW);
eq('normalize state', s, { type: 'ha', domain: 'light', service: 'state', target: 'kouzina' });
s = B.normalizeAction({ type: 'ha', service: 'state' }, NOW);
eq('normalize state (service form, no target)', s, { type: 'ha', domain: 'light', service: 'state', target: null });
eq('confirm text for state (en)', B.confirmText({ type: 'ha', domain: 'light', service: 'state', target: 'k' }, NOW, 'en-US'), 'Checking the lights in k.');
eq('confirm text for state (gr)', B.confirmText({ type: 'ha', domain: 'light', service: 'state', target: 'k' }, NOW, 'el-GR'), 'Ελέγχω τα φώτα στο k.');
eq('state line single on (en)', B.haStateText({ entities: [{ name: 'Kitchen light', domain: 'light', state: 'on' }] }, 'en-US'),
  'Kitchen light is on.');
eq('state line single off (gr)', B.haStateText({ entities: [{ name: 'Φως Κουζίνας', domain: 'light', state: 'off' }] }, 'el-GR'),
  'Φως Κουζίνας είναι κλειστό.');
eq('state line temperature (en)', B.haStateText({ entities: [{ name: 'Thermostat', domain: 'climate', state: '21.5' }] }, 'en-US'),
  'Thermostat is at 21.5 degrees.');
eq('state line unavailable (gr)', B.haStateText({ entities: [{ name: 'Χαλάκι', domain: 'switch', state: 'unavailable' }] }, 'el-GR'),
  'Χαλάκι δεν απαντά.');
eq('state line empty (en)', B.haStateText({ entities: [] }, 'en-US'), "I couldn't find that.");
ok('state line multi lists up to 3', /^A: on; B: off/.test(B.haStateText({ entities: [
  { name: 'A', domain: 'light', state: 'on' }, { name: 'B', domain: 'light', state: 'off' }] }, 'en-US')));

/* ── screen-aware Hermes ──────────────────────────────────────── */
eq('screenPrompt formats elements', B.screenPrompt([
  { role: 'android.widget.Button', name: 'Search', bounds: [100,200,300,260], clickable: true },
  { role: 'android.widget.EditText', name: 'despacito', bounds: [50,300,400,380], clickable: true, editable: true },
  { role: 'android.widget.ImageView', name: 'icon', bounds: [0,0,50,50], clickable: false },
  { role: 'android.widget.EditText', name: 'hunter2', bounds: [10,10,200,40], clickable: true, secret: true },
]),
'Search (button)\ndespacito (edittext, editable)');
eq('screenPrompt null safe', B.screenPrompt(null), '');
ok('screenPrompt caps at 60', B.screenPrompt(Array.from({length: 80}, (_, i) =>
  ({ role: 'Button', name: 'Item ' + i, bounds: [0,0,10,10], clickable: true }))).split('\n').length === 60);

/* ── runTask action ───────────────────────────────────────────── */
eq('normalize runTask', B.normalizeAction({ type: 'runTask', steps: [
  { action: 'tap', target: 'Search' },
  { action: 'type', target: 'search', text: 'despacito' },
] }, NOW), { type: 'runTask', steps: [
  { action: 'tap', target: 'Search' },
  { action: 'type', target: 'search', text: 'despacito' },
] });
ok('confirmText runTask en', /Running \d+ app steps/.test(B.confirmText({ type: 'runTask', steps: [{action:'tap',target:'X'}] }, NOW, 'en-US')));
ok('confirmText runTask gr', /Βάζω \d+ βήματα/.test(B.confirmText({ type: 'runTask', steps: [{action:'tap',target:'X'}] }, NOW, 'el-GR')));

/* ── shopping list + calendar (Home Assistant) ────────────────── */
eq('el: add to list', B.parseIntent('λούνα βάλε γάλα στη λίστα'),
  { type: 'todo', op: 'add', item: 'γάλα', target: null });
eq('el: list read', B.parseIntent('λούνα τι έχω στη λίστα'),
  { type: 'todo', op: 'items', target: null });
eq('el: remove from list', B.parseIntent('λούνα σβήσε το γάλα από τη λίστα'),
  { type: 'todo', op: 'remove', item: 'γάλα', target: null });
eq('el: going to the supermarket sends the list', B.parseIntent('λούνα πάω σούπερ μάρκετ'),
  { type: 'todo', op: 'send', target: 'supermarket' });
eq('el: send the list', B.parseIntent('λούνα στείλε μου τη λίστα'),
  { type: 'todo', op: 'send', target: null });

eq('el: send the list says nick', B.parseIntent("λούνα στείλε μου τη λίστα" + ' nick'),
  { type: 'todo', op: 'send', target: null, name: 'nick' });
eq('el: send the list fuzzy (deaccented)', B.parseIntent("λουνα στειλε μου τη λιστα"),
  { type: 'todo', op: 'send', target: null });
eq('el: send the list says nick', B.parseIntent('λούνα στείλε μου τη λίστα στο νίκος'),
  { type: 'todo', op: 'send', target: null, name: 'nick' });
eq('el: send the list with inline name', B.parseIntent('λούνα στείλε μου τη λίστα, nick'),
  { type: 'todo', op: 'send', target: null, name: 'nick' });
eq('en: send the shopping list to nick', B.parseIntent('send me the shopping list to nick'),
  { type: 'todo', op: 'send', target: null, name: 'nick' });
eq('en: send the shopping list (no name)', B.parseIntent('send me the shopping list'),
  { type: 'todo', op: 'send', target: null });

eq('el: back from shopping clears it', B.parseIntent('λούνα γύρισα'),
  { type: 'todo', op: 'clear', target: 'supermarket' });
eq('en: add to list', B.parseIntent('add milk to my list'),
  { type: 'todo', op: 'add', item: 'milk', target: null });
eq('en: remove from list', B.parseIntent('remove milk from the list'),
  { type: 'todo', op: 'remove', item: 'milk', target: null });
eq('el: calendar tomorrow', B.parseIntent('λούνα τι έχω αύριο'),
  { type: 'calendar', startDay: 1, days: 1 });
eq('el: calendar week', B.parseIntent('λούνα τι έχω αυτή την εβδομάδα'),
  { type: 'calendar', startDay: 0, days: 7 });
eq('en: calendar tomorrow', B.parseIntent('what do I have tomorrow'),
  { type: 'calendar', startDay: 1, days: 1 });
ok('list rules leave music alone', B.parseIntent('λούνα βάλε μουσική').type === 'music');
eq('normalize model todo action', B.normalizeAction({ type: 'todo', op: 'add', item: 'ψωμί' }, NOW),
  { type: 'todo', op: 'add', target: null, item: 'ψωμί' });
eq('normalize model calendar action', B.normalizeAction({ type: 'calendar', days: 7 }, NOW),
  { type: 'calendar', startDay: 0, days: 7, target: null });
eq('ha todo call becomes a list action', B.normalizeAction(
  { type: 'ha', domain: 'todo', service: 'add_item', target: 'shopping list', item: 'γάλα' }, NOW),
  { type: 'todo', op: 'add', target: 'shopping list', item: 'γάλα' });

/* ── device domains + safe allow-list ─────────────────────────── */
eq('el: run a script', B.parseIntent('λούνα τρέξε το σενάριο καληνύχτα'),
  { type: 'ha', domain: 'script', service: 'turn_on', target: 'καληνύχτα' });
eq('el: set a scene', B.parseIntent('λούνα βάλε τη σκηνή ταινία'),
  { type: 'ha', domain: 'scene', service: 'turn_on', target: 'ταινία' });
eq('en: run a script', B.parseIntent('run the goodnight script'),
  { type: 'ha', domain: 'script', service: 'turn_on', target: 'goodnight' });
eq('en: activate a scene', B.parseIntent('activate the movie scene'),
  { type: 'ha', domain: 'scene', service: 'turn_on', target: 'movie' });
eq('en: fan on', B.parseIntent('turn on the bedroom fan'),
  { type: 'ha', domain: 'fan', service: 'turn_on', target: 'bedroom' });
eq('en: named switch', B.parseIntent('turn off the coffee machine switch'),
  { type: 'ha', domain: 'switch', service: 'turn_off', target: 'coffee machine' });
eq('en: open the blinds', B.parseIntent('open the kitchen blinds'),
  { type: 'ha', domain: 'cover', service: 'open_cover', target: 'kitchen' });
eq('en: lock the door', B.parseIntent('lock the front door'),
  { type: 'ha', domain: 'lock', service: 'lock', target: 'front' });
eq('normalize keeps an allowed domain', B.normalizeAction({ type: 'ha', domain: 'script', service: 'turn_on', target: 'x' }, NOW),
  { type: 'ha', domain: 'script', service: 'turn_on', target: 'x' });
ok('normalize drops shell_command', B.normalizeAction({ type: 'ha', domain: 'shell_command', service: 'reboot' }, NOW) === null);
ok('normalize drops homeassistant restart', B.normalizeAction(
  { type: 'ha', domain: 'homeassistant', service: 'restart' }, NOW) === null);
ok('normalize rejects a service path', B.normalizeAction(
  { type: 'ha', domain: 'light', service: 'turn_on/../../x' }, NOW) === null);
ok('script confirmation en', /Running the script goodnight/.test(
  B.confirmText({ type: 'ha', domain: 'script', service: 'turn_on', target: 'goodnight' }, NOW, 'en-US')));
ok('script confirmation gr', /Τρέχω το σενάριο goodnight/.test(
  B.confirmText({ type: 'ha', domain: 'script', service: 'turn_on', target: 'goodnight' }, NOW, 'el-GR')));
ok('refusal is spoken', /not allowed/i.test(B.spokenError('not allowed to call shell_command services', 'en-US')));

/* ── Echo timer management (T9) ────────────────────────────────── */
eq('timerList (en)', B.parseIntent('what timers are running', NOW), { type: 'timerList', nearest: false });
eq('timerList nearest (en)', B.parseIntent('how much time is left', NOW), { type: 'timerList', nearest: true });
eq('timerCancel (en)', B.parseIntent('cancel the pasta timer', NOW), { type: 'timerCancel', name: 'pasta' });
eq('timerList (el)', B.parseIntent('ποια χρονόμετρα τρέχουν', NOW), { type: 'timerList', nearest: false });
eq('timerList nearest (el)', B.parseIntent('τι λείπει', NOW), { type: 'timerList', nearest: true });
eq('timerCancel (el)', B.parseIntent('σταμάτα το χρονόμετρο αύτο', NOW), { type: 'timerCancel', name: 'αύτο' });


/* ── Weather (T10) ──────────────────────────────────────────────── */
eq('weather now (en)', B.parseIntent('what\'s the weather', NOW), { type: 'weather', when: 'now' });
eq('weather today (en)', B.parseIntent('weather today', NOW), { type: 'weather', when: 'today' });
eq('weather tomorrow (en)', B.parseIntent('will it rain tomorrow', NOW), { type: 'weather', when: 'tomorrow' });
eq('weather (el)', B.parseIntent('πώς είναι ο καιρός', NOW), { type: 'weather', when: 'now' });
eq('weather tomorrow (el)', B.parseIntent('πόσο ζέχει αύριο', NOW), { type: 'weather', when: 'tomorrow' });


/* ── News briefing (T11) ──────────────────────────────────────── */
eq('news (en)', B.parseIntent('what is the news', NOW), { type: 'news' });
eq('flash briefing (en)', B.parseIntent('flash briefing', NOW), { type: 'news' });
eq('news (el)', B.parseIntent('τι νέα', NOW), { type: 'news' });
ok('news rule no false positive: open google', B.parseIntent('open google', NOW) && B.parseIntent('open google', NOW).type === 'search');


/* ── Routines (T12) ─────────────────────────────────────────────── */
eq('routine morning (en)', B.parseIntent('good morning', NOW), { type: 'routine', name: 'morning' });
eq('routine night (en)', B.parseIntent('good night', NOW), { type: 'routine', name: 'night' });
eq('routine leaving (en)', B.parseIntent('I\'m leaving', NOW), { type: 'routine', name: 'leaving' });
eq('routine morning (el)', B.parseIntent('καλημέρα', NOW), { type: 'routine', name: 'morning' });
eq('routine night (el)', B.parseIntent('καληνύχτα', NOW), { type: 'routine', name: 'night' });
eq('routine leaving (el)', B.parseIntent('φεύγω', NOW), { type: 'routine', name: 'leaving' });
// precedence: existing rules untouched



/* ── Announcements (T13) ──────────────────────────────────────── */
eq('announce (en)', B.parseIntent('announce dinner is ready', NOW), { type: 'announce', message: 'dinner is ready' });
eq('broadcast (en)', B.parseIntent('broadcast I\'ll be late', NOW), { type: 'announce', message: "i'll be late" });
eq('announce (el)', B.parseIntent('ανακοίνωσε τρώμε στις 8', NOW), { type: 'announce', message: 'τρώμε στις 8' });
ok('announce alone is not a local command', B.parseIntent('announce', NOW) === null);
eq('notify rule still works', B.parseIntent('notify me that dinner is ready', NOW), { type: 'notify', title: 'Dinner is ready' });


/* ── Global stop (T14) ─────────────────────────────────────────── */
eq('stop (en)', B.parseIntent('stop', NOW), { type: 'stop' });
eq('stop (el)', B.parseIntent('σταμάτα', NOW), { type: 'stop' });
eq('stop Greek variant', B.parseIntent('στοπ', NOW), { type: 'stop' });
ok('non-exact stop not stop-command (en)', B.parseIntent('stop the music', NOW) === null);


/* ── "countdown" alias for timers (device complaint fix) ──────── */
{
  const a = B.parseIntent('countdown for 5 seconds', NOW);
  eq('countdown for 5 seconds → timer/5s', a && [a.type, a.ms], ['timer', 5000]);
  const b = B.parseIntent('start countdown for 5 seconds', NOW);
  eq('start countdown for 5 seconds → timer/5s', b && [b.type, b.ms], ['timer', 5000]);
  const c = B.parseIntent('a countdown of 10 seconds', NOW);
  eq('a countdown of 10 seconds → timer/10s', c && [c.type, c.ms], ['timer', 10000]);
  const d = B.parseIntent('countdown', NOW);
  ok('bare countdown without duration → not timer', d === null || d.type !== 'timer');
}

/* ── todo: count-based adds ("to add 4 items at once") ──────────── */
{
  const a = B.parseIntent('to add 4 items at once', NOW);
  eq('to add 4 items at once → add/4 items', a && [a.type, a.op, a.item], ['todo', 'add', '4 items']);
  const b = B.parseIntent('to add 4 items a once', NOW);
  eq('to add 4 items a once → add/4 items', b && [b.type, b.op, b.item], ['todo', 'add', '4 items']);
  const c = B.parseIntent('to add 4 items together', NOW);
  eq('to add 4 items together → add/4 items', c && [c.type, c.op, c.item], ['todo', 'add', '4 items']);
  const d = B.parseIntent('to add one item at once', NOW);
  eq('to add one item at once → add/1 item', d && [d.type, d.op, d.item], ['todo', 'add', '1 item']);
  const e = B.parseIntent('to add 4 items to the list at once', NOW);
  eq('to add 4 items to the list at once → add', e && [e.type, e.op], ['todo', 'add']);
  const f = B.parseIntent('to list 4 items a once', NOW);
  eq('to list 4 items a once → items (unchanged)', f && [f.type, f.op], ['todo', 'items']);
}

/* ── Round 2: help / calc / DND / snooze ──────────────────────── */
eq('help (en)', B.parseIntent('help', NOW), { type: 'help' });
eq('help what can you do', B.parseIntent('what can you do', NOW), { type: 'help' });
eq('help (el)', B.parseIntent('τι μπορείς να κάνεις', NOW), { type: 'help' });
eq('help βοήθεια', B.parseIntent('βοήθεια', NOW), { type: 'help' });

eq('calc symbols', B.parseIntent("what's 12 + 8", NOW), { type: 'calc', value: 20, expr: '12 + 8', display: '20' });
eq('calc times word', B.parseIntent('what is 12 times 3', NOW).value, 36);
eq('calc precedence', B.parseIntent('what is 2 + 3 * 4', NOW).value, 14);
eq('calc parens', B.parseIntent('(2 + 3) * 4', NOW).value, 20);
eq('calc percent of', B.parseIntent('50% of 200', NOW).value, 100);
eq('calc number words', B.parseIntent('twelve plus eight', NOW).value, 20);
eq('calc (el)', B.parseIntent('πόσο κάνει 12 επί 3', NOW).value, 36);
eq('calc (el) words', B.parseIntent('πόσο κάνει πέντε συν τρία', NOW).value, 8);
ok('calc div-by-zero rejected', B.parseCalc('10 / 0') === null);
ok('calc non-math rejected', B.parseCalc('remind me in 10 minutes') === null);
ok('calc unknown word rejected', B.parseCalc('12 + apples') === null);

eq('dnd on (en)', B.parseIntent('do not disturb', NOW), { type: 'dnd', on: true });
eq('dnd off (en)', B.parseIntent('turn off do not disturb', NOW), { type: 'dnd', on: false });
eq('dnd mute mic', B.parseIntent('mute the microphone', NOW), { type: 'dnd', on: true });
eq('dnd unmute mic', B.parseIntent('unmute the microphone', NOW), { type: 'dnd', on: false });
eq('dnd on (el)', B.parseIntent('μην ενοχλείς', NOW), { type: 'dnd', on: true });
eq('dnd off (el)', B.parseIntent('άνοιξε το μικρόφωνο', NOW), { type: 'dnd', on: false });

eq('snooze default 9', B.parseIntent('snooze', NOW), { type: 'snooze', minutes: 9 });
eq('snooze for 10', B.parseIntent('snooze for 10 minutes', NOW), { type: 'snooze', minutes: 10 });
eq('snooze (el)', B.parseIntent('αναβολή για 5 λεπτά', NOW), { type: 'snooze', minutes: 5 });

/* ── Round 2: schedule list + named alarm cancel ──────────────── */
eq('alarm list (en)', B.parseIntent('what alarms do I have', NOW), { type: 'scheduleList', kind: 'alarm' });
eq('reminder list (en)', B.parseIntent('what reminders are running', NOW), { type: 'scheduleList', kind: 'reminder' });
eq('alarm list (el)', B.parseIntent('τι ξυπνητήρια έχω', NOW), { type: 'scheduleList', kind: 'alarm' });
eq('reminder list (el)', B.parseIntent('ποιες υπενθυμίσεις έχω', NOW), { type: 'scheduleList', kind: 'reminder' });
eq('cancel named reminder', B.parseIntent('cancel the dentist reminder', NOW), { type: 'timerCancel', name: 'dentist' });
eq('cancel named alarm', B.parseIntent('cancel the wake-up alarm', NOW), { type: 'timerCancel', name: 'wake-up' });
eq('cancel my alarm stays generic', B.parseIntent('cancel my alarm', NOW), { type: 'cancel', kind: 'alarm', all: true });

/* ── Round 2: light dim/colour ────────────────────────────────── */
eq('dim lights (en)', B.parseIntent('dim the kitchen lights to 50%', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: 'kitchen', value: 50 });
eq('light brightness (en)', B.parseIntent('set the bedroom light brightness to 30%', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: 'bedroom', value: 30 });
eq('light colour (en)', B.parseIntent('make the lights red', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: null, color: 'red' });
eq('light colour room (en)', B.parseIntent('turn the kitchen light blue', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: 'kitchen', color: 'blue' });
eq('dim lights (el)', B.parseIntent('χαμήλωσε τα φώτα στην κουζίνα στο 50%', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: 'κουζίνα', value: 50 });
eq('light colour (el)', B.parseIntent('βάλε τα φώτα κόκκινα', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: null, color: 'red' });
eq('phone brightness untouched', B.parseIntent('set brightness to 40%', NOW), { type: 'brightness', value: 0.4 });
eq('plain light on untouched', B.parseIntent('turn on the kitchen lights', NOW),
  { type: 'ha', domain: 'light', service: 'turn_on', target: 'kitchen' });

/* ── Round 2: now playing / shuffle / repeat ──────────────────── */
eq('now playing (en)', B.parseIntent("what's playing", NOW), { type: 'nowPlaying' });
eq('now playing song (en)', B.parseIntent('what song is this', NOW), { type: 'nowPlaying' });
eq('now playing (el)', B.parseIntent('τι παίζει', NOW), { type: 'nowPlaying' });
eq('shuffle on', B.parseIntent('shuffle on', NOW), { type: 'media', op: 'shuffle', on: true });
eq('shuffle off', B.parseIntent('turn shuffle off', NOW), { type: 'media', op: 'shuffle', on: false });
eq('repeat on', B.parseIntent('repeat on', NOW), { type: 'media', op: 'repeat', on: true });
eq('repeat off (el)', B.parseIntent('κλείσε την επανάληψη', NOW), { type: 'media', op: 'repeat', on: false });

/* ── Round 3: item-after-list adds + multi-item split (device complaints) ── */
eq('add suffix (en)', B.parseIntent('add to my shopping list olive oil', NOW),
  { type: 'todo', op: 'add', item: 'olive oil', target: null });
eq('add suffix (en) the list', B.parseIntent('add to the list oat milk', NOW),
  { type: 'todo', op: 'add', item: 'oat milk', target: null });
eq('add multi (en)', B.parseIntent('add milk, eggs and bread to the shopping list', NOW),
  { type: 'todo', op: 'add', items: ['milk', 'eggs', 'bread'], target: null });
eq('add suffix multi (en)', B.parseIntent('add to my list milk and eggs', NOW),
  { type: 'todo', op: 'add', items: ['milk', 'eggs'], target: null });
eq('add suffix (el)', B.parseIntent('πρόσθεσε στη λίστα μου ελαιόλαδο', NOW),
  { type: 'todo', op: 'add', item: 'ελαιόλαδο', target: null });
eq('add suffix (el) αγορών', B.parseIntent('πρόσθεσε στη λίστα αγορών γάλα', NOW),
  { type: 'todo', op: 'add', item: 'γάλα', target: null });
eq('add multi (el)', B.parseIntent('βάλε γάλα, αυγά και ψωμί στη λίστα', NOW),
  { type: 'todo', op: 'add', items: ['γάλα', 'αυγά', 'ψωμί'], target: null });
eq('add suffix multi (el)', B.parseIntent('βάλε στη λίστα γάλα και αυγά', NOW),
  { type: 'todo', op: 'add', items: ['γάλα', 'αυγά'], target: null });

/* ── Round 3: named timer labels ────────────────────────────────── */
eq('timer label before (en)', B.parseIntent('set a pasta timer for 5 minutes', NOW),
  { type: 'timer', ms: 300000, label: 'Pasta' });
eq('timer label for-for (en)', B.parseIntent('set a timer for pasta for 5 minutes', NOW),
  { type: 'timer', ms: 300000, label: 'Pasta' });
eq('timer label to-infinitive (en)', B.parseIntent('set timer for 10 minutes to boil eggs', NOW),
  { type: 'timer', ms: 600000, label: 'Boil eggs' });
eq('timer plain label intact', B.parseIntent('set a timer for 5 minutes', NOW),
  { type: 'timer', ms: 300000, label: 'Timer' });
eq('timer label (el)', B.parseIntent('χρονόμετρο ζυμαρικών για 5 λεπτά', NOW),
  { type: 'timer', ms: 300000, label: 'Ζυμαρικών' });

/* ── Round 4 (Phase A): repeat / timed DND / calendar create ──── */
eq('repeat (en)', B.parseIntent('repeat', NOW), { type: 'repeat' });
eq('repeat that (en)', B.parseIntent('repeat that', NOW), { type: 'repeat' });
eq('say that again (en)', B.parseIntent('say that again', NOW), { type: 'repeat' });
eq('repeat (el)', B.parseIntent('επανάληψε', NOW), { type: 'repeat' });
eq('repeat on stays media', B.parseIntent('repeat on', NOW), { type: 'media', op: 'repeat', on: true });

eq('dnd timed (en)', B.parseIntent('do not disturb for 30 minutes', NOW), { type: 'dnd', on: true, minutes: 30 });
eq('dnd timed hour (en)', B.parseIntent('do not disturb for 1 hour', NOW), { type: 'dnd', on: true, minutes: 60 });
eq('dnd mic timed (en)', B.parseIntent('mute the microphone for 10 minutes', NOW), { type: 'dnd', on: true, minutes: 10 });
eq('dnd timed (el)', B.parseIntent('μην ενοχλείς για 30 λεπτά', NOW), { type: 'dnd', on: true, minutes: 30 });
eq('dnd plain unchanged', B.parseIntent('do not disturb', NOW), { type: 'dnd', on: true });

{
  const a = B.parseIntent('add a dentist appointment to my calendar tomorrow at 10 am', NOW);
  eq('calendarAdd (en) type', a && a.type, 'calendarAdd');
  ok('calendarAdd (en) title', a && /dentist/i.test(a.title), a && a.title);
  ok('calendarAdd (en) tomorrow 10:00', a && new Date(a.atMs).getDate() === 18 && new Date(a.atMs).getHours() === 10, a && String(a.atMs));
  const b = B.parseIntent('add meeting with the team to the calendar on friday at 3 pm', NOW);
  eq('calendarAdd (en) meeting type', b && b.type, 'calendarAdd');
  const c = B.parseIntent('πρόσθεσε ραντεβού οδοντίατρο στο ημερολόγιο αύριο στις 10', NOW);
  eq('calendarAdd (el) type', c && c.type, 'calendarAdd');
  ok('calendarAdd (el) tomorrow 10:00', c && new Date(c.atMs).getDate() === 18 && new Date(c.atMs).getHours() === 10, c && String(c.atMs));
  const d = B.parseIntent('add a dentist appointment to my calendar', NOW);
  eq('calendarAdd needs when', d && d.needWhen, true);
  eq('calendarAdd needWhen type', d && d.type, 'calendarAdd');
  const e = B.parseIntent("what's on my calendar tomorrow", NOW);
  eq('calendar read unchanged', e && e.type, 'calendar');
}

console.log(`\nbrain.test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
