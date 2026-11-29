# revive

Makes Cursor's terminals survive Cursor quitting (or the Mac shutting down, or Cursor crashing). Every few seconds each Cursor window's terminals are snapshotted to disk; after Cursor comes back, one command puts them back:

```
revive
```

What comes back, per terminal:

- **Same place**: same editor group, same tab order, same panel tab/split, same active tab, same editor-grid shape. Titles carry over too.
- **Same screen**: the scrollback you had (colors included) is replayed above the new prompt. If a full-screen program (top, vim, less, a TUI) was showing, its last screen is printed too.
- **Same shell state**: cwd, the venv (or conda env) you had activated in that terminal, and that terminal's own recent commands on the up-arrow.
- **Claude Code**: the same conversation is resumed (`claude --resume <id>` with the same flags, e.g. `--dangerously-skip-permissions`, through the account router). If it was mid-turn, or had processes running (background shells, monitors), it gets a prompt saying the IDE was shut down at <time> and listing exactly which of its processes were killed, asking it to continue and to restart whatever is still needed. Idle sessions are just reopened. Each Claude session comes back exactly once: copies of the same session in several terminals are collapsed into one terminal (the copy that was busy or had tasks, else the first in the layout), and a session that is already running anywhere on this Mac is skipped. Agents are started 2.5 s apart, and one restore starts at most 40 by itself; the terminals beyond that still come back (banner, cwd, scrollback) with the resume command pre-filled, so Enter starts each.
- **opencode**: the same session is resumed (`opencode -s <id>`, matched by its "OC | title"). codex: `codex resume` is put on the command line.
- **Anything else that was running** (a scraper, a dev server, a build): a banner says what it was, when it started and how long it ran, and the exact command is left on the command line, so Enter re-runs it and Ctrl-U clears it. Nothing other than agents is re-run automatically.

## Using it

- `revive`: restore the last session's terminals. Works from any terminal: inside Cursor (if it's the first thing you typed in a fresh terminal, that terminal closes itself afterwards) or from Terminal.app (it opens Cursor, or brings the right window to the front, first).
- `revive list`: what's open now and what can be revived, without touching anything.
- `revive again`: restore the most recent session even if it was already revived. Terminals of it that are still open in the window (and Claude sessions still running) are not created a second time, so right after a restore it does nothing, and after you closed some revived terminals it brings back just those.
- When a window opens after its terminals died, Cursor also shows a notification: "Cursor closed at … with N terminals … Revive them?". Clicking Revive does the same as the command; if that session was revived some other way while the notification was up, the click does nothing.
- Command palette: "Revive: Restore terminals from the last session", "Revive: Restore terminals from an earlier session…" (pick from the last 14 days), "Revive: Open this window's current snapshot".

After a restart Cursor puts back empty placeholder shells where its editor-area terminals were. Revive replaces those (only untouched ones: nothing typed, nothing running, no output).

## How it works

Three pieces, all in this folder:

- `extension/` (the "Revive Terminals" Cursor extension, `aaronbergman.revive`). Every 3 s it records, per window: the editor grid (`vscode.getEditorLayout`), which terminal tab sits where (tabs are matched to terminals by title; duplicates are resolved from Cursor's own editor memento in the workspace `state.vscdb`, which stores each terminal tab's shell pid), panel tabs/splits, and per terminal: the shell's foreground job and background jobs (`ps`), exact argv of agents (`sysctl KERN_PROCARGS2`, with only a few non-secret env vars kept), Claude's live status file `~/.claude*/sessions/<pid>.json` (session id, busy/idle/waiting, title) and its Bash-tool child processes, and a headless xterm mirror of the terminal fed by the raw output stream (`onDidWriteTerminalData`), serialized with colors. Anything that disappears only drops out of the snapshot after two consecutive ticks, so the teardown while Cursor quits can't overwrite what was running. Restoring creates each terminal at its old location with `REVIVE_RESTORE=<plan>` in its environment. Until a revived terminal has resumed its agent (or you ran something else in it), the snapshot keeps recording the agent and session id it was revived for, so a quit in the middle of a restore loses nothing.
- `shell/revive.zsh` (sourced from `~/.zshrc`, inert outside Cursor/VS Code terminals): writes the shell's cwd, venv/conda env, and the command running right now (as typed) to `~/.revive/shells/<pid>.json`, and each typed command to `<pid>.hist`. In a revived terminal it sources the plan before the first prompt (replay, banner, cd, venv, history), then types the resume command and presses Enter, so it shows up like something you ran. A plan runs at most once: the hook claims it by renaming it to `<plan>.done`, ignores plans older than 30 minutes, and the plan itself does nothing if the extension host that wrote it is gone. This matters because Cursor saves each terminal's creation environment and, after a graceful quit and relaunch, re-creates the terminal with it (see Limits).
- `bin/revive` (linked into `~/bin`): picks the right snapshot(s), asks the extension to restore via `~/.revive/requests/`, opens Cursor / the window if needed, and reports what came back.

State lives in `~/.revive/` (mode 700): `windows/<run>.json` (one snapshot per window per Cursor session; 14 days / last 10 per workspace kept), `buffers/<run>/<terminal>.vt` (scrollback), `plans/` (generated restore scripts), `shells/` (hook state), `revive.log`. Scrollback can contain anything that was on screen, so treat the folder as private.

## Install / uninstall

Needs macOS, Cursor (in `/Applications`), zsh, and Node (for `npx`, used once to package the extension). Clone to exactly `~/revive`: the `~/.zshrc` line points there.

```
git clone https://github.com/AaronBergman/revive ~/revive
~/revive/install.sh     # build + install the extension, add the argv.json line, the ~/.zshrc line and ~/bin/revive
~/revive/uninstall.sh   # undo all four (snapshots in ~/.revive are kept)
```

The installer backs up every file it edits to `~/.revive/backups/<timestamp>/`. Two things need a Cursor restart to fully apply: the extension's terminal-output API is enabled through `~/.cursor/argv.json` (`"enable-proposed-api": ["aaronbergman.revive"]`), which Cursor only reads at launch. Until then, scrollback is only captured for commands started after the extension loaded (layout, cwd, venvs, Claude sessions and running commands are captured either way). Terminals opened before the `~/.zshrc` line existed don't have the hook; for those, cwd comes from `lsof` and the venv from the running program's environment.

## Settings (Cursor settings, `revive.*`)

`promptOnStartup` (offer to revive when a window opens), `offerWithinHours` (72), `intervalSeconds` (3), `scrollbackLines` (0 = `terminal.integrated.scrollback`), `continueInterrupted` (send the continue prompt), `continuePrompt` (its text; `{when}` and `{details}` are filled in), `agentStaggerSeconds` (2.5, the gap between agent starts in one restore), `maxAutoStartAgents` (40, the most agents one restore starts by itself; the rest get their resume command pre-filled). `REVIVE_OFF=1` in the environment disables the zsh hook.

## Limits

- Processes can't be resurrected in place; anything that was running is shown and pre-filled, and agents are resumed from their saved conversations.
- A Claude Code session that saved no transcript can't be resumed. That happens when Cursor itself was launched from inside a Claude Code session (it inherits `CLAUDECODE` / `CLAUDE_CODE_CHILD_SESSION`, so every claude in its terminals runs as a child session). `revive` launches Cursor with a clean environment for this reason.
- A split *inside* an editor-area terminal tab isn't visible to the extension API; such a split comes back as a panel terminal.
- Cursor 3's agent sidebar is its own editor area; its chats are left alone (only the main editor grid is recorded and restored).
- Terminals in remote windows (SSH, containers) aren't handled.
- Cursor re-creates a revived terminal after a graceful restart with the environment it was created with, `REVIVE_RESTORE` included. That is harmless now (the plan has already been used), but such a terminal still shows up as an empty placeholder shell that the next `revive` replaces. Before 2026-11-25 it replayed its plan and resumed its Claude session again on every restart, while `revive` also restored the same terminal: 2, 4, 8, 16 copies of each session, and once 91 sessions starting at once.
- Terminals belonging to a window whose folder no longer exists come back with the window's default folder.
