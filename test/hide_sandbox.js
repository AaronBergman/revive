// Keep the sandbox Cursor's window off the screen: hide that one app instance (the same thing Cmd-H does,
// by pid) for as long as it runs. Started in the background by sandbox.sh / ab_reload.sh right after `open`.
//   osascript -l JavaScript hide_sandbox.js <user-data-dir>
// Why a watcher and not `open -j`: Cursor ignores a hidden launch and un-hides itself several times in its
// first half second (measured 2026-11-25), so one hide call is not enough. Polling from launch cuts the
// window's time on screen to about 15-40 ms per launch (one or two frames, at the moment Cursor creates it);
// it does not reach zero, because each re-hide lands a few ms after Cursor's un-hide. Hiding needs no focus
// and no Accessibility or Automation permission, and only this pid is hidden (the sandbox is matched on the
// exact --user-data-dir argument, so the real Cursor is not affected). Exits when the sandbox exits.
ObjC.import('AppKit');

var MAIN = '/Applications/Cursor.app/Contents/MacOS/Cursor';
var FIND_TIMEOUT_S = 60;   // give up if the sandbox never starts
var FAST_PHASE_S = 30;     // poll every FAST_MS while Cursor starts (it fights the hide here), then SLOW_MS
var FAST_MS = 12;      // tight on purpose; the 15-40 ms flicker above is with this value (40 ms was no worse by much, <60 ms)
var SLOW_MS = 500;

function run(argv) {
  var ud = argv[0];
  if (!ud) return 'usage: hide_sandbox.js <user-data-dir>';
  var sh = Application.currentApplication();
  sh.includeStandardAdditions = true;
  var find = "/bin/ps -axww -o pid=,command= | /usr/bin/awk -v m='" + MAIN + "' -v ud='--user-data-dir=" + ud + "' " +
    "'$2==m { for (i=3; i<=NF; i++) if ($i==ud) { print $1; exit } }'";

  var pid = 0, t0 = Date.now();
  while (!pid && Date.now() - t0 < FIND_TIMEOUT_S * 1000) {
    try { pid = parseInt(sh.doShellScript(find), 10) || 0; } catch (e) { pid = 0; }
    if (!pid) delay(0.1);
  }
  if (!pid) return 'no sandbox Cursor with ' + ud;

  var hides = 0, t1 = Date.now();
  while (true) {
    // a fresh NSRunningApplication each time: its properties only refresh on a run loop, which this script has none of
    var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (app.isNil() || app.terminated) break;
    if (!app.hidden) { app.hide; hides++; }
    delay((Date.now() - t1 < FAST_PHASE_S * 1000 ? FAST_MS : SLOW_MS) / 1000);
  }
  return 'sandbox pid ' + pid + ' ended; hide calls: ' + hides;
}
