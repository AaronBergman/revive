#!/bin/bash
# A/B: count renderer freezes across N window reloads in the sandbox, with the revive tracker off/on.
# usage: test/ab_reload.sh off|on [N]
MODE=$1; N=${2:-3}; SB=/tmp/rvsb
pkill -9 -f "user-data-dir=$SB/ud" 2>/dev/null; sleep 2
extra=""; [ "$MODE" = off ] && extra="--env REVIVE_TRACKER_OFF=1"
APP=/Applications/Cursor.app
"$APP/Contents/Resources/app/bin/cursor" --user-data-dir "$SB/ud" --extensions-dir "$SB/ext" --install-extension "$HOME/revive/dist/revive.vsix" --force >/dev/null 2>&1
env -i HOME="$HOME" USER="$USER" LOGNAME="${LOGNAME:-$USER}" SHELL="${SHELL:-/bin/zsh}" TMPDIR="$TMPDIR" LANG="${LANG:-en_US.UTF-8}" PATH=/usr/bin:/bin:/usr/sbin:/sbin open -g -n -a "$APP" --env REVIVE_HOME="$SB/home" --env REVIVE_TEST_CONTROL=1 $extra --args --user-data-dir="$SB/ud" --extensions-dir="$SB/ext" --enable-proposed-api=aaronbergman.revive /tmp/rvsb/ws
# keep the sandbox window off the screen (see hide_sandbox.js); SB_VISIBLE=1 to watch it
if [ -z "${SB_VISIBLE:-}" ]; then /usr/bin/osascript -l JavaScript "$HOME/revive/test/hide_sandbox.js" "$SB/ud" </dev/null >/dev/null 2>&1 & fi
sleep 25
cd "$HOME/revive/test"
for i in $(seq 1 $N); do
  python3 -c "from ctl import send; send('reload')" && sleep 40
done
L=$(ls -td $SB/ud/logs/*/ | while read d; do [ -f $d/main.log ] && echo $d && break; done)
echo "mode=$MODE reloads=$N log=$L freezes: $(grep -c 'RendererPing.*blocked' $L/main.log)"
grep 'RendererPing.*blocked' $L/main.log
