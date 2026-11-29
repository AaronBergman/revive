'use strict';
// Restoring a previous window run: recreate every terminal whose shell is gone, in the same editor
// group / tab position / panel split, each running a generated zsh "plan" (via the zsh hook) that
// replays its scrollback, prints what it was doing, restores cwd + venv + per-terminal history, and
// resumes Claude Code (with a "please continue" prompt if the shutdown interrupted it).
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { P, writeAtomic, readJSON, log, shq, tildify } = require('./paths');
const procs = require('./procs');
const { leafCount, layoutFitsMain } = require('./layout');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const sortedGroups = () => [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);

const DIM = '\x1b[2m', RST = '\x1b[0m', BOLD = '\x1b[1m', CYAN = '\x1b[36m', YEL = '\x1b[33m', RED = '\x1b[31m', GRN = '\x1b[32m';

const DEFAULT_CONTINUE_PROMPT =
  'The whole IDE (Cursor) and every terminal in it were shut down at {when}, and have just been reinstated; this conversation was resumed automatically by the `revive` tool. {details}' +
  'Please continue where you left off, including by reinstating any monitors, background shells, or other processes you were running before (check first whether each is still needed).';

function fmtTime(ms) {
  if (!ms) return '?';
  const d = new Date(ms);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }) + ' ' +
    d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtClock(ms) { return ms ? new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '?'; }
function fmtDur(ms) {
  if (!ms || ms < 0) return '';
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.round(ms / 1000)}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, '0')}m`;
}
function clip(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

function listRuns() {
  let files = [];
  try { files = fs.readdirSync(P.windows).filter(f => f.endsWith('.json')); } catch { /* none */ }
  return files.map(f => readJSON(path.join(P.windows, f))).filter(s => s && s.terminals).sort((a, b) => b.updatedAt - a.updatedAt);
}

function procAlive(table, pid, start) {
  const p = pid && table.get(pid);
  return !!p && (!start || Math.abs(p.start - start) < 2000);
}

function markRun(runId, fields) {
  const f = path.join(P.windows, `${runId}.json`);
  const s = readJSON(f);
  if (!s) return;
  Object.assign(s, fields);
  writeAtomic(f, JSON.stringify(s, null, 1));
}

// opencode titles its terminal "OC | <session title>"; find that session (newest, same folder).
function opencodeSession(rec) {
  const m = /^OC \| (.+?)…?$/.exec(rec.name || '');
  const db = path.join(os.homedir(), '.local/share/opencode/opencode.db');
  if (!m || !fs.existsSync(db)) return null;
  try {
    const out = require('child_process').execFileSync('/usr/bin/sqlite3', ['-readonly', '-json', db,
      'select id, title, directory from session where time_archived is null order by time_updated desc limit 200'], { encoding: 'utf8', timeout: 4000 });
    const rows = JSON.parse(out || '[]');
    const want = m[1].replace(/…$/, '');
    const hits = rows.filter(r => (r.title || '').startsWith(want));
    return (hits.find(r => rec.cwd && r.directory === rec.cwd) || hits[0] || {}).id || null;
  } catch { return null; }
}


// Terminal keys of a snapshot in the order the window showed them: editor groups (by viewColumn) in
// tab order, then panel tabs and their splits.
function layoutOrder(snap) {
  const order = new Map();
  const groups = [...((snap.editor && snap.editor.groups) || [])].sort((a, b) => a.viewColumn - b.viewColumn);
  for (const g of groups) for (const t of g.tabs || []) if (t.kind === 'terminal' && t.term && !order.has(t.term)) order.set(t.term, order.size);
  for (const pt of (snap.panel && snap.panel.tabs) || []) for (const k of pt.terms || []) if (!order.has(k)) order.set(k, order.size);
  return order;
}

class Restorer {
  constructor(ctx, tracker) {
    this.ctx = ctx;
    this.tracker = tracker;
    this.running = false;
    this.queue = Promise.resolve(); // restores run one after another, never overlapping
  }

  cfg(k, d) { return vscode.workspace.getConfiguration('revive').get(k, d); }

  // What is already open, so a restore never brings it back a second time: the Claude session ids
  // running in any claude process on this Mac (sid -> pids), or about to be resumed by a terminal of
  // this window that was revived moments ago (pid 0); and the snapshot keys this window's live
  // terminals were revived from.
  liveState(table) {
    const sids = procs.liveClaudeSessions(table);
    const add = (sid, pid) => { if (!sids.has(sid)) sids.set(sid, new Set()); sids.get(sid).add(pid); };
    const keys = new Set();
    for (const T of this.tracker.terms.values()) {
      if (T.closedAt || T.shellMissing) continue;
      const from = this.tracker.restoredKeys.get(T.terminal);
      if (from) keys.add(from);
      const a = this.tracker.resolve(T).agent;
      if (a && a.sessionId) add(a.sessionId, (a.pending ? 0 : a.pid) || 0);
    }
    return { sids, keys };
  }

  // Which of a run's dead terminals a restore brings back. One terminal per Claude session id
  // (copies made by the 2026-11 doubling bug, or by any other means, are dropped: prefer the copy
  // that was busy or had tasks running, then the one earliest in the window's layout), nothing whose
  // session is already running somewhere, and nothing this window already revived and still has open.
  select(snap, dead, live) {
    const order = layoutOrder(snap);
    const pos = rec => (order.has(rec.key) ? order.get(rec.key) : 1e6);
    const sorted = [...dead].sort((a, b) => pos(a) - pos(b));
    const sidOf = rec => (rec.agent && rec.agent.kind === 'claude' && rec.agent.sessionId) || null;
    const best = new Map();
    for (const rec of sorted) {
      const sid = sidOf(rec);
      if (!sid) continue;
      const cur = best.get(sid);
      if (!cur || (this.interrupted(rec) && !this.interrupted(cur))) best.set(sid, rec);
    }
    // A claude process the dead run itself recorded (still exiting, its shell already gone) doesn't
    // count as "already running elsewhere".
    const ownPids = new Set(dead.map(r => r.agent && r.agent.pid).filter(Boolean));
    const runningElsewhere = sid => {
      const pids = live && live.sids.get(sid);
      return !!pids && [...pids].some(p => !p || !ownPids.has(p));
    };
    const recs = [];
    const sel = { recs, duplicates: 0, alreadyRunning: 0, alreadyOpen: 0 };
    for (const rec of sorted) {
      const sid = sidOf(rec);
      if (live && live.keys.has(rec.key)) { sel.alreadyOpen++; continue; }
      if (sid && best.get(sid) !== rec) { sel.duplicates++; continue; }
      if (sid && runningElsewhere(sid)) { sel.alreadyRunning++; continue; }
      recs.push(rec);
    }
    return sel;
  }

  // Runs of *this* workspace that ended (their extension host is gone) with terminals that died and
  // that a restore would actually bring back (see select()).
  async candidates({ includeRevived = false } = {}) {
    const { procs: table } = await procs.psAll();
    const live = this.liveState(table);
    const out = [];
    for (const s of listRuns()) {
      if (s.runId === this.tracker.runId || !s.workspace || s.workspace.key !== this.tracker.ws.key) continue;
      if (s.supersededBy || (!includeRevived && s.revivedAt)) continue;
      if (procAlive(table, s.window && s.window.extHostPid, s.window && s.window.extHostStart)) continue;
      const dead = Object.values(s.terminals).filter(t => !procAlive(table, t.shellPid, t.shellStart));
      if (!dead.length) continue;
      const sel = this.select(s, dead, live);
      if (sel.recs.length) out.push({ snap: s, dead: sel.recs, allDead: dead, sel });
    }
    return out;
  }

  // Terminals that survived a window reload belong to this run now; retire the older run so it is
  // never offered for restore later.
  async retireAdoptedRuns() {
    const mine = new Set([...this.tracker.terms.values()].filter(T => T.existing && T.key).map(T => T.key));
    if (!mine.size) return;
    for (const s of listRuns()) {
      if (s.runId === this.tracker.runId || s.supersededBy || s.revivedAt) continue;
      if (Object.keys(s.terminals).some(k => mine.has(k))) {
        markRun(s.runId, { supersededBy: this.tracker.runId, supersededAt: Date.now() });
        log('retired run (terminals adopted after reload)', s.runId);
      }
    }
  }

  summary(cand) {
    const t = cand.dead;
    const agents = t.filter(x => x.agent && x.agent.kind === 'claude');
    const working = agents.filter(x => this.interrupted(x));
    const running = t.filter(x => !x.agent && x.fg);
    const parts = [`${t.length} terminal${t.length === 1 ? '' : 's'}`];
    if (agents.length) parts.push(`${agents.length} Claude session${agents.length === 1 ? '' : 's'}${working.length ? ` (${working.length} interrupted mid-work)` : ''}`);
    if (running.length) parts.push(`${running.length} killed command${running.length === 1 ? '' : 's'}`);
    const sel = cand.sel;
    const skipped = sel ? sel.duplicates + sel.alreadyRunning + sel.alreadyOpen : 0;
    if (skipped) parts.push(`${skipped} duplicate${skipped === 1 ? '' : 's'} or already-open skipped`);
    return parts.join(', ');
  }

  interrupted(rec) {
    const a = rec.agent;
    if (!a || a.kind !== 'claude') return false;
    return a.status === 'busy' || (a.tasks && a.tasks.length > 0);
  }

  async offerOnStartup() {
    if (!this.cfg('promptOnStartup', true)) return;
    const c = (await this.candidates())[0];
    if (!c) return;
    const age = Date.now() - c.snap.updatedAt;
    if (age > this.cfg('offerWithinHours', 72) * 3600e3) return;
    const pick = await vscode.window.showInformationMessage(
      `Cursor closed at ${fmtTime(c.snap.updatedAt)} with ${this.summary(c)} in this window. Revive them?`,
      'Revive', 'Not now');
    if (pick === 'Revive') await this.acceptOffer(c.snap.runId);
  }

  // The notification can sit there for minutes while the same run is revived another way (the
  // `revive` CLI, the command palette). So the click re-reads the candidates instead of trusting the
  // candidate it was shown for.
  async acceptOffer(runId) {
    const c = (await this.candidates()).find(x => x.snap.runId === runId);
    if (!c) {
      const msg = 'revive: that session was already revived (or its terminals are already open); nothing to do.';
      log('startup offer accepted, but run', runId, 'was revived or superseded meanwhile; skipped');
      vscode.window.setStatusBarMessage(`$(history) ${msg}`, 8000);
      return { ok: true, restored: 0, message: msg };
    }
    return this.restore(c, { source: 'startup-offer' });
  }

  async restoreLatest(opts = {}) {
    const c = (await this.candidates())[0];
    if (!c) {
      const msg = 'revive: nothing to restore here (no ended session of this window has terminals that are gone).';
      if (!opts.quiet) vscode.window.showInformationMessage(msg);
      return { ok: true, restored: 0, message: msg };
    }
    return this.restore(c, opts);
  }

  async restorePick() {
    const all = await this.candidates({ includeRevived: true });
    if (!all.length) { vscode.window.showInformationMessage('revive: no earlier sessions of this window to restore.'); return; }
    const items = all.map(c => ({
      label: `${fmtTime(c.snap.updatedAt)}${c.snap.revivedAt ? '  (already revived)' : ''}`,
      description: this.summary(c),
      detail: c.dead.map(t => t.name).slice(0, 12).join(' · '),
      c,
    }));
    const it = await vscode.window.showQuickPick(items, { placeHolder: 'Restore the terminals of which session?' });
    // Picking a session that was already revived is an explicit "again".
    if (it) await this.restore(it.c, { source: 'pick', again: !!it.c.snap.revivedAt });
  }

  // Every entry point (startup offer, command palette, picker, CLI requests) comes through here.
  // Restores are queued, never run side by side, and each one re-checks the run on disk once it is
  // its turn: a run revived meanwhile is skipped unless this is an explicit `again`, and even then
  // what is already open (select()) is not created a second time.
  restore(cand, opts = {}) {
    this.restoredOnce = true;
    const job = this.queue.then(() => this._guarded(cand, opts));
    this.queue = job.catch(() => { /* keep the queue going */ });
    return job;
  }

  async _guarded(cand, opts) {
    this.running = true;
    try {
      const fresh = readJSON(path.join(P.windows, `${cand.snap.runId}.json`));
      if (!fresh || fresh.supersededBy || (fresh.revivedAt && !opts.again)) {
        const msg = !fresh || fresh.supersededBy ? 'that session is no longer restorable (superseded)'
          : `that session was already revived at ${fmtTime(fresh.revivedAt)}; nothing to do (\`revive again\` restores whatever of it is not open now)`;
        log('restore skipped', cand.snap.runId, `source=${opts.source}`, msg);
        return { ok: true, restored: 0, message: msg, skipped: true };
      }
      return await this._restore(cand, opts);
    } catch (e) {
      log('restore failed', e);
      vscode.window.showErrorMessage(`revive failed: ${e.message || e}`);
      return { ok: false, message: String(e.message || e) };
    } finally { this.running = false; }
  }

  async _restore(cand, opts) {
    const snap = cand.snap;
    // Decide again, now: other restores may have run since the candidate was listed.
    const { procs: table } = await procs.psAll();
    const sel = this.select(snap, cand.allDead || cand.dead, this.liveState(table));
    const dead = new Map(sel.recs.map(t => [t.key, t]));
    if (!dead.size) {
      const msg = 'nothing to restore: every terminal of that session is already open (or its Claude session is running elsewhere)';
      log('restore skipped', snap.runId, `source=${opts.source}`, msg, sel.duplicates, sel.alreadyRunning, sel.alreadyOpen);
      return { ok: true, restored: 0, message: msg, skipped: true };
    }
    const planDir = path.join(P.plans, this.tracker.runId);
    fs.mkdirSync(planDir, { recursive: true });
    log('restoring', snap.runId, 'into', this.tracker.runId, `source=${opts.source}${opts.again ? ' again' : ''}`,
      `dropped: ${sel.duplicates} duplicate session copies, ${sel.alreadyRunning} sessions already running, ${sel.alreadyOpen} already open here`, [...dead.keys()]);
    markRun(snap.runId, { revivedAt: Date.now(), revivedBy: this.tracker.runId });

    // Cursor itself re-creates editor-area terminals after a restart as empty shells in the old tab
    // positions. Those placeholders (and any other untouched empty shell that was already there when
    // this window opened) are replaced by the revived terminals.
    const placeholders = await this.findPlaceholders(snap, opts);

    // Agents are started one after another (agentStaggerSeconds apart), and at most
    // maxAutoStartAgents of them automatically; the rest get their resume command pre-filled.
    const slots = { used: 0, deferred: 0, cap: Math.max(0, Math.floor(this.cfg('maxAutoStartAgents', 40))) };
    const plans = new Map();
    for (const rec of dead.values()) plans.set(rec.key, this.writePlan(rec, snap, planDir, slots));

    const created = new Map();
    const make = (rec, location) => {
      const cwd = rec.cwd && fs.existsSync(rec.cwd) ? rec.cwd : undefined;
      const p = plans.get(rec.key);
      const t = vscode.window.createTerminal({ name: rec.name || undefined, cwd, env: { REVIVE_RESTORE: p.file }, location });
      this.tracker.restoredKeys.set(t, rec.key);
      if (p.carry) this.tracker.carry.set(t, { ...p.carry, at: Date.now() });
      created.set(rec.key, t);
      return t;
    };

    // 1. Editor-area terminals, group by group, in tab order.
    const eg = (snap.editor && snap.editor.groups) || [];
    const wantEditor = eg.some(g => g.tabs.some(t => t.kind === 'terminal' && dead.has(t.term)));
    if (wantEditor) await this.shapeEditorGrid(snap, eg);
    for (const g of eg) {
      for (const tab of g.tabs) {
        if (tab.kind !== 'terminal' || !dead.has(tab.term) || created.has(tab.term)) continue;
        make(dead.get(tab.term), { viewColumn: g.viewColumn, preserveFocus: true });
        await sleep(120);
      }
    }
    // 2. Panel tabs and splits.
    for (const pt of (snap.panel && snap.panel.tabs) || []) {
      let parent = null;
      for (const key of pt.terms) {
        if (!dead.has(key) || created.has(key)) continue;
        const t = make(dead.get(key), parent ? { parentTerminal: parent } : vscode.TerminalLocation.Panel);
        parent = parent || t;
        await sleep(80);
      }
    }
    // 3. Anything the layout didn't place.
    for (const rec of dead.values()) {
      if (created.has(rec.key)) continue;
      make(rec, rec.location === 'editor' ? { viewColumn: vscode.ViewColumn.Active, preserveFocus: true } : vscode.TerminalLocation.Panel);
      await sleep(80);
    }
    await sleep(300);
    for (const T of placeholders) { log('closing placeholder terminal', T.key, T.terminal.name); T.terminal.dispose(); }
    if (placeholders.length) await sleep(250);

    // 4. Tab order inside groups that also hold other editors (files): move terminals into place.
    for (const g of eg) {
      if (!g.tabs.some(t => t.kind === 'other')) continue;
      for (let i = 0; i < g.tabs.length; i++) {
        const tab = g.tabs[i];
        const t = tab.kind === 'terminal' && created.get(tab.term);
        if (!t) continue;
        t.show(false);
        await sleep(60);
        try { await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: i + 1 }); } catch { /* ignore */ }
      }
    }
    // 5. Re-activate the tab that was active in each group, then the active group/terminal.
    for (const g of eg) {
      const a = g.tabs.find(t => t.active && t.kind === 'terminal' && created.has(t.term));
      if (a && !g.isActive) { created.get(a.term).show(true); await sleep(60); }
    }
    const ag = eg.find(g => g.isActive);
    const activeKey = (ag && (ag.tabs.find(t => t.active && t.kind === 'terminal') || {}).term) || snap.activeTerminal;
    if (activeKey && created.has(activeKey)) created.get(activeKey).show(false);
    for (const pt of (snap.panel && snap.panel.tabs) || []) {
      if (pt.active && created.has(pt.active) && pt.active !== activeKey && !ag) created.get(pt.active).show(true);
    }

    const recs = [...dead.values()];
    const claudes = recs.filter(r => r.agent && r.agent.kind === 'claude');
    const res = {
      ok: true, fromRun: snap.runId, restored: created.size,
      claude: claudes.length, continued: recs.filter(r => plans.get(r.key).continued).length,
      killed: recs.filter(r => !r.agent && r.fg).map(r => r.fg.typed || r.fg.cmd),
      replacedPlaceholders: placeholders.length,
      autoStarted: slots.used, notAutoStarted: slots.deferred,
      droppedDuplicates: sel.duplicates, alreadyRunning: sel.alreadyRunning, alreadyOpen: sel.alreadyOpen,
      notes: [],
    };
    const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (slots.deferred) res.notes.push(`${pl(slots.deferred, 'agent')} not started automatically (more than ${slots.cap} in one restore): their resume command is on the command line, press Enter to start each`);
    if (sel.duplicates) res.notes.push(`${pl(sel.duplicates, 'duplicate terminal')} of the same Claude session skipped`);
    if (sel.alreadyRunning) res.notes.push(`${pl(sel.alreadyRunning, 'Claude session')} skipped because already running`);
    if (sel.alreadyOpen) res.notes.push(`${pl(sel.alreadyOpen, 'terminal')} skipped because already open in this window`);
    res.message = `Revived ${pl(created.size, 'terminal')} from ${fmtTime(snap.updatedAt)}${res.notes.length ? '. ' + res.notes.join('. ') : ''}`;
    log('restore done', res);
    vscode.window.setStatusBarMessage(`$(history) Revived ${pl(created.size, 'terminal')} from ${fmtTime(snap.updatedAt)}`, 8000);
    if (slots.deferred) vscode.window.showInformationMessage(`revive: ${res.notes[0]}.`);
    return res;
  }

  // Give the main editor part the snapshot's grid. Cursor's agent sidebar is a second editor part,
  // the layout commands act on whichever part is active (often the agent sidebar right after
  // startup), and the main part's groups come first in viewColumn order. So: focus the main part's
  // first group, then lay it out; afterwards viewColumn N is the main part's Nth group.
  async shapeEditorGrid(snap, eg) {
    const need = Math.max(0, ...eg.filter(g => g.tabs.some(t => t.kind === 'terminal')).map(g => g.viewColumn));
    let want = snap.editor.layout;
    if (!want || leafCount(want.groups) < need) want = { orientation: 0, groups: Array.from({ length: need }, () => ({})) };
    // focusFirstEditorGroup focuses the first group of the first (= main) part, which makes it the
    // active part (this works in a background window too).
    let cur = null;
    for (let i = 0; i < 3; i++) {
      try { await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup'); } catch { /* ignore */ }
      await sleep(200 + 200 * i);
      try { cur = await vscode.commands.executeCommand('vscode.getEditorLayout'); } catch { cur = null; }
      if (!cur || layoutFitsMain(sortedGroups(), cur)) break;
      cur = undefined;
    }
    if (cur === undefined) { log('could not make the main editor part active; leaving the grid as is'); return; }
    const have = cur ? leafCount(cur.groups) : vscode.window.tabGroups.all.length;
    // Never merge away groups the window has now; only grow/reshape when it has no more than we need.
    if (have <= leafCount(want.groups)) {
      try { await vscode.commands.executeCommand('vscode.setEditorLayout', want); } catch (e) { log('setEditorLayout failed', e); }
      await sleep(150);
    }
    try {
      const after = await vscode.commands.executeCommand('vscode.getEditorLayout');
      if (leafCount(after.groups) < need) log('editor grid has', leafCount(after.groups), 'groups, wanted', need);
    } catch { /* ignore */ }
  }

  async findPlaceholders(snap, opts) {
    const { procs: table, kids } = await procs.psAll();
    const reqPid = opts.requesterPid || null;
    const out = [];
    for (const T of this.tracker.terms.values()) {
      if (!T.existing || T.closedAt || T.hidden || T.pty || !T.shellPid || !T.key) continue;
      if (T.shellPid === reqPid) continue;
      if (!T.shellStart || T.shellStart < snap.updatedAt) continue;          // born after that session ended
      if (!table.has(T.shellPid) || (kids.get(T.shellPid) || []).length) continue; // something is running in it
      // The zsh hook's state file says whether anything was typed. A shell that started moments ago
      // may not have written it yet; give it a few seconds.
      const hookFile = path.join(P.shells, `${T.shellPid}.json`);
      let hook = readJSON(hookFile);
      if (!hook && Date.now() - T.shellStart < 20000) {
        for (let i = 0; i < 30 && !hook; i++) { await sleep(100); hook = readJSON(hookFile); }
      }
      if (hook && hook.pid !== T.shellPid) hook = null;
      if (hook && hook.ncmd > 0) continue;                                    // you typed something there
      // With the hook we know nothing was typed, so the shell is a placeholder even if Cursor replayed
      // the old scrollback into it (it does after a normal quit). Without it, judge by the output.
      if (hook) { out.push(T); continue; }
      await T.mirror.flush();
      const lines = [];
      const b = T.mirror.term.buffer.normal;
      for (let i = 0; i < b.length; i++) { const l = b.getLine(i).translateToString(true); if (l.trim()) lines.push(l); }
      if (lines.length > 2) continue;                                        // it has real output
      out.push(T);
    }
    return out;
  }

  // The zsh script a revived terminal runs (sourced by the zsh hook just before its first prompt).
  // Returns { file, carry, continued }: carry is what the tracker records for the new terminal until
  // it has done what it was revived for (see Tracker.resolve).
  writePlan(rec, snap, dir, slots) {
    const file = path.join(dir, `${rec.key}.zsh`);
    const bannerFile = path.join(dir, `${rec.key}.banner`);
    const L = [];
    const B = [];
    const when = fmtTime(snap.updatedAt);
    const a = rec.agent;
    const buf = rec.buffer;

    // Scrollback: everything for plain shells; for agents in a fullscreen TUI (alt screen) the normal
    // buffer is the shell history before the agent started, which is exactly what should precede it.
    const replay = buf && buf.file && fs.existsSync(buf.file) && (!a || buf.altActive);
    L.push(`print -n -- $'\\r\\e[K'`); // wipe zsh's PROMPT_SP marker, drawn before precmd runs
    if (replay) L.push(`command cat -- ${shq(buf.file)} 2>/dev/null`, `print -n -- $'\\e[0m\\n'`);

    B.push(`${DIM}──── ${RST}${CYAN}⟲ revived${RST}${DIM} · this terminal was open when Cursor closed (last seen ${when}) ────${RST}`);
    const cmdOf = x => (x.typed || x.cmd || '').trim();
    let autorun = null;
    let prefill = null;
    let continued = false;

    if (a && a.kind === 'claude') {
      const sid = a.sessionId;
      const resumable = sid && procs.claudeTranscript(sid);
      const flags = a.argv ? procs.claudeKeepFlags(a.argv) : (/--dangerously-skip-permissions/.test(a.cmd || '') ? ['--dangerously-skip-permissions'] : []);
      const title = a.name || rec.name || '';
      B.push(`${DIM}  claude session${RST} ${BOLD}${clip(title, 70)}${RST} ${DIM}· ${sid ? sid.slice(0, 8) : 'no session id'}${a.env && a.env.COF_ACCOUNT ? ' · was on account ' + a.env.COF_ACCOUNT : ''}${RST}`);
      const tasks = a.tasks || [];
      if (a.status === 'busy') B.push(`  ${YEL}●${RST} it was ${BOLD}working${RST} (mid-turn) when Cursor closed`);
      else if (a.status === 'waiting') B.push(`  ${YEL}●${RST} it was waiting for your input (a question or permission prompt)`);
      else B.push(`${DIM}  ● it was idle${RST}`);
      if (tasks.length) {
        B.push(`  ${RED}✗${RST} processes it had running were killed:`);
        for (const t of tasks.slice(0, 6)) B.push(`${DIM}      • ${RST}${clip(t.cmd, 110)}${DIM}  (started ${fmtClock(t.start)})${RST}`);
      }
      if (resumable) {
        let promptArg = '';
        if (this.interrupted(rec) && this.cfg('continueInterrupted', true)) {
          let details = '';
          if (a.status === 'busy') details += 'You were in the middle of a turn when it happened. ';
          if (tasks.length) details += `These processes you had started were killed by the shutdown: ${tasks.slice(0, 8).map(t => `\`${clip(t.cmd, 200)}\` (started ${fmtClock(t.start)})`).join('; ')}. `;
          const prompt = this.cfg('continuePrompt', DEFAULT_CONTINUE_PROMPT).replace('{when}', when).replace('{details}', details);
          const pf = path.join(dir, `${rec.key}.prompt.txt`);
          writeAtomic(pf, prompt);
          promptArg = ` "$(<${shq(pf)})"`;
          continued = true;
          B.push(`  ${GRN}→${RST} resuming it and telling it to pick up where it left off`);
        } else B.push(`  ${GRN}→${RST} resuming the conversation`);
        autorun = `claude ${flags.map(shq).join(' ')}${flags.length ? ' ' : ''}--resume ${sid}${promptArg}`;
      } else {
        B.push(`  ${DIM}→ it had no saved messages yet, so starting a fresh claude${RST}`);
        autorun = `claude${flags.length ? ' ' + flags.map(shq).join(' ') : ''}`;
      }
    } else if (a && a.kind === 'opencode') {
      const sid = opencodeSession(rec);
      B.push(`${DIM}  opencode session${RST} ${BOLD}${clip(rec.name, 70)}${RST}${sid ? `${DIM} · ${sid}${RST}` : ''}`);
      autorun = sid ? `opencode -s ${shq(sid)}` : null;
      if (!sid) { prefill = 'opencode --continue'; B.push(`  ${DIM}→ couldn't tell which session it was; 'opencode --continue' is on the command line${RST}`); }
      else B.push(`  ${GRN}→${RST} resuming it`);
    } else if (a && a.kind === 'codex') {
      B.push(`${DIM}  codex was running:${RST} ${clip(a.cmd, 100)}`);
      prefill = 'codex resume';
      B.push(`  ${DIM}→ 'codex resume' is on the command line (pick the session)${RST}`);
    } else if (rec.fg) {
      const c = cmdOf(rec.fg);
      B.push(`  ${RED}✗${RST} was running ${BOLD}${clip(c, 120)}${RST}${DIM}  (started ${fmtClock(rec.fg.start)}, ran ${fmtDur((rec.fg.killedAt || snap.updatedAt) - rec.fg.start)}; killed when Cursor closed${rec.fg.killedAt ? ' at ' + fmtTime(rec.fg.killedAt) : ''})${RST}`);
      prefill = c;
      B.push(`${DIM}    it's on the command line below: Enter runs it again, Ctrl-U clears it${RST}`);
      if (buf && buf.altActive && buf.altLines && buf.altLines.length) {
        B.push(`${DIM}    its last screen:${RST}`);
        for (const l of buf.altLines.slice(-40)) B.push(`${DIM}    │ ${RST}${l}`);
      }
    }
    // Stagger and cap: at most slots.cap agents start by themselves, agentStaggerSeconds apart.
    let delay = 0;
    if (autorun) {
      if (slots.used < slots.cap) {
        delay = slots.used * Math.max(0, Number(this.cfg('agentStaggerSeconds', 2.5)) || 0);
        slots.used++;
        if (delay >= 1) B.push(`${DIM}    starts in ${Math.round(delay)}s (agents are started one after another)${RST}`);
      } else {
        slots.deferred++;
        B.push(`  ${YEL}●${RST} not started automatically: this restore already started ${slots.cap} agents. Its command is on the command line below: Enter starts it`);
        prefill = autorun;
        autorun = null;
        continued = false;
      }
    }
    for (const j of rec.bg || []) B.push(`  ${RED}✗${RST} background job killed: ${clip(j.cmd, 110)}${DIM} (started ${fmtClock(j.start)})${RST}`);
    const env = [];
    if (rec.cwd) env.push(`cwd ${tildify(rec.cwd)}`);
    if (rec.venv) env.push(`venv ${tildify(rec.venv)}`);
    if (rec.conda) env.push(`conda ${path.basename(rec.conda)}`);
    if (env.length) B.push(`${DIM}  restored ${env.join(' · ')}${RST}`);
    writeAtomic(bannerFile, B.join('\n') + '\n');

    L.push(`command cat -- ${shq(bannerFile)} 2>/dev/null`);
    // A plan only runs while the extension host that wrote it is alive. If Cursor quits in the middle
    // of a restore, it re-creates the not-yet-started terminals with this plan in their saved
    // environment; running it then would resume the session while the next `revive` (which still
    // has the terminal in its snapshot) brings it back too.
    L.unshift(`kill -0 ${process.pid} 2>/dev/null || { print -P '%F{8}revive: the restore that created this terminal was interrupted; run revive to bring it back%f'; return 0 }`);
    if (rec.name) L.push(`print -n -- $'\\e]0;'${shq(rec.name)}$'\\a'`);
    if (rec.cwd) L.push(`builtin cd -- ${shq(rec.cwd)} 2>/dev/null || print -P '%F{red}  (folder ${rec.cwd.replace(/%/g, '%%')} is gone)%f'`);
    if (rec.venv) L.push(`[[ -r ${shq(rec.venv + '/bin/activate')} ]] && source ${shq(rec.venv + '/bin/activate')}`);
    if (rec.conda) L.push(`(( $+functions[conda] )) && conda activate ${shq(rec.conda)} 2>/dev/null`);
    for (const h of rec.history || []) if (h && !/^\s*revive(\s|$)/.test(h)) L.push(`print -s -- ${shq(h)}`);
    if (autorun) {
      // Wait inside the shell itself (zselect is a zsh builtin), not with a `sleep` child: the
      // snapshot would record a child as the command this terminal was running.
      if (delay > 0) L.push(`zmodload zsh/zselect 2>/dev/null && zselect -t ${Math.round(delay * 100)} 2>/dev/null; :`);
      L.push(`typeset -g _revive_autorun=${shq(autorun)}`);
    } else if (prefill) {
      L.push(`print -z -- ${shq(prefill)}`);
    }
    writeAtomic(file, `# revive plan for ${JSON.stringify(rec.name)} (snapshot ${snap.runId}, ${when})\n${L.join('\n')}\n`);
    let carry = null;
    if (a) carry = { agent: a, fg: null, autorun: !!autorun };
    else if (rec.fg) carry = { agent: null, fg: { ...rec.fg, killedAt: rec.fg.killedAt || snap.updatedAt }, autorun: false };
    return { file, carry, continued };
  }

  // --- requests from the `revive` CLI -------------------------------------------------------
  startRequestWatcher() {
    const scan = () => this.scanRequests().catch(e => log('request scan failed', e));
    try {
      const w = fs.watch(P.requests, () => scan());
      this.ctx.subscriptions.push({ dispose: () => w.close() });
    } catch (e) { log('fs.watch failed; polling only', e); }
    const iv = setInterval(scan, 2000);
    this.ctx.subscriptions.push({ dispose: () => clearInterval(iv) });
    scan();
  }

  async scanRequests() {
    if (this.scanning) return this.scanning;
    this.scanning = this._scanRequests().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  async _scanRequests() {
    {
      let names = [];
      try { names = fs.readdirSync(P.requests); } catch { return; }
      for (const n of names) {
        const f = path.join(P.requests, n);
        if (!/^req-[\w-]+\.json$/.test(n)) {
          // tidy up: results / claimed markers older than an hour
          try { if (Date.now() - fs.statSync(f).mtimeMs > 3600e3) fs.unlinkSync(f); } catch { /* ignore */ }
          continue;
        }
        const req = readJSON(f);
        if (!req) continue;
        if (Date.now() - (req.createdAt || 0) > 10 * 60e3) { try { fs.unlinkSync(f); } catch { /* ignore */ } continue; }
        if (req.workspaceKey && req.workspaceKey !== this.tracker.ws.key) continue;
        const claimed = f.replace(/\.json$/, `.claimed-${this.tracker.runId}`);
        try { fs.renameSync(f, claimed); } catch { continue; } // another window got it
        log('claimed request', req);
        let res;
        let cand = null;
        if (req.runId) cand = (await this.candidates({ includeRevived: !!req.again })).find(c => c.snap.runId === req.runId) || null;
        else cand = (await this.candidates())[0] || null;
        if (!cand) res = { ok: true, restored: 0, message: 'nothing to restore in this window (already revived, its terminals or sessions are already open, or its terminals are still running)' };
        else res = await this.restore(cand, { source: req.again ? 'cli-again' : 'cli', again: !!req.again, requesterPid: req.requester && req.requester.shellPid });
        res.window = this.tracker.ws.folder || this.tracker.ws.uri;
        writeAtomic(path.join(P.requests, `${req.id}.result.json`), JSON.stringify(res));
        try { fs.unlinkSync(claimed); } catch { /* ignore */ }
        if (req.requester && req.requester.closeAfter && res.restored > 0) {
          const T = [...this.tracker.terms.values()].find(x => x.shellPid === req.requester.shellPid);
          if (T) setTimeout(() => T.terminal.dispose(), 2500);
        }
      }
    }
  }
}

module.exports = { Restorer, listRuns, fmtTime, DEFAULT_CONTINUE_PROMPT };
