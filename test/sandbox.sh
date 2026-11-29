#!/bin/bash
# Launch an isolated Cursor instance (own user-data, extensions and REVIVE_HOME) for testing revive.
# It never touches the real Cursor profile or ~/.revive. Usage: test/sandbox.sh [fresh]
set -e
SB=${SB:-/tmp/rvsb}
APP=/Applications/Cursor.app
if [ "${1:-}" = fresh ]; then trash "$SB" 2>/dev/null || true; fi
WS=${WS:-$HOME/revive/test/ws}
mkdir -p "$SB"/{ud/User,ext,home,z} "$WS"
cat > "$SB/ud/User/settings.json" <<JSON
{
  "terminal.integrated.tabs.title": "\${sequence}",
  "terminal.integrated.env.osx": { "ZDOTDIR": "$SB/z" },
  "workbench.startupEditor": "none",
  "security.workspace.trust.enabled": false,
  "update.mode": "none",
  "telemetry.telemetryLevel": "off",
  "window.restoreWindows": "all"
}
JSON
# zsh dotfiles that chain to the real ones, then load the hook (so the real ~/.zshrc stays untouched while testing)
echo 'source ~/.zshenv' > "$SB/z/.zshenv"
echo 'source ~/.zprofile' > "$SB/z/.zprofile"
printf 'source ~/.zshrc\nsource ~/revive/shell/revive.zsh\n[[ -r %s/z/extra.zsh ]] && source %s/z/extra.zsh\n' "$SB" "$SB" > "$SB/z/.zshrc"
"$APP/Contents/Resources/app/bin/cursor" --user-data-dir "$SB/ud" --extensions-dir "$SB/ext" --install-extension "${VSIX:-/tmp/revive-0.1.0.vsix}" --force >/dev/null 2>&1
# clean env: launched from inside Claude Code, Cursor would otherwise inherit CLAUDECODE/CLAUDE_CODE_*
# and every claude in its terminals would run as a non-saving "child session"
env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" SHELL="${SHELL:-/bin/zsh}" TMPDIR="$TMPDIR" LANG="${LANG:-en_US.UTF-8}" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  open -g -n -a "$APP" --env REVIVE_HOME="$SB/home" --env REVIVE_TEST_CONTROL=1 ${SB_ENV-} \
  --args --user-data-dir="$SB/ud" --extensions-dir="$SB/ext" ${PROPOSED-"--enable-proposed-api=aaronbergman.revive"} "$WS"
# Keep the sandbox window off Aaron's screen (`open -g` only withholds focus; the window is still drawn).
# SB_VISIBLE=1 skips this when you want to look at the sandbox. All three streams go to /dev/null on purpose:
# lib_sb.launch() captures this script's output and would otherwise wait for the watcher to exit.
# (`if`, not `test || cmd &`: that form backgrounds a subshell which keeps the caller's pipe open.)
if [ -z "${SB_VISIBLE:-}" ]; then
  /usr/bin/osascript -l JavaScript "$(cd "$(dirname "$0")" && pwd)/hide_sandbox.js" "$SB/ud" </dev/null >/dev/null 2>&1 &
fi
echo "sandbox Cursor launched (REVIVE_HOME=$SB/home)"
