#!/bin/bash
# Install revive: the Cursor extension, the zsh hook, and the `revive` command.
# Idempotent; backs up every file it edits to ~/.revive/backups/<timestamp>/ first.
set -e
REPO="$(cd "$(dirname "$0")" && pwd)"
CURSOR_CLI=/Applications/Cursor.app/Contents/Resources/app/bin/cursor
ARGV="$HOME/.cursor/argv.json"
ZSHRC="$HOME/.zshrc"
BIN_DIR="$HOME/bin"
BK="$HOME/.revive/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BK"

echo "1/4 building + installing the Cursor extension"
"$REPO/build.sh"
"$CURSOR_CLI" --install-extension "$REPO/dist/revive.vsix" --force 2>&1 | grep -v -i deprecat || true

echo "2/4 enabling the extension's terminal-output API in $ARGV (takes effect next Cursor launch)"
if [ -f "$ARGV" ]; then cp "$ARGV" "$BK/argv.json"; fi
/usr/bin/python3 - "$ARGV" <<'PY'
import re, sys, os
p = sys.argv[1]
ext = "aaronbergman.revive"
s = open(p).read() if os.path.exists(p) else "{\n}\n"
if ext in s:
    print("   already enabled")
    sys.exit(0)
m = re.search(r'"enable-proposed-api"\s*:\s*\[([^\]]*)\]', s)
if m:
    inner = m.group(1).strip()
    new = f'"enable-proposed-api": [{inner + ", " if inner else ""}"{ext}"]'
    s = s[:m.start()] + new + s[m.end():]
else:
    i = s.rstrip().rfind("}")
    body = s[:i].rstrip()
    sep = "," if re.search(r'["\]}\w]\s*$', re.sub(r'//[^\n]*', '', body)) and not body.rstrip().endswith("{") else ""
    s = body + sep + f'\n\n\t// revive (~/revive): lets the extension read terminal output to snapshot scrollback\n\t"enable-proposed-api": ["{ext}"]\n' + s[i:]
open(p, "w").write(s)
print("   added")
PY

echo "3/4 zsh hook in $ZSHRC"
LINE='[ -f ~/revive/shell/revive.zsh ] && source ~/revive/shell/revive.zsh  # revive: Cursor terminal snapshots'
if grep -qF 'revive/shell/revive.zsh' "$ZSHRC" 2>/dev/null; then
  echo "   already there"
else
  cp "$ZSHRC" "$BK/zshrc"
  printf '\n%s\n' "$LINE" >> "$ZSHRC"
  echo "   added (new terminals pick it up; existing ones keep working without it)"
fi

echo "4/4 the revive command"
mkdir -p "$BIN_DIR"
ln -sf "$REPO/bin/revive" "$BIN_DIR/revive"
echo "   $BIN_DIR/revive -> $REPO/bin/revive"

echo
echo "Done. Backups of edited files: $BK"
echo "Snapshots start as soon as Cursor loads the extension (a window reload, or next launch)."
echo "Full scrollback capture needs one Cursor restart (argv.json is only read at launch)."
