"""One-off (2026-11-25): build a clean, de-duplicated snapshot from the last good run (14:52:24),
so `revive` restores each Claude session once instead of up to 16 copies."""
import json, os, collections

W = os.path.expanduser('~/.revive/windows')
SRC = '20261125-140334-af3207571b-eb7c'
NEW = '20261125-145224-af3207571b-c1ea'

d = json.load(open(f'{W}/{SRC}.json'))
T = d['terminals']

# order terminals the way the window showed them: editor groups in tab order, then panel tabs
order = []
for g in d['editor']['groups']:
    order += [t['term'] for t in g['tabs'] if t['kind'] == 'terminal' and t.get('term')]
for pt in d['panel']['tabs']:
    order += pt['terms']
order += [k for k in T if k not in order]

keep, seen = [], set()
for k in order:
    if k not in T:
        continue
    a = T[k].get('agent') or {}
    sid = a.get('sessionId')
    if sid:
        if sid in seen:
            continue
        seen.add(sid)
    keep.append(k)
keepset = set(keep)

new = dict(d)
for f in ('revivedAt', 'revivedBy', 'supersededBy', 'supersededAt'):
    new.pop(f, None)
new['runId'] = NEW
new['note'] = f'clean de-duplicated copy of {SRC} (one terminal per Claude session), built 2026-11-25'
new['terminals'] = {k: T[k] for k in keep}
new['editor'] = dict(d['editor'])
new['editor']['groups'] = [dict(g, tabs=[t for t in g['tabs'] if t['kind'] != 'terminal' or t.get('term') in keepset]) for g in d['editor']['groups']]
tabs = []
for pt in d['panel']['tabs']:
    terms = [k for k in pt['terms'] if k in keepset]
    if terms:
        tabs.append(dict(pt, terms=terms, sizes=[1] * len(terms), active=pt.get('active') if pt.get('active') in keepset else terms[0]))
new['panel'] = dict(d['panel'], tabs=tabs)
if new.get('activeTerminal') not in keepset:
    new['activeTerminal'] = None

tmp = f'{W}/{NEW}.json.tmp'
json.dump(new, open(tmp, 'w'), indent=1)
os.replace(tmp, f'{W}/{NEW}.json')

recs = list(new['terminals'].values())
cl = [r for r in recs if (r.get('agent') or {}).get('kind') == 'claude']
cont = [r for r in cl if r['agent'].get('status') == 'busy' or r['agent'].get('tasks')]
sids = collections.Counter(r['agent'].get('sessionId') for r in cl)
print(f'kept {len(recs)} of {len(T)} terminals: {len(cl)} Claude sessions ({len(sids)} distinct ids, max copies {max(sids.values())}), {len(recs) - len(cl)} shells')
print('editor:', [(g['viewColumn'], sum(t['kind'] == 'terminal' for t in g['tabs']), 'terminals') for g in new['editor']['groups']], '| panel tabs:', len(tabs))
print('will get the continue prompt:')
for r in cont:
    print('   ', r['agent']['sessionId'][:8], r['agent'].get('status'), len(r['agent'].get('tasks') or []), 'tasks |', r['name'][:60])
missing = [r['key'] for r in recs if r.get('buffer') and not os.path.exists(r['buffer']['file'])]
print('scrollback files missing:', len(missing), 'of', sum(1 for r in recs if r.get('buffer')))
print('other agent kinds:', collections.Counter((r.get('agent') or {}).get('kind') for r in recs))
