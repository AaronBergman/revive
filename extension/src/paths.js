'use strict';
// Where revive keeps its state, plus small file helpers. REVIVE_HOME overrides (the sandbox tests use it).
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.REVIVE_HOME || path.join(os.homedir(), '.revive');
const P = {
  home: HOME,
  windows: path.join(HOME, 'windows'),   // one snapshot JSON per window run
  buffers: path.join(HOME, 'buffers'),   // <runId>/<termKey>.vt serialized scrollback
  shells: path.join(HOME, 'shells'),     // <shellPid>.json / .hist written by the zsh hook
  plans: path.join(HOME, 'plans'),       // <runId>/<termKey>.zsh restore scripts run by the zsh hook
  requests: path.join(HOME, 'requests'), // restore requests from the `revive` CLI
  control: path.join(HOME, 'control'),   // test-only command channel (REVIVE_TEST_CONTROL=1)
  log: path.join(HOME, 'revive.log'),
};

function ensureDirs() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(HOME, 0o700); } catch { /* not ours to fix */ }
  for (const k of ['windows', 'buffers', 'shells', 'plans', 'requests']) fs.mkdirSync(P[k], { recursive: true });
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function log(...args) {
  const line = `${new Date().toISOString()} [${process.pid}] ${args.map(a => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try {
    const st = fs.statSync(P.log);
    if (st.size > 2 * 1024 * 1024) fs.renameSync(P.log, `${P.log}.1`);
  } catch { /* first write */ }
  try { fs.appendFileSync(P.log, line); } catch { /* ignore */ }
}

// zsh single-quoted literal
function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function stamp(d = new Date()) {
  const z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function tildify(p) {
  if (!p) return p;
  const h = os.homedir();
  return p === h ? '~' : p.startsWith(h + '/') ? '~' + p.slice(h.length) : p;
}

module.exports = { P, ensureDirs, writeAtomic, readJSON, log, shq, stamp, tildify };
