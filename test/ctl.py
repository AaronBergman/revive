"""Drive the sandbox Cursor through revive's test control channel. Import or run: python3 ctl.py '<json cmd>'"""
import json, os, sys, time, uuid
HOME = os.environ.get("REVIVE_HOME", "/tmp/rvsb/home")

def send(op, timeout=30, **kw):
    d = os.path.join(HOME, "control"); os.makedirs(d, exist_ok=True)
    cid = f"{int(time.time()*1000)}-{uuid.uuid4().hex[:4]}"
    tmp = os.path.join(d, cid + ".tmp")
    with open(tmp, "w") as f: json.dump({"op": op, **kw}, f)
    os.rename(tmp, os.path.join(d, cid + ".cmd.json"))
    out = os.path.join(d, cid + ".out.json")
    t0 = time.time()
    while time.time() - t0 < timeout:
        if os.path.exists(out):
            time.sleep(0.05)
            with open(out) as f: r = json.load(f)
            os.unlink(out)
            return r
        time.sleep(0.1)
    raise TimeoutError(op)

if __name__ == "__main__":
    c = json.loads(sys.argv[1]); print(json.dumps(send(c.pop("op"), **c), indent=1))
