#!/bin/bash
# Remove revive's extension, zsh hook line, argv.json entry and the `revive` link.
# Leaves ~/.revive (snapshots) in place; `trash ~/.revive` removes those too.
set -e
CURSOR_CLI=/Applications/Cursor.app/Contents/Resources/app/bin/cursor
BK="$HOME/.revive/backups/uninstall-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BK"
"$CURSOR_CLI" --uninstall-extension aaronbergman.revive 2>&1 | grep -v -i deprecat || true
if grep -qF 'revive/shell/revive.zsh' ~/.zshrc 2>/dev/null; then
  cp ~/.zshrc "$BK/zshrc"
  /usr/bin/python3 -c "
import os; p=os.path.expanduser('~/.zshrc'); s=open(p).read().split('\n')
open(p,'w').write('\n'.join(l for l in s if 'revive/shell/revive.zsh' not in l))"
fi
if grep -qF 'aaronbergman.revive' ~/.cursor/argv.json 2>/dev/null; then
  cp ~/.cursor/argv.json "$BK/argv.json"
  /usr/bin/python3 -c "
import os,re; p=os.path.expanduser('~/.cursor/argv.json'); s=open(p).read()
s=re.sub(r',?\s*// revive \(~/revive\)[^\n]*\n\s*\"enable-proposed-api\": \[\"aaronbergman.revive\"\]\n', '\n', s)
s=re.sub(r',\s*\"aaronbergman.revive\"|\"aaronbergman.revive\",?\s*', '', s)
open(p,'w').write(s)"
fi
[ -L ~/bin/revive ] && trash ~/bin/revive
echo "revive removed (backups in $BK; snapshots kept in ~/.revive)"
