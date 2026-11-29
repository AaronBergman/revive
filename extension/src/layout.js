'use strict';
// Geometry: which editor group each terminal tab is in, its position, which tab is active, the
// editor grid shape (vscode.getEditorLayout), and panel tabs/splits.
//
// The extension API exposes terminal *tabs* (TabInputTerminal) without saying which terminal each
// one is, so tabs are matched to terminals by label (= terminal.name, which tracks the title).
// Duplicate labels are resolved with Cursor's own editor memento (state.vscdb), which records the
// shell pid of every terminal editor in tab order.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { run } = require('./procs');

let mementoCache = { mtime: 0, groups: null, panel: null, grid: null };

function stateDb(ctx) {
  const su = ctx.storageUri;
  if (!su) return null;
  const f = path.join(path.dirname(su.fsPath), 'state.vscdb');
  return fs.existsSync(f) ? f : null;
}

async function readState(ctx) {
  const db = stateDb(ctx);
  if (!db) return mementoCache;
  let mtime = 0;
  try { mtime = Math.max(fs.statSync(db).mtimeMs, fs.statSync(db + '-wal').mtimeMs || 0); } catch { try { mtime = fs.statSync(db).mtimeMs; } catch { /* ignore */ } }
  if (mtime === mementoCache.mtime) return mementoCache;
  const out = await run('/usr/bin/sqlite3', ['-readonly', '-json', db,
    "select key, value from ItemTable where key in ('memento/workbench.parts.editor','terminal.integrated.layoutInfo')"]);
  let rows = [];
  try { rows = JSON.parse(out || '[]'); } catch { /* ignore */ }
  const res = { mtime, groups: null, panel: null, grid: null };
  for (const r of rows) {
    try {
      const v = JSON.parse(r.value);
      if (r.key === 'memento/workbench.parts.editor') {
        // leaves of the serialized grid in appearance order -> terminal pids in tab order
        const leaves = [];
        const walk = n => { if (!n) return; if (n.type === 'leaf') leaves.push(n.data); else for (const c of n.data || []) walk(c); };
        const sg = v['editorpart.state']?.serializedGrid;
        walk(sg?.root);
        res.grid = gridToLayout(sg);
        res.groups = leaves.map(l => (l.editors || []).map(e => {
          if (e.id !== 'workbench.editors.terminal') return null;
          try { const t = JSON.parse(e.value); return { pid: t.pid, id: t.id, title: t.title }; } catch { return null; }
        }));
      } else if (r.key === 'terminal.integrated.layoutInfo') {
        res.panel = v;
      }
    } catch { /* ignore */ }
  }
  mementoCache = res;
  return res;
}

// A serialized editor grid (as stored in the memento) -> the shape vscode.setEditorLayout takes.
// Grid orientation is the sash enum (0 vertical, 1 horizontal); layouts use GroupOrientation
// (0 horizontal, 1 vertical).
function gridToLayout(sg) {
  if (!sg || !sg.root || sg.root.type !== 'branch') return null;
  const conv = n => (n.type === 'branch' ? { size: n.size, groups: (n.data || []).map(conv) } : { size: n.size });
  return { orientation: sg.orientation === 1 ? 0 : 1, groups: (sg.root.data || []).map(conv) };
}

const leafCount = gs => (gs || []).reduce((n, g) => n + (g.groups && g.groups.length ? leafCount(g.groups) : 1), 0);

// Cursor 3's agent sidebar is a second editor part ("embeddedAuxBarEditor"). Its groups show up in
// tabGroups after the main part's (parts are concatenated in registration order, main first), and
// vscode.getEditorLayout describes whichever part is active. tabGroups.activeTabGroup can't tell
// which part that is (it goes stale when only the active part changes), so use what is certain:
// terminals only ever live in the main part (Cursor moves them out of the agent part), and the
// agent part's groups hold only agent chats, whose tab input type the API doesn't know.
function partShape(all) {
  let lastTerm = -1, trailingChat = 0;
  all.forEach((g, i) => { if (g.tabs.some(t => t.input instanceof vscode.TabInputTerminal)) lastTerm = i; });
  for (let i = all.length - 1; i >= 0 && all[i].tabs.every(t => t.input === undefined); i--) trailingChat++;
  return { T: all.length, lastTerm, trailingChat };
}
// Could the main part have M of these groups (with the rest belonging to other parts)?
const mainCountOk = (sh, M) => M >= 1 && M <= sh.T && M > sh.lastTerm && (M === sh.T || M >= sh.T - sh.trailingChat);

// How many tab groups belong to the main part, and is `layout` the main part's?
function mainPartInfo(all, layout, prevCount) {
  const sh = partShape(all);
  const T = sh.T, L = layout ? leafCount(layout.groups) : 0;
  if (!L || L >= T) return { count: T, layoutIsMain: !!L && L === T };
  const c1 = L, c2 = T - L;           // c1: the layout is the main part's; c2: it's the other part's
  const v1 = mainCountOk(sh, c1) && c1 < T, v2 = mainCountOk(sh, c2) && c2 < T;
  if (v1 && v2) {
    if (c1 === c2) {
      const a = all.findIndex(g => g.isActive);   // possibly stale, only a hint
      return { count: c1, layoutIsMain: a >= 0 && a < c1 };
    }
    if (prevCount === c2) return { count: c2, layoutIsMain: false };
    return { count: c1, layoutIsMain: true };
  }
  if (v1) return { count: c1, layoutIsMain: true };
  if (v2) return { count: c2, layoutIsMain: false };
  return { count: Math.max(sh.lastTerm + 1, T - sh.trailingChat, 1), layoutIsMain: false };
}

// After focusing the main part: is `layout` plausibly the main part's grid?
function layoutFitsMain(all, layout) {
  const L = layout ? leafCount(layout.groups) : 0;
  return L > 0 && mainCountOk(partShape(all), L);
}

// Claude animates a spinner glyph at the start of its title; compare titles without it.
const norm = t => String(t || '').replace(/^[^\p{L}\p{N}\/~.]+\s*/u, '');

// Cursor's memento lists each editor group's terminals (pid + title) in tab order. Find the memento
// group whose titles line up with this group's terminal tabs.
function matchMementoGroup(state, labels) {
  if (!state.groups || !labels.length) return null;
  let best = null, bestScore = 0;
  for (const mg of state.groups) {
    const terms = mg.filter(Boolean);
    if (terms.length !== labels.length) continue;
    let score = 0;
    for (let i = 0; i < labels.length; i++) if (norm(terms[i].title) === norm(labels[i])) score++;
    if (score > bestScore) { best = terms; bestScore = score; }
  }
  return bestScore >= Math.ceil(labels.length / 2) ? best : null;
}

// Several terminals share this tab's label: use the memento's pid for this slot, else where each
// terminal was last seen (same group + slot, then same group), else creation order.
function pickDuplicate(cands, viewColumn, termIdx, mem) {
  const want = mem && mem[termIdx] ? mem[termIdx].pid : null;
  const byPid = want && cands.find(c => c.shellPid === want);
  if (byPid) return byPid;
  const score = c => {
    const lp = c.lastPos;
    if (!lp) return 1;
    if (lp.panel) return 0;
    if (lp.vc === viewColumn && lp.idx === termIdx) return 4;
    if (lp.vc === viewColumn) return 3;
    return 2;
  };
  return [...cands].sort((a, b) => score(b) - score(a) || a.order - b.order)[0];
}

async function capture(tracker, live) {
  const ctx = tracker.ctx;
  let editorLayout = null;
  try { editorLayout = await vscode.commands.executeCommand('vscode.getEditorLayout'); } catch { /* older host */ }
  const byName = new Map();
  for (const T of live) {
    if (T.closedAt || !T.key) continue;
    const n = T.terminal.name;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(T);
  }
  const hasDupes = [...byName.values()].some(a => a.length > 1);
  const state = hasDupes || tracker.panelSplitsWanted ? await readState(ctx) : mementoCache;

  const allGroups = [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);
  const part = mainPartInfo(allGroups, editorLayout, tracker.mainGroupCount);
  tracker.mainGroupCount = part.count;
  let mainLayout = null;
  if (part.layoutIsMain) mainLayout = tracker.mainLayout = editorLayout;
  else if (tracker.mainLayout && leafCount(tracker.mainLayout.groups) === part.count) mainLayout = tracker.mainLayout;
  else {
    const st = await readState(ctx);
    if (st.grid && leafCount(st.grid.groups) === part.count) mainLayout = st.grid;
  }

  const used = new Set();
  const groups = [];
  for (const g of allGroups.slice(0, part.count)) {
    const tabs = [];
    const termLabels = g.tabs.filter(t => t.input instanceof vscode.TabInputTerminal).map(t => t.label);
    const mem = matchMementoGroup(state, termLabels);
    let termIdx = 0;
    for (const tab of g.tabs) {
      if (tab.input instanceof vscode.TabInputTerminal) {
        const cands = (byName.get(tab.label) || []).filter(T => !used.has(T));
        let T = null;
        if (cands.length === 1) T = cands[0];
        else if (cands.length > 1) T = pickDuplicate(cands, g.viewColumn, termIdx, mem);
        if (T) used.add(T);
        tabs.push({ kind: 'terminal', term: T ? T.key : null, label: tab.label, active: tab.isActive, pinned: tab.isPinned });
        termIdx++;
      } else {
        const inp = tab.input;
        const uri = inp && inp.uri ? inp.uri.toString() : (inp && inp.modified ? inp.modified.toString() : null);
        tabs.push({ kind: 'other', label: tab.label, active: tab.isActive, pinned: tab.isPinned, uri });
      }
    }
    groups.push({ viewColumn: g.viewColumn, isActive: g.isActive, tabs });
  }

  // Everything else that is a real, visible terminal lives in the panel.
  const panelTerms = live.filter(T => !T.closedAt && T.key && !used.has(T) && !T.hidden).sort((a, b) => (a.shellStart || 0) - (b.shellStart || 0) || a.order - b.order);
  let panelTabs = panelTerms.map(T => ({ terms: [T.key], sizes: [1], active: T.key }));
  tracker.panelSplitsWanted = panelTerms.length > 1;
  const li = state.panel;
  if (li && Array.isArray(li.tabs) && panelTerms.length > 1) {
    // Persistent process ids grow with creation order, as do our terminals' order: zip them.
    const ids = li.tabs.flatMap(t => (t.terminals || []).map(x => x.terminal)).filter(x => typeof x === 'number');
    if (ids.length === panelTerms.length) {
      const sortedIds = [...ids].sort((a, b) => a - b);
      const keyOf = new Map(sortedIds.map((id, i) => [id, panelTerms[i].key]));
      panelTabs = li.tabs.map(t => {
        const terms = (t.terminals || []).map(x => keyOf.get(x.terminal)).filter(Boolean);
        return { terms, sizes: (t.terminals || []).map(x => x.relativeSize || 1), active: keyOf.get(t.activePersistentProcessId) || terms[0] };
      }).filter(t => t.terms.length);
    }
  }
  const active = vscode.window.activeTerminal ? live.find(T => T.terminal === vscode.window.activeTerminal) : null;
  return {
    editor: { layout: mainLayout, groups, otherGroups: allGroups.length - part.count },
    panel: { tabs: panelTabs },
    activeTerminal: active ? active.key : null,
    locations: new Map([...used].map(T => [T.key, 'editor']).concat(panelTerms.map(T => [T.key, 'panel']))),
  };
}

module.exports = { capture, readState, leafCount, mainPartInfo, layoutFitsMain, gridToLayout };
