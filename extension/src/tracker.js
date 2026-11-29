'use strict';
// Tracks every terminal in this window and writes a snapshot of the whole window every few
// seconds (and once more on shutdown): layout, cwd/venv, what was running, Claude sessions and
// their running tasks, and each terminal's scrollback.
//
// Shutdown safety: Cursor tears terminals down while it quits, so anything that *disappears*
// (a process, a busy status, a task, a whole terminal) only drops out of the snapshot after it has
// been gone for two consecutive ticks / a few seconds. The extension host is dead by then, so the
// last snapshot still shows what was running when Cursor quit.
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { P, writeAtomic, readJSON, log, stamp } = require('./paths');
const procs = require('./procs');
const layout = require('./layout');
const { Mirror } = require('./mirror');

const CLOSE_GRACE_MS = 6000;

function workspaceInfo() {
  const wf = vscode.workspace.workspaceFile;
  const folders = vscode.workspace.workspaceFolders || [];
  const uri = wf && wf.scheme === 'file' ? wf.toString() : folders[0] ? folders[0].uri.toString() : 'empty:';
  return {
    key: crypto.createHash('sha1').update(uri).digest('hex').slice(0, 10),
    uri,
    folder: folders[0] && folders[0].uri.scheme === 'file' ? folders[0].uri.fsPath : null,
    workspaceFile: wf && wf.scheme === 'file' ? wf.fsPath : null,
    name: vscode.workspace.name || null,
  };
}

function mergeObs(a, b) {
  // "Seen in either of the last two ticks": appearances count at once, disappearances after 2 ticks.
  if (!b) return a;
  const out = { ...a };
  out.fg = a.fg || b.fg;
  if (a.agent && b.agent && a.agent.pid === b.agent.pid) {
    const tasks = [...a.agent.tasks];
    for (const t of b.agent.tasks) if (!tasks.some(x => x.pid === t.pid)) tasks.push(t);
    out.agent = {
      ...a.agent,
      sessionId: a.agent.sessionId || b.agent.sessionId,
      status: a.agent.status === 'busy' || b.agent.status === 'busy' ? 'busy' : a.agent.status,
      tasks,
    };
  } else out.agent = a.agent || b.agent;
  const bg = [...a.bg];
  for (const j of b.bg) if (!bg.some(x => x.pid === j.pid)) bg.push(j);
  out.bg = bg;
  return out;
}

class Tracker {
  constructor(context) {
    this.ctx = context;
    this.ws = workspaceInfo();
    this.runId = `${stamp()}-${this.ws.key}-${crypto.randomBytes(2).toString('hex')}`;
    this.startedAt = Date.now();
    this.terms = new Map();
    this.order = 0;
    this.dataEvents = false;
    this.dimsEvents = false;
    this.lastJson = '';
    this.lastWriteAt = 0;
    this.extHost = { pid: process.pid, start: null };
    this.busy = false;
    this.restoredKeys = new Map(); // new terminal -> snapshot key it was revived from
    // new terminal -> what it was revived to do, until it has done it (see resolve()):
    // { agent: old record's agent | null, fg: old record's killed command | null, autorun: bool }
    this.carry = new Map();
    this.panelSplitsWanted = false;
    this.cwdAt = 0;
    this.lastSnap = null;
  }

  cfg(k, d) { return vscode.workspace.getConfiguration('revive').get(k, d); }

  scrollback() {
    const own = this.cfg('scrollbackLines', 0);
    const term = vscode.workspace.getConfiguration('terminal.integrated').get('scrollback', 1000);
    return Math.max(300, Math.min(own || term || 1000, 20000));
  }

  start() {
    const subs = this.ctx.subscriptions;
    fs.mkdirSync(path.join(P.buffers, this.runId), { recursive: true });
    try {
      subs.push(vscode.window.onDidWriteTerminalData(e => this.onData(e.terminal, e.data)));
      this.dataEvents = true;
    } catch (e) { log('terminalDataWriteEvent unavailable:', String(e && e.message || e)); }
    try {
      subs.push(vscode.window.onDidChangeTerminalDimensions(e => {
        const T = this.terms.get(e.terminal);
        if (T) T.mirror.resize(e.dimensions.columns, e.dimensions.rows);
      }));
      this.dimsEvents = true;
    } catch (e) { log('terminalDimensions unavailable:', String(e && e.message || e)); }
    if (!this.dataEvents) {
      // Fallback (stable API): output of commands started from now on, via shell integration.
      subs.push(vscode.window.onDidStartTerminalShellExecution(async e => {
        const T = this.terms.get(e.terminal);
        if (!T) return;
        T.mirror.write(`\r\n\x1b[2m$\x1b[0m ${e.execution.commandLine.value}\r\n`);
        try { for await (const d of e.execution.read()) T.mirror.write(d); } catch { /* stream ended */ }
      }));
    }
    for (const t of vscode.window.terminals) this.add(t, true);
    subs.push(vscode.window.onDidOpenTerminal(t => this.add(t, false)));
    subs.push(vscode.window.onDidCloseTerminal(t => {
      const T = this.terms.get(t);
      if (T && !T.closedAt) { T.closedAt = Date.now(); log('terminal closed', T.key, t.name); }
    }));
    const every = Math.max(1, this.cfg('intervalSeconds', 3)) * 1000;
    this.timer = setInterval(() => this.tick(), every);
    subs.push({ dispose: () => clearInterval(this.timer) });
    this.tick();
  }

  add(terminal, existing) {
    if (this.terms.has(terminal)) return;
    const co = terminal.creationOptions || {};
    const dims = this.dimsEvents ? terminal.dimensions : null;
    const T = {
      terminal, existing, order: this.order++, createdAt: Date.now(),
      hidden: !!co.hideFromUser, pty: !!co.pty,
      shellPid: null, shellStart: null, key: null, tty: null,
      mirror: new Mirror(dims && dims.columns, dims && dims.rows, this.scrollback()),
      pre: [], ready: false,
      obs: null, prevObs: null, info: null, shellMissing: 0, hook: null, hist: null, histMtime: 0,
      lsofCwd: null, envVenv: null, closedAt: null, revivedFrom: null,
    };
    this.terms.set(terminal, T);
    Promise.resolve(terminal.processId).then(pid => { T.shellPid = pid || null; }, () => { /* no process */ });
  }

  onData(terminal, data) {
    let T = this.terms.get(terminal);
    if (!T) { this.add(terminal, false); T = this.terms.get(terminal); }
    if (T.ready) T.mirror.write(data); else T.pre.push(data);
  }

  // Once the shell's pid+start are known the terminal has a stable key. A terminal that already
  // existed when this extension host started (window reload) is seeded with its scrollback from the
  // previous run, so a reload doesn't wipe the history we'd restore.
  becomeReady(T) {
    if (T.existing) this.seedPositions(T);
    if (T.existing && this.dataEvents) {
      const seed = this.findPrevBuffer(T.key);
      if (seed) { T.mirror.write(seed); T.mirror.write('\r\n'); }
    }
    for (const d of T.pre) T.mirror.write(d);
    T.pre = [];
    T.ready = true;
  }

  findPrevBuffer(key) {
    try {
      const runs = fs.readdirSync(P.buffers).filter(r => r !== this.runId).sort().reverse().slice(0, 30);
      for (const r of runs) {
        const f = path.join(P.buffers, r, `${key}.vt`);
        if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
      }
    } catch { /* none */ }
    return null;
  }

  async tick(force = false) {
    if (this.busy) return;
    this.busy = true;
    try { await this._tick(force); } catch (e) { log('tick failed', e); } finally { this.busy = false; }
  }

  async _tick(force) {
    const { procs: table, kids, ok } = await procs.psAll();
    if (!ok) return;
    if (!this.extHost.start) { const me = table.get(process.pid); this.extHost.start = me ? me.start : null; }
    const now = Date.now();
    for (const [t, T] of this.terms) {
      if (T.closedAt && now - T.closedAt > CLOSE_GRACE_MS) { T.mirror.dispose(); this.terms.delete(t); }
    }
    const byPgid = new Map();
    for (const p of table.values()) { if (!byPgid.has(p.pgid)) byPgid.set(p.pgid, []); byPgid.get(p.pgid).push(p); }

    const live = [...this.terms.values()];
    const needArgs = [];
    for (const T of live) {
      if (T.closedAt || !T.shellPid || T.pty) continue;
      const sh = table.get(T.shellPid);
      if (!sh || (T.shellStart && Math.abs(sh.start - T.shellStart) > 2000)) { T.shellMissing++; continue; }
      T.shellMissing = 0;
      if (!T.key) {
        T.shellStart = sh.start;
        T.key = `${sh.pid}-${Math.round(sh.start / 1000)}`;
        this.becomeReady(T);
      }
      T.tty = sh.tty;
      T.shellCmd = sh.cmd;
      const obs = this.observe(T, sh, table, kids, byPgid);
      T.prevObs = T.obs;
      T.obs = obs;
      T.info = mergeObs(obs, T.prevObs);
      if (T.info.agent) needArgs.push(T.info.agent);
      if (T.info.fg) needArgs.push(T.info.fg);
      if (!T.shellArgs) needArgs.push(T.shellArgs = { pid: sh.pid, start: sh.start });
    }
    // Exact argv + allowlisted env for agents and foreground commands (cached per process).
    if (needArgs.length) {
      const args = await procs.procArgs(needArgs.map(x => ({ pid: x.pid, start: x.start })));
      for (const x of needArgs) {
        const a = args.get(x.pid);
        if (a) { x.argv = a.argv; x.env = a.env; }
      }
    }
    // cwd for shells without the zsh hook (started before it was installed): lsof, every ~15 s.
    if (now - this.cwdAt > 15000) {
      const noHook = live.filter(T => T.shellPid && !T.closedAt && !T.hook);
      if (noHook.length) {
        const cwds = await procs.cwdOf(noHook.map(T => T.shellPid));
        for (const T of noHook) if (cwds.has(T.shellPid)) T.lsofCwd = cwds.get(T.shellPid);
      }
      this.cwdAt = now;
    }
    if (!this.dimsEvents) {
      for (const T of live) {
        if (!T.tty || T.closedAt) continue;
        if (T.sizeAt && now - T.sizeAt < 10000) continue;
        const s = await procs.ttySize(T.tty);
        T.sizeAt = now;
        if (s) T.mirror.resize(s.cols, s.rows);
      }
    }
    const lay = this.settleLayout(await layout.capture(this, live));
    await this.writeBuffers(live);
    this.writeSnapshot(lay, live, force);
  }

  // A layout change is committed only once two consecutive ticks agree, so tabs vanishing while
  // Cursor shuts down never overwrite the real layout. New terminals get their observed location
  // right away (they aren't in the committed layout yet).
  settleLayout(obs) {
    const sig = JSON.stringify([obs.editor.groups, obs.panel.tabs]);
    if (!this.layCommitted || sig === this.layPrevSig) this.layCommitted = obs;
    this.layPrevSig = sig;
    const c = this.layCommitted;
    this.rememberPositions(c);
    const locations = new Map(c.locations);
    for (const [k, v] of obs.locations) if (!locations.has(k)) locations.set(k, v);
    return { editor: c.editor, panel: c.panel, activeTerminal: obs.activeTerminal || c.activeTerminal, locations };
  }

  observe(T, sh, table, kids, byPgid) {
    // zsh hook state (cwd, venv, the command line as typed)
    const hk = readJSON(path.join(P.shells, `${sh.pid}.json`));
    if (hk && hk.pid === sh.pid) T.hook = hk;
    try {
      const hf = path.join(P.shells, `${sh.pid}.hist`);
      const st = fs.statSync(hf);
      if (st.mtimeMs !== T.histMtime) {
        T.histMtime = st.mtimeMs;
        const lines = fs.readFileSync(hf, 'utf8').split('\n').filter(Boolean).slice(-40);
        T.hist = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      }
    } catch { /* no history yet */ }

    const obs = { fg: null, agent: null, bg: [] };
    if (sh.tpgid > 0 && sh.tpgid !== sh.pgid) {
      const members = (byPgid.get(sh.tpgid) || []).filter(p => p.tty === sh.tty);
      const leader = members.find(p => p.pid === sh.tpgid) || members.sort((a, b) => a.pid - b.pid)[0];
      if (leader) {
        obs.fg = { pid: leader.pid, start: leader.start, cmd: leader.cmd, typed: T.hook && T.hook.cmd ? T.hook.cmd : null };
        const cands = [...members];
        for (const m of members) procs.descendants(m.pid, kids, cands);
        cands.sort((a, b) => a.start - b.start || a.pid - b.pid);
        for (const p of cands) {
          const kind = procs.agentKind(p);
          if (!kind) continue;
          const agent = { kind, pid: p.pid, start: p.start, cmd: p.cmd, tasks: [] };
          if (kind === 'claude') {
            const s = procs.claudeSession(p);
            if (s) Object.assign(agent, { sessionId: s.sessionId, configDir: s.configDir, cwd: s.cwd, name: s.name, status: s.status, statusAt: s.statusUpdatedAt || s.updatedAt });
            for (const c of kids.get(p.pid) || []) {
              const b = procs.bashToolCommand(c.cmd);
              if (b) agent.tasks.push({ pid: c.pid, start: c.start, cmd: b });
            }
          }
          obs.agent = agent;
          break;
        }
      }
    }
    for (const c of kids.get(sh.pid) || []) {
      if (c.pgid !== sh.tpgid && c.pgid !== sh.pgid) obs.bg.push({ pid: c.pid, start: c.start, cmd: c.cmd });
    }
    return obs;
  }

  async writeBuffers(live) {
    const dir = path.join(P.buffers, this.runId);
    for (const T of live) {
      if (!T.key || !T.ready || !T.mirror.dirty) continue;
      T.mirror.dirty = false;
      await T.mirror.flush();
      const s = T.mirror.snapshot(this.scrollback());
      writeAtomic(path.join(dir, `${T.key}.vt`), s.vt);
      T.buf = { file: path.join(dir, `${T.key}.vt`), altActive: s.altActive, altLines: s.altLines ? s.altLines.slice(-80) : null, tail: s.tail, cols: s.cols, rows: s.rows, bytes: T.mirror.bytes, at: Date.now() };
    }
  }

  // What the snapshot says a terminal is running: the observed state, corrected for a revived
  // terminal that is still on its way to resuming what it was revived for. Between the terminal
  // being created and its agent being identified, the shell is busy with the plan (the stagger
  // wait, then `claude ... --resume <id>` starting up, possibly through a wrapper); a quit in that
  // window used to record "was running sleep 24.8" or an unidentified `claude ...` as a killed
  // command and lose the session id. So until the new agent shows up with a session id, or the
  // user runs something else in that shell, the old agent (or the old killed command) is carried
  // forward and the plan's own foreground is not recorded.
  resolve(T) {
    const info = T.info || { fg: null, agent: null, bg: [] };
    let agent = info.agent;
    let fg = info.fg;
    // A claude process whose status file isn't there yet: its argv says which session it resumes.
    if (agent && agent.kind === 'claude' && !agent.sessionId) {
      const sid = procs.resumeId(agent.argv || agent.cmd);
      if (sid) agent = { ...agent, sessionId: sid };
    }
    const c = this.carryFor(T, agent, fg);
    if (c && c.agent) {
      const live = {};
      if (agent) for (const k of ['pid', 'start', 'cmd', 'argv', 'env']) if (agent[k] !== undefined) live[k] = agent[k];
      agent = { ...c.agent, ...live, sessionId: c.agent.sessionId, pending: { carried: true, autorun: !!c.autorun, since: c.at } };
      fg = null;
    } else if (c && c.fg && !fg) {
      fg = { ...c.fg, carried: true };
    } else if (!c && !agent && fg && fg.typed && /^\s*claude\s/.test(fg.typed)) {
      // `claude ... --resume <id>` was typed and is starting (e.g. inside a wrapper script), but no
      // claude process is visible yet: record it as that session, not as a killed command.
      const sid = procs.resumeId(fg.typed);
      if (sid) {
        agent = { kind: 'claude', pid: fg.pid, start: fg.start, cmd: fg.typed, sessionId: sid, status: 'idle', tasks: [], pending: { typed: true } };
        fg = null;
      }
    }
    return { agent, fg, bg: info.bg || [] };
  }

  // The carried state of a revived terminal, or null once it no longer applies (and then forgotten).
  carryFor(T, agent, fg) {
    const c = this.carry.get(T.terminal);
    if (!c) return null;
    const end = why => { this.carry.delete(T.terminal); log('revived terminal settled', T.key, why); return null; };
    if (agent && (agent.sessionId || agent.kind !== 'claude')) return end('agent identified');
    const hk = T.hook && T.hook.pid === T.shellPid ? T.hook : null;
    const n = hk ? hk.ncmd || 0 : 0;
    const auto = c.autorun ? 1 : 0;              // the plan's autorun counts as one typed command
    if (n > auto) return end('user ran something else');
    if (auto && n === auto && hk && !hk.cmd && !fg && !agent) return end('autorun finished');
    return c;
  }

  // After a window reload the terminals carry over but this map doesn't: re-seed it from the
  // previous run's record of the same terminal.
  seedCarry(T, rec) {
    if (!rec) return;
    if (rec.revivedFrom) this.restoredKeys.set(T.terminal, rec.revivedFrom);
    const a = rec.agent;
    if (a && a.pending && a.pending.carried) {
      const { pending, ...agent } = a;
      this.carry.set(T.terminal, { agent, fg: null, autorun: !!pending.autorun, at: pending.since || Date.now() });
    } else if (!a && rec.fg && rec.fg.carried) {
      const { carried, ...fg } = rec.fg;
      this.carry.set(T.terminal, { agent: null, fg, autorun: false, at: Date.now() });
    }
  }

  termRecord(T, loc) {
    const info = this.resolve(T);
    const hk = T.hook || {};
    // venv: the zsh hook knows (it only reports one activated in this terminal). Without the hook,
    // fall back to the env a running agent/command started with, unless the shell inherited it too.
    const inherited = (T.shellArgs && T.shellArgs.env && T.shellArgs.env.VIRTUAL_ENV) || null;
    const seen = (info.agent && info.agent.env && info.agent.env.VIRTUAL_ENV) || (info.fg && info.fg.env && info.fg.env.VIRTUAL_ENV) || null;
    const venv = hk.venv !== undefined ? hk.venv || null : seen && seen !== inherited ? seen : null;
    return {
      key: T.key,
      name: T.terminal.name,
      location: loc || 'panel',
      shellPid: T.shellPid, shellStart: T.shellStart, tty: T.tty, shellCmd: T.shellCmd || null,
      hook: !!T.hook,
      createdAt: T.createdAt, closedAt: T.closedAt,
      revivedFrom: this.restoredKeys.get(T.terminal) || null,
      cwd: hk.cwd || T.lsofCwd || null,
      venv,
      conda: hk.conda || null,
      fg: info.fg,
      agent: info.agent,
      bg: info.bg,
      history: (T.hist || []).map(h => h.cmd).slice(-30),
      buffer: T.buf || null,
    };
  }

  buildSnapshot(lay, live) {
    const terminals = {};
    for (const T of live) {
      if (!T.key || T.hidden || T.pty) continue;
      if (T.closedAt && Date.now() - T.closedAt > CLOSE_GRACE_MS) continue;
      terminals[T.key] = this.termRecord(T, lay.locations.get(T.key));
    }
    return {
      version: 1,
      runId: this.runId,
      workspace: this.ws,
      window: { extHostPid: this.extHost.pid, extHostStart: this.extHost.start, appName: vscode.env.appName, appRoot: vscode.env.appRoot, sessionId: vscode.env.sessionId },
      capture: { dataEvents: this.dataEvents, dimsEvents: this.dimsEvents },
      startedAt: this.startedAt,
      updatedAt: Date.now(),
      editor: lay.editor,
      panel: lay.panel,
      activeTerminal: lay.activeTerminal,
      terminals,
    };
  }

  writeSnapshot(lay, live, force) {
    const snap = this.buildSnapshot(lay, live);
    const body = JSON.stringify({ ...snap, updatedAt: 0 });
    if (!force && body === this.lastJson && Date.now() - this.lastWriteAt < 30000) return;
    this.lastJson = body;
    this.lastWriteAt = Date.now();
    this.lastSnap = snap;
    this.lastLay = lay;
    writeAtomic(path.join(P.windows, `${this.runId}.json`), JSON.stringify(snap, null, 1));
  }

  // Remember where each terminal sits, to tell apart terminals with identical titles next time.
  rememberPositions(lay) {
    const byKey = new Map([...this.terms.values()].filter(T => T.key).map(T => [T.key, T]));
    for (const g of lay.editor.groups) {
      let idx = 0;
      for (const tab of g.tabs) {
        if (tab.kind !== 'terminal') continue;
        const T = tab.term && byKey.get(tab.term);
        if (T) T.lastPos = { vc: g.viewColumn, idx };
        idx++;
      }
    }
    for (const pt of lay.panel.tabs) for (const k of pt.terms) { const T = byKey.get(k); if (T) T.lastPos = { panel: true }; }
  }

  // After a window reload the terminals carry over: seed their last positions from the run they
  // came from (its final snapshot), before the first layout capture of this run.
  seedPositions(T) {
    try {
      const runs = fs.readdirSync(P.windows).filter(f => f.endsWith('.json') && !f.startsWith(this.runId)).sort().reverse().slice(0, 10);
      for (const f of runs) {
        const s = readJSON(path.join(P.windows, f));
        if (!s || !s.terminals || !s.terminals[T.key]) continue;
        this.seedCarry(T, s.terminals[T.key]);
        for (const g of (s.editor && s.editor.groups) || []) {
          let idx = 0;
          for (const tab of g.tabs) {
            if (tab.kind !== 'terminal') continue;
            if (tab.term === T.key) { T.lastPos = { vc: g.viewColumn, idx }; return; }
            idx++;
          }
        }
        T.lastPos = { panel: true };
        return;
      }
    } catch { /* no history */ }
  }

  // Called from deactivate(): one last synchronous write with the freshest buffers and the last
  // known process state (no async ps here; the host may be killed any moment).
  finalWrite() {
    try {
      if (!this.lastLay) return;
      const dir = path.join(P.buffers, this.runId);
      for (const T of this.terms.values()) {
        if (!T.key || !T.ready || !T.mirror.dirty) continue;
        const s = T.mirror.snapshot(this.scrollback());
        writeAtomic(path.join(dir, `${T.key}.vt`), s.vt);
        T.buf = { ...(T.buf || {}), file: path.join(dir, `${T.key}.vt`), altActive: s.altActive, altLines: s.altLines ? s.altLines.slice(-80) : null, tail: s.tail, cols: s.cols, rows: s.rows, at: Date.now() };
      }
      const snap = this.buildSnapshot(this.lastLay, [...this.terms.values()]);
      snap.final = true;
      writeAtomic(path.join(P.windows, `${this.runId}.json`), JSON.stringify(snap, null, 1));
      log('final snapshot written', this.runId, Object.keys(snap.terminals).length, 'terminals');
    } catch (e) { log('final write failed', e); }
  }
}

module.exports = { Tracker, workspaceInfo };
