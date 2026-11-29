'use strict';
// Process-table inspection: what each terminal's shell is running, which Claude session a claude
// process belongs to, and what Claude itself had running (Bash-tool shells, background tasks).
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJSON, log } = require('./paths');

const PS_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(\S+)\s+(.*)$/;

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 15000, ...opts }, (err, stdout) => {
      resolve(err && !stdout ? null : stdout);
    });
  });
}

// Whole process table in one call. lstart has 1 s resolution; pid+start identifies a process.
async function psAll() {
  const out = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,lstart=,tty=,command=']);
  const procs = new Map();
  const kids = new Map();
  if (!out) return { procs, kids, ok: false };
  for (const line of out.split('\n')) {
    const m = PS_RE.exec(line);
    if (!m) continue;
    const p = {
      pid: +m[1], ppid: +m[2], pgid: +m[3], tpgid: +m[4], stat: m[5],
      start: Date.parse(m[6]) || 0, tty: m[7], cmd: m[8].trim(),
    };
    procs.set(p.pid, p);
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  return { procs, kids, ok: true };
}

function descendants(pid, kids, out = []) {
  for (const c of kids.get(pid) || []) { out.push(c); descendants(c.pid, kids, out); }
  return out;
}

// Exact argv + allowlisted env, cached per pid+start (argv never changes for a process).
const argsCache = new Map();
const HELPER = path.join(__dirname, 'procargs.py');
async function procArgs(list) {
  const need = list.filter(p => !argsCache.has(`${p.pid}:${p.start}`));
  if (need.length) {
    const out = await run('/usr/bin/python3', [HELPER, ...need.map(p => String(p.pid))]);
    let parsed = {};
    try { parsed = JSON.parse(out || '{}'); } catch { /* helper failed: fall back to ps strings */ }
    for (const p of need) argsCache.set(`${p.pid}:${p.start}`, parsed[String(p.pid)] || null);
    if (argsCache.size > 2000) for (const k of [...argsCache.keys()].slice(0, 1000)) argsCache.delete(k);
  }
  const res = new Map();
  for (const p of list) res.set(p.pid, argsCache.get(`${p.pid}:${p.start}`) || null);
  return res;
}

function base(tok) { return tok ? path.basename(tok) : ''; }

function agentKind(p) {
  const toks = p.cmd.split(' ');
  const b0 = base(toks[0]);
  const b1 = base(toks[1]);
  if (b0 === 'claude' || ((b0 === 'node' || b0 === 'bun') && /claude-code|\/claude(\.js)?$/.test(toks[1] || ''))) return 'claude';
  if (b0 === 'codex' || ((b0 === 'node' || b0 === 'bun') && b1 === 'codex')) return 'codex';
  if (b0 === 'opencode' || ((b0 === 'node' || b0 === 'bun') && b1 === 'opencode')) return 'opencode';
  return null;
}

// Claude config dirs: primary + every claude-max-overflow profile (each has its own sessions/).
let dirsCache = { at: 0, dirs: [] };
function claudeDirs() {
  if (Date.now() - dirsCache.at < 60000) return dirsCache.dirs;
  const home = os.homedir();
  const dirs = new Set([path.join(home, '.claude')]);
  if (process.env.CLAUDE_CONFIG_DIR) dirs.add(process.env.CLAUDE_CONFIG_DIR);
  try {
    for (const row of fs.readFileSync(path.join(home, '.claude-overflow', 'accounts.tsv'), 'utf8').split('\n')) {
      const d = row.split('\t')[1];
      if (d) dirs.add(d);
    }
  } catch { /* no router */ }
  try {
    for (const n of fs.readdirSync(home)) if (n.startsWith('.claude-') && fs.existsSync(path.join(home, n, 'sessions'))) dirs.add(path.join(home, n));
  } catch { /* ignore */ }
  try {
    const prof = path.join(home, '.claude-overflow', 'profiles');
    for (const n of fs.readdirSync(prof)) dirs.add(path.join(prof, n));
  } catch { /* ignore */ }
  dirsCache = { at: Date.now(), dirs: [...dirs].filter(d => fs.existsSync(path.join(d, 'sessions'))) };
  return dirsCache.dirs;
}

// ~/.claude*/sessions/<pid>.json: Claude Code's live per-process status file.
function claudeSession(p) {
  for (const dir of claudeDirs()) {
    const j = readJSON(path.join(dir, 'sessions', `${p.pid}.json`));
    if (!j || j.pid !== p.pid) continue;
    if (p.start && j.startedAt && Math.abs(j.startedAt - p.start) > 180000) continue; // stale file, recycled pid
    return { ...j, configDir: dir };
  }
  return null;
}

// Session ids of every claude process running on this Mac right now (any terminal, any window, any
// app), from the status files of live pids only: Map sessionId -> Set of pids. Restore never starts
// a second process on one of these sessions.
function liveClaudeSessions(table) {
  const out = new Map();
  for (const dir of claudeDirs()) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, 'sessions')); } catch { continue; }
    for (const n of names) {
      const pid = parseInt(n, 10);
      const p = pid && table.get(pid);
      if (!p || n !== `${pid}.json`) continue;
      const j = readJSON(path.join(dir, 'sessions', n));
      if (!j || j.pid !== pid || !j.sessionId) continue;
      if (p.start && j.startedAt && Math.abs(j.startedAt - p.start) > 180000) continue; // recycled pid
      if (!out.has(j.sessionId)) out.set(j.sessionId, new Set());
      out.get(j.sessionId).add(pid);
    }
  }
  return out;
}

// The session id a claude command line resumes (`--resume <id>`, `--resume=<id>`, `-r <id>`), from
// an argv array or a typed command string. Only short command lines go through here.
function resumeId(x) {
  if (!x) return null;
  const toks = Array.isArray(x) ? x : String(x).split(/\s+/).map(t => t.replace(/^'(.*)'$/, '$1'));
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    let v = null;
    if (t === '--resume' || t === '-r') v = toks[i + 1];
    else if (t.startsWith('--resume=')) v = t.slice(9);
    if (v && /^[0-9a-fA-F-]{8,64}$/.test(v)) return v;
  }
  return null;
}

// Does a transcript exist for this session (i.e. is it resumable)?
function claudeTranscript(sessionId) {
  if (!sessionId) return null;
  for (const dir of claudeDirs()) {
    const proj = path.join(dir, 'projects');
    let subs = [];
    try { subs = fs.readdirSync(proj); } catch { continue; }
    for (const s of subs) {
      const f = path.join(proj, s, `${sessionId}.jsonl`);
      try { if (fs.statSync(f).size > 0) return f; } catch { /* next */ }
    }
  }
  return null;
}

// Parse one shell word starting at s[i] ('...' "..." \x and bare chars, concatenated).
function shellWord(s, i) {
  let out = '';
  while (i < s.length && !/\s/.test(s[i])) {
    const ch = s[i];
    if (ch === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return [out + s.slice(i + 1), s.length];
      out += s.slice(i + 1, j); i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) { out += s[j + 1]; j += 2; } else out += s[j++];
      }
      i = j + 1;
    } else if (ch === '\\') { out += s[i + 1] || ''; i += 2; } else { out += ch; i++; }
  }
  return [out, i];
}

// Claude Code runs Bash-tool commands as: zsh -c 'source <snapshot> ... && eval '<cmd>' < /dev/null && pwd -P >| <tmp>'
function bashToolCommand(cmd) {
  if (!cmd.includes('/shell-snapshots/snapshot-')) return null;
  const k = cmd.indexOf(' eval ');
  if (k < 0) return '(a shell command)';
  const [word] = shellWord(cmd, k + 6);
  return word || '(a shell command)';
}

// Keep the launch flags that matter for a resume (same list claude-max-overflow keeps across hops).
function claudeKeepFlags(argv) {
  const keep = [];
  let mode = '';
  for (const a of argv.slice(1)) {
    if (mode === 'multi') { if (!a.startsWith('-')) { keep.push(a); continue; } mode = ''; }
    if (mode === 'one') { keep.push(a); mode = ''; continue; }
    if (['--add-dir', '--mcp-config'].includes(a)) { keep.push(a); mode = 'multi'; continue; }
    if (['--permission-mode', '--model', '--effort', '--agent', '--plugin-dir', '--append-system-prompt', '--fallback-model'].includes(a)) { keep.push(a); mode = 'one'; continue; }
    if (/^--(add-dir|mcp-config|permission-mode|model|effort|agent|plugin-dir|append-system-prompt|fallback-model)=/.test(a)) { keep.push(a); continue; }
    if (['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--strict-mcp-config', '--chrome', '--no-chrome', '--ide', '--verbose'].includes(a)) keep.push(a);
  }
  return keep;
}

// cwd of a process (for shells started before the zsh hook existed).
async function cwdOf(pids) {
  if (!pids.length) return new Map();
  const out = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')]);
  const res = new Map();
  let cur = null;
  for (const line of (out || '').split('\n')) {
    if (line[0] === 'p') cur = +line.slice(1);
    else if (line[0] === 'n' && cur) res.set(cur, line.slice(1));
  }
  return res;
}

async function ttySize(tty) {
  if (!tty || tty === '??') return null;
  const out = await run('/bin/stty', ['-f', `/dev/${tty}`, 'size']);
  const m = /^(\d+)\s+(\d+)/.exec(out || '');
  return m ? { rows: +m[1], cols: +m[2] } : null;
}

function alive(pid, start) {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  return start ? null : true; // caller verifies start time with ps when it matters
}

module.exports = { psAll, descendants, procArgs, agentKind, claudeDirs, claudeSession, liveClaudeSessions, resumeId, claudeTranscript, bashToolCommand, claudeKeepFlags, cwdOf, ttySize, alive, shellWord, run, log };
