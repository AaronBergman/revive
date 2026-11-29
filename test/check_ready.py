"""Exit 0 when the sandbox snapshot shows both test claudes with session ids and claude A's background task."""
import glob, json, os, sys

HOME = os.environ.get("REVIVE_HOME", "/tmp/rvsb/home")
VERBOSE = "-v" in sys.argv

files = sorted(glob.glob(f"{HOME}/windows/*.json"), key=os.path.getmtime)
if not files:
    sys.exit(1)
s = json.load(open(files[-1]))
claudes = [t for t in s["terminals"].values() if (t.get("agent") or {}).get("kind") == "claude"]
ok = len(claudes) >= 2 and all(t["agent"].get("sessionId") for t in claudes) and any(t["agent"].get("tasks") for t in claudes)
if VERBOSE:
    for t in claudes:
        a = t["agent"]
        print(t["key"], a.get("sessionId"), a.get("status"), [x.get("cmd") for x in a.get("tasks") or []])
sys.exit(0 if ok else 1)
