import os, pty, sys, time, select, subprocess
here = os.path.dirname(os.path.abspath(__file__))
plan = os.path.join(here, 'plan.zsh'); marker = os.path.join(here, 'marker')
def run(label):
    env = dict(os.environ, REVIVE_RESTORE=plan, REVIVE_HOME=os.path.join(here, 'home'), TERM_PROGRAM='vscode')
    for k in ('CLAUDECODE','CLAUDE_CODE_SESSION_ID','CLAUDE_CODE_CHILD_SESSION'): env.pop(k, None)
    pid, fd = pty.fork()
    if pid == 0:
        os.execve('/bin/zsh', ['zsh', '-i'], env)
    t0 = time.time(); buf = b''
    while time.time() - t0 < 25:
        r, _, _ = select.select([fd], [], [], 0.5)
        if r:
            try: buf += os.read(fd, 65536)
            except OSError: break
        if time.time() - t0 > 12: break
    os.write(fd, b'exit\n'); time.sleep(1)
    try: os.kill(pid, 9)
    except OSError: pass
    n = open(marker).read().count('RAN') if os.path.exists(marker) else 0
    print(label, 'marker count =', n, '| plan exists:', os.path.exists(plan), '| .done exists:', os.path.exists(plan + '.done'))
open(plan, 'w').write(f"print RAN >> {marker}\n")
if os.path.exists(marker): os.remove(marker)
run('first shell  (fresh plan):')
run('second shell (same env, plan already used):')
open(plan, 'w').write(f"print RAN >> {marker}\n"); old = time.time() - 3600; os.utime(plan, (old, old))
run('third shell  (unused plan, 1 hour old):')
