"""Sandbox test (b): a snapshot with the same Claude session id in several terminals restores ONE
terminal for it (the busy copy), and a session already running elsewhere is not started again.
Run: python3 test/t_dedup.py   (launches the sandbox Cursor fresh, quits it at the end)"""
import time
from collections import Counter

from lib_sb import Checks, build_run, fake_procs, fake_starts, launch, log, new_sid, prepare, send, stop, wait_for

c = Checks("t_dedup")
prepare(fresh=True)
try:
    st = launch()
    ws = st["ws"]
    A, B, C = new_sid(), new_sid(), new_sid()
    # C is already running (in a terminal of this window) before the restore.
    t = send("newTerminal", options={"name": "already running"}, text=f"claude --resume {C}", delay=2500)
    wait_for(lambda: any(s == C for _, s in fake_procs()), 60, "stand-in claude for C")
    run = build_run(ws, [
        {"name": "A copy 1 (idle)", "loc": "editor:1", "sid": A},
        {"name": "A copy 2 (busy)", "loc": "editor:1", "sid": A, "status": "busy"},
        {"name": "B", "loc": "editor:2", "sid": B},
        {"name": "A copy 3 (idle)", "loc": "panel", "sid": A},
        {"name": "C copy", "loc": "panel", "sid": C},
        {"name": "plain shell", "loc": "panel"},
    ])
    busy_key = "4000001-1001"
    time.sleep(4)
    cands = send("candidates")["list"]
    mine = [x for x in cands if x["runId"] == run]
    c.check(len(mine) == 1, f"the hand-built run is a candidate: {[x['runId'] for x in cands]}")
    if mine:
        m = mine[0]
        log("toast summary:", m["summary"], m["sel"])
        c.check(len(m["dead"]) == 3, f"candidate lists 3 terminals after de-duplication (got {len(m['dead'])})")
        c.check(m["sel"]["duplicates"] == 2 and m["sel"]["alreadyRunning"] == 1, f"2 duplicates + 1 already running dropped: {m['sel']}")
        c.check(m["summary"].startswith("3 terminals, 2 Claude sessions"), f"toast summary uses de-duplicated counts: {m['summary']!r}")
    res = send("restore", timeout=90)
    log("restore result:", {k: res.get(k) for k in ("restored", "claude", "continued", "droppedDuplicates", "alreadyRunning", "message")})
    c.check(res.get("fromRun") == run and res.get("restored") == 3, f"restored 3 terminals from the hand-built run (got {res.get('restored')})")
    c.check(res.get("droppedDuplicates") == 2 and res.get("alreadyRunning") == 1, "result reports 2 duplicates and 1 already-running session dropped")
    wait_for(lambda: {A, B} <= {s for _, s in fake_procs()}, 60, "stand-ins for A and B")
    time.sleep(8)
    starts = Counter(x["sid"] for x in fake_starts())
    log("starts per session:", {k[:8]: v for k, v in starts.items()})
    c.check(starts[A] == 1, f"session A started exactly once (got {starts[A]})")
    c.check(starts[B] == 1, f"session B started exactly once (got {starts[B]})")
    c.check(starts[C] == 1, f"session C (already running) not started again (got {starts[C]})")
    live = Counter(s for _, s in fake_procs())
    c.check(live[A] == 1 and live[B] == 1 and live[C] == 1, f"one live process per session: {dict((k[:8], v) for k, v in live.items())}")
    st = send("state")
    revived = [x for x in st["terminals"] if x["revivedFrom"]]
    c.check(len(revived) == 3, f"3 terminals created by the restore (got {len(revived)})")
    c.check(any(x["revivedFrom"] == busy_key for x in revived), "the busy copy of A is the one restored")
    a_args = [x["args"] for x in fake_starts() if x["sid"] == A]
    c.check(bool(a_args) and len(a_args[0]) >= 4, "A (busy) was resumed with the continue prompt")
finally:
    stop()
    log("sandbox stopped; leftover processes:", fake_procs())
raise SystemExit(c.done())
