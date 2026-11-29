"""Sandbox test (d): a snapshot taken in the middle of a restore keeps the session ids, and the agent cap.
 - stagger 15 s and maxAutoStartAgents 2, so mid-restore one agent is still waiting and one is over the cap
 - the snapshot taken then must record all three sessions (no "was running sleep ..."), and the killed
   command of a plain shell must still be there
 - the sandbox is then killed (crash mid-restore) and relaunched: `revive` brings every session back,
   each exactly once, including the ones that never got to start
 - a plan whose extension host is gone does not run (the unclaimed-plan hole after an interrupted restore)
Run: python3 test/t_midrestore.py"""
import os
import pty
import select
import shutil
import time
from collections import Counter

from lib_sb import (HOME, SB, Checks, build_run, current_run, fake_procs, fake_starts, launch, log, make_transcript, new_sid, prepare,
                    quit_sandbox, run_cli, send, set_settings, stop, wait_for)

c = Checks("t_midrestore")
prepare(fresh=True)
# A slow `claude` wrapper (like the account router): for 8 s after `claude ...` is typed, the
# terminal's foreground job is `sleep 8` and no claude process exists yet.
with open(f"{SB}/z/extra.zsh", "a") as f:
    f.write("claude() { command sleep 8; command claude \"$@\" }\n")
try:
    st = launch(settings={"revive.agentStaggerSeconds": 15, "revive.maxAutoStartAgents": 2})
    ws = st["ws"]
    F, G, H, T = new_sid(), new_sid(), new_sid(), new_sid()
    # Typed by hand (not revived), caught while still inside the wrapper: recorded as session T, not as a killed command.
    make_transcript(T)
    send("newTerminal", options={"name": "typed by hand"}, text=f"claude --resume {T}", delay=2500)
    time.sleep(4)
    send("tick")
    tr = [r for r in current_run()["terminals"].values() if r["name"] == "typed by hand" or (r.get("agent") or {}).get("sessionId") == T]
    log("typed-resume record:", [((r.get("agent") or {}).get("sessionId"), (r.get("agent") or {}).get("pending"), (r.get("fg") or {}).get("cmd")) for r in tr])
    c.check(bool(tr) and (tr[0].get("agent") or {}).get("sessionId") == T and not tr[0].get("fg"),
            "a `claude --resume <id>` still inside its wrapper is recorded as that session, not as a killed command")
    killed = {"pid": 4300000, "start": 1000, "cmd": "python3 -m http.server 8000", "typed": "python3 -m http.server 8000"}
    run = build_run(ws, [
        {"name": "F busy", "loc": "editor:1", "sid": F, "status": "busy"},
        {"name": "G", "loc": "editor:1", "sid": G},
        {"name": "H", "loc": "editor:2", "sid": H},
        {"name": "server", "loc": "panel", "fg": killed},
    ])
    time.sleep(4)
    res = send("restore", timeout=90)
    log("restore result:", {k: res.get(k) for k in ("restored", "autoStarted", "notAutoStarted", "message")})
    c.check(res.get("restored") == 4, f"4 terminals restored (got {res.get('restored')})")
    c.check(res.get("autoStarted") == 2 and res.get("notAutoStarted") == 1, "2 agents auto-started, 1 over the cap")
    c.check("not started automatically" in (res.get("message") or ""), "the result message says an agent was not started automatically")
    time.sleep(4)   # F is inside the 8 s wrapper now, G waits for its stagger slot, H is over the cap
    c.check(not any(s == F for _, s in fake_procs()), "F has not started yet (still inside the wrapper) when the snapshot is taken")
    send("tick")
    snap = current_run()
    recs = [r for r in snap["terminals"].values() if r.get("revivedFrom")]
    sids = Counter((r.get("agent") or {}).get("sessionId") for r in recs)
    log("mid-restore snapshot:", [(r["name"], (r.get("agent") or {}).get("sessionId", "")[:8], (r.get("agent") or {}).get("pending"), (r.get("fg") or {}).get("cmd")) for r in recs])
    c.check(sids[F] == 1 and sids[G] == 1 and sids[H] == 1, "mid-restore snapshot has F, G (waiting) and H (over the cap) with their session ids")
    c.check(not any("sleep" in ((r.get("fg") or {}).get("cmd") or "") for r in recs), "no terminal recorded as running `sleep`")
    c.check(not any((r.get("fg") or {}).get("cmd", "").startswith("claude") for r in recs), "no terminal recorded with an unidentified `claude ...` as a killed command")
    srv = [r for r in recs if r["name"] == "server"]
    c.check(bool(srv) and (srv[0].get("fg") or {}).get("typed") == killed["typed"], "the killed command of the plain shell is carried forward")
    restored_run = snap["runId"]
    plans_dir = f"{HOME}/plans/{restored_run}"

    # Crash mid-restore (G is still waiting for its stagger slot), then relaunch.
    how = quit_sandbox("kill")
    log("sandbox ended by", how)
    starts_before = Counter(x["sid"] for x in fake_starts())
    log("starts before relaunch:", {k[:8]: v for k, v in starts_before.items()})
    c.check(starts_before[G] == 0 and starts_before[H] == 0, "G and H had not started when the sandbox died")
    c.check(starts_before[F] == 0, "F had not started either (killed inside the wrapper)")

    # A plan written by an extension host that is gone must not run. Take H's plan (written by the
    # dead host), copy it unclaimed, and source it the way a re-created terminal would.
    plan = [os.path.join(plans_dir, n) for n in os.listdir(plans_dir) if n.endswith(".zsh.done") or n.endswith(".zsh")]
    hplan = [p for p in plan if H in open(p).read()]
    if hplan:
        probe = f"{SB}/probe_plan.zsh"
        shutil.copy(hplan[0], probe)
        env = {k: v for k, v in os.environ.items() if not k.startswith("CLAUDE")}
        env.update(REVIVE_RESTORE=probe, REVIVE_HOME=f"{SB}/probehome", TERM_PROGRAM="vscode", ZDOTDIR=f"{SB}/z")
        pid, fd = pty.fork()
        if pid == 0:
            os.execve("/bin/zsh", ["zsh", "-i"], env)
        buf, t0 = b"", time.time()
        while time.time() - t0 < 12:
            r, _, _ = select.select([fd], [], [], 0.5)
            if r:
                try:
                    buf += os.read(fd, 65536)
                except OSError:
                    break
        os.write(fd, b"exit\n")
        time.sleep(1)
        try:
            os.kill(pid, 9)
        except OSError:
            pass
        out = buf.decode("utf8", "replace")
        c.check("was interrupted" in out, "a plan from a dead extension host prints the 'interrupted' note")
        c.check(Counter(x["sid"] for x in fake_starts())[H] == 0, "and does not start its agent")
    else:
        c.check(False, "found H's plan file")

    with open(f"{SB}/z/extra.zsh", "a") as f:
        f.write("unfunction claude 2>/dev/null\n")   # no slow wrapper for the second restore
    st = launch(settings={"revive.agentStaggerSeconds": 2.5, "revive.maxAutoStartAgents": 40})
    time.sleep(6)
    cands = send("candidates")["list"]
    mine = [x for x in cands if x["runId"] == restored_run]
    log("candidates after relaunch:", [(x["runId"], x["summary"]) for x in cands])
    c.check(bool(mine) and "4 Claude sessions" in mine[0]["summary"], "the interrupted run is offered with all 4 Claude sessions (F, G, H and the hand-typed T)")
    rc, out = run_cli()
    log("revive CLI:", out.strip().splitlines()[-3:] if out.strip() else out)
    wait_for(lambda: {F, G, H} <= {s for _, s in fake_procs()}, 60, "F, G and H running")
    time.sleep(8)
    starts = Counter(x["sid"] for x in fake_starts())
    live = Counter(s for _, s in fake_procs())
    log("starts:", {k[:8]: v for k, v in starts.items()}, "live:", {k[:8]: v for k, v in live.items()})
    c.check(starts[F] == 1 and starts[G] == 1 and starts[H] == 1, "after the second restore: F, G and H each started exactly once")
    c.check(starts[T] == 2 and live[T] == 1, f"T (typed by hand, killed inside the wrapper) came back as its session: {starts[T]} starts in total, 1 live")
    c.check(live[F] == 1 and live[G] == 1 and live[H] == 1, "one live process per session")
    snap2 = current_run()
    srv2 = [r for r in snap2["terminals"].values() if r["name"] == "server" or (r.get("fg") or {}).get("typed") == killed["typed"]]
    c.check(bool(srv2), "the killed command came back again after the second restore")
finally:
    stop()
    log("sandbox stopped; leftover processes:", fake_procs())
raise SystemExit(c.done())
