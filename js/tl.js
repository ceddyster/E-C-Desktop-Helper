/* Reader for the Crown "TL" workbook (e.g. "TL 26.10.2026-1.11.2026.xlsx").
 *
 * The workbook has one tab per day and team: MON- GB (1), MON-BAR, FRI-BAR (1), ...
 * Only the BAR tabs are read. Each BAR tab looks like:
 *
 *   B1 "BARS"                                  K1 "Monday, October 26, 2026"
 *   B3 "MANAGER"   C3 "Cedric"
 *   row 5: Name | ID | Start | 1/2 | 1st 15 | 2nd 15 | Finish | Hours | Bar | Duties
 *   rows 6+: Name / Start / Bar per person. BOLD Duties text = event name; the people under it
 *            work that event. Non-bold Duties text = the team's after-event jobs. A row with a
 *            start time but no name (highlighted yellow) is an unfilled spot.
 *   "Bar Hrs:" / "CLOSING DUTIES" marks the end of the staff list.
 */
(function (global) {
  'use strict';
  const P = () => global.CrownParse;

  const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  // MON-BAR, FRI-BAR (1), MON BAR, Monday Bars, BAR - MON … (but not MON- GB, MON-SET UP, etc.)
  const BAR_TAB = /^\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b.*\bbars?\b|^\s*bars?\b.*\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i;
  const NOT_WORKING = /^(rej|rejected|cancel+ed|cxl|no show|ns|sick|off)$/i;

  const isBarTab = (name) => BAR_TAB.test(name);
  const norm = (v) => String(v == null ? '' : v).trim();
  const low = (v) => norm(v).toLowerCase();

  /** "TUESTA MELENDEZ , Leisly" → "Leisly Tuesta Melendez" */
  function niceName(raw) {
    const s = norm(raw).replace(/\s+/g, ' ');
    const cap = (w) => w.toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
    const i = s.indexOf(',');
    if (i < 0) return cap(s);
    const last = s.slice(0, i).trim(), first = s.slice(i + 1).trim();
    return first ? `${cap(first)} ${cap(last)}` : cap(last);
  }

  /** First dd.mm.yyyy in the file name = Monday of the week. */
  function weekStartFromName(fileName) {
    const m = String(fileName || '').match(/(\d{1,2})[.\-_\/](\d{1,2})[.\-_\/](\d{4})/);
    return m ? new Date(+m[3], +m[2] - 1, +m[1]) : null;
  }

  function findHeader(rows) {
    for (let r = 0; r < Math.min(rows.length, 15); r++) {
      const row = rows[r] || [];
      const idx = (re) => row.findIndex((c) => re.test(low(c)));
      const name = idx(/^name$/), duties = idx(/^dut(y|ies)$/), bar = idx(/^bar$/);
      if (name >= 0 && (duties >= 0 || bar >= 0)) {
        return { r, name, duties, bar, start: idx(/^start$/), finish: idx(/^finish$/), id: idx(/^id$/) };
      }
    }
    return null;
  }

  function readBarTab(sheetName, rows, fileName, fmt) {
    const warnings = [];
    const h = findHeader(rows);
    if (!h) return { events: [], shifts: [], warnings: [`${sheetName}: couldn't find the Name / Bar / Duties headings.`] };

    // Date: any date-looking cell above the headings, else day prefix + week in file name.
    let date = null, manager = '';
    for (let r = 0; r < h.r; r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        if (!date && typeof row[c] !== 'number') date = P().toISODate(row[c]);
        if (/^manager$/i.test(norm(row[c]))) manager = norm(row.slice(c + 1).find((x) => norm(x)) || '');
      }
    }
    // The day the tab name and the workbook's week point to (e.g. "SAT-BAR" in "TL 2.11.2026-8.11.2026" → 7 Nov).
    const ws = weekStartFromName(fileName), dm = sheetName.toUpperCase().match(/\b(MON|TUE|WED|THU|FRI|SAT|SUN)/), day = dm ? DAYS.indexOf(dm[1]) : -1;
    let tabDate = null;
    if (ws && day >= 0) { const d = new Date(ws); d.setDate(d.getDate() + day); tabDate = P().isoOf(d); }
    if (!date) date = tabDate;
    else if (ws) {
      // A date cell outside this workbook's week (e.g. a tab copied from last week, date not updated)
      // would put the tab on the wrong day: trust the tab name + week instead.
      const start = P().isoOf(ws), endD = new Date(ws); endD.setDate(endD.getDate() + 6);
      if ((date < start || date > P().isoOf(endD)) && tabDate) {
        warnings.push(`${sheetName}: its date cell says ${date}, which isn't in this workbook's week, so ${tabDate} (from the tab name) was used.`);
        date = tabDate;
      }
    }
    if (!date) return { events: [], shifts: [], warnings: [`${sheetName}: couldn't work out the date.`] };

    /* How a bar tab is laid out (from the real sheets):
     *  - A BOLD entry in Duties is an event name. Everyone listed under it, up to the next bold
     *    entry, works that event. The Bar column cross-checks this: a row whose bar belongs to an
     *    earlier event joins that one.
     *  - Non-bold Duties text is the team's job list for after their event
     *    ("GB1 - CLEAN & RESET FOR LGPA COCKTAIL"). It's attached by bar code, else to the event
     *    whose block it sits in. Lines on consecutive rows are one task.
     *  - A row with no name but a start time (usually highlighted yellow) is an unfilled spot.
     */
    const ctx = fmt || {};
    const isBold = (r) => (ctx.bold ? ctx.bold(r, h.duties) : null);
    const isYellow = (r) => (ctx.yellow ? ctx.yellow(r, h.name) : false);
    // Trust bold only if some Duties entry on this tab is actually bold; otherwise fall back to guessing.
    let anyBoldInfo = false;
    if (ctx.bold && ctx.hasBold && h.duties >= 0) {
      for (let r = h.r + 1; r < rows.length && !anyBoldInfo; r++) if (norm((rows[r] || [])[h.duties]) && ctx.bold(r, h.duties)) anyBoldInfo = true;
    }
    const CODE = /^([A-Z0-9&]{1,8})\s*[-–]\s+/;          // "GB1 - ", "CB1&2 - ", "AST - "
    const SETUP = /^set\s*up\b/i;
    // A heading over the notes ("DUTY NOTES", "NOTES:"), even in bold, isn't an event. (Set up is: "SET UP",
    // "SET UP DUTIES" in bold, or SET UP in the Bar column, is the set-up team's event.)
    const NOTES = /^(duty|duties|bar|general|closing|other|extra)?\s*(notes?|duties)\s*:?$/i;
    const TASK = /^(clean|reset|set\s*up\s+(for|the)|pack|count|prepare|restock|stock|return|collect|check|clear|bump|move|deliver|break\s*down|strike)\b/i;

    const blocks = [];
    const skipped = [];
    let current = null;
    const sameName = (x) => String(x).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
    const newBlock = (title, r, bar, auto) => {
      // A set-up event: SET UP in the Bar column, or "set up" in its name ("SET UP", "STOCKTAKE/SETUP").
      const kind = SETUP.test(title) || /\bset\s*up\b/i.test(title) || SETUP.test(bar || '') ? 'setup' : 'event';
      // Called "Set up team", unless set up is part of a longer name ("STOCKTAKE/SETUP"), which is kept.
      const ownName = !auto && /\bset\s*up\b/i.test(title) && !SETUP.test(title);
      const name = kind === 'setup' && !ownName ? 'Set up team' : title;
      // The same event name written again (e.g. on every row, or further down the tab) continues that event.
      const again = blocks.find((x) => sameName(x.title) === sameName(name));
      if (again) {
        if (bar && !again.bars.includes(bar)) again.bars.push(bar);
        again.starts.push(r); current = again; return again;
      }
      const b = { date, title: name, row: r, starts: [r], bars: bar ? [bar] : [], staffDetail: [], missing: [], tasks: [], auto: !!auto, kind };
      blocks.push(b); current = b; return b;
    };
    const barMatch = (b, bar) => !bar || !b.bars.length || b.bars.includes(bar);
    const pick = (r, bar) => {
      if (current && barMatch(current, bar)) { if (bar && !current.bars.includes(bar)) current.bars.push(bar); return current; }
      const earlier = bar && [...blocks].reverse().find((b) => b.bars.includes(bar));
      if (earlier) return earlier;
      // A bar we haven't seen under any event (e.g. the SET UP team).
      return newBlock(SETUP.test(bar || '') ? 'Set up team' : (bar ? `${bar} bar` : 'Bar team'), r, bar, true);
    };

    const lines = [];        // non-bold Duties text: {r, text}
    let waiting = [];        // staff held for one row (see below)
    let prevWasTask = false;
    for (let r = h.r + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const rowText = row.map(low).join(' ');
      // The footer ("Bar Hrs:", "CLOSING DUTIES:", "Total … hours") ends the list. "Closing Duties" typed in
      // the Duties column (no colon) is just a heading over jobs, and the rows below it still count.
      if (/bar hrs|closing duties\s*:|total .*hours/.test(rowText)) break;
      const name = norm(row[h.name]);
      let duty = h.duties >= 0 ? norm(row[h.duties]) : '';
      const notesRow = !!duty && NOTES.test(duty);
      if (notesRow) duty = '';   // just a heading: skip the text, keep the row's person
      const bar = h.bar >= 0 ? norm(row[h.bar]).toUpperCase() : '';
      const startRaw = h.start >= 0 ? row[h.start] : '';
      const start = P().toTime(startRaw);
      // Not a person: a number, or a job typed in the Name column ("AST- RESET FOR LGPA"), which is
      // taken as a job for that bar.
      const nameIsJob = !!name && /^[A-Za-z0-9&]{1,6}\s*[-–](\s|$)/.test(name);
      const person = name && !/^\d+$/.test(name) && !nameIsJob;
      if (nameIsJob && !duty) lines.push({ r, text: name.replace(/^([A-Za-z0-9&]{1,6})\s*[-–]\s*/, (m, c) => `${c.toUpperCase()} - `) });

      // Is this Duties entry an event name? Bold says so. Without formatting info, guess:
      // text that isn't a "BAR - task" line, on a row that has someone (or a spot) and a bar.
      let isEvent = false;
      if (duty) {
        const b = isBold(r);
        // Not a job: "GB - CLEAN…", "CLEAN & RESET…", "SET UP FOR…", "COUNT STOCK…" etc.
        const looksLikeEvent = !CODE.test(duty) && !TASK.test(duty);
        const newBar = !current || !current.bars.includes(bar);
        if (anyBoldInfo) {
          // Bold is the rule. But a name on the first row of someone working a bar not seen yet on this
          // tab, that isn't a job, is the event too (in case the bold didn't come through).
          // A "GB - …" line is always a job, even in bold.
          // …or a different team on the same bar later in the day (lunch team 10:30, dinner team 17:00).
          const otherTeam = !!start && !!current && !prevWasTask && current.kind !== 'setup'
            && (current.staffDetail.length || current.missing.length)
            && !current.staffDetail.some((d) => d.start === start) && !current.missing.some((m) => m.start === start);
          isEvent = (!!b && !CODE.test(duty)) || (looksLikeEvent && person && (bar ? newBar && !SETUP.test(bar) : !current))
            || (looksLikeEvent && !!(person || start) && !!bar && !SETUP.test(bar) && otherTeam)
            || (!!(person || start) && /^set\s*up$/i.test(duty));   // "SET UP" on someone's row: the set-up team, bold or not
        } else {
          isEvent = (looksLikeEvent && !!bar && (person || !!start) && (!prevWasTask || newBar))   // a new bar means a new event
            || (!!(person || start) && /^set\s*up$/i.test(duty));
        }
      }
      if (isEvent) {
        newBlock(duty, r, bar);
        // Someone on the row just above, with no bar, starting at this team's time, is the first of this team.
        for (const w of waiting) if (w.d.start === start || !start) current.staffDetail.push(w.d); else pick(w.r, '').staffDetail.push(w.d);
        waiting = [];
      } else if (waiting.length) { for (const w of waiting) pick(w.r, '').staffDetail.push(w.d); waiting = []; }
      prevWasTask = notesRow || (duty && !isEvent);

      if (person) {
        // Anything in Start that isn't a time (REJ, CXL, Res, Flu, Sick…) means they aren't working.
        const status = !start && norm(startRaw) ? norm(startRaw) : '';
        const d = { name: niceName(name), start, bar };
        if (status) { skipped.push(`${niceName(name)} (${status})`); }
        // First row of a team with no bar or duty, at a different time from the team above: it may belong
        // to the event named on the next row, so wait one row.
        else if (!bar && !duty && start && current && !current.staffDetail.some((x) => x.start === start) && !current.missing.some((m) => m.start === start)) waiting.push({ r, d });
        else pick(r, bar).staffDetail.push(d);
      } else if (start || isYellow(r)) {
        if (start || bar) pick(r, bar).missing.push({ start, bar });
      }
      if (duty && !isEvent) lines.push({ r, text: duty });
    }

    for (const w of waiting) pick(w.r, '').staffDetail.push(w.d);
    waiting = [];
    // Join job-list lines into tasks: a new task starts at a "BAR - …" line or after a gap.
    const tasks = [];
    for (const l of lines) {
      if (NOTES.test(l.text) || /^set\s*up\s+(duties|notes)\s*:?$/i.test(l.text)) continue;
      const prev = tasks[tasks.length - 1];
      if (prev && prev.lastRow === l.r - 1 && !CODE.test(l.text)) { prev.text += ' ' + l.text; prev.lastRow = l.r; }
      else tasks.push({ r: l.r, lastRow: l.r, text: l.text, code: (l.text.match(CODE) || [])[1] || '' });
    }
    // The event a row sits under: the one whose name appears most recently above it.
    const blockAt = (r) => {
      let best = null, at = -1;
      for (const b of blocks) for (const s0 of b.starts) if (s0 <= r && s0 > at) { best = b; at = s0; }
      return best || blocks[0];
    };
    for (const t of tasks) {
      let target = null;
      if (t.code) {
        const fits = (b) => b.bars.some((bar) => bar === t.code || t.code.startsWith(bar) || bar.startsWith(t.code));
        target = blocks.filter((b) => fits(b) && b.starts.some((s0) => s0 <= t.r)).sort((a, b) => Math.max(...b.starts.filter((s0) => s0 <= t.r)) - Math.max(...a.starts.filter((s0) => s0 <= t.r)))[0] || blocks.find(fits);
      }
      if (!target) {
        // "Clean & Clear Astral Bar", "Clean + Clear CC & Salons": the event on the bar it names.
        const txt = t.text.toUpperCase();
        const WORDS = { AST: /\bASTRAL\b/, BOT: /\bBOTANICAL\b|\bBOTS?\b/, GB: /\bGRAND BALLROOM\b/, CB: /\bCROWN BALLROOM\b/, STU: /\bSTUDIOS?\b/ };
        const named = (bar) => (bar.length >= 2 && new RegExp(`(^|[^A-Z0-9])${bar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9]|$)`).test(txt))
          || Object.entries(WORDS).some(([code, re]) => bar.startsWith(code) && re.test(txt));
        const hits = blocks.filter((b) => b.bars.some(named));
        // Several teams on that bar (lunch and dinner): the last one listed above the job.
        const above = hits.filter((b) => b.starts.some((s0) => s0 <= t.r));
        target = (above.length ? above : hits).sort((a, b) => Math.max(...a.starts) - Math.max(...b.starts)).pop() || null;
      }
      target = target || blockAt(t.r);
      if (target) target.tasks.push(t.text);
    }

    const events = blocks.filter((b) => b.staffDetail.length || b.missing.length || !b.auto).map((b) => {
      const starts = b.staffDetail.map((d) => d.start).concat(b.missing.map((m) => m.start)).filter(Boolean).sort();
      return {
        date, title: b.title, start: starts[0] || null, end: null, venue: b.bars.join(' / '), bars: b.bars, pax: '',
        notes: '', tasks: b.tasks, missing: b.missing.map((m) => Object.assign({ duty: b.title }, m)), kind: b.kind,
        staff: b.staffDetail.map((d) => d.name), staffDetail: b.staffDetail,
        manager, team: 'Bars', sheet: sheetName, fromTL: true,
      };
    });

    const shifts = [];
    events.forEach((e) => e.staffDetail.forEach((d) => shifts.push({
      date, person: d.name, start: d.start, end: null, label: '', role: d.bar ? `Bar · ${d.bar}` : 'Bar', venue: d.bar, duty: e.title,
    })));
    if (skipped.length) warnings.push(`${sheetName}: skipped ${skipped.join(', ')}.`);
    const missing = events.reduce((n, e) => n + e.missing.length, 0);
    if (missing) warnings.push(`${sheetName}: ${missing} unfilled spot${missing === 1 ? '' : 's'}.`);
    if (!events.length) warnings.push(`${sheetName}: no bar staff listed.`);
    if (!anyBoldInfo) warnings.push(`${sheetName}: couldn't read bold formatting, so event names were guessed.`);
    return { events, shifts, warnings, date };
  }

  /** If this workbook is a TL sheet, returns one ready-to-import item; otherwise null. */
  /** bold: { sheetName: Set("K6", …) } from CrownXFmt, or null if formatting couldn't be read. */
  function readTLWorkbook(wb, fileName, bold) {
    // Hidden bar tabs (left over from copying last week's workbook) aren't part of this week's roster.
    const hidden = new Set(((wb.Workbook && wb.Workbook.Sheets) || []).filter((x) => x && x.Hidden).map((x) => x.name));
    const hiddenBars = wb.SheetNames.filter((n) => isBarTab(n) && hidden.has(n));
    const tabs = wb.SheetNames.filter((n) => isBarTab(n) && !hidden.has(n));
    if (!tabs.length) return null;
    const X = global.XLSX.utils;
    const all = { events: [], shifts: [], warnings: [] };
    const read = [];
    for (const sn of tabs) {
      const ws = wb.Sheets[sn];
      if (!ws || !ws['!ref']) continue;
      const rows = X.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true });
      // rows[r][c] ↔ sheet cell, offset by where the used range starts.
      const rg = X.decode_range(ws['!ref']);
      const ref = (r, c) => X.encode_cell({ r: rg.s.r + r, c: rg.s.c + c });
      const set = bold && bold[sn];
      const fmt = {
        hasBold: !!(set && set.size),
        bold: set ? (r, c) => set.has(ref(r, c)) : null,
        yellow: (r, c) => {
          const cell = ws[ref(r, c)], f = cell && cell.s && cell.s.fgColor;
          return !!(f && f.rgb && /^(FF)?FFFF00$/i.test(f.rgb));
        },
      };
      const r = readBarTab(sn, rows, fileName, fmt);
      all.events.push(...r.events); all.shifts.push(...r.shifts); all.warnings.push(...r.warnings);
      read.push(sn.trim());
    }
    if (hiddenBars.length) all.warnings.push(`Skipped hidden bar tab${hiddenBars.length === 1 ? '' : 's'}: ${hiddenBars.join(', ')}.`);
    const skipped = wb.SheetNames.length - tabs.length;
    return {
      label: `TL Sheet · ${read.length} bar tab${read.length === 1 ? '' : 's'} (${read.join(', ')})${skipped ? ` · ${skipped} other tabs ignored` : ''}`,
      kind: 'ready', ready: all, isTL: true,
    };
  }

  global.CrownTL = { readTLWorkbook, niceName, isBarTab };
})(window);
