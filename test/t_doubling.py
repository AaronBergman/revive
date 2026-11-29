"""Sandbox test (a): the 2026-11-25 doubling. Revive a snapshot, quit the sandbox Cursor GRACEFULLY
(so Cursor itself re-creates the editor-area terminals with their saved creation environment,
REVIVE_RESTORE included), relaunch, revive again; repeat. Each session must run exactly once per
cycle (one live process per session, never 2, 4, 8...) and the terminal count must not grow.
Run: python3 test/t_doubling.py"""
import time
from collections import Counter

from lib_sb import (Checks, build_run, current_run, fake_procs, fake_starts, launch, log, new_sid, prepare, quit_sandbox,
                    run_cli, sandbox_main, send, shells_started_with_plan, stop, wait_for)

CYCLES = 3
QUIT = "term"   # "quit" (workbench.action.quit) is unreliable in the logged-out sandbox; SIGTERM is a graceful quit too (deactivate runs)
c = Checks("t_doubling")
prepare(fresh=True)
methods = []
try:
    st = launch()
    ws = st["ws"]
    P, Q = new_sid(), new_sid()
    build_run(ws, [
        {"name": "P", "loc": "editor:1", "sid": P},
        {"name": "shell 1", "loc": "editor:1"},
        {"name": "Q", "loc": "editor:2", "sid": Q},
        {"name": "panel shell", "loc": "panel"},
    ])
    time.sleep(4)
    counts = []
    for cycle in range(1, CYCLES + 1):
        rc, out = run_cli()
        log(f"cycle {cycle}: revive ->", " | ".join(l.strip() for l in out.strip().splitlines()[-2:]))
        wait_for(lambda: {P, Q} <= {s for _, s in fake_procs()}, 90, "P and Q running")

        def identified():
            send("tick")
            snap = current_run()
            ok = [r for r in snap["terminals"].values() if (r.get("agent") or {}).get("sessionId") in (P, Q) and not r["agent"].get("pending")]
            return len(ok) >= 2
        wait_for(identified, 60, "both sessions identified in the snapshot", every=2)
        time.sleep(6)   # two more snapshot ticks
        starts = Counter(x["sid"] for x in fake_starts())
        live = Counter(s for _, s in fake_procs())
        st = send("state")
        n = len(st["terminals"])
        counts.append(n)
        log(f"cycle {cycle}: starts P={starts[P]} Q={starts[Q]}, live P={live[P]} Q={live[Q]}, terminals={n}",
            [(x["name"], x["revivedFrom"], bool(x["envRestore"])) for x in st["terminals"]])
        c.check(starts[P] == cycle and starts[Q] == cycle, f"cycle {cycle}: each session started exactly once per cycle (P={starts[P]}, Q={starts[Q]})")
        c.check(live[P] == 1 and live[Q] == 1, f"cycle {cycle}: one live process per session (P={live[P]}, Q={live[Q]})")
        rv = [x["revivedFrom"] for x in st["terminals"] if x["revivedFrom"]]
        c.check(len(rv) == 4 and len(set(rv)) == 4, f"cycle {cycle}: 4 revived terminals, one per snapshot terminal (got {len(rv)})")
        # Cursor may add one default terminal of its own (no revivedFrom); the total must not grow cycle over cycle.
        c.check(n <= counts[0], f"cycle {cycle}: terminal count {n} has not grown (first cycle: {counts[0]})")
        if cycle == CYCLES:
            break
        how = quit_sandbox(QUIT)
        methods.append(how)
        log(f"cycle {cycle}: sandbox ended by {how}")
        before = Counter(x["sid"] for x in fake_starts())
        st = launch()
        time.sleep(15)   # let Cursor re-create its terminals and their shells reach the prompt
        if not sandbox_main():
            log(f"cycle {cycle}: the relaunched sandbox quit by itself; relaunching once more")
            st = launch()
            time.sleep(15)
        st = send("state")
        withplan = shells_started_with_plan()
        recreated = [x for x in st["terminals"] if x["pid"] in withplan]
        log(f"cycle {cycle}: after relaunch {len(st['terminals'])} terminals, {len(recreated)} of them started with REVIVE_RESTORE in their environment; creationOptions.env shows it for {sum(1 for x in st['terminals'] if x['envRestore'])}")
        c.check(len(recreated) >= 1, f"cycle {cycle}: Cursor re-created revived terminals with the saved REVIVE_RESTORE env (graceful-quit path exercised)")
        after = Counter(x["sid"] for x in fake_starts())
        c.check(after == before, f"cycle {cycle}: the re-created terminals started no session on their own")
finally:
    stop()
    log("quit methods used:", methods, "; sandbox stopped; leftover processes:", fake_procs())
raise SystemExit(c.done())
