"""Shared helpers for the sandbox tests (test/t_*.py). Never touches the real Cursor or ~/.revive.

The sandbox is a separate Cursor instance (--user-data-dir=/tmp/rvsb/ud, REVIVE_HOME=/tmp/rvsb/home)
launched by test/sandbox.sh. Claude Code is replaced by a cheap stand-in, /tmp/rvsb/fakebin/claude
(a node script, so `ps` shows `node .../claude ...` and revive detects it as claude): it appends one
line per start to /tmp/rvsb/fake_claude.log, writes a Claude-style status file
$CLAUDE_CONFIG_DIR/sessions/<pid>.json (CLAUDE_CONFIG_DIR=/tmp/rvsb/claude, which revive's
claudeDirs() honors) and a transcript, and then idles until its terminal goes away.
"""
import json
import os
import signal
import subprocess
import sys
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SB = "/tmp/rvsb"
os.environ["REVIVE_HOME"] = f"{SB}/home"
sys.path.insert(0, HERE)
from ctl import send  # noqa: E402

HOME = f"{SB}/home"
CLAUDE_DIR = f"{SB}/claude"
FAKEBIN = f"{SB}/fakebin"
FAKELOG = f"{SB}/fake_claude.log"
UD_ARG = f"--user-data-dir={SB}/ud"
CURSOR_MAIN = "/Applications/Cursor.app/Contents/MacOS/Cursor"
WS = f"{HERE}/ws"
NODE = "/opt/homebrew/bin/node"

FAKE_CLAUDE = r"""#!%NODE%
// Stand-in for Claude Code in the revive sandbox tests.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2);
let sid = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--resume' || args[i] === '-r') sid = args[i + 1];
  else if (args[i].startsWith('--resume=')) sid = args[i].slice(9);
}
if (!sid) sid = crypto.randomUUID();
const dir = process.env.CLAUDE_CONFIG_DIR || '/tmp/rvsb/claude';
fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(dir, 'projects', 'fake'), { recursive: true });
const tr = path.join(dir, 'projects', 'fake', sid + '.jsonl');
if (!fs.existsSync(tr)) fs.writeFileSync(tr, '{"fake":true}\n');
fs.appendFileSync('/tmp/rvsb/fake_claude.log', JSON.stringify({ t: Date.now(), pid: process.pid, sid, args }) + '\n');
const sf = path.join(dir, 'sessions', process.pid + '.json');
const delay = +(process.env.FAKE_CLAUDE_ID_DELAY || 0);
setTimeout(() => fs.writeFileSync(sf, JSON.stringify({ pid: process.pid, sessionId: sid, cwd: process.cwd(), startedAt: Date.now(), status: 'idle', name: 'fake ' + sid.slice(0, 8) })), delay);
process.stdout.write('\x1b]0;fake claude ' + sid.slice(0, 8) + '\x07fake claude running session ' + sid + '\n');
const bye = () => { try { fs.unlinkSync(sf); } catch {} process.exit(0); };
for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, bye);
setInterval(() => {}, 1e6);
""".replace("%NODE%", NODE)

EXTRA_ZSH = f"""# sandbox tests: `claude` is the stand-in, whatever the real ~/.zshrc defines
unfunction claude 2>/dev/null; unalias claude 2>/dev/null
path=({FAKEBIN} $path); hash -r
export CLAUDE_CONFIG_DIR={CLAUDE_DIR}
# record shells that started with REVIVE_RESTORE in their environment (the hook keeps it in _revive_plan)
[[ -n ${{_revive_plan-}} ]] && print -r -- "$$ $_revive_plan" >> {SB}/plan_env.log
"""


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def ps_rows():
    out = subprocess.run(["/bin/ps", "-axww", "-o", "pid=,ppid=,command="], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3:
            rows.append((int(parts[0]), int(parts[1]), parts[2]))
    return rows


def sandbox_pids():
    """Every process of the sandbox Cursor (matched on the exact --user-data-dir argument)."""
    return [pid for pid, _, cmd in ps_rows() if UD_ARG in cmd.split()]


def sandbox_main():
    for pid, _, cmd in ps_rows():
        if cmd.startswith(CURSOR_MAIN) and UD_ARG in cmd.split():
            return pid
    return None


def fake_procs():
    """Live stand-in claudes: [(pid, sid)]."""
    out = []
    for pid, _, cmd in ps_rows():
        toks = cmd.split()
        if len(toks) >= 2 and toks[1] == f"{FAKEBIN}/claude":
            sid = None
            for i, t in enumerate(toks):
                if t in ("--resume", "-r") and i + 1 < len(toks):
                    sid = toks[i + 1]
            out.append((pid, sid))
    return out


def fake_starts():
    try:
        return [json.loads(l) for l in open(FAKELOG) if l.strip()]
    except FileNotFoundError:
        return []


def wait_for(cond, timeout, what, every=1.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            v = cond()
        except Exception:
            v = None
        if v:
            return v
        time.sleep(every)
    raise TimeoutError(f"timed out after {timeout}s waiting for: {what}")


def prepare(fresh=True):
    if fresh and os.path.exists(SB):
        stop()
        subprocess.run(["trash", SB], check=False)
    os.makedirs(FAKEBIN, exist_ok=True)
    os.makedirs(f"{SB}/z", exist_ok=True)
    os.makedirs(f"{CLAUDE_DIR}/sessions", exist_ok=True)
    os.makedirs(f"{CLAUDE_DIR}/projects/fake", exist_ok=True)
    with open(f"{FAKEBIN}/claude", "w") as f:
        f.write(FAKE_CLAUDE)
    os.chmod(f"{FAKEBIN}/claude", 0o755)
    with open(f"{SB}/z/extra.zsh", "w") as f:
        f.write(EXTRA_ZSH)


def launch(settings=None):
    env = dict(os.environ, VSIX=f"{REPO}/dist/revive.vsix", SB_ENV=f"--env CLAUDE_CONFIG_DIR={CLAUDE_DIR}")
    subprocess.run([f"{HERE}/sandbox.sh"], env=env, check=True, capture_output=True)
    if settings:
        set_settings(settings)
    wait_for(lambda: sandbox_main(), 60, "sandbox Cursor main process")
    st = wait_for(lambda: send("state", timeout=5), 150, "the sandbox extension's control channel", every=2)
    log("sandbox up, run", st["runId"], "terminals", len(st["terminals"]))
    return st


def shells_started_with_plan():
    """{shell pid: plan path} for sandbox shells that started with REVIVE_RESTORE in their environment.
    (Read from inside the shell by z/extra.zsh: on this macOS neither `ps -E` nor KERN_PROCARGS2 shows
    another process's environment.)"""
    out = {}
    try:
        for l in open(f"{SB}/plan_env.log"):
            pid, _, plan = l.strip().partition(" ")
            out[int(pid)] = plan
    except FileNotFoundError:
        pass
    return out


def set_settings(extra):
    f = f"{SB}/ud/User/settings.json"
    s = json.load(open(f))
    s.update(extra)
    json.dump(s, open(f, "w"), indent=1)


def quit_sandbox(method="quit"):
    """Quit the sandbox Cursor. method: 'quit' (workbench.action.quit through the control channel),
    'term' (SIGTERM to its main process), 'kill' (SIGKILL every sandbox process = a crash).
    Returns the method that actually ended it."""
    main = sandbox_main()
    if not main:
        return None
    if method == "quit":
        try:
            send("quit", timeout=10)
        except Exception as e:
            log("quit command failed:", e)
        try:
            # The logged-out sandbox takes 35-50 s to finish a quit (something in Cursor vetoes it until a timeout).
            wait_for(lambda: not sandbox_main(), 100, "sandbox to quit after workbench.action.quit")
            return "quit"
        except TimeoutError:
            log("workbench.action.quit did not end the sandbox within 100s; trying SIGTERM")
            method = "term"
    if method == "term":
        main = sandbox_main()
        if main:
            os.kill(main, signal.SIGTERM)
        try:
            wait_for(lambda: not sandbox_main(), 45, "sandbox to exit after SIGTERM")
            return "term"
        except TimeoutError:
            log("SIGTERM did not end the sandbox within 45s; SIGKILL")
    stop()
    return "kill"


def stop():
    """SIGKILL every sandbox Cursor process (by pid) and every stand-in claude."""
    for pid in sandbox_pids():
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    for pid, _ in fake_procs():
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    time.sleep(1)


def current_run(st=None):
    st = st or send("state")
    return json.load(open(f"{HOME}/windows/{st['runId']}.json"))


def new_sid():
    return str(uuid.uuid4())


def make_transcript(sid):
    os.makedirs(f"{CLAUDE_DIR}/projects/fake", exist_ok=True)
    with open(f"{CLAUDE_DIR}/projects/fake/{sid}.jsonl", "w") as f:
        f.write('{"fake":true}\n')


def build_run(ws_info, terms, run_suffix="test", age_s=60):
    """Write a hand-built ended run of the sandbox's workspace. terms: list of dicts with
    name, loc ('editor:<viewColumn>' or 'panel'), and optionally sid, status, tasks, fg."""
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(time.time() - age_s))
    run_id = f"{stamp}-{ws_info['key']}-{run_suffix}"
    groups, panel, records = {}, [], {}
    for i, t in enumerate(terms):
        key = f"{4000000 + i}-{1000 + i}"            # pid that cannot exist: the shell is dead
        rec = {"key": key, "name": t["name"], "location": "panel" if t["loc"] == "panel" else "editor",
               "shellPid": 4000000 + i, "shellStart": 1000, "tty": None, "hook": True, "cwd": WS, "venv": None,
               "conda": None, "fg": t.get("fg"), "agent": None, "bg": [], "history": [], "buffer": None, "revivedFrom": None}
        if t.get("sid"):
            make_transcript(t["sid"])
            rec["agent"] = {"kind": "claude", "pid": 4100000 + i, "start": 2000, "cmd": f"node {FAKEBIN}/claude --dangerously-skip-permissions",
                            "argv": ["node", f"{FAKEBIN}/claude", "--dangerously-skip-permissions"], "tasks": t.get("tasks", []),
                            "sessionId": t["sid"], "status": t.get("status", "idle"), "name": t["name"]}
        records[key] = rec
        if t["loc"] == "panel":
            panel.append({"terms": [key], "active": key})
        else:
            vc = int(t["loc"].split(":")[1])
            groups.setdefault(vc, []).append({"kind": "terminal", "term": key, "label": t["name"], "active": False})
    eg = []
    for vc in sorted(groups):
        tabs = groups[vc]
        tabs[0]["active"] = True
        eg.append({"viewColumn": vc, "isActive": vc == 1, "tabs": tabs})
    now = int(time.time() * 1000) - age_s * 1000
    snap = {"version": 1, "runId": run_id, "workspace": ws_info,
            "window": {"extHostPid": 4200000, "extHostStart": 1000}, "capture": {}, "startedAt": now - 60000, "updatedAt": now,
            "editor": {"groups": eg, "layout": None}, "panel": {"tabs": panel}, "activeTerminal": None, "terminals": records}
    tmp = f"{HOME}/windows/{run_id}.json.tmp"
    json.dump(snap, open(tmp, "w"), indent=1)
    os.rename(tmp, f"{HOME}/windows/{run_id}.json")
    return run_id


def cli_request(run_id, ws_key, again=False):
    """What `revive` / `revive again` writes (bin/revive), without waiting for the result."""
    rid = f"req-{int(time.time())}-{uuid.uuid4().hex[:6]}"
    req = {"id": rid, "createdAt": int(time.time() * 1000), "workspaceKey": ws_key, "runId": run_id, "again": again,
           "requester": {"shellPid": os.getpid(), "inCursor": False, "closeAfter": False}}
    os.makedirs(f"{HOME}/requests", exist_ok=True)
    tmp = f"{HOME}/requests/{rid}.tmp"
    json.dump(req, open(tmp, "w"))
    os.rename(tmp, f"{HOME}/requests/{rid}.json")
    return rid


def cli_result(rid, timeout=120):
    f = f"{HOME}/requests/{rid}.result.json"
    wait_for(lambda: os.path.exists(f), timeout, f"result of {rid}")
    time.sleep(0.2)
    return json.load(open(f))


def run_cli(*args, timeout=200):
    env = dict(os.environ, REVIVE_HOME=HOME, REVIVE_NO_OPEN="1")
    p = subprocess.run([f"{REPO}/bin/revive", *args], env=env, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout + p.stderr


def revive_log_since(t0):
    out = []
    try:
        for l in open(f"{HOME}/revive.log"):
            out.append(l.rstrip())
    except FileNotFoundError:
        pass
    iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t0))
    return [l for l in out if l[:19] >= iso]


class Checks:
    def __init__(self, name):
        self.name, self.fails, self.n = name, [], 0

    def check(self, cond, what):
        self.n += 1
        log(("PASS " if cond else "FAIL ") + what)
        if not cond:
            self.fails.append(what)

    def done(self):
        log(f"{self.name}: {self.n - len(self.fails)}/{self.n} checks passed" + (f"; FAILED: {self.fails}" if self.fails else ""))
        return 0 if not self.fails else 1
