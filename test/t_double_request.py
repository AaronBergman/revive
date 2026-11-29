"""Sandbox test (c): one run cannot be restored twice by accident.
 - two `revive` CLI requests for the same run plus a palette-style restore, all at once
 - the startup notification's Revive clicked after the run was already revived (simulated: the
   background sandbox window can't be clicked, so control.js calls the click handler, acceptOffer)
 - `revive again` right after: nothing new (everything is open), no session started twice
 - `revive again` after one revived terminal was closed: only that one comes back
Run: python3 test/t_double_request.py"""
import time
from collections import Counter

from lib_sb import (Checks, build_run, cli_request, cli_result, fake_procs, fake_starts, launch, log, new_sid, prepare,
                    send, stop, wait_for)

c = Checks("t_double_request")
prepare(fresh=True)
try:
    st = launch()
    ws = st["ws"]
    D, E = new_sid(), new_sid()
    run = build_run(ws, [
        {"name": "D", "loc": "editor:1", "sid": D},
        {"name": "E", "loc": "editor:2", "sid": E},
        {"name": "plain shell", "loc": "panel"},
    ])
    time.sleep(4)
    n0 = len(send("state")["terminals"])
    # Three restores of the same run at the same moment: a palette-style restore (not awaited) and two CLI requests.
    send("restoreLatestNoWait")
    r1, r2 = cli_request(run, ws["key"]), cli_request(run, ws["key"])
    res1, res2 = cli_result(r1), cli_result(r2)
    log("cli results:", [(r.get("restored"), r.get("message")) for r in (res1, res2)])
    wait_for(lambda: {D, E} <= {s for _, s in fake_procs()}, 60, "stand-ins for D and E")
    time.sleep(6)
    st = send("state")
    revived = [x for x in st["terminals"] if x["revivedFrom"]]
    c.check(len(revived) == 3, f"3 terminals created in total by the three simultaneous restores (got {len(revived)})")
    c.check(sorted(r.get("restored", 0) for r in (res1, res2))[0] == 0, "at most one of the two CLI requests restored anything (whichever restore ran first won)")
    # The startup notification clicked late.
    res3 = send("acceptOffer", runId=run)
    log("late notification click:", res3)
    c.check(res3.get("restored") == 0, "a late click on the startup notification restores nothing")
    # revive again with everything still open
    res4 = cli_result(cli_request(run, ws["key"], again=True))
    log("revive again (all open):", res4.get("restored"), res4.get("message"))
    c.check(res4.get("restored", 0) == 0, "`revive again` right after: no terminal created (everything is open)")
    time.sleep(6)
    starts = Counter(x["sid"] for x in fake_starts())
    c.check(starts[D] == 1 and starts[E] == 1, f"each session started exactly once so far: D={starts[D]} E={starts[E]}")
    # Close the revived plain shell, then `revive again` brings back just that one.
    shell = [x for x in revived if x["revivedFrom"] == "4000002-1002"]
    if shell:
        send("send", target={"pid": shell[0]["pid"]}, text="exit")
        wait_for(lambda: all(x["pid"] != shell[0]["pid"] for x in send("state")["terminals"]), 30, "the shell terminal to close")
        time.sleep(8)   # past the tracker's close grace
    res5 = cli_result(cli_request(run, ws["key"], again=True))
    log("revive again (one closed):", res5.get("restored"), res5.get("message"))
    c.check(res5.get("restored") == 1, f"`revive again` after closing one terminal restores just that one (got {res5.get('restored')})")
    time.sleep(8)
    starts = Counter(x["sid"] for x in fake_starts())
    live = Counter(s for _, s in fake_procs())
    c.check(starts[D] == 1 and starts[E] == 1, f"still exactly one start per session: D={starts[D]} E={starts[E]}")
    c.check(live[D] == 1 and live[E] == 1, "one live process per session")
    st = send("state")
    log("terminals at the end:", [(x["name"], x["pid"], x["revivedFrom"]) for x in st["terminals"]])
    # (Cursor itself may open a fresh default terminal when the last panel terminal exits; that one
    # has no revivedFrom and isn't revive's doing.)
    rv = [x["revivedFrom"] for x in st["terminals"] if x["revivedFrom"]]
    c.check(len(rv) == 3 and len(set(rv)) == 3, f"exactly 3 revived terminals, one per snapshot terminal (got {rv})")
finally:
    stop()
    log("sandbox stopped; leftover processes:", fake_procs())
raise SystemExit(c.done())
