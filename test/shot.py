"""Screenshot the sandbox Cursor's window without bringing it forward.
uv run --with pyobjc-framework-Quartz python shot.py <out.png> [title-substring]"""
import subprocess, sys
import Quartz
out = sys.argv[1]; want = sys.argv[2] if len(sys.argv) > 2 else "ws"
wins = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionAll, 0)
cands = [w for w in wins if w.get("kCGWindowOwnerName") == "Cursor" and want in (w.get("kCGWindowName") or "") and w.get("kCGWindowLayer") == 0]
if not cands:
    print("no window; titles:", [w.get("kCGWindowName") for w in wins if w.get("kCGWindowOwnerName") == "Cursor"]); sys.exit(1)
w = max(cands, key=lambda w: w["kCGWindowBounds"]["Width"] * w["kCGWindowBounds"]["Height"])
subprocess.run(["screencapture", "-x", "-o", "-l", str(w["kCGWindowNumber"]), out], check=True)
print(out, w.get("kCGWindowName"))
