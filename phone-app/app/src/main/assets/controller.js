'use strict';
/* controller.js — turn + execution policy (moved out of index.html by Task 8).
 * Executes local commands via Bridge.*, asks Hermes (streaming protocol) via
 * Bridge.stream/http, and speaks via Bridge.call('speak'). All rendering
 * calls go through the view interface attached by index.html (PALView).
 * Declared as classic-script top-level functions, so callers like
 * PalBridge's `evalInPage("handleUtterance(...)")` still work. */
  // How long to wait for quiet after a wake-tail command before running it.
  // (Was only a `state` property while resetCommandQuiet read the bare name —
  // a ReferenceError that killed every wake-tail turn on-device.)
  const COMMAND_QUIET_MS = 800;
  const state = {
    pendingWhen: null, pendingConfirm: null, lastHa: null, lastUtterance: '',
    haRetried: false, resumeMediaAfterSpeech: false, turnActive: false,
    commandQuietTimer: null, pendingCommandText: null, streamSink: null,
    haEntityCache: { at: 0, entities: null }, wakeFired: false,
    hermesHistory: [], activeHermesProfile: 'root', wakeFiredAt: 0,
    lastHermesLatency: null, ttsPending: 0, speakWatchdog: null, sttPending: false,
    abort: false, lastSpoken: '',
  };
  const DEFAULT_VIEW = {
    appState: 'idle', wakeTurnConsumed: false, wakeLoopOn: false,
    showThinking: () => {},
    tr: (e, en) => String(e || en),
    voiceLang: () => 'en-US',
    setUiPatch: () => {},     // index implements: merge into pal.ui + applyUi()
    setMusicFace: () => {},   // index implements: music clip while idle
    tabyFace: () => {},       // index implements: transient Taby clip by key
    showDisplay: () => {},    // index implements: Echo-Show-style full-screen panel
    closeDisplay: () => {},
  };
  let view = null;
  const VC = () => view || DEFAULT_VIEW;
  function attach(vw) { view = vw; }

    function resetCommandQuiet() {
      clearTimeout(state.commandQuietTimer);
      state.commandQuietTimer = setTimeout(() => {
        state.commandQuietTimer = null;
        const t = state.pendingCommandText;
        state.pendingCommandText = null;
        if (state.turnActive && t) {
          console.log('[Turn] user quiet — running command');
          // Mark the utterance consumed so a late final of the same utterance
          // (the robot answers while it is speaking) is swallowed instead of
          // re-firing the wake loop → double turn.
          VC().wakeTurnConsumed = true;
          handleUtterance(t);
        }
      }, COMMAND_QUIET_MS);
    }

    function startTurn(tail) {
      console.log('[Turn] start' + (tail ? ' tail="' + tail + '"' : ''));
      state.turnActive = true;
      VC().showTranscript('');
      VC().stopWakeLoop();
      const cmd = (tail || '').trim();
      if (cmd) {
        // The user said the command — don't interrupt them if they're still
        // speaking: act once they go quiet or their final lands.
        state.pendingCommandText = cmd;
        resetCommandQuiet();
        return;
      }
      VC().showTranscript('…');
      // Whisper on the LAN hears Greek far better than the Google recognizer,
      // and the audio never leaves the house. Fall back to Google if it is
      // unreachable or hears nothing.
      const vc = VC().voiceCfg();
      const whisperUsable = vc.whisperOn !== false && vc.stt !== 'google' &&
        !!(vc.whisper && String(vc.whisper).trim());   // no URL → no dead air
      if (VC().isNative() && whisperUsable) {
        state.sttPending = true;
        Bridge.call('listen', {
          mode: 'whisper',
          noSpeechMs: vc.whisperNoSpeechMs,
          endMs: vc.whisperEndMs
        }, vc.whisperTimeoutMs)
          .then(() => console.log('[STT] whisper listening'))
          .catch(e => { console.warn('[STT] whisper unavailable:', e); state.sttPending = false; googleListen(); });
        return;
      }
      googleListen();
    }

    function googleListen() {
      if (!state.turnActive || VC().appState === 'speaking') return;
      // "conversation" keeps the recognizer re-arming, so a follow-up sentence
      // or a "…when?" answer doesn't need a second wake word.
      Bridge.call('listen', { mode: 'conversation' }, 10000)
        .then(() => console.log('[STT] google listening'))
        .catch(e => console.warn('[STT] listen failed:', e));
    }

    function endTurn() {
      console.log('[Turn] end (active=' + state.turnActive + ', pending=' + !!state.pendingWhen + ', state.sttPending=' + state.sttPending + ')');
      if (state.commandQuietTimer) { clearTimeout(state.commandQuietTimer); state.commandQuietTimer = null; }
      state.pendingCommandText = null;
      // The confirmation we just spoke pauses whatever it started playing
      // (TTS asks for exclusive audio focus). Resume now that we are quiet.
      if (state.resumeMediaAfterSpeech) {
        state.resumeMediaAfterSpeech = false;
        setTimeout(() => { Bridge.call('media', { op: 'play' }).catch(() => {}); }, 400);
      }
      if (!state.turnActive && !state.pendingWhen) { VC().startWakeLoop(); return; }
      state.turnActive = false;
      state.pendingWhen = null;
      VC().showTranscript('');
      state.wakeFired = false;
      VC().wakeTurnConsumed = false;
      VC().startWakeLoop();
    }

    function handleUtterance(text) {
      text = String(text || '').trim();
      if (!text) return;
      state.lastUtterance = text;
      state.haRetried = false;
      VC().showTranscript(text);
      VC().noteActivity();

      // Completing a "…confirm?" exchange: "add a timer" → "yes".
      // Without this the confirm card only responded to a tap, so a spoken
      // yes fell through to Hermes and the timer never started.
      if (VC().closeDisplay) VC().closeDisplay();   // a new command replaces the info panel

      if (state.pendingConfirm) {
        const yn = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .toLowerCase().replace(/[.!;]/g, '').trim();
        const yes = /^(yes|yeah|yep|yup|ok|okay|sure|affirmative|do it|go ahead|confirm)\b/.test(yn) ||
                    /^(ναι|μαλιστα|ενταξει|οκ|σιγουρα|καντο|καν το|προχωρα)\b/.test(yn);
        const no = /^(no|nope|cancel|stop|forget it|dont)\b/.test(yn) ||
                   /^(οχι|ακυρο|ακυρωσε|ματα|αστο)\b/.test(yn);
        if (yes) {
          const run = state.pendingConfirm;
          state.pendingConfirm = null;
          run();
          return;
        }
        if (no) {
          state.pendingConfirm = null;
          speakLine(VC().tr('Εντάξει, το ακύρωσα.', 'Okay, cancelled.'));
          return;
        }
        state.pendingConfirm = null;          // not a yes/no — treat as a fresh command
      }

      // Completing a "…when?" exchange
      if (state.pendingWhen) {
        const at = PALBrain.parseWhen(text, Date.now()) ||
                   PALBrain.parseWhenGr(text, Date.now());
        if (at) {
          const action = Object.assign({}, state.pendingWhen.partial,
            { type: state.pendingWhen.kind, atMs: at });
          state.pendingWhen = null;
          executeLocal(action);
          return;
        }
        state.pendingWhen = null;              // not a time — treat as a fresh utterance
      }

      let action = null;
      try { action = PALBrain.parseIntent(text, Date.now()); }
      catch (e) { console.error('[Brain] parse error', e); }

      if (action) { executeLocal(action, text); return; }
      askHermes(text);
    }

/* ═══════════════════════════════════════════════════════════════
 Weather — Open-Meteo, keyless. Location from `pal.weather`
 config (LAN panel → /api/config → PalServer.applyConfig),
 resolved via geocoding-api.open-meteo.com and cached 30 days
 in `pal.geo`. ═══════════════════════════════════════════════ */

  function weatherCfg() {
let stored = {};
try { stored = JSON.parse(localStorage.getItem('pal.weather') || '{}'); } catch (e) { /* ignore */ }
return { city: String(stored.city || '').trim() };
  }

  const WX = {
0: { en: 'clear', el: 'Καθαρός' },
1: { en: 'mostly clear', el: 'Ελαφρώς σύννεφα' },
2: { en: 'partly cloudy', el: 'Ελαφρώς σύννεφα' },
3: { en: 'overcast', el: 'Συννεφιά' },
45: { en: 'fog', el: 'Ομίχλη' },
48: { en: 'depositing fog', el: 'Ομίχλη' },
51: { en: 'light rain', el: 'Ασθενής βροχή' },
53: { en: 'rain', el: 'Βροχή' },
55: { en: 'heavy rain', el: 'Έντονη βροχή' },
58: { en: 'drizzle', el: 'Ασθενής βροχή' },
61: { en: 'rain', el: 'Βροχή' },
63: { en: 'moderate rain', el: 'Έντονη βροχή' },
65: { en: 'heavy rain', el: 'Έντονη βροχή' },
66: { en: 'freezing rain', el: 'Γκρίζα βροχή' },
71: { en: 'sleet', el: 'Γκρίζα βροχή' },
73: { en: 'moderate sleet', el: 'Γκρίζα βροχή' },
75: { en: 'heavy sleet', el: 'Γκρίζα βροχή' },
77: { en: 'snow grains', el: 'Αχνά χιόνια' },
80: { en: 'showers', el: 'Μπόρες βροχής' },
81: { en: 'showers', el: 'Βροχή' },
82: { en: 'violent showers', el: 'Έντονες βροχές' },
85: { en: 'snow showers', el: 'Αχνά χιόνια' },
86: { en: 'snow showers', el: 'Χιονόνεφα' },
95: { en: 'thunderstorm', el: 'Καταιγιδα' },
96: { en: 'thunderstorm', el: 'Καταιγιδα' },
99: { en: 'thunderstorm', el: 'Καταιγιδα' },
  };

  function weatherLine(data, when, lang) {
const el = String(lang || '').toLowerCase().startsWith('el');
const cur = data && data.current;
if (!cur) return null;
const cond = (WX[Number(cur.weather_code)] || {})[el ? 'el' : 'en'] || (el ? 'Κατάσταση' : 'State');
const temp = Math.round(Number(cur.temperature_2m) || 0);
const rain = Math.round(Number(cur.precipitation_probability) || 0);
const whenText = when === 'tomorrow' ? (el ? 'Αύριο: ' : 'Tomorrow: ') : '';
const rainText = rain > 30 ? (el ? ', ' + rain + '% βροχή' : ', ' + rain + '% rain') : '';
const tom = data && data.tomorrow;
const suffix = when === 'tomorrow' && tom
  ? (el ? ` (υψηλός ${Math.round(tom.temperature_2m_max || 0)}, χαμηλός ${Math.round(tom.temperature_2m_min || 0)})`
        : ` (high ${Math.round(tom.temperature_2m_max || 0)}, low ${Math.round(tom.temperature_2m_min || 0)})`)
  : '';
return whenText + cond + ', ' + temp + (el ? ' βαθμοί' : '°C') + rainText + suffix + '.';
  }

  async function weatherResolve(city, lang) {
const c = String(city || '').trim();
if (!c) return null;
const lc = c.toLowerCase();
let cached = null;
try { cached = JSON.parse(localStorage.getItem('pal.geo') || '{}'); } catch (e) { /* ignore */ }
if (cached && cached.key === lc && Date.now() - cached.at < 30 * 86400000 && cached.lat) {
  return { lat: cached.lat, lon: cached.lon, label: cached.label || c };
}
try {
  const r = await Bridge.call('http', {
    url: 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(c) +
         '&count=1&language=' + String(lang || '').split('-')[0],
    method: 'GET'
  }, 8000);
  if (r && r.status >= 200 && r.status < 300 && r.body) {
    const g = JSON.parse(r.body);
    const loc = g && g.results && g.results[0];
    if (loc && loc.latitude != null) {
      const out = { lat: loc.latitude, lon: loc.longitude, label: loc.name || c };
      try { localStorage.setItem('pal.geo', JSON.stringify({ key: lc, at: Date.now(), ...out })); } catch (e) { /* ignore */ }
      return out;
    }
  }
} catch (e) { /* geocoding failed — leave cached for later */ }
return null;
  }

  async function fetchWeather(city, when, lang) {
const loc = await weatherResolve(city, lang);
if (!loc) return null;
try {
  const r = await Bridge.call('http', {
    url: 'https://api.open-meteo.com/v1/forecast?latitude=' + loc.lat + '&longitude=' + loc.lon +
         '&current=temperature_2m,weather_code,precipitation_probability&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability&forecast_days=5&timezone=auto&language=' + encodeURIComponent(String(lang || '').split('-')[0]),
    method: 'GET'
  }, 8000);
  if (!r || r.status < 200 || r.status > 299) throw new Error('status ' + (r && r.status));
  const body = JSON.parse(r.body);
  const out = { current: body.current || {}, tomorrow: null, daily: [] };
  const d = body.daily || {};
  const codes = d.weather_code || [];
  out.daily = codes.map((code, i) => ({
    code: code,
    hi: d.temperature_2m_max && d.temperature_2m_max[i],
    lo: d.temperature_2m_min && d.temperature_2m_min[i],
    rain: d.precipitation_probability && d.precipitation_probability[i],
  }));
  out.tomorrow = codes[1] != null
    ? { weather_code: codes[1], temperature_2m_max: d.temperature_2m_max && d.temperature_2m_max[1], temperature_2m_min: d.temperature_2m_min && d.temperature_2m_min[1] }
    : null;
  return out;
} catch (e) {
  return null;
}
  }


  /* ═══════════════════════════════════════════════════════════════
     News briefing (RSS, keyless). Sources: `pal.news` config feeds or the
     default Google News RSS per voice language. ═════════════════════════════ */

  function newsCfg() {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem('pal.news') || '{}'); } catch (e) { /* ignore */ }
    return { feeds: String(stored.feeds || '').trim() };
  }

  const NEWS_DEFAULTS = (lang) => (String(lang || '').toLowerCase().startsWith('el')
    ? ['https://news.google.com/rss?hl=el&gl=GR&ceid=GR:el']
    : ['https://news.google.com/rss']);

  function newsTitles(rssText, n) {
    const limit = Math.max(1, Math.min(n || 5, 10));
    const out = [];
    const re = /<title[^>]*>([^<]*)<\/title>/gi;
    let m, first = true;
    while ((m = re.exec(rssText)) !== null) {
      if (first) { first = false; continue; }  // first <title> is the feed title
      const t = String(m[1] || '').trim()
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
      if (t && !out.includes(t)) out.push(t);
      if (out.length >= limit) break;
    }
    return out;
  }

  function newsLine(titles, lang) {
    const el = String(lang || '').toLowerCase().startsWith('el');
    if (!titles || titles.length === 0) return el ? 'Δεν υπάρχουν νέα.' : 'No news right now.';
    return (el ? 'Διάβασε αυτά τα νέα: ' : 'News headlines: ')
      + titles.map(t => String(t).replace(/\s+/g, ' ').trim()).join('; ') + '.';
  }

  async function fetchNews(lang) {
    const feeds = newsCfg().feeds.split(',').map(f => f.trim()).filter(Boolean);
    const urls = feeds.length ? feeds : NEWS_DEFAULTS(lang);
    try {
      const r = await Bridge.call('http', { url: urls[0], method: 'GET' }, 8000);
      if (!r || r.status < 200 || r.status > 299 || !r.body) return null;
      return r.body;
    } catch (e) { return null; }
  }


  /* ═══════════════════════════════════════════════════════════════
     Web search (DuckDuckGo lite, keyless) — Echo Show style results
     on the display; falls back to the screen-aware task on failure. ═ */
  function decodeEntities(t) {
    return String(t || '')
      .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(parseInt(n, 10)); } catch (e) { return m; } })
      .replace(/&#x([0-9a-fA-F]+);/g, (m, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch (e) { return m; } })
      .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  function stripTags(html) {
    return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  }
  function ddgUrl(href) {
    const h = decodeEntities(String(href || '')).trim();
    if (!h) return '';
    try {
      const u = new URL(h, 'https://duckduckgo.com');
      const uddg = u.searchParams.get('uddg');
      if (uddg) return uddg;
      return u.protocol.startsWith('http') ? u.href : h;
    } catch (e) { return h; }
  }
  function parseSearchResults(html, n) {
    const limit = Math.max(1, Math.min(n || 8, 10));
    const text = String(html || '');
    const links = [];
    const aRx = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = aRx.exec(text)) !== null) {
      const tag = m[0].slice(0, m[0].indexOf('>') + 1);
      if (!/class\s*=\s*['"][^'"]*result-link/.test(tag)) continue;
      const hm = /href\s*=\s*(?:'([^']*)'|"([^"]*)")/.exec(tag);
      const url = ddgUrl((hm && (hm[1] || hm[2])) || '');
      const title = stripTags(m[1]);
      if (title && url) links.push({ title: title, url: url });
    }
    const snips = [];
    const sRx = /class\s*=\s*['"][^'"]*result-snippet[^>]*>([\s\S]*?)<\/(?:td|a|span|div)>/gi;
    while ((m = sRx.exec(text)) !== null) snips.push(stripTags(m[1]));
    const seen = new Set();
    const out = [];
    for (let i = 0; i < links.length && out.length < limit; i++) {
      if (seen.has(links[i].url)) continue;
      seen.add(links[i].url);
      let domain = '';
      try { domain = new URL(links[i].url).hostname; } catch (e) { /* keep raw */ }
      out.push({ title: links[i].title, url: links[i].url, domain: domain, snippet: snips[i] || '' });
    }
    return out;
  }
  async function fetchSearchResults(q) {
    try {
      const r = await Bridge.call('http', {
        url: 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(q), method: 'GET'
      }, 8000);
      if (!r || r.status < 200 || r.status > 299 || !r.body) return [];
      return parseSearchResults(r.body, 8);
    } catch (e) { return []; }
  }


  /* ═══════════════════════════════════════════════════════════════
     Routines — built-in presets for "good morning" / "good night" /
     "I'm leaving", overridable per-routine via `pal.routines` config
     (step types: speak | weather | news | calendar | todos | ha_scene |
     notify; `value` = spoken text / entity name). ═════════════════════════════ */

  function routineCfg() {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem('pal.routines') || '{}'); } catch (e) { /* ignore */ }
    return { routines: stored.routines || {} };
  }

  const DEFAULT_ROUTINES = {
    morning: [
      { type: 'speak', value: '' },
      { type: 'weather' },
      { type: 'calendar' },
      { type: 'todos' },
    ],
    night: [
      { type: 'speak', value: '' },
    ],
    leaving: [
      { type: 'ha_scene', value: '' },
      { type: 'notify', value: '' },
    ],
  };

  function routineSteps(name, cfg) {
    const key = String(name || '').toLowerCase();
    if (!(key in DEFAULT_ROUTINES)) return null;
    const routines = cfg && cfg.routines;
    const override = routines && Array.isArray(routines[key]) ? routines[key] : null;
    return (override || DEFAULT_ROUTINES[key])
      .filter(s => s && s.type && ['speak', 'weather', 'news', 'calendar', 'todos', 'ha_scene', 'notify'].includes(s.type))
      .map(s => ({ type: s.type, value: String(s.value || '').trim() }));
  }

  async function runRoutine(name) {
    const steps = routineSteps(name, routineCfg());
    if (!steps) return;
    const lang = VC().voiceLang();
    VC().showCard('list', name + (lang.startsWith('el') ? ' Ρουτίνα…' : ' Routine…'));
    for (const step of steps) {
      if (state.abort) return;
      try {
        switch (step.type) {
          case 'speak': if (step.value) speakLine(step.value); break;
          case 'weather': {
            const d = await fetchWeather(weatherCfg().city, 'now', lang);
            const l = d ? weatherLine(d, 'now', lang) : null;
            if (l) speakLine(l);
            break;
          }
          case 'news': {
            const rss = await fetchNews(lang);
            const l = newsLine(rss ? newsTitles(rss, 5) : [], lang);
            speakLine(l);
            break;
          }
          case 'calendar': {
            const r = await Bridge.call('ha', { action: 'calendar', startDay: 0, days: 1, target: '' }, 15000);
            const l = calendarText(r, lang);
            if (l) speakLine(l);
            break;
          }
          case 'todos': {
            const r = await Bridge.call('ha', { action: 'todo', op: 'items', target: '' }, 15000);
            const l = todoText(r, lang);
            if (l) speakLine(l);
            break;
          }
          case 'ha_scene': {
            if (!step.value) break;
            const r = await Bridge.call('ha', { action: 'call', domain: 'scene', service: 'turn_on', target: step.value }, 15000);
            const ok = !r || !r.error;
            speakLine(ok
              ? VC().tr('Έχω ενεργοποιήσει το σενάριο ' + step.value + '.', 'Enabled the ' + step.value + ' scene.')
              : VC().tr('Δεν ήταν δυνατό να ενεργοποιήσω το σενάριο ' + step.value + '.', "Couldn't enable the " + step.value + ' scene.'));
            break;
          }
          case 'notify': {
            if (!step.value) break;
            await Bridge.call('notify', { title: step.value, message: step.value }, 15000);
            break;
          }
        }
      } catch (e) {
        console.warn('[Routine] step', step.type, 'failed:', e);
        // A failed step (e.g. no weather configured) — Echo routines keep going.
      }
    }
  }


  // Spoken line when a timer/alarm/reminder fires — before this the finish was
  // a ~4 s beep and a line of caption text nobody heard.
  function alertDoneText(ev, lang) {
    const el = String(lang || '').toLowerCase().startsWith('el');
    const title = (ev && ev.title) || '';
    if (ev && ev.kind === 'timer') {
      return el
        ? 'Το χρονόμετρό σου τελείωσε' + (title ? ': ' + title : '') + '.'
        : 'Your timer' + (title ? ' "' + title + '"' : '') + ' is finished.';
    }
    if (ev && ev.kind === 'alarm') {
      return el
        ? 'Το ξυπνητήρι χτύπησε' + (title ? ': ' + title : '') + '.'
        : 'Alarm going off' + (title ? ': ' + title : '') + '.';
    }
    return el
      ? 'Υπενθύμιση' + (title ? ': ' + title : '') + '.'
      : 'Reminder' + (title ? ': ' + title : '') + '.';
  }

  function onAlert(ev) {
    if (!ev || !ev.title) return;
    if (VC().showDisplay) {
      VC().showDisplay({ kind: 'timerDone', label: ev.title, alertKind: ev.kind || 'reminder' });
    }
    speakLine(alertDoneText(ev, VC().voiceLang()));
  }

  function abortAll() {
    state.abort = true;
    state.pendingWhen = null;
    state.pendingConfirm = null;
    state.pendingCommandText = null;
    if (state.commandQuietTimer) { clearTimeout(state.commandQuietTimer); state.commandQuietTimer = null; }
    if (state.streamSink) state.streamSink = null;
    Bridge.call('stopSpeak', {}, 3000).catch(() => {});
    Bridge.call('stopAlert', {}, 3000).catch(() => {});   // silence a ringing alarm/timer too
    Bridge.call('stopListen', {}, 5000).catch(() => {});
    VC().showThinking('');
    if (VC().appState === 'speaking') VC().setState('idle');
  }

  async function executeLocal(action, text, opts) {
      const silent = !!(opts && opts.silent);
      const confirmed = !!(opts && opts.confirmed);
      const saidText = String(text || '');
      if (action.needWhen) {
        state.pendingWhen = { kind: action.type, partial: action.partial || {} };
        speakLine(PALBrain.askWhenText(action.type, VC().voiceLang()));
        return;
      }

      // Risk-based confirmation: destructive actions need a yes/no tap unless
      // confirmLevel is 'none' (or already confirmed). Timers start on the
      // phrase itself — a countdown timer is low-risk; its alert notifies.
      const DESTRUCTIVE = new Set(['reminder', 'alarm', 'cancel']);
      // Read-only answers never confirm, whatever the level. Snooze/DND are
      // exempt too: both are immediate-response and time-sensitive (a ringing
      // alarm, closing the mic) — gating them behind a yes/no card defeats them.
      const READONLY = new Set(['time', 'date', 'battery', 'timerList', 'scheduleList',
        'weather', 'news', 'stop', 'help', 'calc', 'nowPlaying', 'snooze', 'dnd', 'search', 'repeat']);
      const level = VC().uiCfg().confirmLevel;
      const readOnly = READONLY.has(action.type) ||
        (action.type === 'ha' && action.service === 'state') ||
        (action.type === 'todo' && action.op === 'items');
      // Security-sensitive HA calls always confirm (unless the owner opted out
      // with level 'none'): unlocking/locking and moving covers/garages by
      // voice should never happen on a stray "unlock..." that wasn't meant so.
      const securitySensitive = action.type === 'ha' && action.service !== 'state' &&
        (action.domain === 'lock' || action.domain === 'cover');
      const needsConfirm = !confirmed && !readOnly &&
        (level === 'all' ||
         (level !== 'none' && DESTRUCTIVE.has(action.type)) ||
         (level !== 'none' && securitySensitive));
      if (needsConfirm) {
        const trEl = PALBrain.confirmText(action, Date.now(), VC().voiceLang());
        const run = () => executeLocal(action, saidText, { silent, confirmed: true });
        state.pendingConfirm = run;
        VC().showCard(action.type, trEl.replace(/\.$/, '') + '?', 'warn', () => {
          state.pendingConfirm = null;
          run();
        });
        return;
      }

      let call = null;
      switch (action.type) {
        case 'reminder':   call = Bridge.call('reminder', { title: action.title, message: action.message, atMs: action.atMs }, 15000); break;
        case 'alarm':      call = Bridge.call('alarm', { title: action.label, message: action.label, atMs: action.atMs }, 15000); break;
        case 'timer':      call = Bridge.call('timer', { title: action.label, message: action.label, ms: action.ms }, 15000); break;
        case 'cancel':     call = Bridge.call('cancel', { kind: action.all ? 'all' : action.kind }, 10000); break;
        case 'torch':      call = Bridge.call('torch', { on: action.on }); break;
        case 'ha': {
          // Home Assistant: state queries are read-only; everything else is a service call.
          call = action.service === 'state'
            ? Bridge.call('ha', { action: 'state', domain: action.domain || 'light',
                                  target: action.target || '' }, 15000)
            : Bridge.call('ha', {
              action: 'call',
              domain: action.domain || 'light',
              service: action.service || 'turn_on',
              target: action.target || '',
              value: action.value
            }, 15000);
          break;
        }
        case 'todo':       call = runTodoAction(action); break;
        case 'calendar':   call = Bridge.call('ha', { action: 'calendar', startDay: action.startDay || 0,
                                                     days: action.days || 1, target: action.target || '' }, 15000); break;
        case 'brightness': call = Bridge.call('brightness', { value: action.value, op: action.op }); break;
        case 'volume':     call = Bridge.call('volume', { value: action.value, op: action.op, stream: action.stream }); break;
        case 'openApp': {
          call = Bridge.call('openApp', { query: action.query });
          // "open Spotify and play" → after opening the app, start media playback.
          if (saidText && /\bplay\b|πα[ίι]ξε|β[άα]λε/.test(saidText)) {
            state.resumeMediaAfterSpeech = true;
            call = call.then(() => new Promise(r => setTimeout(r, 2500)))
              .then(() => Bridge.call('media', { op: 'play' }));
          }
          break;
        }
        case 'settings':   call = Bridge.call('settings', { panel: action.panel }); break;
        case 'battery':    call = Bridge.call('battery', {}); break;
        case 'dial':       call = Bridge.call('dial', { number: action.number, contact: action.contact }); break;
        case 'search': {
          if (action.query && action.query.trim()) {
            // Echo Show style: real web results on the display, top one spoken.
            const results = await fetchSearchResults(action.query);
            if (results && results.length) {
              if (!silent) {
                const top = results[0];
                speakLine(VC().tr('Κορυφαίο αποτέλεσμα: ' + top.title + (top.snippet ? ' — ' + top.snippet : ''),
                                  'Top result: ' + top.title + (top.snippet ? ' — ' + top.snippet : '')));
              }
              if (VC().showDisplay) VC().showDisplay({ kind: 'search', query: action.query, results: results });
              break;
            }
            action._screenAware = true;
            call = runScreenAwareTask(action, saidText);
            break;
          }
          // "use google" / "open google" with no query → open Google homepage.
          call = Bridge.call('url', { url: 'https://google.com' });
          break;
        }
        case 'youtube':
          if (action.query && action.query.trim()) {
            action._screenAware = true;
            call = runScreenAwareTask(action, saidText);
            break;
          }
          if (action.play !== false) state.resumeMediaAfterSpeech = true;
          call = Bridge.call('youtube', { query: action.query, play: action.play !== false });
          break;
        case 'navigate':   call = Bridge.call('navigate', { query: action.query }); break;
        case 'url':        call = Bridge.call('url', { url: action.url }); break;
        case 'media':      call = Bridge.call('media', { op: action.op, on: action.on }); break;
        case 'nowPlaying': call = Bridge.call('media', { op: 'status' }); break;
        case 'snooze':     call = Bridge.call('snooze', { minutes: action.minutes || 9 }, 15000); break;
        case 'dnd': {
          // Echo's mute button, by voice: closes the mic (wake off → sleeping).
          // call stays null → the generic line below speaks the confirmation.
          // With minutes, index.html re-enables wake at dndUntil (🌙 chip).
          if (VC().setUiPatch) {
            VC().setUiPatch({
              wake: action.on ? false : true,
              dndUntil: action.on && action.minutes ? Date.now() + action.minutes * 60000 : 0,
            });
          }
          break;
        }
        case 'repeat': {
          if (!silent) {
            speakLine(state.lastSpoken ||
              VC().tr('Δεν είπα τίποτα ακόμη.', "I haven't said anything yet."));
          }
          break;
        }
        case 'calendarAdd':
          call = Bridge.call('ha', { action: 'calendar_create', summary: action.title || '',
                                     startMs: action.atMs || 0,
                                     endMs: action.endMs || ((action.atMs || 0) + 3600000),
                                     target: '' }, 15000);
          break;
        // Music: honour the app the user named. Generic "play music" opens a
        // music app and resumes; an explicit "on YouTube" searches and plays a
        // result instead of parking on the home screen.
        case 'music': {
          // "play despacito" / "play despacito on spotify" names a song: search
          // inside the named app and tap the result, don't switch apps.
          if (action.query) {
            action._screenAware = true;
            call = runScreenAwareTask(action, saidText);
            break;
          }
          if (action.app === 'youtube') {
            call = Bridge.call('youtube', { query: 'music', play: true });
            break;
          }
          const primary = action.app === 'spotify' ? 'Spotify' : 'YT Music';
          let openCall = Bridge.call('openApp', { query: primary });
          if (action.app === 'spotify') {
            openCall = openCall.catch(() => Bridge.call('openApp', { query: 'YT Music' }));
          }
          // Nothing installed / nothing to resume → fall back to a YouTube
          // search that actually starts playing.
          state.resumeMediaAfterSpeech = true;
          call = openCall
            .then(() => new Promise(r => setTimeout(r, 2600)))
            .then(() => Bridge.call('media', { op: 'play' }))
            .then(() => new Promise(r => setTimeout(r, 1200)))
            .then(() => Bridge.call('media', { op: 'play' }))
            .catch(() => Bridge.call('youtube', { query: 'music', play: true }));
          break;
        }
        case 'notify':     call = Bridge.call('notify', { title: action.title, message: action.title }); break;
      case 'help': {
        const elH = String(VC().voiceLang() || '').toLowerCase().startsWith('el');
        const items = elH ? [
          '«βάλε χρονόμετρο ζυμαρικών για 5 λεπτά»',
          '«τι ξυπνητήρια έχω» · «αναβολή»',
          '«τι καιρό κάνει αύριο»',
          '«κλείσε τα φώτα στην κουζίνα» · «χαμήλωσέ τα στο 50%»',
          '«πρόσθεσε γάλα στη λίστα» · «τι έχω στη λίστα»',
          '«πρόσθεσε ραντεβού στο ημερολόγιο αύριο στις 10»',
          '«τι παίζει» · «βάλε ανακάτεμα»',
          '«τι νέα υπάρχουν»',
          '«καλημέρα» · «καληνύχτα» · «φεύγω»',
          '«μην ενοχλείς για 30 λεπτά»',
          '«επανάληψε»',
        ] : [
          '"set a pasta timer for 5 minutes"',
          '"what alarms do I have" · "snooze"',
          '"what\'s the weather tomorrow"',
          '"turn off the kitchen lights" · "dim them to 50%"',
          '"add milk to my list" · "what\'s on my list"',
          '"add a dentist appointment to my calendar tomorrow at 10"',
          '"what\'s playing" · "shuffle on"',
          '"what\'s the news"',
          '"good morning" · "good night" · "I\'m leaving"',
          '"do not disturb for 30 minutes"',
          '"repeat"',
        ];
        if (VC().showDisplay) {
          VC().showDisplay({
            kind: 'list', icon: '❓',
            title: elH ? 'Τι μπορώ να κάνω' : 'What I can do',
            items: items,
          });
        }
        if (!silent) speakLine(PALBrain.confirmText(action, Date.now(), VC().voiceLang()));
        break;
      }
      case 'news': {
        const voice = VC().voiceLang();
        const rss = await fetchNews(voice);
        const titles = rss ? newsTitles(rss, 10) : [];
        const line = newsLine(titles.slice(0, 5), voice);
        speakLine(line);
        VC().showCard('list', line);
        if (VC().showDisplay) VC().showDisplay({
          kind: 'list', icon: '📰',
          title: String(voice).toLowerCase().startsWith('el') ? 'Νέα' : 'News',
          items: titles,
        });
        break;
      }
      case 'routine': {
        await runRoutine(action.name || '');
        break;
      }
      case 'weather': {
        const voice = VC().voiceLang();
        const data = await fetchWeather(weatherCfg().city, action.when, voice);
        const line = data ? weatherLine(data, action.when, voice) : null;
        if (line) speakLine(line);
        else speakLine(VC().tr('Δεν μπορώ να φτάσω τον καιρό τώρα — έλεγξε τη σύνδεση.', "I can't reach the weather right now — check your connection."));
        if (line && data && VC().showDisplay) {
          const elW = String(voice).toLowerCase().startsWith('el');
          const cur = data.current || {};
          const codeW = Number(cur.weather_code);
          VC().showDisplay({
            kind: 'weather',
            city: weatherCfg().city,
            temp: Math.round(Number(cur.temperature_2m) || 0),
            code: codeW,
            cond: (WX[codeW] || {})[elW ? 'el' : 'en'] || '',
            daily: data.daily || [],
          });
        }
        break;
      }
      case 'stop': {
        abortAll();
        break;
      }
      case 'announce': {
        const msg = String(action.message || '').trim();
        if (msg) {
          speakLine(msg);
          await Bridge.call('notify', { title: msg, message: msg }, 15000);
        }
        break;
      }
      case 'timerList': {
          const r = await Bridge.call('timerList', {}, 15000);
          const langT = VC().voiceLang();
          const line = timerListText(r && r.items, Date.now(), langT, action.nearest);
          if (!silent) { speakLine(line); VC().showCard('list', line); }
          if (VC().showDisplay) {
            const elT = String(langT).toLowerCase().startsWith('el');
            const its = (r && r.items || []).filter(i => i.remainingMs > 0 && (i.kind === 'timer' || !i.kind));
            VC().showDisplay({
              kind: 'list', icon: '⏲',
              title: elT ? 'Χρονόμετρα' : 'Timers',
              items: its.map(i => i.title + ' — ' + remainingText(i.remainingMs, langT)),
            });
          }
          break;
        }
        case 'scheduleList': {
          const r = await Bridge.call('timerList', {}, 15000);
          const langS = VC().voiceLang();
          const line = scheduleListText(r && r.items, action.kind, Date.now(), langS);
          if (!silent) { speakLine(line); VC().showCard('list', line); }
          if (VC().showDisplay) {
            const elS = String(langS).toLowerCase().startsWith('el');
            const its = (r && r.items || []).filter(i => i.remainingMs > 0 && i.kind === action.kind)
              .sort((a, b) => a.atMs - b.atMs);
            VC().showDisplay({
              kind: 'list', icon: action.kind === 'reminder' ? '⏰' : '🔔',
              title: action.kind === 'reminder' ? (elS ? 'Υπενθυμίσεις' : 'Reminders') : (elS ? 'Ξυπνητήρια' : 'Alarms'),
              items: its.map(i => i.title + ' — ' + remainingText(i.remainingMs, langS)),
            });
          }
          break;
        }
        case 'timerCancel': {
          const r = await Bridge.call('timerCancel', { name: String(action.name || '') }, 15000);
          if (!silent) speakLine(r && r.cancelled
            ? VC().tr('Έκλεισα το χρονόμετρό σου: ' + (r.title || ''), 'Cancelled your timer: ' + (r.title || ''))
            : VC().tr('Δεν βρέθηκε κανένα αντίστοιχο χρονόμετρο.', 'No matching timer found.'));
          break;
        }
        default: break;
      }

      // Preview exactly what was understood, before anything is executed.
      VC().showCard(action.type, PALBrain.confirmText(action, Date.now(), VC().voiceLang()));

      if (!call) {
        // Cases that already spoke their line above (weather/news/timers/…)
        // must not get a second generic confirmation spoken over it.
        const SPOKE_IN_CASE = new Set(['news', 'weather', 'timerList', 'scheduleList', 'routine', 'announce', 'stop', 'search', 'help', 'repeat']);
        if (!silent && !SPOKE_IN_CASE.has(action.type)) speakLine(PALBrain.confirmText(action, Date.now(), VC().voiceLang()));
        else endTurn();
        return;
      }
      call.then(res => {
        let line;
        if (action.type === 'battery') {
          line = res.percent >= 0
            ? VC().tr(`Η μπαταρία είναι ${res.percent} τοις εκατό${res.charging ? ', φορτίζει' : ''}.`,
                 `Battery is ${res.percent} percent${res.charging ? ', charging' : ''}.`)
            : PALBrain.confirmText(action, Date.now(), VC().voiceLang());
        } else if (action.type === 'youtube' && action.play !== false && action.query && res && res.playing === false) {
          line = VC().tr('Άνοιξα το YouTube αλλά δεν βρήκα «' + action.query + '» να το παίξω.',
                    "I opened YouTube but couldn't get \"" + action.query + '\" to play.');
        } else if (action.type === 'music' && action.query && res && res.playing === false) {
          // Don't claim it is playing when the result row never got tapped.
          line = VC().tr('Άνοιξα το Spotify αλλά δεν βρήκα «' + action.query + '».',
                    "I opened Spotify but couldn't start \"" + action.query + '\".');
        } else if (action.type === 'cancel') {
          line = res.cancelled
            ? PALBrain.confirmText(action, Date.now(), VC().voiceLang())
            : VC().tr('Δεν υπήρχε κάτι να ακυρώσω.', 'There was nothing to cancel.');
        } else if (action.type === 'nowPlaying') {
          line = nowPlayingText(res, VC().voiceLang());
        } else if (action.type === 'ha' && action.service === 'state') {
          line = PALBrain.haStateText(res, VC().voiceLang());
        } else if (action.type === 'todo') {
          line = todoText(res, VC().voiceLang());
        } else if (action.type === 'calendarAdd') {
          line = (res && res.created)
            ? VC().tr('Πρόσθεσα «' + (action.title || '') + '» στο ημερολόγιο ' + PALBrain.friendlyWhen(action.atMs, Date.now()) + '.',
                      'Added "' + (action.title || '') + '" to your calendar ' + PALBrain.friendlyWhen(action.atMs, Date.now()) + '.')
            : PALBrain.confirmText(action, Date.now(), VC().voiceLang());
        } else if (action.type === 'calendar') {
          line = calendarText(res, VC().voiceLang());
        } else if (action._screenAware) {
          // Hermes already spoke its line inside runScreenAwareTask; card only.
          line = PALBrain.confirmText(action, Date.now(), VC().voiceLang());
        } else {
          line = PALBrain.confirmText(action, Date.now(), VC().voiceLang());
        }
        if (action.type === 'reminder' || action.type === 'alarm' || action.type === 'timer') {
          if (res && res.notificationsEnabled === false) {
            line += VC().tr(' Οι ειδοποιήσεις είναι κλειστές — άνοιξέ τες για να το δεις.',
                       ' Notifications are off, so turn them on for this app.');
          }
        }
        VC().showCard(action.type, line, 'ok');
        // Echo-Show display panels for content worth seeing full-screen.
        if (VC().showDisplay) {
          const elD = String(VC().voiceLang() || '').toLowerCase().startsWith('el');
          if (action.type === 'todo' && res && (res.addedItems || res.items)) {
            VC().showDisplay({
              kind: 'list', icon: '🛒',
              title: res.name || (elD ? 'Λίστα αγορών' : 'Shopping list'),
              items: res.addedItems || res.items,
            });
          } else if (action.type === 'calendar' && res && res.events) {
            VC().showDisplay({
              kind: 'calendar',
              title: elD ? 'Ημερολόγιο' : 'Calendar',
              events: res.events,
            });
          } else if (action.type === 'nowPlaying' && res && res.title) {
            VC().showDisplay(Object.assign({ kind: 'music' }, res));
          } else if (action.type === 'timer' && res) {
            VC().showDisplay({
              kind: 'timer', label: action.label || 'Timer',
              atMs: res.atMs || (Date.now() + (action.ms || 0)),
              startMs: Date.now(),
            });
          }
        }
        // Music face (Taby Auto): she keeps the music clip while idle.
        if (VC().setMusicFace) {
          if (action.type === 'media') {
            VC().setMusicFace(!(action.op === 'pause' || action.op === 'stop'));
          } else if (action.type === 'music' || action.type === 'youtube') {
            VC().setMusicFace(true);
          } else if (action.type === 'nowPlaying' && res && res.state === 'playing') {
            VC().setMusicFace(true);
          }
        }
        if (action.type === 'ha' && action.service !== 'state') {
          state.lastHa = { domain: action.domain || 'light', target: action.target || null, at: Date.now() };
        }
        if (silent) { console.log('[Action] ' + action.type + ' → ' + line); endTurn(); }
        else if (!action._screenAware) speakLine(line);
      }).catch(async err => {
        console.warn('[Action] failed:', action.type, err);
        const full = VC().tr('Δεν τα κατάφερα', "I couldn't do that") +
          (err && err.error ? ' — ' + err.error : '.');
        VC().showCard(action.type, full, 'err');
        // One-shot failure feedback: retry through Hermes with the known
        // entity list instead of a dead-end error.
        const noMatch = err && /^no \w+ matched/i.test(err.error || '');
        if (action.type === 'ha' && noMatch && !state.haRetried) {
          state.haRetried = true;
          try {
            const entities = await haContextEntities();
            const names = (entities || []).filter(e => e.domain === (action.domain || 'light'))
              .map(e => e.name).slice(0, 12);
            if (names.length) {
              await askHermes(state.lastUtterance, {
                note: 'Your last @@ACTION failed: "' + err.error + '". The person\'s words are unchanged. ' +
                      'Known ' + (action.domain || 'light') + ' entities: ' + names.join(', ') + '. ' +
                      'Reply with one short spoken sentence asking which one they meant (or pick the obvious one) and include a corrected @@ACTION with an exact target.'
              });
              return;
            }
          } catch (e) { /* fall through to plain error */ }
        }
        // Accessibility service not running → tell the user how to enable it.
        if (action._screenAware && err && /accessibility|not running/i.test(err.error || '')) {
          speakLine(VC().tr('Ενεργοποίησε το PAL9000 στις Ρυθμίσεις › Πρόσβαση για να ελέγχω τις εφαρμογές στην οθόνη.',
                       'Enable PAL9000 in Settings › Accessibility to control apps on screen.'));
          return;
        }
        const spoken = PALBrain.spokenError(err && err.error, VC().voiceLang());
        speakLine(spoken || full);
      });
    }

    // HA entity snapshot for the LLM's eyes. 60 s JS cache mirrors the
    // native cache; a failed fetch backs off 30 s and just means "no context".
    async function haContextEntities() {
      if (state.haEntityCache.entities && Date.now() - state.haEntityCache.at < 60000) return state.haEntityCache.entities;
      if (!state.haEntityCache.entities && Date.now() - state.haEntityCache.at < 30000) return null;
      try {
        const r = await Bridge.call('ha', { action: 'states' }, 6000);
        state.haEntityCache = { at: Date.now(), entities: (r && r.entities) || [] };
      } catch (e) {
        // Fresh `at` arms the gates above: no snapshot → 30 s retry backoff;
        // a stale snapshot is served for a full 60 s instead of refetched every turn.
        state.haEntityCache = { at: Date.now(), entities: state.haEntityCache.entities || null };
        console.warn('[HA] entity context unavailable:', e && e.error);
      }
      return state.haEntityCache.entities;
    }

    // Precise remaining time: 90 s is "1 minute 30 seconds left", not "2 minutes".
    function remainingText(ms, lang) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      const s = Math.max(0, Math.round(ms / 1000));
      if (s < 60) return el
        ? (s === 1 ? '1 δευτερόλεπτο απομένει' : s + ' δευτερόλεπτα απομένουν')
        : (s === 1 ? '1 second left' : s + ' seconds left');
      const m = Math.floor(s / 60), rs = s % 60;
      if (el) {
        const mp = m === 1 ? '1 λεπτό' : m + ' λεπτά';
        if (!rs) return mp + (m === 1 ? ' απομένει' : ' απομένουν');
        return mp + ' ' + rs + (rs === 1 ? ' δευτερόλεπτο' : ' δευτερόλεπτα') + ' απομένουν';
      }
      const mp = m === 1 ? '1 minute' : m + ' minutes';
      return rs ? mp + ' ' + rs + (rs === 1 ? ' second' : ' seconds') + ' left' : mp + ' left';
    }

    function timerListText(items, nowMs, lang, nearest) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      const arr = (items || []).filter(i => i.remainingMs > 0 && (i.kind === 'timer' || !i.kind));
      if (arr.length === 0) return el ? 'Δεν τρέχει κανένα χρονόμετρο.' : 'No timers are running.';
      const show = nearest ? [arr.reduce((a, b) => (a.remainingMs < b.remainingMs ? a : b))] : arr;
      return show.map(i => i.title + ', ' + remainingText(i.remainingMs, lang)).join(' — ') + '.';
    }

    // "what alarms/reminders do I have" — same bridge data, filtered by kind.
    function scheduleListText(items, kind, nowMs, lang) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      const arr = (items || [])
        .filter(i => i.remainingMs > 0 && i.kind === kind)
        .sort((a, b) => a.atMs - b.atMs);
      if (arr.length === 0) return el
        ? (kind === 'reminder' ? 'Δεν έχεις υπενθυμίσεις.' : 'Δεν έχεις ξυπνητήρια.')
        : (kind === 'reminder' ? 'You have no reminders.' : 'You have no alarms set.');
      const when = (atMs) => {
        const diff = atMs - nowMs;
        if (diff > 0 && diff < 3 * 36e5) {
          const s = Math.round(diff / 1000);
          if (s < 60) return el ? 'σε ' + s + (s === 1 ? ' δευτερόλεπτο' : ' δευτερόλεπτα')
                                : 'in ' + s + (s === 1 ? ' second' : ' seconds');
          const m = Math.round(s / 60);
          return el ? 'σε ' + m + (m === 1 ? ' λεπτό' : ' λεπτά')
                    : 'in ' + m + (m === 1 ? ' minute' : ' minutes');
        }
        const d = new Date(atMs);
        const time = d.toLocaleTimeString(el ? 'el-GR' : [],
          { hour: '2-digit', minute: '2-digit', hour12: false });
        const sameDay = d.toDateString() === new Date(nowMs).toDateString();
        return (sameDay ? (el ? 'σήμερα στις ' : 'today at ')
                        : (el ? 'αύριο στις ' : 'tomorrow at ')) + time;
      };
      const shown = arr.slice(0, 6);
      const tail = arr.length > shown.length
        ? (el ? ' και άλλα ' + (arr.length - shown.length) : ' and ' + (arr.length - shown.length) + ' more')
        : '';
      return shown.map(i => i.title + ', ' + when(i.atMs)).join('; ') + tail + '.';
    }

    // Bridge "media status" → one spoken line.
    function nowPlayingText(res, lang) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      const title = res && String(res.title || '').trim();
      const artist = res && String(res.artist || '').trim();
      const state = res && res.state;
      if (!title || state === 'stopped' || state === 'unknown') {
        return el ? 'Δεν παίζει τίποτα αυτή τη στιγμή.' : 'Nothing is playing right now.';
      }
      const what = title + (artist ? (el ? ' — ' + artist : ' by ' + artist) : '');
      let line = state === 'paused'
        ? (el ? 'Είναι σε παύση: ' + what + '.' : '"' + what + '" is paused.')
        : (el ? 'Παίζει: ' + what + '.' : 'Playing "' + what + '".');
      if (res.shuffle) line += el ? ' Το ανακάτεμα είναι ανοιχτό.' : ' Shuffle is on.';
      if (res.repeat) line += el ? ' Η επανάληψη είναι ανοιχτή.' : ' Repeat is on.';
      return line;
    }

    async function runTodoAction(action) {
      const op = action.op || 'items';
      if (op === 'add') {
        // Multi-item adds ("milk, eggs and bread") — one HA call per item.
        const items = (action.items && action.items.length) ? action.items
          : (action.item ? [action.item] : ['']);
        let last = null;
        for (const it of items) {
          last = await Bridge.call('ha', { action: 'todo', op: 'add', item: it,
                                           target: action.target || '' }, 15000);
        }
        if (last && items.length > 1) {
          last = Object.assign({}, last, { addedItems: items, item: items.join(', ') });
        }
        return last;
      }
      if (op === 'remove' || op === 'clear') {
        return Bridge.call('ha', { action: 'todo', op: op, item: action.item || '',
                                   target: action.target || '' }, 15000);
      }
      const r = await Bridge.call('ha', { action: 'todo', op: 'items', target: action.target || '' }, 15000);
      if (op !== 'send') return r;
      const el = String(VC().voiceLang() || '').toLowerCase().startsWith('el');
      const items = (r && r.items) || [];
      const name = (r && r.name) || (el ? 'Λίστα' : 'List');
      const body = items.length
        ? items.map(x => '• ' + x).join('\n')
        : (el ? 'Η λίστα είναι άδεια.' : 'The list is empty.');
      // On-screen display too — the user sees the list while the robot reads it out.
      VC().showCard('list', body);
      try {
        await Bridge.call('ha', { action: 'notify', title: name, message: body, service: action.name || '' }, 15000);
        r.sent = true;
      } catch (e) {
        r.sent = false;
        r.sendError = (e && (e.error || e.message)) || 'notify failed';
        console.warn('[HA] list notify failed:', r.sendError);
      }
      return r;
    }

    function todoText(res, lang) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      const items = (res && res.items) || [];
      const n = res && res.count != null ? Number(res.count) : items.length;
      const count = (k) => el ? k + (k === 1 ? ' πράγμα' : ' πράγματα') : k + (k === 1 ? ' item' : ' items');
      const op = res && res.op;
      if (op === 'add') {
        return el ? 'Έβαλα ' + res.item + ' στη λίστα' + (n > 0 ? ' — έχει ' + count(n) : '') + '.'
                  : 'Added ' + res.item + ' to the list' + (n > 0 ? ' — ' + count(n) : '') + '.';
      }
      if (op === 'remove') {
        return el ? 'Έβγαλα ' + res.item + ' από τη λίστα' + (n >= 0 ? ' — μένουν ' + count(n) : '') + '.'
                  : 'Took ' + res.item + ' off the list' + (n >= 0 ? ' — ' + count(n) + ' left' : '') + '.';
      }
      if (op === 'clear') {
        return el ? 'Καθάρισα τη λίστα.' : 'Cleared the list.';
      }
      if (op === 'send' && res && res.sent) {
        return el ? 'Σου έστειλα τη λίστα' + (n > 0 ? ' με ' + count(n) : '') + '.'
                  : 'Sent you the list' + (n > 0 ? ' — ' + count(n) : '') + '.';
      }
      if (op === 'send' && res && res.sent === false) {
        return el ? 'Δεν μπόρεσα να σου στείλω τη λίστα.' : "I couldn't send you the list.";
      }
      // read
      if (!items.length) return el ? 'Η λίστα είναι άδεια.' : 'The list is empty.';
      const shown = items.slice(0, 8);
      const tail = items.length > shown.length
        ? (el ? ' και άλλα ' + (items.length - shown.length) : ' and ' + (items.length - shown.length) + ' more')
        : '';
      return el ? 'Έχεις ' + count(items.length) + ': ' + shown.join(', ') + tail + '.'
                : 'You have ' + count(items.length) + ': ' + shown.join(', ') + tail + '.';
    }

    function calendarText(res, lang) {
      const el = String(lang || '').toLowerCase().startsWith('el');
      // "cancel the tomorrow meet" — HA 2026 has no calendar.delete_event
      // service, so the robot reads the event and reports the limitation
      // instead of pretending to cancel.
      if (res && res.op === 'cancel') {
        const note = el
          ? 'Δεν μπορώ να το διαγράψω — οι ΗΑ δεν υποστηρίζουν διαγραφή. Το ραντεβού είναι: '
          : 'I can\'t delete it — HA has no delete service. It is: ';
        return note + calendarText({ ...res, op: null }, lang);
      }
      const startDay = res && res.startDay ? Number(res.startDay) : 0;
      const days = res && res.days ? Number(res.days) : 1;
      const when = startDay === 1 ? (el ? 'αύριο' : 'tomorrow')
        : days > 1 ? (el ? 'αυτή την εβδομάδα' : 'this week')
        : (el ? 'σήμερα' : 'today');
      const events = (res && res.events) || [];
      if (!events.length) return el ? 'Δεν έχεις τίποτα ' + when + '.'
        : 'Nothing ' + (startDay === 1 || days > 1 ? when : 'on ' + when) + '.';
      const fmt = (e) => {
        const s = String(e.summary || '').trim() || (el ? 'εκδήλωση' : 'event');
        if (e.allDay) return s;
        const d = new Date(e.start);
        if (isNaN(d.getTime())) return s;
        return d.toLocaleTimeString(el ? 'el-GR' : [], { hour: '2-digit', minute: '2-digit', hour12: false }) + ' ' + s;
      };
      const shown = events.slice(0, 6).map(fmt);
      const tail = events.length > shown.length
        ? (el ? ' και άλλα ' + (events.length - shown.length) : ' and ' + (events.length - shown.length) + ' more')
        : '';
      const head = el
        ? 'Έχεις ' + events.length + (events.length === 1 ? ' εκδήλωση ' : ' εκδηλώσεις ') + when + ': '
        : 'You have ' + events.length + (events.length === 1 ? ' event ' : ' events ') + when + ': ';
      return head + shown.join('; ') + tail + '.';
    }

    // Fetch the current screen (accessibility tree) so Hermes can see what's
    // on screen before deciding what to tap. Returns empty elements when the
    // accessibility service isn't running.
    async function screenSnapshot() {
      try {
        const r = await Bridge.call('automation', { method: 'snapshot' }, 15000);
        return r && r.result ? r.result : { elements: [], topPackage: '' };
      } catch (e) {
        return { elements: [], topPackage: '' };
      }
    }

    // Search/music commands that need to act inside an app: Hermes sees the
    // screen, decides what to tap/type, and speak the result. One retry on
    // failure with a fresh snapshot; then a spoken fallback.
    async function runScreenAwareTask(action, saidText) {
      const snap = await VC().screenSnapshot();
      const topPkg = snap.topPackage || '';
      const screenCtx = 'pkg=' + topPkg + '\n' + PALBrain.screenPrompt(snap.elements);
      const goal = action.type === 'search'
        ? 'Search for "' + action.query + '" and open the top result.'
        : action.type === 'youtube'
          ? 'Search YouTube for "' + action.query + '" and play the top result.'
          : 'Play "' + action.query + '" inside this app.';
      const note = 'You are inside ' + topPkg + '. ' + goal +
        ' Use only elements visible on screen. Tap search first if there is a search box, ' +
        'type, then tap the result. If the target is not visible, scroll down or press back, ' +
        'then try again. Output one @@ACTION runTask.';
      await askHermes(action.query, { screenContext: screenCtx, screenNote: note });
      // Verify the screen changed; if not, one Hermes retry with a fresh snapshot.
      const after = await VC().screenSnapshot();
      const changed = after.elements.length !== snap.elements.length || after.topPackage !== topPkg;
      if (!changed) {
        const retryNote = 'The previous steps did not visibly change the screen (' + topPkg + '). ' +
          'Try a different element: scroll down, press back, or tap a different visible item. ' +
          'Output one @@ACTION runTask.';
        await askHermes(action.query, {
          screenContext: 'pkg=' + after.topPackage + '\n' + PALBrain.screenPrompt(after.elements),
          screenNote: retryNote
        });
      }
    }

    async function askHermes(text, opts) {
      VC().setState('thinking');
      const turnStartAt = performance.now();
      if (state.wakeFiredAt) {
        console.log('[Lat] wake→transcript ' + Math.round(turnStartAt - state.wakeFiredAt) + 'ms');
        state.wakeFiredAt = 0;
      }
      // Avoid pushing the same user text twice when Task 6 re-sends the
      // utterance for a failure retry.
      if (state.hermesHistory[state.hermesHistory.length - 1]?.text !== text) {
        state.hermesHistory.push({ role: 'user', text: text });
      }
      if (state.hermesHistory.length > 24) state.hermesHistory = state.hermesHistory.slice(-24);

      const cfg = VC().hermesCfg();

      const t0 = performance.now();
      let firstTokenAt = 0, firstSpeechAt = 0;
      let think = '', answer = '', spokeLen = 0, spokeAny = false;

      // Speak complete sentences as they arrive. The first one starts talking
      // in about a second instead of waiting for the whole answer.
      const say = (final) => {
        const safe = answer.split('@@ACTION')[0];
        const cut = final ? safe.length : sentenceCut(safe);
        if (cut <= spokeLen) return;
        const chunk = safe.slice(spokeLen, cut).trim();
        if (!chunk) { spokeLen = cut; return; }
        if (!final && chunk.length < 12) return;      // too short to be a sentence
        spokeLen = cut;
        if (!spokeAny) {
          VC().showReply(safe);
          VC().setState('speaking');
          VC().setMood(VC().moodFromText(chunk));
          VC().stopWakeLoop();
          VC().wakeLoopOn = false;
          state.ttsPending = 0;
          firstSpeechAt = performance.now();
          console.log('[Lat] speech started ' + Math.round(firstSpeechAt - t0) + 'ms after request');
        }
        speakChunk(chunk, !spokeAny);
        spokeAny = true;
        VC().showReply(safe);
      };

      state.streamSink = (ev) => {
        if (ev.kind === 'reasoning') {
          think += ev.delta || '';
          VC().showThinking(think);
        } else if (ev.kind === 'content') {
          answer += ev.delta || '';
          if (!firstTokenAt && answer.trim()) {
            firstTokenAt = performance.now();
            console.log('[Lat] first token ' + Math.round(firstTokenAt - t0) + 'ms');
          }
          if (answer.trim()) { VC().showThinking(''); VC().showReply(answer); }
          say(false);
        }
      };

      // Try fast profile first, root as fallback. Max two attempts total.
      // Never logs or surfaces API keys.
      let res = null;
      state.activeHermesProfile = 'root';

      // If Hermes is not configured, tell the user instead of failing silently.
      if (!cfg.url) {
        state.streamSink = null; VC().showThinking('');
        speakLine(VC().tr('Λίπαμε τη ρύθμιση του Ηρμη. Άνοιξε τις ρυθμίσεις και πρόσθεσε το URL και το κλειδί.',
                     "Hermes isn't configured yet. Open settings and add the server URL and API key."));
        return;
      }

      // HA entity context for the request — after the unconfigured check so a
      // missing Hermes URL never waits on the bridge.
      const entities = await haContextEntities();
      const haContext = PALBrain.haPrompt(entities);
      // Follow-up note from the last HA command, so "and in the bedroom"
      // applies to the previous target. A caller-supplied note (retry) wins.
      let note = (opts && opts.note) || '';
      if (!note && state.lastHa && Date.now() - state.lastHa.at < 10 * 60000) {
        note = 'Previous command: ' + state.lastHa.domain +
               (state.lastHa.target ? ' for "' + state.lastHa.target + '"' : ' (all)') +
               '. If this is a short follow-up like "and in the bedroom", apply it to that previous command.';
      }
      const reqOpts = { stream: true, haContext: haContext || undefined,
                        note: note || undefined };
      const req = PALBrain.buildRequest(cfg, state.hermesHistory, reqOpts);
      console.log('[Hermes] → ' + req.url + (req.headers.Authorization.length > 14 ? ' (with key)' : ' (NO KEY)'));

      for (let attempt = 0; attempt < 2 && !res; attempt++) {
        const useFast = attempt === 0 && cfg.pathPrefix;
        const attemptCfg = useFast ? cfg : Object.assign({}, cfg, { pathPrefix: '', keyFast: undefined });
        state.activeHermesProfile = useFast ? 'fast' : 'root';
        const r = PALBrain.buildRequest(attemptCfg, state.hermesHistory, Object.assign({}, reqOpts, { stream: true }));
        console.log('[Hermes] → ' + r.url + (r.headers.Authorization.length > 14 ? ' (with key)' : ' (NO KEY)'));

        // 1. Try streaming.
        let s = null;
        try {
          // Streaming shows live tokens, so a generous cap is fine (the page
          // stays responsive); the silent non-stream fallback below is the
          // one that must not hang for minutes.
          s = await Bridge.call('stream', { url: r.url, headers: r.headers, body: r.body }, 125000);
        } catch (e) {
          /* stream threw — try http below */
        }
        // Stream may resolve with status 0 on connection error → try http.
        if (!s || s.status === 0) {
          try {
            const plain = PALBrain.buildRequest(attemptCfg, state.hermesHistory, Object.assign({}, reqOpts, { stream: false }));
            const raw = await Bridge.call('http', { url: plain.url, method: 'POST', headers: plain.headers, body: plain.body }, 45000);
            s = { status: raw.status, text: '', body: raw.body, reasoning: '' };
          } catch (e2) {
            if (useFast) continue;            // try root on next iteration
            state.streamSink = null; VC().showThinking('');
            speakLine("I can't reach my brain right now — is Hermes running on the NUC?");
            return;
          }
        }

        // Auth errors: fall back to root if we're on fast; otherwise surface.
        if (s.status === 401 || s.status === 403) {
          if (useFast) { console.warn('[Hermes] fast failed → root fallback'); continue; }
          VC().showThinking('');
          const r2 = PALBrain.parseReply(s.status, s.body || '');
          speakLine(r2.text);
          return;
        }

        res = s;
        state.lastHermesLatency = Math.round(performance.now() - t0);
        console.log('[Lat] turn total ' + state.lastHermesLatency + 'ms (profile=' + state.activeHermesProfile + ')');
      }

      if (!res) {
        state.streamSink = null; VC().showThinking('');
        speakLine("I can't reach my brain right now — is Hermes running on the NUC?");
        return;
      }
      state.streamSink = null;

      const status = res && res.status ? res.status : 0;
      const full = ((res && res.text) || answer || '').trim();
      const reasoning = ((res && res.reasoning) || think || '').trim();

      if (status && (status < 200 || status > 299)) {
        VC().showThinking('');
        const r = PALBrain.parseReply(status, (res && res.body) || '');
        speakLine(r.text);
        return;
      }
      if (!full) {
        VC().showThinking('');
        speakLine(reasoning ? "I thought about it but didn't land on an answer."
          : "I couldn't reach my brain right now — is Hermes running on the NUC?");
        return;
      }

      // The model may end its reply with "@@ACTION {...}" to drive the phone.
      const split = PALBrain.splitAction(full);
      const spoken = split.text.trim();
      if (spoken) state.hermesHistory.push({ role: 'assistant', text: spoken });

      const action = split.action ? PALBrain.normalizeAction(split.action, Date.now()) : null;
      VC().showThinking('');

      if (action) {
        console.log('[Hermes] action ' + JSON.stringify(action));
        // The action happens as soon as the sentence about it is out.
        setTimeout(() => executeLocal(action, '', { silent: true }), spokeAny ? 120 : 0);
        if (spokeAny) {
          say(true);                     // flush whatever is left unsaid
          if (!spoken) speakChunk(PALBrain.confirmText(action, Date.now(), VC().voiceLang()), state.ttsPending === 0);
        } else {
          speakLine(spoken || PALBrain.confirmText(action, Date.now(), VC().voiceLang()));
        }
        return;
      }

      if (spokeAny) { say(true); return; }
      speakLine(spoken || 'Okay.');
    }

    // Caption + TTS + mood; the turn ends when TTS reports done.
    if (typeof Bridge !== 'undefined') Bridge.on('bargein', () => {
    if (VC().appState === 'speaking') {
      abortAll();
      VC().startTurn('');
    }
  });

  function speakLine(text) {
      state.lastSpoken = String(text || '');
      VC().showReply(text);
      console.log('[Loona] ' + text);
      if (!Bridge.has()) {
        VC().setState('speaking');
        VC().setMood(VC().moodFromText(text));
        const ms = Math.min(7000, 900 + text.length * 55);
        setTimeout(() => { if (VC().appState === 'speaking') VC().setState('idle'); endTurn(); }, ms);
        return;
      }
      VC().setState('speaking');
      VC().setMood(VC().moodFromText(text));
      VC().showThinking('');
      // Close the mic before talking, or the robot transcribes itself.
      // Clearing the flag matters: without it VC().startWakeLoop() thinks the loop
      // is still armed and the wake word never comes back a second time.
      VC().wakeLoopOn = false;
      Bridge.call('stopListen', {}, 5000).catch(() => {});
      Bridge.call('bargein', { on: true }, 5000).catch(() => {});
      state.ttsPending = 0;
      speakChunk(text, true);
      // Watchdog: if the engine never reports done (flushed, crashed, or a
      // language with no voice), the turn must still end — otherwise VC().appState
      // sticks at 'speaking' and the wake loop never re-arms.
      clearTimeout(state.speakWatchdog);
      state.speakWatchdog = setTimeout(() => {
        if (VC().appState === 'speaking') {
          console.warn('[TTS] watchdog — forcing idle after missing done event');
          Bridge.call('stopSpeak', {}, 3000).catch(() => {});
          VC().setState('idle');
          endTurn();
        }
      }, Math.min(60000, 3000 + text.length * 90));
    }

    function speakChunk(text, first) {
      const t = String(text || '').trim();
      if (!t) return;
      state.ttsPending++;
      Bridge.call('speak', { text: t, queue: first ? 'flush' : 'add' }, 180000)
        .catch(e => {
          console.warn('[TTS] chunk failed:', e);
          state.ttsPending = Math.max(0, state.ttsPending - 1);
          if (state.ttsPending === 0 && VC().appState === 'speaking') VC().setState('idle');
        });
    }

    function sentenceCut(s) {
      let cut = 0;
      const re = /[.!?…;·\n]/g;
      let m;
      while ((m = re.exec(s)) !== null) cut = m.index + 1;
      return cut;
    }

  const PALController = { state, attach, startTurn, googleListen, endTurn,
    handleUtterance, executeLocal, runTodoAction, todoText, calendarText,
    runScreenAwareTask, askHermes, speakLine, speakChunk, sentenceCut,
    timerListText, scheduleListText, nowPlayingText, remainingText, weatherCfg, fetchWeather, weatherLine, newsCfg, newsTitles, newsLine, fetchNews,
    routineCfg, routineSteps, runRoutine, abortAll, resetCommandQuiet,
    parseSearchResults, fetchSearchResults, alertDoneText, onAlert };
  if (typeof window !== 'undefined') window.PALController = PALController;
  if (typeof window === 'undefined') { /* Node: module.exports set below */ }
  if (typeof module === 'object' && module.exports) module.exports = PALController;
