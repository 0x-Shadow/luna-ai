/*
 * Loona brain — intent parsing + Hermes client plumbing.
 *
 * Pure JS (no DOM) so it runs under node tests:
 *   node tests/brain.test.js
 *
 * Loaded in the WebView as window.PALBrain, required in node as
 * module.exports. The actual network hop happens through the native
 * bridge (CORS-free); hermesRequest() only *builds* the request.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PALBrain = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Speech recognition renders "Loona" in several ways, in English and Greek.
  // Greek ASR returns "Λούνα" (with the accent), "Λουνα" or "Λούνα," — none of
  // which a \b-anchored latin regex catches, because JS \b is ASCII-only.
  const WAKE_RE = /\b(loona|luna|lona|lonna|loana|loonia|looner|loonah)\b/i;

  const WAKE_TOKENS = ['loona', 'luna', 'lona', 'lonna', 'loana', 'loonia',
    'looner', 'loonah', 'lunah', 'λοuνα', 'λουνα', 'λουνας', 'λουννα', 'λοννα', 'λουναa'];

  function deaccent(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  function lev(a, b) {
    a = String(a); b = String(b);
    const m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
          prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }

  // Is this single word (or a near-miss of it) the wake word?
  function isWakeToken(word) {
    const t = deaccent(String(word || '').toLowerCase()).replace(/[^\p{L}]/gu, '');
    if (!t) return false;
    if (WAKE_TOKENS.indexOf(t) >= 0) return true;
    // Loose match so "Loonah", "Luna", "Λούναα", "Λούνα" all land
    if (t.length >= 4 && t.length <= 8) {
      if (/^(loo|lu|lo|λου|λο|λουν)/.test(t)) {
        if (lev(t, 'loona') <= 2) return true;
        if (lev(t, 'λουνα') <= 2) return true;
      }
    }
    return false;
  }

  /* ── wake-word helpers ──────────────────────────────────────── */

  // "loona put a reminder ..." → { wake: true, rest: "put a reminder ..." }
  // Also handles "Hey Loona, …" and Greek forms.
  function splitWake(text) {
    const raw = String(text || '');
    const re = /\S+/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (!isWakeToken(m[0])) continue;
      const rest = raw.slice(m.index + m[0].length).replace(/^[\s,.!·—\-:;]+/, '');
      return { wake: true, rest: rest };
    }
    return { wake: false, rest: raw.trim() };
  }

  /* ── time parsing ──────────────────────────────────────────────── */

  const UNIT_MS = { sec: 1e3, second: 1e3, min: 6e4, minute: 6e4, hour: 36e5, day: 864e5 };

  function numWord(w) {
    const n = parseInt(w, 10);
    if (!isNaN(n)) return n;
    const words = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
      seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
      fifteen: 15, twenty: 20, thirty: 30, forty: 40, fortyfive: 45 };
    return words[String(w).toLowerCase()] || null;
  }

  /* ── calculator (safe evaluator — never eval) ──────────────────── */
  const CALC_NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
    fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
    nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
    seventy: 70, eighty: 80, ninety: 90,
    'ενα': 1, 'μια': 1, 'ενας': 1, 'δυο': 2, 'τρια': 3, 'τεσσερα': 4, 'πεντε': 5, 'εξι': 6,
    'επτα': 7, 'οκτω': 8, 'εννια': 9, 'δεκα': 10 };
  // Keys are deaccented forms (deaccent strips tonos but keeps Greek script).
  const CALC_OPWORDS = { plus: '+', 'συν': '+', minus: '-', 'πλην': '-', times: '*', 'επι': '*',
    multiplied: '*', divided: '/', 'δια': '/' };
  const CALC_FILLER = new Set(['what', 'is', 'how', 'much', 'calculate', 'compute',
    'equals', 'equal', 'to', 'please', 'the', 'it', 'ποσο', 'κανει', 'ειναι',
    'υπολογισε', 'τι', 'παρακαλω', 'για']);

  // "what's 12 + 8" / "πόσο κάνει 12 επί 3" / "50% of 200" → {value, expr, display} or null.
  // Token-classified, then a recursive-descent parse; unknown words reject.
  function parseCalc(text) {
    const raw = String(text || '');
    if (!raw || raw.length > 90) return null;
    const toks = raw.match(/[0-9]+(?:[.,][0-9]+)?|[+\-*/×÷%()]|[^\s+\-*/×÷%()]+/g) || [];
    const out = [];                     // {t:'n',v} | {t:'op',v} | {t:'pct'} | {t:'lp'|'rp'}
    let numbers = 0, binops = 0;
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (/^[0-9]/.test(tk)) {
        out.push({ t: 'n', v: parseFloat(tk.replace(',', '.')) }); numbers++; continue;
      }
      if ('+-*/×÷'.indexOf(tk) >= 0) {
        out.push({ t: 'op', v: tk === '×' ? '*' : tk === '÷' ? '/' : tk }); binops++; continue;
      }
      if (tk === '%') { out.push({ t: 'pct' }); continue; }
      if (tk === '(') { out.push({ t: 'lp' }); continue; }
      if (tk === ')') { out.push({ t: 'rp' }); continue; }
      const w = deaccent(tk.toLowerCase().replace(/[.,!?;:]+$/g, '').replace(/'s$/, ''));
      if (w === 'x' && out.length && out[i - 1] !== undefined &&
          (out[out.length - 1].t === 'n' || out[out.length - 1].t === 'pct')) {
        out.push({ t: 'op', v: '*' }); binops++; continue;
      }
      if (CALC_OPWORDS[w]) { out.push({ t: 'op', v: CALC_OPWORDS[w] }); binops++; continue; }
      if (w === 'by') continue;                                  // "multiplied/divided by"
      if (CALC_NUMWORDS[w] != null) { out.push({ t: 'n', v: CALC_NUMWORDS[w] }); numbers++; continue; }
      if (w === 'percent' || w === 'εκατο') { out.push({ t: 'pct' }); continue; }  // εκατό
      if (w === 'of' || w === 'απο') {                           // "50% of 200" → 50% * 200
        if (out.length && out[out.length - 1].t === 'pct') { out.push({ t: 'op', v: '*' }); binops++; }
        continue;
      }
      if (CALC_FILLER.has(w)) continue;
      return null;                                               // unknown word — not a calc
    }
    if (numbers < 2 || binops < 1) return null;
    let pos = 0;
    const peek = () => out[pos];
    function parseExpr() {
      let v = parseTerm();
      while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = out[pos++].v; const r = parseTerm();
        v = op === '+' ? v + r : v - r;
      }
      return v;
    }
    function parseTerm() {
      let v = parseFactor();
      while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/')) {
        const op = out[pos++].v; const r = parseFactor();
        if (op === '/' && r === 0) throw new Error('div0');
        v = op === '*' ? v * r : v / r;
      }
      return v;
    }
    function parseFactor() {
      const tk = out[pos];
      if (!tk) throw new Error('eof');
      if (tk.t === 'op' && (tk.v === '-' || tk.v === '+')) { pos++; const v = parseFactor(); return tk.v === '-' ? -v : v; }
      if (tk.t === 'lp') { pos++; const v = parseExpr(); if (!peek() || peek().t !== 'rp') throw new Error('paren'); pos++; return v; }
      if (tk.t === 'n') { pos++; return tk.v; }
      throw new Error('bad');
    }
    // % is rewritten to "/100" below and the expression re-parsed, so a plain
    // factor parse is enough here.
    try {
      // Re-run with pct-aware factor: monkey simpler — transform pct tokens to (/100) ops.
      const seq = [];
      for (let i = 0; i < out.length; i++) {
        if (out[i].t === 'pct') seq.push({ t: 'op', v: '/' }, { t: 'n', v: 100 });
        else seq.push(out[i]);
      }
      out.length = 0; out.push(...seq); pos = 0;
      const v = parseExpr();
      if (pos !== out.length || !isFinite(v) || Math.abs(v) > 1e15) return null;
      const fmt = (n) => String(Math.round(n * 1e6) / 1e6);
      const expr = seq.map(tk2 => tk2.t === 'n' ? fmt(tk2.v) : tk2.t === 'op' ? tk2.v
        : tk2.t === 'pct' ? '%' : tk2.t === 'lp' ? '(' : ')').join(' ')
        .replace(/\/ 100/g, '%').replace(/\( /g, '(').replace(/ \)/g, ')');
      return { value: v, expr: expr, display: fmt(v) };
    } catch (e) { return null; }
  }

  /* ── HA light colours (HA `color_name` — CSS colour names) ─────── */
  // [patterns on the deaccented utterance, HA color_name]
  const LIGHT_COLOR_RULES = [
    [/κοκκιν|red/, 'red'], [/μπλε|blue|γαλαζ/, 'blue'], [/πρασιν|green/, 'green'],
    [/κιτριν|yellow/, 'yellow'], [/πορτοκαλ|orange/, 'orange'], [/μωβ|μοβ|purple|violet/, 'purple'],
    [/ροζ|pink/, 'pink'], [/λευκ|ασπρ|white/, 'white'], [/cyan|κυαν/, 'cyan'],
    [/magenta|ματζεντα/, 'magenta'], [/χρυσ|gold/, 'gold'], [/lime|λαιμ/, 'lime'],
  ];
  function lightColor(s) {
    const t = deaccent(String(s || '').toLowerCase());
    for (const [rx, name] of LIGHT_COLOR_RULES) if (rx.test(t)) return name;
    return null;
  }
  function lightColorWord(s) {   // the matched word, for target stripping
    const t = deaccent(String(s || '').toLowerCase());
    for (const [rx] of LIGHT_COLOR_RULES) { const m = rx.exec(t); if (m) return m[0]; }
    return null;
  }

  // "in 10 minutes" | "in an hour" | "in half an hour" | "in 30 seconds"
  function parseRelative(text) {
    const half = /\bin\s+half\s+an?\s+(hour|hour)s?\b/i.exec(text);
    if (half) return 30 * 6e4;
    const m = /\bin\s+(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty)\s+(sec|secs|second|seconds|min|mins|minute|minutes|hour|hours|day|days)\b/i.exec(text);
    if (!m) return null;
    const n = numWord(m[1]);
    if (n == null) return null;
    let unit = m[2].toLowerCase();
    const key = unit.startsWith('sec') ? 'sec' : unit.startsWith('min') ? 'min'
      : unit.startsWith('hour') ? 'hour' : 'day';
    return n * UNIT_MS[key];
  }

  // "at 7" "at 7:30 pm" "at 19:30" "at 7 a.m." "quarter past seven" "half past six"
  function parseClock(text) {
    const m = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/i.exec(text);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    const mer = (m[3] || '').toLowerCase().replace(/\./g, '');
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    if (mer === '' && h <= 7 && !/\b\d{2}:\d{2}\b/.test(text)) {
      // bare "at 7" in a scheduling phrase reads as the next occurrence;
      // keep 0-23 as given when it's already 24h-ish (>=8 stays as-is)
      if (h < 4) h += 12;   // "at 1", "at 2" … unlikely as 24h in speech
    }
    if (h > 23 || min > 59) return null;
    return { h: h, min: min };
  }

  function atClockTodayOrTomorrow(baseMs, clock) {
    const d = new Date(baseMs);
    d.setSeconds(0, 0);
    d.setHours(clock.h, clock.min, 0, 0);
    if (d.getTime() <= baseMs + 5000) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  // → ms epoch or null
  function parseWhen(text, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    const rel = parseRelative(text);
    if (rel != null) return now + rel;
    if (/\btomorrow\b/i.test(text)) {
      const c = parseClock(text);
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      if (c) { d.setHours(c.h, c.min, 0, 0); return d.getTime(); }
      d.setHours(9, 0, 0, 0);
      return d.getTime();
    }
    if (/\b(today|tonight|this (morning|afternoon|evening))\b/i.test(text) || /\bat\s+\d/i.test(text)) {
      const c = parseClock(text);
      if (c) return atClockTodayOrTomorrow(now, c);
    }
    const c2 = parseClock(text);
    if (c2 && /\b(am|pm|a\.m\.|p\.m\.)\b/i.test(text)) return atClockTodayOrTomorrow(now, c2);
    return null;
  }

  /* ── Greek: time, durations, commands, confirmations ───────────── */

  const GR_NUM = { 'ένα': 1, 'ενα': 1, 'μία': 1, 'μια': 1, 'δύο': 2, 'δυο': 2, 'τρία': 3, 'τρια': 3,
    'τέσσερα': 4, 'τεσσερα': 4, 'πέντε': 5, 'πεντε': 5, 'έξι': 6, 'εξι': 6, 'επτά': 7, 'επτα': 7,
    'οκτώ': 8, 'οκτω': 8, 'εννιά': 9, 'εννια': 9, 'δέκα': 10, 'δεκα': 10, 'δεκαπέντε': 15, 'δεκαπεντε': 15,
    'είκοσι': 20, 'εικοσι': 20, 'τριάντα': 30, 'τριαντα': 30, 'σαράντα': 40, 'σαραντα': 40,
    'πενήντα': 50, 'πενηντα': 50 };

  function grNum(w) {
    const n = parseInt(w, 10);
    if (!isNaN(n)) return n;
    return GR_NUM[String(w).toLowerCase()] || null;
  }

  // "σε 10 λεπτά", "για 5 λεπτά", "μετά από μισή ώρα", bare "10 λεπτά"
  function parseRelativeGr(text) {
    const s = String(text || '').toLowerCase();
    if (/(?:σε|για|μετ[άα]\s+απ[όο])?\s*μισ[ήη]\s+(ώρα|ωρα)/.test(s)) return 30 * 6e4;
    const NUM = '(\\d+|ένα|ενα|μία|μια|δύο|δυο|τρία|τρια|τέσσερα|τεσσερα|πέντε|πεντε|έξι|εξι|επτά|επτα|οκτώ|οκτω|εννιά|εννια|δέκα|δεκα|δεκαπέντε|δεκαπεντε|είκοσι|εικοσι|τριάντα|τριαντα|σαράντα|σαραντα|πενήντα|πενηντα)';
    const UNIT = '(δευτερόλεπτα|δευτερολεπτα|δευτερόλεπτο|δευτερολεπτο|λεπτά|λεπτα|λεπτό|λεπτο|ώρες|ωρες|ώρα|ωρα|μέρες|μερες|μέρα|μερα)';
    const prefixed = new RegExp('(?:σε|για|μετ[άα]\\s+απ[όο])\\s*' + NUM + '\\s*' + UNIT).exec(s);
    const bare = prefixed ? null : new RegExp('^\\s*' + NUM + '\\s*' + UNIT).exec(s);
    const m = prefixed || bare;
    if (!m) return null;
    const n = grNum(m[1]);
    if (n == null) return null;
    const u = m[2];
    const key = /^δευτ/.test(u) ? 'sec' : /^λεπ/.test(u) ? 'min' : /^ωρ/.test(u) ? 'hour' : 'day';
    return n * UNIT_MS[key];
  }

  function atClockTodayOrTomorrowGr(baseMs, clock) {
    return atClockTodayOrTomorrow(baseMs, clock);
  }

  function parseWhenGr(text, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    const s = String(text || '').toLowerCase();
    const rel = parseRelativeGr(s);
    if (rel != null) return now + rel;
    const clockM = /στις\s+(\d{1,2})(?::(\d{2}))?\s*(μμ|πμ|μ\.μ|π\.μ)?/.exec(s);
    if (clockM) {
      let h = parseInt(clockM[1], 10);
      const min = clockM[2] ? parseInt(clockM[2], 10) : 0;
      const mer = (clockM[3] || '').replace(/\./g, '');
      if ((mer === 'μμ' || mer === 'pm') && h < 12) h += 12;
      if ((mer === 'πμ' || mer === 'am') && h === 12) h = 0;
      if (/απόγευμα|απογευμα|βράδυ|βραδυ|βραδι/.test(s) && h < 12) h += 12;
      if (h <= 23 && min <= 59) {
        if (/αύριο|αυριο/.test(s)) {
          const d = new Date(now);
          d.setDate(d.getDate() + 1);
          d.setHours(h, min, 0, 0);
          return d.getTime();
        }
        return atClockTodayOrTomorrowGr(now, { h: h, min: min });
      }
    }
    if (/αύριο|αυριο/.test(s)) {
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d.getTime();
    }
    return null;
  }

  // "Just play something" phrasing, English + Greek. A named track or artist is
  // a YouTube search; these generic ones should start playback instead of
  // leaving the user staring at a page of search results.
  const GENERIC_MUSIC = /^(?:(?:some|any(?:\s+kind\s+of)?|a\s+bit\s+of)\s+|(?:οποιαδ[ήη]ποτε|οποιαδηποτε|κάθε|καθε|ό,?τι|οτιδ[ήη]ποτε|λ[ίι]γ[ηο]|καπ[οό]ια|χαλαρ[ήη])\s+)?(?:μουσικ[ήη]?|τραγο[ύυ]δια|τραγουδια|music|songs?|something|anything|κάτι|κατι)$/;

  function isGenericMusic(q) {
    return GENERIC_MUSIC.test(String(q || '').toLowerCase().trim());
  }

  // Which music app the utterance names, if any ("play X on spotify").
  function musicApp(s) {
    const t = String(s || '').toLowerCase();
    if (/spotify|σποτιφ[άα]ι|σποτιφαι/.test(t)) return 'spotify';
    if (/youtube|you tube|yt music|youtube music|γιουτιο[ύυ]μπ|γιουτιουμπ|γιου ?τιουμπ/.test(t)) return 'youtube';
    return null;
  }

  // The name the user says when asking the shopping list to be sent:
  // "στείλε μου τη λίστα στο Νίκος" / "send me the shopping list, nick".
  // Maps the spoken name to the notify target of that person.
  function spokenName(s) {
    const t = String(s || '').toLowerCase();
    const elNu = String.fromCharCode(0x3BD);       // Greek nu
    const elKappa = String.fromCharCode(0x3BA);     // Greek kappa
    const elIota = String.fromCharCode(0x3B9);      // Greek iota
    const elIotaT = String.fromCharCode(0x3AF);     // Greek iota + tonos (ί)
    for (const w of t.match(/[^\s,.;:!?()"'-]+/g) || []) {
      if (w === 'nick' || w === 'nikos' || /^nik/.test(w) ||
          w.startsWith(elNu + elIota + elKappa) || w.startsWith(elNu + elIotaT + elKappa)) return 'nick';
    }
    return null;
  }

  // Build a todo-add action from spoken item text, splitting conjunctions
  // into separate list entries ("milk, eggs and bread" = 3 items, not one blob).
  // Single items keep the historical {item} shape; multi-item adds use {items}.
  function todoAddAction(itemText, tgt, el) {
    let t = String(itemText || '').trim().replace(/\s+/g, ' ')
      .replace(/\s+please\s*$/, '').replace(/^please\s+/, '');
    if (!t) return null;
    const parts = (el ? t.split(/\s*,\s*|\s+και\s+/) : t.split(/\s*,\s*|\s+and\s+/))
      .map(x => x.trim()).filter(Boolean);
    if (!parts.length) return null;
    if (parts.length === 1) return { type: 'todo', op: 'add', item: parts[0], target: tgt };
    return { type: 'todo', op: 'add', items: parts, target: tgt };
  }

  // Greek command understanding (works offline, no model round-trip).
  function parseGreek(t, nowMs) {
    const s = String(t || '').toLowerCase();
    const now = nowMs == null ? Date.now() : nowMs;
    // Smart matching for the list/calendar intents: the pattern runs on the
    // utterance, then on a deaccented copy (users often speak without accent
    // marks). fzm returns the match (capture groups included), fz tests.
    const sF = deaccent(s);
    const fzm = (rx) => {
      const m = rx.exec(s);
      if (m && m[0]) return m;
      try { return new RegExp(deaccent(rx.source), rx.flags).exec(sF) || null; }
      catch (e) { return null; }
    };
    const fz = (rx) => fzm(rx) !== null;

    if (/(τι ώρα|τι ωρα|ώρα είναι|ωρα ειναι|την ώρα)/.test(s)) return { type: 'time' };
    if (/(τι μέρα|τι μερα|ημερομηνία|ημερομηνια|τι ημερομηνία)/.test(s)) return { type: 'date' };
    if (/μπαταρ/.test(s)) return { type: 'battery' };

    // ── Round 2: help / calculator / do-not-disturb (Greek) ──
    if (/(τι μπορείς να κάνεις|τι μπορείς να κανεις|^βο[ήη]θεια)/.test(s)) return { type: 'help' };
    const calcGr = parseCalc(s);
    if (calcGr) return Object.assign({ type: 'calc' }, calcGr);
    {
      const on = /(μην ενοχλείς|μην ενοχλ|κλείσε το μικρόφωνο|κλεισε το μικροφονο)/.test(s);
      const off = /(άνοιξε το μικρόφωνο|ανοιξε το μικροφονο|ενεργοποίησε το μικρόφωνο)/.test(s);
      if (on || off) {
        const act = { type: 'dnd', on: on };
        const dmD = /για\s+(\d+)\s*(ώρ|ωρ|λεπτ)/.exec(s);
        if (dmD && on) act.minutes = parseInt(dmD[1], 10) * (/ώρ|ωρ/.test(dmD[2]) ? 60 : 1);
        return act;
      }
    }

    if (/(φακ[όο]|φακός|φακος|φλας)/.test(s)) {
      const off = /(σβ[ήη]σε|σβησε|κλε[ίι]σε|κλεισε|απενεργοποίησε|απενεργοποιησε|κλειστ)/.test(s);
      return { type: 'torch', on: !off };
    }

    let m;

    // ── Home Assistant: lights (before openApp/play, else "άνοιξε τα φώτα"
    //    and "βάλε το φως" were swallowed by those rules) ──
    if (/(φώτα|φωτα|φως|φωσ|φωτισμ)/.test(s)) {
      const off = /(σβ[ήη]σε|σβησε|κλε[ίι]σε|κλεισε|απενεργοποίησε|απενεργοποιησε)/.test(s);
      const tail = s.split(/(?:φώτα|φωτα|φως|φωσ|φωτισμ)/).pop() || '';
      // no \b here: Greek letters aren't \w, so a boundary never matches
      const tm = /(?:στ(?:ην|η|ο|ις|α|ων)|σε)\s+(?:τ[οηα]\s+)?(.+)$/.exec(tail);
      let target = tm ? tm[1].trim() : null;
      const act = { type: 'ha', domain: 'light', service: off ? 'turn_off' : 'turn_on', target: target };
      // "χαμήλωσε τα φώτα στην κουζίνα στο 50%" — strip the level off the
      // target ("κουζίνα στο 50%") and carry it as the brightness value.
      const pm = /(\d{1,3})\s*(?:%|τοις εκατό|εκατό)\s*$/.exec(s) ||
                 /(?:στο|σε)\s+(\d{1,3})\s*$/.exec(s);
      if (pm && !off) {
        const v = parseInt(pm[1], 10);
        if (v >= 0 && v <= 100) {
          act.value = v; act.service = 'turn_on';
          if (target) target = target.replace(/\s*(?:στο|σε)\s*\d{1,3}\s*(?:%.*)?$/, '').trim();
          act.target = target || null;
        }
      }
      const col = lightColor(s);
      if (col && !off) {
        act.color = col; act.service = 'turn_on';
        if (act.target) {
          act.target = act.target.split(/\s+/)
            .filter(w => !/(κοκκιν|μπλε|πρασιν|κιτριν|πορτοκαλ|μωβ|μοβ|ροζ|λευκ|ασπρ|γαλαζ)/.test(deaccent(w)))
            .join(' ').trim() || null;
        }
      }
      return act;
    }

    // ── Home Assistant: scripts and scenes (Greek) ──
    // "τρέξε το σενάριο καληνύχτα", "βάλε τη σκηνή ταινία"
    let sm = /(?:τρ[εέ]ξε|εκτ[εέ]λεσε|ξεκ[ίι]να|ενεργοπο[ίι]ησε)\s+(?:το\s+)?σεν[άα]ριο\s+(.+)$/.exec(s);
    if (!sm) sm = /(?:τρ[εέ]ξε|εκτ[εέ]λεσε|ξεκ[ίι]να)\s+(?:το\s+)?(.+?)\s+σεν[άα]ριο/.exec(s);
    if (sm) return { type: 'ha', domain: 'script', service: 'turn_on', target: sm[1].trim() };
    sm = /(?:β[άα]λε|ενεργοπο[ίι]ησε|τρ[εέ]ξε)\s+(?:τη\s+|την\s+)?σκην[ήη]\s*(.+)?$/.exec(s);
    if (sm) return { type: 'ha', domain: 'scene', service: 'turn_on',
                     target: (sm[1] || '').replace(/\b(?:τη|την|τ[οηα])\b/g, '').trim() || null };

    // ── Home Assistant: climate / heating ──
    if (/(κλιματισμ|κλιματιστ|θερμοκρασ|θερμανσ|θέρμανσ)/.test(s)) {
      const num = /(\d{1,2})\s*(?:βαθμ|°|c\b)?/.exec(s);
      const wantsTemp = num && /(βάλε|βαλε|στήσ|στισ|σε\s|προς|ρύθμ)/.test(s);
      if (wantsTemp) return { type: 'ha', domain: 'climate', service: 'set_temperature',
                              target: null, value: parseInt(num[1], 10) };
      const off = /(σβ[ήη]σε|σβησε|κλε[ίι]σε|κλεισε|απενεργοποίησε|απενεργοποιησε)/.test(s);
      return { type: 'ha', domain: 'climate', service: off ? 'turn_off' : 'turn_on', target: null };
    }

    // ── Home Assistant: shopping list + calendar ──
    // Both sit before the play rules: "βάλε γάλα στη λίστα" used to be caught as
    // "play γάλα", and "τι έχω αύριο" by nothing at all.
    // "λούνα γύρισα" — back from the shop: tick off what was bought.
    if (/(?:^|\s)γ[ύυ]ρισα(?:\s|$|[.!])/.test(s) || /(τελε[ίι]ωσα|τέλειωσα) τα ψ[ώω]νια/.test(s)) {
      return { type: 'todo', op: 'clear', target: 'supermarket' };
    }
    if (fz(/(λ[ίι]στα|ψ[ωώ]νια|ψωνια)/) || fz(/(σ[οούυ][ύυ]?περ|σουπερμαρκετ)/)) {
      const tgt = fz(/(σ[οούυ][ύυ]?περ|σουπερμαρκετ)/) ? 'supermarket' : null;
      if (fz(/(π[άα]ω|πάμε|παμε)\s+(?:στο\s+|στον\s+)?(?:σ[οούυ][ύυ]?περ|σουπερμαρκετ|μαγαζ[ίι])|π[άα]ω για ψ[ώω]νια/)) {
        return { type: 'todo', op: 'send', target: 'supermarket' };
      }
      if (fz(/(στ[εέ][ίι]λε|στ[άα]λ[εε]|θ[έε]λω τη λ[ίι]στα|δ[ώω]σε μου τη λ[ίι]στα)/)) {
        const nm = spokenName(s);
        return nm ? { type: 'todo', op: 'send', target: tgt, name: nm }
          : { type: 'todo', op: 'send', target: tgt };
      }
      let lm = fzm(/(?:αг[όо]р[άа]σ[ее]|β[άα]λε|πρ[όο]σθεσε|προσθεσε|σημε[ίι]ωσε|σημειωσε|γρ[άα]ψε)\s+(.+)\s+(?:στ(?:η|ην|ο)|σε|σ')\s*(?:την?\s+|το\s+)?(?:λ[ίι]στα|ψ[ώω]νια)/);
      if (lm) {
        const item = lm[1].replace(/^(?:το|τη|την|ένα|ενα|έναν)\s+/, '').replace(/\s+/g, ' ').trim();
        const act = todoAddAction(item, tgt, true);
        if (act) return act;
      }
      // Item AFTER the list phrase: "πρόσθεσε στη λίστα μου ελαιόλαδο"
      lm = fzm(/(?:β[άα]λε|πρ[όο]σθεσε|προσθεσε|σημε[ίι]ωσε|γρ[άα]ψε)\s+στ(?:η|ην|ο|ις|α|ων)?\s*(?:μου|μας|αγορών|αγορων|την|τη|το)?\s*(?:λ[ίι]στα|ψ[ώω]νια)(?:\s+(?:μου|μας|αγορ[ώο]ν))?\s+(.+)$/);
      if (lm) {
        const act = todoAddAction(lm[1], tgt, true);
        if (act) return act;
      }
      lm = fzm(/(?:βγ[άα]λε|σβ[ήη]σε|σβησε|αφ[άα]ιρεσε|αφαίρεσε|δι[άα]γραψε|διαγραψε)\s+(.+?)\s+(?:απ[οό]\s+)?(?:την?\s+)?(?:λ[ίι]στα|ψ[ώω]νια)/);
      if (lm) {
        const item = lm[1].replace(/^(?:το|τη|την)\s+/, '').trim();
        if (item) return { type: 'todo', op: 'remove', item: item, target: tgt };
      }
      if (fz(/(καθ[άα]ρισε|[άα]δειασε|αδειασε|γ[ύυ]ρισα|τελε[ίι]ωσα|τελος|τέλος|τέλειωσα)/)) {
        return { type: 'todo', op: 'clear', target: tgt };
      }
      return { type: 'todo', op: 'items', target: tgt };
    }





    // "cancel the tomorrow meet" — cancel an upcoming calendar event.
    // (HA 2026 calendar services: create_event + get_events — no delete; the
    // phone reads the event and reports it honestly instead of pretending to cancel.)
    if (fz(new RegExp("(ακ[ύυ]ρωσε|ακυρωσε|σβ[ήη]σε|σβησε|δι[άα]γραψε|διαγραψε)" + '|cancel|delete|remove|\u03b1\u043a[\u03c9\u03ce\u03bf\u03b5]*\u03c1\u03c9\u03c3\u03b5|\u03c3\u03b2[\u03ae\u03b7]\u03c3\u03b5|\u03c3\u03b2\u03b7\u03c3\u03b5|\u03c3\u03b2\u03c3\u03b5|\u03b4\u03b9[\u03ac\u03b1]\u03b3\u03c1\u03b1[\u03c8\u03c3]\u03b5|\u03b4\u03b9\u03b1\u03b3\u03c1\u03b1\u03c8\u03b5'))) {
      const dayM = fz(new RegExp("α[ύυ]ριο|αυριο")) || fz(/tomorrow/);
      return { type: 'calendar', op: 'cancel', target: null, startDay: dayM ? 1 : 0, days: 1 };
    }

    // ── Round 4: calendar create (Greek) — "πρόσθεσε ραντεβού οδοντίατρο στο ημερολόγιο αύριο στις 10"
    {
      let caG = fzm(/(?:πρόσθεσε|προσθεσε|βάλε|βαλε|δημιούργησε|δημιουργησε)\s+(.+?)\s+στ(?:ο|η|ην)\s+ημερολόγιο/);
      let caTitleG = caG ? caG[1].replace(/^(?:το|τη|την|ένα|ενα)\s+/, '').trim() : null;
      if (!caTitleG) {
        caG = fzm(/(?:πρόσθεσε|προσθεσε|βάλε|βαλε)\s+στ(?:ο|η|ην)\s+ημερολόγιο\s+(.+?)(?=\s+(?:αύριο|αυριο|σήμερα|στις|στις|σε)\b|$)/);
        if (caG) caTitleG = caG[1].replace(/^(?:το|τη|την|ένα|ενα)\s+/, '').trim();
      }
      if (caTitleG) {
        caTitleG = caTitleG.replace(/\s+(αύριο|αυριο|σήμερα|στις|σε)\b.*$/, '').trim();
        const atG = parseWhenGr(s, now);
        if (atG) return { type: 'calendarAdd', title: cap(caTitleG), atMs: atG };
        return { type: 'calendarAdd', needWhen: true, partial: { title: cap(caTitleG) } };
      }
    }

    if (fz(/(ραντεβ[οούυ]|ραντεβου|ημερολ[όο]γιο|ημερολογιο|πρ[όο]γραμμα|προγραμμα|υποχρε[ώω]σεις|υποχρεωσεις)/) ||
        (fz(/(τι [έε]χω|τι εχω|τι υπ[άα]ρχει|τι υπαρχει|[έε]χω τ[ίι]ποτα|[έε]χω κ[άα]τι|χω τ[ίι]ποτα|χω κ[άα]τι)/) &&
         fz(/(α[ύυ]ριο|αυριο|σ[ήη]μερα|σημερα|εβδομ[άα]δα|εβδομαδα|δευτ[έε]ρα|τριτη|τρίτη|τετ[άα]ρτη|πεμπτη|πέμπτη|παρασκευη|παρασκευή|σαββατο|σάββατο|κυριακη|κυριακή)/))) {
      const tomorrow = fzm(/α[ύυ]ριο|αυριο/) !== null;
      const week = fz(/(εβδομ[άα]δα|εβδομαδα|επόμενες|επομενες)/);
      const rcCancel = fz(new RegExp("(ακ[ύυ]ρωσε|ακυρωσε|σβ[ήη]σε|σβησε|δι[άα]γραψε|διαγραψε)" + '|cancel|delete|remove'));
      if (rcCancel) return { type: 'calendar', op: 'cancel', target: null, startDay: tomorrow ? 1 : 0, days: 1 };
            return { type: 'calendar', startDay: tomorrow ? 1 : 0, days: week ? 7 : 1 };
    }


    m = /(?:[έε]νταση|ενταση)\s*(?:στο|σε|στο\s+)?(\d{1,3})\s*%?/.exec(s);
    if (m) return { type: 'volume', value: Math.min(100, parseInt(m[1], 10)) / 100 };
    if (/([έε]νταση|ενταση)/.test(s)) {
      if (/(π[άα]νω|πανω|δυνατ[άα]|δυνατα|αύξησε|αυξησε)/.test(s)) return { type: 'volume', op: 'up' };
      if (/(κ[άα]τω|κατω|σιγ[άα]|σιγα|μείωσε|μειωσε|σίγαση|σιγαση)/.test(s)) return { type: 'volume', op: 'down' };
    }

    // ── Echo timer management — cancel by name (before the generic rule) ──
    m = /σταμάτα\s+το\s+(?:χρονόμετρο|χρονομετρο|ξυπνητήρι|ξυπνητηρι)\s+(\S+)/.exec(s);
    if (m) return { type: 'timerCancel', name: m[1].trim().toLowerCase() };

    if (/(χρονόμετρο|χρονομετρο|χρονομέτρου)/.test(s)) {
      const ms = parseRelativeGr(s);
      // Named timer: "χρονόμετρο ζυμαρικών για 5 λεπτά"
      const lmT = /χρονόμετρ(?:ο|ου)?\s+(.+?)\s+για\s+(?:\d|ένα|ενα|μια|δύο|τρία|τέσσερα|πέντε|δέκα|είκοσι)/.exec(s);
      const labT = lmT ? cap(lmT[1].trim()) : 'Χρονόμετρο';
      if (ms) return { type: 'timer', ms: ms, label: labT };
      return { type: 'timer', needWhen: true, partial: { label: labT } };
    }

    // ── Round 2: list alarms/reminders (before the set-alarm rule) ──
    if (/(ποια ξυπνητήρια|τι ξυπνητήρια|λίστα.*ξυπνητηρ|ξυπνητήρια τρέχουν|ξυπνητήρια έχω)/.test(s)) {
      return { type: 'scheduleList', kind: 'alarm' };
    }
    if (/(ποιες υπενθυμίσεις|τι υπενθυμίσεις|λίστα.*υπενθυμ|υπενθυμίσεις τρέχουν|υπενθυμίσεις έχω)/.test(s)) {
      return { type: 'scheduleList', kind: 'reminder' };
    }

    if (/(ξυπνητήρι|ξυπνητηρι|ξυπνητήρι)/.test(s)) {
      const at = parseWhenGr(s, now);
      if (at) return { type: 'alarm', atMs: at, label: 'Ξυπνητήρι' };
      return { type: 'alarm', needWhen: true, partial: { label: 'Ξυπνητήρι' } };
    }

    // ── Round 2: now playing / shuffle / repeat / snooze (Greek) ──
    if (/(τι πα[ίι]ζει|ποιο τραγούδι|τι κομμάτι πα[ίι]ζει)/.test(s)) return { type: 'nowPlaying' };
    if (/(shuffle|ανακάτεμ)/.test(s)) {
      return { type: 'media', op: 'shuffle', on: !/(κλείσε|κλεισε|off)/.test(s) };
    }
    if (/(repeat|επανάληψ)/.test(s) && /(άνοιξε|ανοιξε|κλείσε|κλεισε|on|off|ξεκίνα)/.test(s)) {
      return { type: 'media', op: 'repeat', on: !/(κλείσε|κλεισε|off)/.test(s) };
    }
    if (/(αναβολή|αναβαλε|αναβάλλ|ξαναχτύπα|ξαναχτυπα)/.test(s)) {
      const sm2 = /(\d+)\s*(?:λεπτά|λεπτα|min)/.exec(s);
      return { type: 'snooze', minutes: sm2 ? parseInt(sm2[1], 10) : 9 };
    }

    // "βάλε/παίξε X" — μουσική, τραγούδι, ή κάτι συγκεκριμένο στο YouTube
    const playWord = /(?:πα[ίι]ξε|β[άα]λε|μουσικ|τραγο[ύυ]δι)/.test(s);
    const otherThing = /(?:έντ[αα]ση|ενταση|φωτειν|φακ|ξυπνητ|υπενθ|χρον[όο]μ|θερμοκρ|μπαταρ)/.test(s);
    if (playWord && !otherThing) {
      if (/(επόμενο|επομενο|next)/.test(s) && /(τραγο[ύυ]δι|κομμ[άα]τι|μουσικ)/.test(s)) {
        return { type: 'media', op: 'next' };
      }
      if (/(προηγο[ύυ]μενο|προηγουμενο)/.test(s) && /(τραγο[ύυ]δι|κομμ[άα]τι|μουσικ)/.test(s)) {
        return { type: 'media', op: 'prev' };
      }
      if (/(σταμ[άα]τα|πα[ύυ]σε|παυσε)/.test(s) && /(μουσικ|τραγο[ύυ]δι)/.test(s)) {
        return { type: 'media', op: 'pause' };
      }
      m = /(?:πα[ίι]ξε|β[άα]λε|ξεκ[ίι]να)\s+(.+)$/.exec(s);
      let q = m ? m[1].replace(/\s+(?:στο|στη|στην|σε)\s+(?:youtube|you tube|spotify|yt music|yt)\s*$/, '').trim() : '';
      q = q.replace(/^(?:το\s+|τη\s+|την\s+|τον\s+|ένα\s+|ενα\s+)?/, '')
        .replace(/^(?:τραγο[ύυ]δι|κομμ[άα]τι)\s+/, '')
        .replace(/\b(?:σε παρακαλ[ώω]|τώρα|τωρα|για μ[έε]να)\b/g, '')
        .trim();
      q = q.replace(/^(?:λ[ίι]γ[ηο]|καπ[οό]ια|χαλαρ[ήη]|χαλαρη)\s+/, '').trim();
      const app = musicApp(s);
      if (!q || isGenericMusic(q) || /^(?:αυτ[όο]|αυτο|χαλαρ[άα]|χαλαρα)$/.test(q)) {
        return app ? { type: 'music', app: app } : { type: 'music' };
      }
      if (app === 'spotify') return { type: 'music', app: 'spotify', query: q };
      return { type: 'youtube', query: q, play: true, app: app || undefined };
    }

    if (/(υπενθύμιση|υπενθυμιση|θύμισ[εέ]|θυμισε|θυμήσου|θυμησου)/.test(s)) {
      m = /(?:να|για|ότι|οτι)\s+(.+)$/.exec(s);
      let what = m ? m[1] : s.replace(/.*(?:υπενθύμιση|υπενθυμιση|θύμισε|θυμισε|θυμήσου|θυμησου)\s*/, '');
      what = what.replace(/\s+(σε|στις|αύριο|αυριο|μετ[άα]\s+απ[όο]|το\s+πρ[ωω]ί|το\s+βρ[άα]δυ)\s.*$/, '').trim();
      if (!what) what = 'Υπενθύμιση';
      const at = parseWhenGr(s, now);
      if (at) return { type: 'reminder', atMs: at, title: cap(what), message: cap(what) };
      return { type: 'reminder', needWhen: true, partial: { title: cap(what), message: cap(what) } };
    }

    if (/(ξεκ[ίι]να|πα[ίι]ξε|β[άα]λε)/.test(s) && /(μουσικ|music)/.test(s)) return { type: 'music' };

    m = /(?:[άα]νοιξε|ανοιξε|τρ[έε]ξε|τρεξε)\s+(?:το\s+|την\s+|τη\s+)?(.+)$/.exec(s);
    if (m) {
      const q = m[1].trim();
      if (q && !/^(αυτό|αυτο|εκείνο|εκεινο)$/.test(q)) return { type: 'openApp', query: q };
    }

    if (/(ακ[ύυ]ρωσε|ακυρωσε|σβ[ήη]σε|σβησε|δι[άα]γραψε|διαγραψε)/.test(s) &&
        /(υπενθ[ύυ]μιση|υπενθυμιση|ξυπνητ[ήη]ρι|ξυπνητηρι|χρον[όο]μετρο|χρονομετρο)/.test(s)) {
      const kind = /ξυπνητ/.test(s) ? 'alarm' : /χρον[όο]μετρ|χρονομετρ/.test(s) ? 'timer' : 'reminder';
      return { type: 'cancel', kind: kind, all: true };
    }

    // ── Echo timer management (Greek) ──
    if (/(ποια χρονόμετρα τρέχουν|τα χρονόμετρα)\b/.test(s) || /^τι λείπει/.test(s)) {
      return { type: 'timerList', nearest: /^τι λείπει/.test(s) };
    }
    // ── Weather (Greek) — Open-Meteo, keyless ──
    if (/(?:καιρ[όο]|θέρμοκρασ[ίι]α|βροχ[ήη]|συνν[εέ]φι[αά]|ζ[έέ]χει|ζ[έέ]ση|χίνι|υγρασ[ίι]α)/i.test(s) || /\bπώς είναι\b/.test(s)) {
      const when = /αύριο/.test(s) ? 'tomorrow' : /σήμερα/.test(s) ? 'today' : 'now';
      return { type: 'weather', when };
    }

    // ── Routines (Greek) — "καλημέρα" / "καληνύχτα" / "φεύγω" ──
    if (/^καλ[ηϊ]μ[έε]ρ[αά]/.test(s)) return { type: 'routine', name: 'morning' };
    if (/^καλ[ηϊ]ν[ύυ]χτ[αά]/.test(s)) return { type: 'routine', name: 'night' };
    if (/^φ[εέ]\u03cdγω/.test(s)) return { type: 'routine', name: 'leaving' };

    // ── Announcements (Greek) — T13 ──
    const ANN_PHRASE = 'ανακοίνωσε';
    if (s.startsWith(ANN_PHRASE)) {
      return { type: 'announce', message: s.slice(ANN_PHRASE.length).trim().replace(/[.!?]+$/, '') };
    }

    // ── News briefing (Greek) — RSS, keyless ──
    if (/(?:^(?:τα|το) νέα$|^τι νέα$|διάβασε τα νέα|πες μου τα νέα|ακούστε τα νέα)/.test(s)) {
      return { type: 'news' };
    }
    // ── Round 4: repeat the last answer (Greek) ──
    if (fz(/^(επανάληψε|πες το ξανά|ξαναπες το|ξαναπες)$/)) return { type: 'repeat' };

    // ── Global stop (Greek) — T14 ──
    if (/^(?:σταμάτα|στοπ|άκυρο)$/.test(s)) return { type: 'stop' };

    return null;
  }

  /* ── intent parser ─────────────────────────────────────────────── */
  // Returns one of:
  //   null                       → not a local command, send to Hermes
  //   {type, ...}                → executable action
  //   {type, needWhen, partial}  → scheduling action missing its time

  function parseIntent(text, nowMs) {
    const t = String(text || '').trim();
    const s = t.toLowerCase();
    if (!s) return null;
    const now = nowMs == null ? Date.now() : nowMs;
    // Fuzzy helpers for the English rules (the Greek rules have their own
    // versions inside parseGreek): patterns run on the utterance, then on a
    // deaccented copy (users often speak without accent marks).
    const sF = deaccent(s);
    const fzm = (rx) => {
      const m = rx.exec(s);
      if (m && m[0]) return m;
      try { return new RegExp(deaccent(rx.source), rx.flags).exec(sF) || null; }
      catch (e) { return null; }
    };

    // Greek input goes to the Greek rules first, then falls through to English
    if (/[\u0370-\u03ff\u1f00-\u1fff]/.test(t)) {
      const gr = parseGreek(t, now);
      if (gr) return gr;
    }

    // ── wake tail may itself be a command ──
    const sw = splitWake(t);
    const body = sw.wake && sw.rest ? sw.rest : t;

    // Declared once here: the rules below all assign to `m`, and a `let` further
    // down would put them in the temporal dead zone (ReferenceError killed every
    // English utterance before it reached a single rule).
    let m;

    // ── Routines — "good morning" / "good night" / "I'm leaving" ──
    if (/^good morning/.test(s) || /^good evening/.test(s)) return { type: 'routine', name: 'morning' };
    if (/^good night/.test(s)) return { type: 'routine', name: 'night' };
    if (/^(?:i'?m\s+)?(?:leaving|going\s+away)\b/.test(s)) return { type: 'routine', name: 'leaving' };

    // ── Announcements (T13) ──
    // "announce dinner is ready", "broadcast I'll be late"
    m = /^\s*(?:announce|broadcast)\s+(.+)$/.exec(s);
    if (m) return { type: 'announce', message: m[1].trim().replace(/[.!?]+$/, '') };

    // ── Global stop (T14) — exact match: works mid-TTS, mid-stream, mid-routine ──
    if (body.trim().toLowerCase() === 'stop' || /^(?:σταμάτα|στοπ|άκυρο)$/.test(s)) return { type: 'stop' };

    // ── Round 2: help / calculator / do-not-disturb / snooze (English) ──
    if (/^(help|help me|what can you do|what can i say|commands|show me (?:the )?commands)\b/.test(s)) return { type: 'help' };
    const calcEn = parseCalc(s);
    if (calcEn) return Object.assign({ type: 'calc' }, calcEn);
    if (/^(?:repeat(?:\s+(?:that|it))?|say\s+(?:that|it)\s+again|say again)$/.test(s)) return { type: 'repeat' };
    {
      const dmD = /\bfor\s+(\d+)\s*(hours?|hrs?|minutes?|mins?)\b/.exec(s);
      const dndMin = dmD ? parseInt(dmD[1], 10) * (/h/.test(dmD[2]) ? 60 : 1) : null;
      if (/\bdo not disturb\b/.test(s)) {
        const act = { type: 'dnd', on: !/\b(off|disable|cancel|stop)\b/.test(s) };
        if (act.on && dndMin) act.minutes = dndMin;
        return act;
      }
      if (/\b(?:mute|unmute)\s+(?:the\s+)?(microphone|mic)\b/.test(s) ||
          /\bturn\s+(off|on)\s+(?:the\s+)?(microphone|mic)\b/.test(s) ||
          /\bstop listening\b/.test(s)) {
        const off = /\bstop\b/.test(s) || /\bturn\s+off\b/.test(s) || /\bmute\b/.test(s);
        const act = { type: 'dnd', on: off && !/\bunmute\b/.test(s) };
        if (act.on && dndMin) act.minutes = dndMin;
        return act;
      }
    }
    m = /^\s*snooze(?:\s+(?:the\s+alarm|for))?\s*(?:(\d+)\s*(?:minutes?|mins?))?\s*$/.exec(s) ||
        /^\s*snooze\s+(?:it\s+)?(?:for\s+)?(\d+)\s*(?:minutes?|mins?)\s*$/.exec(s);
    if (m) return { type: 'snooze', minutes: m[1] ? parseInt(m[1], 10) : 9 };

    // ── News briefing (RSS, keyless) ──
    // "what is the news", "read the headlines", "flash briefing"
    if (/^(?:what'?s the news|what is the news|read the news|tell me the news|give me the news|show me the news|read the headlines|the headlines|the news|news please|flash briefing)\b/.test(s)) {
      return { type: 'news' };
    }


    // simple on/off commands for torch, brightness, volume
    m = /\b(turn|switch|set)\s+(on|off)\s+(the\s+)?(torch|flashlight|flash)\b/.exec(s);
    if (m) return { type: 'torch', on: m[2] === 'on' };
    m = /\b(turn|switch|set)\s+(on|off)\s+(the\s+)?(brightness|screen)\b/.exec(s);
    if (m) return { type: 'brightness', op: m[2] === 'on' ? 'up' : 'down' };
    m = /\b(turn|switch|set)\s+(on|off)\s+(the\s+)?(volume|sound|music)\b/.exec(s);
    if (m) return { type: 'volume', op: m[2] === 'on' ? 'up' : 'down' };

    // flashlight / torch
    if (/\b(flashlight|torch|flash)\b/.test(s)) {
      const off = /\b(off|disable|stop)\b/.test(s);
      if (/\b(on|turn|start|enable)\b/.test(s) || !off) return { type: 'torch', on: !off };
      return { type: 'torch', on: false };
    }

    // ── Home Assistant: lights — dim/colour (Round 2, before plain on/off) ──
    // "dim the kitchen lights to 50%", "set the bedroom light brightness to 30%",
    // "make the lights red", "turn the kitchen light blue"
    if (/\b(lights?|lamps?|bulbs?)\b/.test(s)) {
      const colEn = lightColor(s);
      const pmEn = /(\d{1,3})\s*(?:%|percent)/.exec(s);
      const wantVerb = /\b(dim|set|make|turn|change|put|brighten)\b/.test(s);
      if ((colEn || pmEn) && wantVerb && !/\b(off)\b/.test(s)) {
        let tgt = s.replace(/\b(dim|set|make|turn|change|put|brighten|switch|the|to|it|please)\b/g, ' ')
          .replace(/\b(lights?|lamps?|bulbs?|brightness)\b/g, ' ')
          .replace(/\d{1,3}\s*(?:%|percent)?/g, ' ')
          .replace(colEn || ' drifts', ' ')
          .replace(/\s+/g, ' ').trim();
        if (colEn) tgt = tgt.replace(new RegExp('\\b' + (lightColorWord(s) || 'zzz') + '\\b'), ' ').trim();
        tgt = tgt.replace(/\b(in|at|of)\b/g, ' ').replace(/\s+/g, ' ').trim();
        return { type: 'ha', domain: 'light', service: 'turn_on',
                 target: tgt || null,
                 ...(pmEn && parseInt(pmEn[1], 10) <= 100 ? { value: parseInt(pmEn[1], 10) } : {}),
                 ...(colEn ? { color: colEn } : {}) };
      }
    }

    // ── Home Assistant: lights ──
    // "turn on/off the (kitchen) lights", "lights off", "turn on the lamp"
    m = /\b(?:turn|switch)\s+(on|off)\s+(?:the\s+)?(?:(.+?)\s+)?(?:lights?|lamps?|bulbs?)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'light', service: m[1] === 'on' ? 'turn_on' : 'turn_off',
                    target: (m[2] || '').replace(/\b(?:the|in|at|of)\b/g, '').trim() || null };
    // "close/shut the bedroom light", "open the kitchen light" — people say
    // this for lights as often as "turn off".
    m = /\b(close|shut|kill|switch\s+off)\s+(?:the\s+)?(?:(.+?)\s+)?(?:lights?|lamps?|bulbs?)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'light', service: 'turn_off',
                    target: (m[2] || '').replace(/\b(?:the|in|at|of)\b/g, '').trim() || null };
    m = /\b(?:open|switch\s+on)\s+(?:the\s+)?(?:(.+?)\s+)?(?:lights?|lamps?|bulbs?)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'light', service: 'turn_on',
                    target: (m[2] || '').replace(/\b(?:the|in|at|of)\b/g, '').trim() || null };
    m = /^(?:(.+?)\s+)?(?:lights?|lamps?|bulbs?)\s+(?:on|off)\b/.exec(s);
    if (m && /\b(on|off)\b/.test(s)) {
      const onOff = /\boff\b/.test(s) ? 'turn_off' : 'turn_on';
      return { type: 'ha', domain: 'light', service: onOff,
               target: (m[1] || '').replace(/\b(?:the|in|at|of)\b/g, '').trim() || null };
    }

    // ── Home Assistant: scripts and scenes ──
    // "run the goodnight script", "activate the movie scene"
    m = /\b(?:run|start|trigger|execute|activate)\s+(?:the\s+)?script\s+(.+)$/.exec(s);
    if (!m) m = /\b(?:run|start|trigger|execute|activate)\s+(?:the\s+)?(.+?)\s+script\b/.exec(s);
    if (m) return { type: 'ha', domain: 'script', service: 'turn_on', target: m[1].trim() };
    m = /\b(?:activate|run|start|trigger|set)\s+(?:the\s+)?scene\s+(.+)$/.exec(s);
    if (!m) m = /\b(?:activate|run|start|trigger|set)\s+(?:the\s+)?(.+?)\s+scene\b/.exec(s);
    if (m) return { type: 'ha', domain: 'scene', service: 'turn_on', target: m[1].trim() };

    // ── Home Assistant: fans, covers, locks, named switches ──
    // A switch is only recognised by its noun ("the coffee machine switch"), so
    // "άνοιξε το Spotify" and "open the camera" still reach their own rules.
    m = /\b(?:turn|switch)\s+(on|off)\s+(?:the\s+)?(?:(.+?)\s+)?(?:fan)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'fan', service: m[1] === 'on' ? 'turn_on' : 'turn_off',
                    target: (m[2] || '').trim() || null };
    m = /\b(?:turn|switch)\s+(on|off)\s+(?:the\s+)?(?:(.+?)\s+)?(?:switch|plug|socket|outlet)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'switch', service: m[1] === 'on' ? 'turn_on' : 'turn_off',
                    target: (m[2] || '').trim() || null };
    m = /\b(?:open|close|shut)\s+(?:the\s+)?(?:(.+?)\s+)?(?:blinds|curtains|shutters|garage|gate)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'cover', service: /^(open)$/.test(m[0].split(/\s+/)[0]) ? 'open_cover' : 'close_cover',
                    target: (m[1] || '').trim() || null };
    m = /\b(lock|unlock)\s+(?:the\s+)?(?:(.+?)\s+)?(?:door|lock)\b/.exec(s);
    if (m) return { type: 'ha', domain: 'lock', service: m[1] === 'lock' ? 'lock' : 'unlock',
                    target: (m[2] || '').trim() || null };

    // ── todo: count-based adds — "to add 4 items at once", "to put 4 items on the list" ──
    // ("to list N items a once" style phrases still fall through to the list/items rule.)
    m = fzm(/(?:to\s+)?(?:add|put|write)\s+(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty)\s+(?:items?|things?|tasks?)\s+(?:at\s+once|a\s+once|together|at\s+a\s+time|in\s+one\s+go|all\s+at\s+once)\b/);
    if (m) {
      const n = numWord(m[1]);
      if (n != null) return { type: 'todo', op: 'add', item: String(n) + (n === 1 ? ' item' : ' items'),
                              target: /\bsupermarket\b/.test(s) ? 'supermarket' : null };
    }

    // ── Home Assistant: shopping list + calendar (English) ──
    if (/\b(list|shopping list|groceries|supermarket)\b/.test(s) || /\b(going|off) to (the )?(supermarket|shop)\b/.test(s)) {
      const tgt = /\bsupermarket\b/.test(s) ? 'supermarket' : null;
      if (/\b(going|off) to (the )?(supermarket|shop)\b/.test(s) || /\bsend\b.*\b(list|it)\b/.test(s) || /\bsend me the list\b/.test(s)) {
        const nm = spokenName(s);
        return nm ? { type: 'todo', op: 'send', target: tgt, name: nm }
          : { type: 'todo', op: 'send', target: tgt };
      }
      m = fzm(/\b(?:add|put|write)\s+(.+)\s+(?:to|on)\s+(?:the\s+|my\s+)?(?:shopping\s+)?list\b/);
      if (m) { const act = todoAddAction(m[1], tgt, false); if (act) return act; }
      // Item AFTER the list phrase: "add to my shopping list olive oil"
      m = fzm(/\b(?:add|put|write)\s+(?:to|on)\s+(?:the\s+|my\s+)?(?:shopping\s+)?list\s+(.+)$/);
      if (m) { const act = todoAddAction(m[1], tgt, false); if (act) return act; }
      // "to add X to the list" — leading "to"
      m = fzm(/\bto\s+(?:add|put|write)\s+(.+?)\s+(?:to|on)\s+(?:the\s+|my\s+)?(?:shopping\s+)?list\b/);
      if (m) { const act = todoAddAction(m[1], tgt, false); if (act) return act; }
      m = /\b(?:remove|delete|take)\s+(.+?)\s+(?:off|out of|from)\s+(?:the\s+|my\s+)?(?:list|shopping list)\b/.exec(s);
      if (m) return { type: 'todo', op: 'remove', item: m[1].trim(), target: tgt };
      if (/\b(clear|empty|wipe|clean)\b.*\b(list)\b/.test(s)) return { type: 'todo', op: 'clear', target: tgt };
      return { type: 'todo', op: 'items', target: tgt };
    }

    // ── Round 4: calendar create — "add dentist appointment to my calendar tomorrow at 10"
    {
      let ca = /\b(?:add|create|put|schedule|book)\s+(?:a\s+|an\s+|the\s+)?(.+?)\s+(?:to|on|into)\s+(?:the\s+|my\s+)?calendar\b/.exec(s);
      let caTitle = ca ? ca[1].trim() : null;
      if (!ca) {
        const ca2 = /\b(?:add|create|schedule|book)\s+(?:a\s+)?(appointment|meeting|event)\s+(?:for|with|to)\s+(.+?)(?=\s+(?:on|at|tomorrow|today|in\s+\d)|$)/.exec(s);
        if (ca2) { ca = ca2; caTitle = cap(ca2[1] + ' with ' + ca2[2].trim()); }
      }
      if (caTitle) {
        caTitle = caTitle.replace(/\s+(in|at|on|tomorrow|today)\s.*$/, '').trim();
        const atC = parseWhen(body, now);
        if (atC != null) return { type: 'calendarAdd', title: cap(caTitle), atMs: atC };
        return { type: 'calendarAdd', needWhen: true, partial: { title: cap(caTitle) } };
      }
    }

    if (/\b(calendar|schedule|appointments?)\b/.test(s) ||
        (/\b(what|anything|do i have)\b/.test(s) && /\b(today|tomorrow|this week|on (monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/.test(s))) {
      const tomorrow = /\btomorrow\b/.test(s);
      const week = /\b(week|next few days)\b/.test(s);
      return { type: 'calendar', startDay: tomorrow ? 1 : 0, days: week ? 7 : 1 };
    }

    // ── Home Assistant: climate ──
    // "set temperature to 22", "set the thermostat to 21"
    m = /\b(?:set|change)?\s*(?:the\s+)?(?:temperature|thermostat)\s*(?:to)?\s*(\d{1,2})\s*(?:degrees?|°|c\b)?/.exec(s);
    if (m) return { type: 'ha', domain: 'climate', service: 'set_temperature',
                    target: null, value: parseInt(m[1], 10) };
    if (/\b(?:turn|switch)\s+(?:on|off)?\s*(?:the\s+)?(?:heating|thermostat|ac|air conditioning|air conditioner)\b/.test(s)) {
      const off = /\boff\b/.test(s);
      return { type: 'ha', domain: 'climate', service: off ? 'turn_off' : 'turn_on', target: null };
    }

    // brightness
    m = /\bbrightness\s+(?:to\s+)?(\d{1,3})\s*%?\b/.exec(s);
    if (m) return { type: 'brightness', value: Math.min(100, parseInt(m[1], 10)) / 100 };
    if (/\bbrightness\s+(up|higher|brighter)\b/.test(s)) return { type: 'brightness', op: 'up' };
    if (/\bbrightness\s+(down|lower|dimmer|dim)\b/.test(s)) return { type: 'brightness', op: 'down' };

    // volume
    m = /\bvolume\s+(?:to\s+)?(\d{1,3})\s*%?\b/.exec(s);
    if (m) {
      const stream = /\balarm\b/.test(s) ? 'alarm' : /\bring(er)?\b/.test(s) ? 'ring' : 'media';
      return { type: 'volume', value: Math.min(100, parseInt(m[1], 10)) / 100, stream: stream };
    }
    if (/\bvolume\s+(up|louder|higher)\b/.test(s)) return { type: 'volume', op: 'up' };
    if (/\bvolume\s+(down|quieter|lower|mute|silence)\b/.test(s)) {
      return { type: 'volume', op: /mute|silence/.test(s) ? 'mute' : 'down' };
    }

    // settings panels
    m = /\b(?:open|show|go to)\s+(?:the\s+)?(wifi|wi-fi|wireless|bluetooth|sound|audio|display|screen|battery|apps?)\s*(?:settings)?\b/.exec(s);
    if (m && (/\bsettings\b/.test(s) || /\b(open|show|go to)\b/.test(s))) {
      const panel = m[1].replace('wi-fi', 'wifi').replace('wireless', 'wifi').replace('audio', 'sound');
      return { type: 'settings', panel: panel === 'screen' ? 'display' : panel };
    }

    // "open youtube and play X" / "open spotify and play" — a named app must be
    // honoured (the old rules answered "music" and opened YT Music whatever the
    // user asked for).
    m = /^(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?(yt music|youtube music|you\s*tube|youtube|spotify)\b(.*)$/.exec(body.toLowerCase());
    if (m) {
      const name = m[1].replace(/\s+/g, ' ');
      const app = /spotify/.test(name) ? 'spotify' : /music/.test(name) ? 'ytmusic' : 'youtube';
      const rest = (m[2] || '').replace(/^\s*(?:,|and|then|και)\s*/, '').trim();
      // "open youtube.com" is a link, not an app launch
      if (/^[./]/.test(rest)) return { type: 'url', url: 'https://' + name.replace(/\s+/g, '') + rest };
      if (!rest) return { type: 'openApp', query: name };
      const wantsSearch = /^(?:and\s+)?(?:search|find|look for)\b/.test(rest);
      const verb = /^(?:and\s+)?(?:play|put on|queue up|search(?:\s+for)?|find|look for)\s+(.*)$/.exec(rest);
      // "open spotify and play" (no song) leaves a bare verb behind — that is
      // a generic request, not a track called "play".
      let q = (verb ? verb[1] : rest).trim();
      if (/^(?:play|put on|queue up|search|find|look for|playing)$/.test(q)) q = '';
      // "open spotify and play despacito" must stay in Spotify: search there
      // and tap the result instead of falling back to YouTube.
      if (app === 'spotify') {
        return q && !isGenericMusic(q)
          ? { type: 'music', app: 'spotify', query: q }
          : { type: 'music', app: 'spotify' };
      }
      if (app === 'ytmusic') return { type: 'music', app: 'ytmusic' };
      if (!q || isGenericMusic(q)) return { type: 'music', app: 'youtube' };
      return { type: 'youtube', query: q, play: !wantsSearch };
    }

    // "start playing (on yt music / spotify / youtube)" → start the music app.
    // Only for generic requests: "play some lofi music" names a track and must
    // fall through to the YouTube search below.
    const playTail = (/(?:start|play|put on|resume)\s+(?:playing\s+)?(?:on\s+)?(.+)$/.exec(s) || [])[1] || '';
    if (/\b(start|play|put on|resume)\b/.test(s) && /\bmusic\b/.test(s) && isGenericMusic(playTail)) {
      return { type: 'music', app: musicApp(s) || undefined };
    }
    if (/^(?:start|play|put on|resume)\s+(?:playing\s+)?(?:on\s+)?(?:yt|youtube|spotify|yt music|youtube music)\s*$/.test(s)) {
      return { type: 'music', app: musicApp(s) || undefined };
    }
    if (/^(?:start|play)\s+playing\s*$/.test(s)) return { type: 'music' };
    if (/\b(stop|pause)\s+music\b/.test(s)) return { type: 'music', op: 'pause' };
    if (/\b(resume|continue)\s+music\b/.test(s)) return { type: 'music', op: 'play' };

    // "open google" / "use google" → open Google search
    if (/\b(?:open|go to|use)\s+google\b/.test(s)) return { type: 'search', query: '' };

    // "countdown for 5 seconds" — "countdown" as an alias for the timer rule.
    // Must come before the openApp rule below (it would swallow "start countdown").
    m = /\b(?:a|an|start|set|run)?\s*countdown\s*(?:for|of)?\s*(.+)$/.exec(body.toLowerCase());
    if (m) {
      const ms = parseRelative('in ' + m[1]);
      if (ms != null) return { type: 'timer', ms: ms, label: cap(m[1].trim()) };
    }

    // open an app
    m = /\b(?:open|launch|start|run)\s+(?:the\s+)?(.+?)\s*$/.exec(body.toLowerCase());
    if (m && !/^(settings\b)/.test(m[1]) && !/\b(a|the)?\s*(timer|alarm|reminder)\b/.test(m[1])) {
      const q = m[1].trim();
      // "open youtube.com" is a link, not an app launch
      if (/^(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+\/?\S*$/.test(q)) {
        return { type: 'url', url: /^https?:\/\//.test(q) ? q : 'https://' + q };
      }
      if (q && !/^(it|this|that|one)\b/.test(q)) return { type: 'openApp', query: q };
    }

    // ── Round 2: list alarms/reminders (before cancel-by-name) ──
    if (/^(?:what|which|list|show|tell me)\b.*\b(alarms|reminders)\b/.test(s) &&
        !/\b(cancel|delete|remove|set|add|create)\b/.test(s)) {
      return { type: 'scheduleList', kind: /\breminders\b/.test(s) ? 'reminder' : 'alarm' };
    }

    // ── Echo timer management — cancel by name ──
    // "cancel the pasta timer" — the generic cancel rule below only handles
    // the all-cancel case; this handles the named one.
    m = /\b(?:cancel|stop|end)\s+(?:the\s+)?([a-z][\w '-]{0,40}?)\s*(?:timer|timers)\b/.exec(s);
    if (m) {
      const name = m[1].trim().toLowerCase();
      return name ? { type: 'timerCancel', name } : { type: 'cancel', kind: 'timer', all: true };
    }
    // Round 2: "cancel the dentist reminder" / "cancel the wake-up alarm"
    m = /\b(?:cancel|stop|end)\s+(?:the\s+|my\s+)?([a-z][\w '-]{0,40}?)\s+(alarm|reminder)\b/.exec(s);
    if (m) {
      const name = m[1].trim().toLowerCase();
      if (name && !/^(my|the|a|an|all)$/.test(name)) return { type: 'timerCancel', name };
    }

    // cancel
    if (/\b(cancel|clear|delete|remove)\b.*\b(reminders?|alarms?|timers?)\b/.test(s)) {
      const kind = /\balarms?\b/.test(s) ? 'alarm' : /\btimers?\b/.test(s) ? 'timer' : 'reminder';
      return { type: 'cancel', kind: kind, all: !/\bthe\s+(last|most recent)\b/.test(s) };
    }

    // ── named timers: "set a pasta timer for 5 minutes",
    //    "set a timer for pasta for 5 minutes", "timer for 10 minutes to boil eggs"
    if (/\btimer\b/.test(s)) {
      const dm2 = /\b(\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/.exec(s);
      if (dm2) {
        const n2 = numWord(dm2[1]);
        const unit2 = dm2[2].startsWith('sec') ? 1e3 : dm2[2].startsWith('min') ? 6e4 : 36e5;
        if (n2 != null) {
          let lab = null;
          let lm3 = /\b(?:a|the|my)\s+([a-z][\w ]*?)\s+timer\b/.exec(s);
          if (lm3) lab = lm3[1].trim();
          if (!lab) { lm3 = /\btimer\s+for\s+(.+?)\s+for\s+(?:\d|an?\b|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b)/.exec(s); if (lm3) lab = lm3[1].trim(); }
          if (!lab) { lm3 = /\btimer\s+for\s+[\d\w ]+?\s+to\s+(.+)$/.exec(s); if (lm3) lab = lm3[1].trim(); }
          if (lab) lab = lab.replace(/\s+(please|now)$/, '');
          return { type: 'timer', ms: n2 * unit2, label: lab ? cap(lab) : 'Timer' };
        }
      }
    }

    // timer (duration only, no clock)
    m = /\b(?:start|set|run)?\s*a?\s*timer\s*(?:for)?\s*(.+)$/.exec(body.toLowerCase());
    if (m) {
      const ms = parseRelative('in ' + m[1]);
      if (ms != null) return { type: 'timer', ms: ms, label: 'Timer' };
    }

    // alarm — scheduling phrase using alarm word
    if (/\balarm\b/.test(s)) {
      const at = parseWhen(body, now);
      let title = (/\bfor\s+(.+)$/.exec(body.toLowerCase()) || [])[1];
      if (title) title = title.replace(/\s+(in|at|on|tomorrow|today)\s.*$/, '').trim();
      if (title && /^\d{1,2}(:\d{2})?\s*(am|pm)$/.test(title)) title = '';
      if (at != null) return { type: 'alarm', atMs: at, label: title ? cap(title) : 'Alarm' };
      return { type: 'alarm', needWhen: true, partial: { label: title ? cap(title) : 'Alarm' } };
    }

    // reminder — "put/set/create a reminder (to|for) X (when)"
    m = /\b(?:put|set|create|make|add)\s+(?:me\s+)?(?:a\s+)?reminders?\s*(?:to|for|about|of)?\s*(.*)$/.exec(body.toLowerCase());
    if (m) {
      const what = m[1].replace(/\s+(in|at|on|tomorrow|today)\s.*$/, '').trim() || 'Reminder';
      const at = parseWhen(body, now);
      if (at != null) return { type: 'reminder', atMs: at, title: cap(what), message: cap(what) };
      return { type: 'reminder', needWhen: true, partial: { title: cap(what), message: cap(what) } };
    }

    // bare "remind me to X (in ...)" without the word reminder
    m = /\bremind\s+me\s+(?:to|about|that)\s+(.+)$/.exec(body.toLowerCase());
    if (m) {
      const what = m[1].replace(/\s+(in|at|on|tomorrow|today)\s.*$/, '').trim();
      const at = parseWhen(body, now);
      if (at != null) return { type: 'reminder', atMs: at, title: cap(what), message: cap(what) };
      return { type: 'reminder', needWhen: true, partial: { title: cap(what), message: cap(what) } };
    }

    // time / date / battery (answered locally, no brain round-trip)
    if (/^(what'?s? (the )?time|what time is it|tell me the time)\b/.test(s)) return { type: 'time' };
    if (/^(what'?s? (the )?date|what day is it|what'?s? today)\b/.test(s)) return { type: 'date' };
    if (/\b(battery|charge level|how much power)\b/.test(s)) return { type: 'battery' };

    // ── phone surface: calls, web, video, navigation, media keys ──

    // ── Round 2: now playing / shuffle / repeat (English) ──
    if (/^(what|what'?s)\b.*\b(playing|now playing)\b/.test(s) ||
        /\bwhat song is (this|playing)\b/.test(s) ||
        /^now playing\??$/.test(s)) return { type: 'nowPlaying' };
    if (/\bshuffle\b/.test(s)) {
      return { type: 'media', op: 'shuffle', on: /\boff\b/.test(s) ? false : /\bon\b/.test(s) ? true : null };
    }
    if (/\brepeat\b/.test(s) && /\b(on|off)\b/.test(s)) {
      return { type: 'media', op: 'repeat', on: /\bon\b/.test(s) };
    }

    // media transport (checked before "play X on youtube")
    if (/\b(pause|resume)\b/.test(s) && /\b(music|song|video|it|that|playback)\b/.test(s)) {
      return { type: 'media', op: /\bpause\b/.test(s) ? 'pause' : 'play' };
    }
    if (/\b(next|skip)\b\s*(song|track|one)?\b/.test(s) && /\b(song|track|music|it)\b/.test(s)) {
      return { type: 'media', op: 'next' };
    }
    if (/\b(previous|last)\s+(song|track)\b/.test(s)) return { type: 'media', op: 'prev' };

    // "play X on youtube" / "youtube X"
    m = /\b(?:play|put on|find)\s+(.+?)\s+on\s+(?:youtube|you tube)\b/.exec(body.toLowerCase());
    if (m) return { type: 'youtube', query: m[1].trim(), play: true };
    m = /^(?:open\s+)?youtube\s+(?:and\s+)?(?:play|search|find)?\s*(.*)$/.exec(body.toLowerCase());
    if (m) {
      return { type: 'youtube', query: (m[1] || '').trim(), play: !/\bsearch\b/.test(s) };
    }

    // "play X" / "put on X" → queue it up on YouTube. A plain phone can't
    // start Spotify playback by voice, but this at least opens the song.
    m = /^(?:play|put on|queue up|throw on)\s+(.+)$/.exec(body.toLowerCase());
    if (m) {
      const q = m[1]
        .replace(/\s+on\s+(?:youtube|you tube|yt|yt music|spotify)\s*$/, '')
        .replace(/^(?:the\s+)?(?:song|track|video)\s+/, '')
        .replace(/\b(?:please|now|for me)\b/g, '')
        .trim();
      if (!q || isGenericMusic(q) || /^(?:that|it|this|one|a song|the music)$/.test(q)) {
        return isGenericMusic(q) || /^(?:a song|the music)$/.test(q)
          ? { type: 'music', app: musicApp(s) || undefined }
          : { type: 'media', op: 'play' };
      }
      // "play X on spotify" names the player — keep it out of YouTube.
      if (musicApp(s) === 'spotify') return { type: 'music', app: 'spotify', query: q };
      return { type: 'youtube', query: q, play: true, app: musicApp(s) || undefined };
    }

    // "navigate to X" / "directions to X" / "take me to X"
    m = /\b(?:navigate|drive|directions?|take me)\s+to\s+(.+)$/.exec(body.toLowerCase());
    if (m) return { type: 'navigate', query: m[1].replace(/\b(?:please|now)\b/g, '').trim() };

    // "call X"
    m = /^(?:call|phone|dial)\s+(.+)$/.exec(body.toLowerCase());
    if (m) {
      const who = m[1].replace(/\b(please|now|for me)\b/g, '').trim();
      if (who && !/^(it|this|that|back)$/.test(who)) {
        const digits = who.replace(/[^\d+]/g, '');
        return { type: 'dial', number: digits.length >= 3 ? digits : '', contact: who };
      }
    }

    // "search (google) for X" / "look up X"
    m = /\b(?:search|google|look up|look for)\s+(?:for\s+)?(.+)$/.exec(body.toLowerCase());
    if (m) return { type: 'search', query: m[1].trim() };

    // "open example.com" / "open youtube.com"
    m = /\b(?:open|go to)\s+((?:https?:\/\/)?[\w-]+\.[a-z]{2,}\S*)\s*$/.exec(body.toLowerCase());
    if (m) {
      const raw = m[1];
      return { type: 'url', url: /^https?:\/\//.test(raw) ? raw : 'https://' + raw };
    }

    // "notify me that X" (a one-off notification, no time)
    m = /\bnotify\s+me\s+(?:that|about)?\s*(.+)$/.exec(body.toLowerCase());
    if (m && m[1].trim()) return { type: 'notify', title: cap(m[1].trim()) };

    // ── Echo timer management ──────────────────────────────────────
    // "what timers are running" / "how much time is left"
    if (/^(?:what timers are running|how much time is left)\b/.test(s) || /^ποια χρονόμετρα/.test(s) || /^τι λείπει/.test(s)) {
      return { type: 'timerList', nearest: /how much time is left/.test(s) };
    }
    // ── Weather (Open-Meteo, keyless) ──
    // "what's the weather", "will it rain tomorrow"
    m = /\b(?:weather|rain|hot|warm|cold)\b/.exec(s);
    if (m) {
      const when = /tomorrow/.test(s) ? 'tomorrow' : /today/.test(s) ? 'today' : 'now';
      return { type: 'weather', when };
    }


    return null;
  }

  function cap(s) {
    s = String(s || '').trim();
    return s ? s[0].toUpperCase() + s.slice(1) : s;
  }

  /* ── spoken confirmations ──────────────────────────────────────── */

  // Domains a spoken command may drive. Mirrors PalBridge.HA_ALLOWED_DOMAINS:
  // homeassistant (restart), shell_command, python_script, hassio are never
  // reachable, so a model reply can't turn into an admin action.
  const HA_DOMAINS = ['light', 'switch', 'climate', 'cover', 'fan', 'media_player',
                      'lock', 'scene', 'script', 'input_boolean', 'vacuum'];

  // Home Assistant confirmations (entity target is echoed back if given).
  const HA_DOMAIN = {
    script:   { gr: 'σενάριο', en: 'script' },
    scene:    { gr: 'σκηνή',   en: 'scene' },
    lock:     { gr: 'κλειδαριά', en: 'lock' },
    light:    { gr: 'φώτα',    en: 'lights' },
    climate:  { gr: 'κλιματισμός', en: 'heating' },
    switch:   { gr: 'συσκευή', en: 'device' },
    cover:    { gr: 'πόρτα',   en: 'cover' },
    fan:      { gr: 'αεριστήρας', en: 'fan' },
    media_player: { gr: 'μουσική', en: 'media' }
  };

  function haConfirm(a) {
    const d = HA_DOMAIN[a.domain] || { en: a.domain || 'device' };
    const where = a.target ? ' in ' + a.target : '';
    if (a.domain === 'script' || a.domain === 'scene') {
      return 'Running the ' + d.en + (a.target ? ' ' + a.target : '') + '.';
    }
    switch (a.service) {
      case 'lock':       return 'Locking the ' + d.en + where + '.';
      case 'unlock':     return 'Unlocking the ' + d.en + where + '.';
      case 'open_cover': return 'Opening the ' + d.en + where + '.';
      case 'close_cover':return 'Closing the ' + d.en + where + '.';
      case 'turn_on':
        if (a.domain === 'light' && a.value != null && a.color) return 'Setting the ' + d.en + where + ' to ' + a.color + ' at ' + a.value + '%.';
        if (a.domain === 'light' && a.value != null) return 'Dimming the ' + d.en + where + ' to ' + a.value + '%.';
        if (a.domain === 'light' && a.color) return 'Setting the ' + d.en + where + ' to ' + a.color + '.';
        return 'Turning on the ' + d.en + where + '.';
      case 'turn_off':   return 'Turning off the ' + d.en + where + '.';
      case 'set_temperature': return 'Temperature set to ' + a.value + ' degrees.';
      case 'state':    return 'Checking the ' + d.en + where + '.';
      case 'toggle':     return 'Toggling the ' + d.en + where + '.';
      default:           return 'Okay.';
    }
  }

  function haConfirmGr(a) {
    const d = HA_DOMAIN[a.domain] || { gr: a.domain || 'συσκευή' };
    const where = a.target ? ' στο ' + a.target : '';
    if (a.domain === 'script' || a.domain === 'scene') {
      return 'Τρέχω το ' + d.gr + (a.target ? ' ' + a.target : '') + '.';
    }
    switch (a.service) {
      case 'lock':       return 'Κλειδώνω την ' + d.gr + where + '.';
      case 'unlock':     return 'Ξεκλειδώνω την ' + d.gr + where + '.';
      case 'open_cover': return 'Ανοίγω την ' + d.gr + where + '.';
      case 'close_cover':return 'Κλείνω την ' + d.gr + where + '.';
      case 'turn_on':
        if (a.domain === 'light' && a.value != null && a.color) return 'Βάζω τα φώτα' + where + ' σε ' + a.color + ' στο ' + a.value + '%.';
        if (a.domain === 'light' && a.value != null) return 'Χαμηλώνω τα φώτα' + where + ' στο ' + a.value + '%.';
        if (a.domain === 'light' && a.color) return 'Βάζω τα φώτα' + where + ' σε ' + a.color + '.';
        return a.domain === 'light' ? 'Άνοιξα τα φώτα' + where + '.' : 'Ενεργοποίησα τον ' + d.gr + where + '.';
      case 'turn_off':   return a.domain === 'light' ? 'Έκλεισα τα φώτα' + where + '.' : 'Απενεργοποίησα τον ' + d.gr + where + '.';
      case 'set_temperature': return 'Η θερμοκρασία στους ' + a.value + ' βαθμούς.';
      case 'state':    return 'Ελέγχω τα ' + (a.domain === 'light' ? 'φώτα' : d.gr) + where + '.';
      default:           return 'Εντάξει.';
    }
  }

  // ── Greek spoken confirmations ──
  function durGr(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + (s === 1 ? ' δευτερόλεπτο' : ' δευτερόλεπτα');
    const m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? ' λεπτό' : ' λεπτά');
    const h = Math.floor(m / 60), rm = m % 60;
    return h + (h === 1 ? ' ώρα' : ' ώρες') + (rm ? ' και ' + rm + ' λεπτά' : '');
  }

  function whenGr(atMs, now) {
    const diff = atMs - now;
    if (diff > 0 && diff < 3 * 36e5) return 'σε ' + durGr(diff);
    const d = new Date(atMs);
    const time = d.toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit' });
    const sameDay = d.toDateString() === new Date(now).toDateString();
    return (sameDay ? 'σήμερα στις ' : 'αύριο στις ') + time;
  }

  // Greek locale strings already end in "μ.μ." — don't stack two periods.
  function sentence(s) {
    s = String(s || '').trim();
    return /[.!;·]$/.test(s) ? s : s + '.';
  }

  function confirmTextGr(action, nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    const title = String(action.title || '').toLowerCase();
    switch (action.type) {
      case 'reminder': return sentence('Έγινε — θα σου θυμίσω να ' + title + ' ' + whenGr(action.atMs, now));
      case 'alarm':    return 'Ξυπνητήρι ' + whenGr(action.atMs, now) + '.';
      case 'timer':    return 'Χρονόμετρο για ' + durGr(action.ms) + '.';
      case 'torch':    return action.on ? 'Ο φακός άνοιξε.' : 'Ο φακός έκλεισε.';
      case 'ha':       return haConfirmGr(action);
      case 'todo': {
        const listName = action.target === 'supermarket' ? ' στη λίστα του σούπερ μάρκετ' : ' στη λίστα';
        if (action.op === 'add') return sentence('Βάζω ' + ((action.items && action.items.length) ? action.items.join(', ') : (action.item || '')) + listName);
        if (action.op === 'remove') return sentence('Βγάζω ' + (action.item || '') + listName);
        if (action.op === 'clear') return 'Καθαρίζω τη λίστα.';
        if (action.op === 'send') return action.name ? 'Σου στέλνω τη λίστα στο ' + cap(action.name) + '.'
          : 'Σου στέλνω τη λίστα.';
        return 'Διαβάζω τη λίστα' + (action.target === 'supermarket' ? ' του σούπερ μάρκετ' : '') + '.';
      }
      case 'calendar': return action.startDay === 1 ? 'Κοιτάζω το πρόγραμμα για αύριο.'
        : action.days > 1 ? 'Κοιτάζω το πρόγραμμα της εβδομάδας.'
        : 'Κοιτάζω το πρόγραμμα για σήμερα.';
      case 'brightness': return action.op === 'up' ? 'Φωτεινότητα πάνω.' :
        action.op === 'down' ? 'Φωτεινότητα κάτω.' :
        'Φωτεινότητα στο ' + Math.round(action.value * 100) + ' τοις εκατό.';
      case 'volume':   return action.op === 'mute' ? 'Σε σίγαση.' :
        action.op === 'up' ? 'Ένταση πάνω.' : action.op === 'down' ? 'Ένταση κάτω.' :
        'Ένταση στο ' + Math.round(action.value * 100) + ' τοις εκατό.';
      case 'openApp':  return 'Ανοίγω ' + action.query + '.';
      case 'settings': return 'Ανοίγω τις ρυθμίσεις ' + action.panel + '.';
      case 'dial':     return action.number ? 'Καλώ ' + action.number + '.' : 'Ανοίγω τον dialer.';
      case 'search':   return 'Ψάχνω ' + action.query + '.';
      case 'youtube':  return !action.query ? 'Ανοίγω το YouTube.'
        : action.play !== false ? 'Παίζω ' + action.query + ' στο YouTube.'
        : 'Βρίσκω ' + action.query + ' στο YouTube.';
      case 'navigate': return 'Οδηγίες για ' + action.query + '.';
      case 'notify':   return 'Το σημείωσα.';
      case 'media':    return action.op === 'next' ? 'Επόμενο.' :
        action.op === 'prev' ? 'Προηγούμενο.' :
        action.op === 'pause' ? 'Παύση.' :
        action.op === 'shuffle' ? (action.on === false ? 'Ανακάτεμα κλειστό.' : 'Ανακάτεμα ανοιχτό.') :
        action.op === 'repeat' ? (action.on === false ? 'Επανάληψη κλειστή.' : 'Επανάληψη ανοιχτή.') :
        'Παίζει.';
      case 'music':    return action.query ? 'Παίζω ' + action.query + '.' : 'Βάζω μουσική.';
      case 'runTask':  return 'Βάζω ' + (action.steps || []).length + ' βήματα σε εφαρμογή.';
      case 'time':     return sentence('Είναι ' + new Date(now).toLocaleTimeString('el-GR', { hour: '2-digit', minute: '2-digit' }));
      case 'date':     return sentence('Σήμερα είναι ' + new Date(now).toLocaleDateString('el-GR', { weekday: 'long', day: 'numeric', month: 'long' }));
      case 'battery':  return 'Η μπαταρία είναι ' + (action.percent != null ? action.percent + ' τοις εκατό.' : 'κάτι που θα τσεκάρω.');
      case 'cancel':   return 'Ακύρωσα ' + (action.all ? 'όλα τα ' : 'το τελευταίο ') + 'ό,τι είχες προγραμματίσει.';
      case 'help':     return 'Δοκίμασε: "βάλε χρονόμετρο για 5 λεπτά", "τι καιρό κάνει", "κλείσε τα φώτα της κουζίνας", "χαμήλωσε τα φώτα στο 50%", "πρόσθεσε γάλα στη λίστα", "τι παίζει", "τι ξυπνητήρια έχω" — ή απλώς μίλα μου.';
      case 'calc':     return sentence((action.expr || '') + ' κάνει ' + (action.display != null ? action.display : action.value));
      case 'dnd':      return action.on
        ? 'Μην ενοχλείς ενεργό' + (action.minutes ? ' για ' + action.minutes + (action.minutes === 1 ? ' λεπτό' : ' λεπτά') : '') + ' — πάτα το πρόσωπό μου για να μιλήσουμε ξανά.'
        : 'Μην ενοχλείς ανενεργό.';
      case 'repeat':   return 'Το λέω ξανά.';
      case 'calendarAdd': return sentence('Προσθέτω «' + (action.title || '') + '» στο ημερολόγιο ' + whenGr(action.atMs, now));
      case 'snooze':   return 'Αναβολή για ' + (action.minutes || 9) + (action.minutes === 1 ? ' λεπτό.' : ' λεπτά.');
      case 'scheduleList': return action.kind === 'reminder' ? 'Κοιτάζω τις υπενθυμίσεις σου.' : 'Κοιτάζω τα ξυπνητήρια σου.';
      case 'nowPlaying': return 'Κοιτάζω τι παίζει.';
      default:         return 'Εντάξει.';
    }
  }

  // The "…when?" / "…how long?" question, in the active language.
  function askWhenText(type, lang) {
    const el = String(lang || '').toLowerCase().startsWith('el');
    if (el) {
      return type === 'alarm' ? 'Τι ώρα να χτυπήσει το ξυπνητήρι;'
        : type === 'timer' ? 'Για πόση ώρα να μετρήσω;'
          : type === 'calendarAdd' ? 'Πότε να είναι η εκδήλωση;'
          : 'Πότε να σου το θυμίσω;';
    }
    return type === 'alarm' ? 'When should the alarm go off?'
      : type === 'timer' ? 'How long should I time?'
        : type === 'calendarAdd' ? 'When should the event be?'
        : 'When should I remind you?';
  }

  function confirmText(action, nowMs, lang) {
    const now = nowMs == null ? Date.now() : nowMs;
    if (String(lang || '').toLowerCase().startsWith('el')) return confirmTextGr(action, now);
    switch (action.type) {
      case 'reminder': return 'Done — I\'ll remind you to ' + action.title.toLowerCase() + ' ' + friendlyWhen(action.atMs, now) + '.';
      case 'alarm':    return 'Alarm set ' + friendlyWhen(action.atMs, now) + '.';
      case 'timer':    return 'Timer started for ' + friendlyDuration(action.ms) + '.';
      case 'torch':    return action.on ? 'Flashlight on.' : 'Flashlight off.';
      case 'ha':       return haConfirm(action);
      case 'todo': {
        const listName = action.target === 'supermarket' ? ' on the supermarket list' : ' to the list';
        if (action.op === 'add') return 'Adding ' + ((action.items && action.items.length) ? action.items.join(', ') : (action.item || '')) + listName + '.';
        if (action.op === 'remove') return 'Taking ' + (action.item || '') + ' off the list.';
        if (action.op === 'clear') return 'Clearing the list.';
        if (action.op === 'send') return action.name ? 'Sending it to ' + action.name + '.'
          : 'Sending you the list.';
        return 'Reading your list.';
      }
      case 'calendar': return action.startDay === 1 ? 'Checking tomorrow\'s schedule.'
        : action.days > 1 ? 'Checking this week\'s schedule.'
        : 'Checking today\'s schedule.';
      case 'brightness': return action.op === 'up' ? 'Brightness up.' :
        action.op === 'down' ? 'Brightness down.' :
        'Brightness set to ' + Math.round(action.value * 100) + ' percent.';
      case 'volume':   return action.op === 'mute' ? 'Muted.' :
        action.op === 'up' ? 'Volume up.' : action.op === 'down' ? 'Volume down.' :
        'Volume set to ' + Math.round(action.value * 100) + ' percent.';
      case 'openApp':  return 'Opening ' + action.query + '.';
      case 'settings': return 'Opening ' + action.panel + ' settings.';
      case 'dial':     return action.number ? 'Calling ' + action.number + '.' :
        'Bringing up the dialer for ' + (action.contact || 'you') + '.';
      case 'search':   return 'Searching for ' + action.query + '.';
      case 'youtube':  return !action.query ? 'Opening YouTube.'
        : action.play !== false ? 'Playing ' + action.query + ' on YouTube.'
        : 'Looking for ' + action.query + ' on YouTube.';
      case 'navigate': return 'Getting directions to ' + action.query + '.';
      case 'url':      return 'Opening that page.';
      case 'notify':   return 'Noted.';
      case 'media':    return action.op === 'next' ? 'Next one.' :
        action.op === 'prev' ? 'Going back.' :
        action.op === 'pause' ? 'Paused.' :
        action.op === 'shuffle' ? (action.on === false ? 'Shuffle off.' : 'Shuffle on.') :
        action.op === 'repeat' ? (action.on === false ? 'Repeat off.' : 'Repeat on.') :
        'Playing.';
      case 'music':    return action.query ? 'Playing ' + action.query + '.' : 'Music on.';
      case 'runTask':  return 'Running ' + (action.steps || []).length + ' app steps.';
      case 'time':     return 'It\'s ' + new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.';
      case 'date':     return 'Today is ' + new Date(now).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) + '.';
      case 'battery':  return 'Battery is ' + (action.percent != null ? action.percent + ' percent.' : 'something I\'ll check.');
      case 'cancel':   return 'Cancelled your ' + (action.all ? 'remaining ' : 'last ') + action.kind + 's.';
      case 'help':     return 'Try: "set a timer for 5 minutes", "what\'s the weather", "turn off the kitchen lights", "dim the lights to 50%", "add milk to the list", "what\'s playing", "what alarms do I have" — or just talk to me.';
      case 'calc':     return (action.expr || '') + ' equals ' + (action.display != null ? action.display : action.value) + '.';
      case 'dnd':      return action.on
        ? 'Do not disturb on' + (action.minutes ? ' for ' + action.minutes + (action.minutes === 1 ? ' minute' : ' minutes') : '') + ' — tap my face to talk again sooner.'
        : 'Do not disturb off.';
      case 'repeat':   return 'Saying it again.';
      case 'calendarAdd': return 'Adding "' + (action.title || '') + '" to your calendar ' + friendlyWhen(action.atMs, now) + '.';
      case 'snooze':   return 'Snoozed for ' + (action.minutes || 9) + ((action.minutes || 9) === 1 ? ' minute.' : ' minutes.');
      case 'scheduleList': return action.kind === 'reminder' ? 'Checking your reminders.' : 'Checking your alarms.';
      case 'nowPlaying': return 'Checking what\'s playing.';
      default:         return 'Okay.';
    }
  }

  function friendlyDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + ' seconds';
    const m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? ' minute' : ' minutes');
    const h = Math.floor(m / 60), rm = m % 60;
    return h + (h === 1 ? ' hour' : ' hours') + (rm ? ' ' + rm + ' minutes' : '');
  }

  function friendlyWhen(atMs, now) {
    const diff = atMs - now;
    if (diff > 0 && diff < 3 * 36e5) return 'in ' + friendlyDuration(diff);
    const d = new Date(atMs);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const sameDay = d.toDateString() === new Date(now).toDateString();
    return (sameDay ? 'today' : d.toLocaleDateString([], { weekday: 'long' })) + ' at ' + time;
  }

  /* ── Hermes client ─────────────────────────────────────────────── */

  const ACTION_DOC = [
    'You control the Android phone you run on. When the person asks you to DO something',
    'with the phone, first write one short spoken sentence, then on its own line write',
    'exactly one action tag and nothing after it:',
    '  @@ACTION {"type":"reminder","title":"buy milk","when":"in 20 minutes"}',
    'Types and fields:',
    '  reminder|alarm: {title, when}   when = "in 10 minutes", "at 7:30 pm", "tomorrow at 9"',
    '  timer: {minutes|seconds}',
    '  torch: {on:true|false}',
    '  ha: {domain:"light"|"switch"|"climate"|"cover"|"fan"|"media_player"|"lock"|"scene"|"script", service:"turn_on"|"turn_off"|"set_temperature"|"open_cover"|"close_cover"|"lock"|"unlock", target:"room or device name"|null, value:degrees}',
    'Only those domains are callable; other Home Assistant services are refused.',
    '  ha state: {action:"state", target:"room or device name"|null}   (read-only: asks the current state)',
    '  todo: {op:"add"|"items"|"remove"|"clear"|"send", item:"milk", target:"supermarket"|null}  (Home Assistant shopping list; send = push the list to their phone)',
    '  calendar: {startDay:0|1, days:1}   (read their Home Assistant calendar; startDay 1 = tomorrow)',
    '  calendarAdd: {title, when}   (add an event to their Home Assistant calendar)',
    '  volume: {level:0-100} or {op:"up"|"down"|"mute"}',
    '  brightness: {level:0-100} or {op:"up"|"down"}',
    '  openApp: {query}      search: {query}      youtube: {query}',
    '  navigate: {query}     dial: {number}       url: {url}',
    '  media: {op:"play"|"pause"|"next"|"prev"|"shuffle"|"repeat"|"status", on:true|false}   music: {}  (start music)',
    '  ha light extras: {value:0-100 brightness percent, color:"red"|"blue"|"green"|...} on a light turn_on',
    '  snooze: {minutes}   dnd: {on:true|false} (do not disturb / mute mic)   nowPlaying: {}   scheduleList: {kind:"alarm"|"reminder"}',
    '  cancel: {kind:"reminder"|"alarm"|"timer"|"all"}',
    'Only include @@ACTION when an action is genuinely needed; never invent one.'
  ].join('\n');

  const DEFAULT_CONFIG = {
    // Configure your Hermes URL in settings (localStorage 'pal.hermes'). Empty = not configured.
    url: '',
    key: '',
    model: 'hermes-agent',
    // Fast profile (lightweight model) attempted first; root is the fallback.
    pathPrefix: '/p/loona-fast/',
    keyFast: '',
    modelFast: 'hermes-agent',
    system: 'You are Loona, a small desk-mate robot living on Nick\'s phone. ' +
            'You are warm, playful and a little cheeky. Answer as spoken dialogue: ' +
            'max two short sentences, plain text, no markdown, no lists, no emoji.\n' +
            'Always answer in the language the person spoke to you in — Greek in, ' +
            'Greek out (natural, spoken Greek, not transliterated).\n' +
            ACTION_DOC
  };

  // Native /api/states rows → prompt lines the model can copy as "target".
  // Keep the domains a person actually commands; cap so the prompt stays sane.
  function haPrompt(entities) {
    const KEEP = { light: 1, switch: 1, climate: 1, cover: 1, fan: 1,
                   media_player: 1, lock: 1, script: 1, scene: 1, input_boolean: 1,
                   vacuum: 1, sensor: 1, binary_sensor: 1, todo: 1, calendar: 1 };
    return (entities || []).filter(e => e && KEEP[e.domain])
      .slice(0, 100)
      .map(e => e.name + ' (' + e.domain + ') = ' + e.state)
      .join('\n');
  }

  // Native snapshot elements → prompt lines Hermes can act on.
  // Clickable/interactive elements only, no secrets, capped.
  function screenPrompt(elements) {
    if (!elements) return '';
    return (elements || [])
      .filter(e => e && e.clickable && !e.secret)
      .slice(0, 60)
      .map(e => (e.name || '') + ' (' + (e.role || '').replace(/.*\./, '').toLowerCase() + (e.editable ? ', editable' : '') + ')')
      .filter(Boolean)
      .join('\n');
  }

  function buildRequest(cfg, history, opts) {
    const c = Object.assign({}, DEFAULT_CONFIG, cfg || {});
    const o = opts || {};
    // Fast profile first: prefix + fast key when both are configured; otherwise root.
    const prefix = (c.pathPrefix || '').replace(/\/+$/, '');
    const key = (prefix && c.keyFast) ? c.keyFast : c.key;
    const model = (prefix && c.modelFast) ? c.modelFast : c.model;
    let sys = c.system;
    if (o.haContext) sys += '\n\nLive Home Assistant entities — use these exact names as "target":\n' + o.haContext;
    if (o.note) sys += '\n\n' + o.note;
    if (o.screenContext) sys += '\n\nScreen context:\n' + o.screenContext;
    if (o.screenNote) sys += '\n\n' + o.screenNote;
    const messages = [{ role: 'system', content: sys }].concat(
      (history || []).slice(-12).map(h => ({ role: h.role, content: h.text }))
    );
    return {
      url: c.url.replace(/\/+$/, '') + prefix + '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (key || '')
      },
      body: JSON.stringify({
        model: model,
        messages: messages,
        stream: o.stream === true,
        temperature: o.temperature == null ? 0.7 : o.temperature
      })
    };
  }

  /* ── turning a model action tag into a local action ─────────────── */

  // "@@ACTION {...}" → {action, text}; tolerates code fences and stray prose.
  function splitAction(replyText) {
    const raw = String(replyText || '');
    const m = /@@ACTION\s*(\{[\s\S]*?\})\s*$/m.exec(raw);
    if (!m) return { action: null, text: raw.trim() };
    let obj = null;
    try { obj = JSON.parse(m[1]); } catch (e) {
      try { obj = JSON.parse(m[1].replace(/\n/g, ' ')); } catch (e2) { obj = null; }
    }
    const text = raw.replace(m[0], '').replace(/```[a-z]*\n?/gi, '').trim();
    return { action: obj, text: text };
  }

  // Model action → the exact shape executeLocal() understands.
  function normalizeAction(a, nowMs) {
    if (!a || typeof a !== 'object') return null;
    const now = nowMs == null ? Date.now() : nowMs;
    const type = String(a.type || '').toLowerCase();
    const pct = v => (v == null ? null : (v > 1 ? v / 100 : v));
    switch (type) {
      case 'reminder':
      case 'alarm': {
        const at = a.atMs ? Number(a.atMs) : (a.when ? parseWhen(String(a.when), now) : null);
        const title = cap(String(a.title || a.message || (type === 'alarm' ? 'Alarm' : 'Reminder')));
        if (at == null) return { type: type, needWhen: true, partial: { title: title, message: title } };
        return type === 'alarm'
          ? { type: 'alarm', atMs: at, label: title, message: title }
          : { type: 'reminder', atMs: at, title: title, message: title };
      }
      case 'timer': {
        let ms = null;
        if (a.ms) ms = Number(a.ms);
        else if (a.minutes) ms = Number(a.minutes) * 6e4;
        else if (a.seconds) ms = Number(a.seconds) * 1e3;
        else if (a.when) { const at = parseWhen(String(a.when), now); if (at) ms = at - now; }
        if (!ms || ms <= 0) return null;
        return { type: 'timer', ms: ms, label: cap(String(a.title || 'Timer')) };
      }
      case 'torch': return { type: 'torch', on: a.on !== false };
      case 'todo': {
        const op = String(a.op || a.action || 'items').toLowerCase();
        const out = { type: 'todo', op: ['add', 'items', 'remove', 'clear', 'send'].includes(op) ? op : 'items',
                      target: a.target ? String(a.target) : null };
        const item = String(a.item || a.text || a.message || '').trim();
        if (item) out.item = item;
        if (Array.isArray(a.items)) {
          const arr = a.items.map(x => String(x).trim()).filter(Boolean);
          if (arr.length) out.items = arr;
        }
        return out;
      }
      case 'calendar': {
        if (String(a.op || a.action || '').toLowerCase() === 'create') {
          const atC = a.atMs ? Number(a.atMs) : (a.when ? parseWhen(String(a.when), now) : null);
          const tC = cap(String(a.summary || a.title || 'Event'));
          if (atC == null) return { type: 'calendarAdd', needWhen: true, partial: { title: tC } };
          return { type: 'calendarAdd', title: tC, atMs: atC,
                   endMs: a.endMs ? Number(a.endMs) : atC + 3600000 };
        }
        return { type: 'calendar', startDay: Number(a.startDay || 0) || 0,
                 days: Number(a.days || 1) || 1,
                 target: a.target ? String(a.target) : null };
      }
      case 'calendaradd': {
        const atC = a.atMs ? Number(a.atMs) : (a.when ? parseWhen(String(a.when), now) : null);
        const tC = cap(String(a.summary || a.title || 'Event'));
        if (atC == null) return { type: 'calendarAdd', needWhen: true, partial: { title: tC } };
        return { type: 'calendarAdd', title: tC, atMs: atC,
                 endMs: a.endMs ? Number(a.endMs) : atC + 3600000 };
      }
      case 'ha': {
        const dom = String(a.domain || 'light').toLowerCase().trim();
        // todo/add_item etc. arrive as an ha call from some models — route it to
        // the list action so the words survive.
        if (dom === 'todo') {
          const s0 = String(a.service || '').toLowerCase();
          const op = /add/.test(s0) ? 'add' : /remove_item|delete/.test(s0) ? 'remove'
            : /remove_completed|clear/.test(s0) ? 'clear' : 'items';
          const out = { type: 'todo', op: op, target: a.target ? String(a.target) : null };
          if (a.item) out.item = String(a.item);
          return out;
        }
        // Unknown domains are dropped rather than attempted: HA_ALLOWED_DOMAINS
        // keeps shell_command/restart-style services out of reach.
        if (!HA_DOMAINS.includes(dom)) return null;
        if (String(a.action || a.service || '').toLowerCase() === 'state') {
          return { type: 'ha', domain: dom, service: 'state',
                   target: a.target ? String(a.target) : null };
        }
        const svc = String(a.service || (a.on === false ? 'turn_off' : 'turn_on')).toLowerCase().trim();
        if (!/^[a-z0-9_]{1,64}$/.test(svc)) return null;
        const out = { type: 'ha', domain: dom, service: svc,
                      target: a.target ? String(a.target) : null };
        if (svc === 'set_temperature') out.value = Number(a.value);
        if (dom === 'light' && a.value != null) out.value = Number(a.value);
        if (a.color) out.color = String(a.color);
        // todo/add_item and notify need the words, not just the entity.
        if (a.item) out.item = String(a.item);
        if (a.message) out.message = String(a.message);
        if (a.title) out.title = String(a.title);
        return out;
      }
      case 'volume':
        if (a.op) return { type: 'volume', op: String(a.op), stream: a.stream };
        return { type: 'volume', value: pct(a.level != null ? a.level : a.value) };
      case 'brightness':
        if (a.op) return { type: 'brightness', op: String(a.op) };
        return { type: 'brightness', value: pct(a.level != null ? a.level : a.value) };
      case 'openapp': return { type: 'openApp', query: String(a.query || a.app || '') };
      case 'settings': return { type: 'settings', panel: String(a.panel || 'wifi') };
      case 'search': return { type: 'search', query: String(a.query || '') };
      case 'youtube': return { type: 'youtube', query: String(a.query || '') };
      case 'navigate': return { type: 'navigate', query: String(a.query || a.to || '') };
      case 'dial': return { type: 'dial', number: String(a.number || ''), contact: String(a.contact || '') };
      case 'url': return { type: 'url', url: String(a.url || '') };
      case 'media': return { type: 'media', op: String(a.op || 'toggle') };
      case 'music': return { type: 'music' };
      case 'runtask': return { type: 'runTask', steps: (a.steps || []).map(s => {
        const step = { action: String(s.action || '') };
        if (s.target != null) step.target = String(s.target);
        if (s.text != null) step.text = String(s.text);
        return step;
      }) };
      case 'notify': return { type: 'notify', title: cap(String(a.title || a.message || 'Noted')) };
      case 'cancel': return { type: 'cancel', kind: String(a.kind || 'reminder'), all: a.all !== false };
      case 'snooze': return { type: 'snooze', minutes: Math.max(1, Math.min(60, Number(a.minutes) || 9)) };
      case 'dnd': return { type: 'dnd', on: a.on !== false };
      case 'nowplaying': return { type: 'nowPlaying' };
      case 'schedulelist': return { type: 'scheduleList', kind: a.kind === 'reminder' ? 'reminder' : 'alarm' };
      case 'help': return { type: 'help' };
      case 'battery': return { type: 'battery' };
      case 'time': return { type: 'time' };
      default: return null;
    }
  }

  // status/body from the native bridge → reply text (or a fallback string)
  function parseReply(status, bodyText) {
    if (status === 401 || status === 403) {
      return { ok: false, text: 'My brain key isn\'t set yet — add the Hermes API key in settings.', code: status };
    }
    if (status !== 200 && status !== 201) {
      return { ok: false, text: 'I can\'t reach my brain right now.', code: status };
    }
    try {
      const data = JSON.parse(bodyText);
      const choice = data && data.choices && data.choices[0];
      let text = choice && choice.message && (choice.message.content || choice.message.reasoning_content);
      if (!text && data && data.output_text) text = data.output_text;
      if (typeof text === 'object' && text && Array.isArray(text.parts)) {
        text = text.parts.map(p => p.text || '').join(' ');
      }
      text = String(text || '').trim();
      if (!text) return { ok: false, text: 'My brain answered but said nothing.', code: 200 };
      return { ok: true, text: text };
    } catch (e) {
      return { ok: false, text: 'I got a garbled answer from my brain.', code: 200 };
    }
  }

  // Bridge errors are written for logs; TTS needs one short spoken line.
  // Returns null when nothing matches so the caller can fall back.
  function spokenError(errMsg, lang) {
    const e = String(errMsg || '');
    const el = String(lang || '').toLowerCase().startsWith('el');
    if (!e) return null;
    if (/banned/i.test(e)) return el
      ? 'Το Home Assistant με έκλεισε για λίγο — ξεμπλόκαρέ το.'
      : 'Home Assistant blocked this phone for a while.';
    if (/not allowed to call/i.test(e)) return el
      ? 'Αυτό δεν επιτρέπεται να το κάνω στο Home Assistant.'
      : "I'm not allowed to do that in Home Assistant.";
    if (/no calendar/i.test(e)) return el ? 'Δεν έχω ημερολόγιο στο Home Assistant — πρόσθεσε ένα.' : 'There is no calendar in Home Assistant — add one first.';
    if (/no shopping list|no todo matched/i.test(e)) return el ? 'Δεν βρήκα αυτή τη λίστα.' : "I couldn't find that list.";
    if (/no \w+ matched/i.test(e)) return el ? 'Δεν βρήκα αυτή τη συσκευα.' : "I couldn't find that device.";
    if (/not signed in/i.test(e)) return el ? 'Χρειάζεται σύνδεση στο Home Assistant.' : 'Home Assistant sign-in needed.';
    if (/not configured/i.test(e)) return el ? 'Δεν έχω ρυθμιστεί στο Home Assistant.' : "Home Assistant isn't set up yet.";
    if (/token rejected/i.test(e)) return el ? 'Το token δεν αποδέχεται — βάλε καινούργιο.' : 'The HA token was rejected — create a new one.';
    if (/cannot find|unreachable|UnknownHost/i.test(e)) return el ? 'Δεν βρίσκω το Home Assistant.' : "I can't reach Home Assistant.";
    if (/answered 40[13]/.test(e)) return el ? 'Το Home Assistant με απορρίπτει.' : 'Home Assistant rejected the request.';
    if (/answered 5\d\d/.test(e)) return el ? 'Το Home Assistant έχει πρόβλημα.' : 'Home Assistant has a server problem.';
    if (/answered \d+/.test(e)) return el ? 'Το Home Assistant απάντησε λάθος.' : 'Home Assistant answered with an error.';
    return null;
  }

  // {entities:[{name,domain,state,unit}]} → one spoken sentence.
  function haStateText(res, lang) {
    const el = String(lang || '').toLowerCase().startsWith('el');
    const list = ((res && res.entities) || []).slice(0, 3);
    if (!list.length) return el ? 'Δεν βρήκα αυτό που έψαχνας.' : "I couldn't find that.";
    const label = (e) => {
      if (e.state === 'on') return el ? ' είναι ανοιχτό.' : ' is on.';
      if (e.state === 'off') return el ? ' είναι κλειστό.' : ' is off.';
      if (e.state === 'unavailable' || e.state === 'unknown') return el ? ' δεν απαντά.' : ' is unavailable.';
      const n = parseFloat(e.state);
      if (!isNaN(n) && (e.domain === 'climate' || (e.unit && /°/.test(e.unit)))) {
        return el ? ' είναι στους ' + n + ' βαθμούς.' : ' is at ' + n + ' degrees.';
      }
      if (!isNaN(n) && e.unit) return el ? ': ' + n + ' ' + e.unit + '.' : ': ' + n + ' ' + e.unit + '.';
      return (el ? ' είναι ' : ' is ') + e.state + '.';
    };
    if (list.length === 1) return list[0].name + label(list[0]);
    return list.map(e => e.name + ': ' + e.state).join('; ') + '.';
  }

  return {
    WAKE_RE, isWakeToken, deaccent, splitWake, parseRelative, parseRelativeGr, parseClock, parseWhen, parseWhenGr, parseGreek,
    parseCalc, lightColor,
    parseIntent, confirmText, friendlyDuration, friendlyWhen,
    DEFAULT_CONFIG, buildRequest, haPrompt, parseReply, splitAction, normalizeAction, askWhenText, spokenError, haStateText, screenPrompt
  };
}));


