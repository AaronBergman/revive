"""Exact argv (and a few non-secret env vars) of processes, via sysctl KERN_PROCARGS2.

`ps` joins argv with spaces, which loses argument boundaries (Claude's injected --settings JSON,
paths with spaces). This reads the real argv. Only an allowlist of env vars is returned, so
secrets in a process's environment never reach revive's snapshot files.

usage: python3 procargs.py <pid> [<pid> ...]   -> JSON {pid: {"argv": [...], "env": {...}} | null}
"""
import ctypes
import ctypes.util
import json
import struct
import sys

ENV_KEEP = {"VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "COF_ACCOUNT", "CLAUDE_CONFIG_DIR", "PWD"}

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
CTL_KERN, KERN_ARGMAX, KERN_PROCARGS2 = 1, 8, 49


def argmax():
    mib = (ctypes.c_int * 2)(CTL_KERN, KERN_ARGMAX)
    val = ctypes.c_int(0)
    size = ctypes.c_size_t(ctypes.sizeof(val))
    if libc.sysctl(mib, 2, ctypes.byref(val), ctypes.byref(size), None, 0) != 0:
        return 1 << 20
    return val.value


ARGMAX = argmax()


def procargs(pid):
    mib = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
    size = ctypes.c_size_t(ARGMAX)
    buf = ctypes.create_string_buffer(ARGMAX)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return None
    data = buf.raw[: size.value]
    if len(data) < 4:
        return None
    argc = struct.unpack_from("i", data, 0)[0]
    pos = data.index(b"\0", 4)  # skip the exec path
    while pos < len(data) and data[pos] == 0:
        pos += 1
    argv = []
    while len(argv) < argc and pos < len(data):
        end = data.index(b"\0", pos)
        argv.append(data[pos:end].decode("utf-8", "replace"))
        pos = end + 1
    env = {}
    while pos < len(data):
        end = data.find(b"\0", pos)
        if end <= pos:
            break
        item = data[pos:end].decode("utf-8", "replace")
        pos = end + 1
        key, sep, val = item.partition("=")
        if sep and key in ENV_KEEP:
            env[key] = val
    return {"argv": argv, "env": env}


out = {}
for a in sys.argv[1:]:
    try:
        out[a] = procargs(int(a))
    except Exception:
        out[a] = None
print(json.dumps(out))
