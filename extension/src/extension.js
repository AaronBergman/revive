'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { P, ensureDirs, log } = require('./paths');
const { Tracker } = require('./tracker');
const { Restorer, listRuns } = require('./restore');

let tracker = null;

function cleanup(keepRunId) {
  // Old runs, their buffers and plans: keep 14 days, but always the newest 10 per workspace.
  const cutoff = Date.now() - 14 * 86400e3;
  const runs = listRuns();
  const perWs = new Map();
  for (const s of runs) {
    const k = s.workspace && s.workspace.key;
    const n = (perWs.get(k) || 0) + 1;
    perWs.set(k, n);
    if (s.runId === keepRunId || n <= 10 || s.updatedAt > cutoff) continue;
    for (const p of [path.join(P.windows, `${s.runId}.json`), path.join(P.buffers, s.runId), path.join(P.plans, s.runId)]) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  // zsh-hook files of shells that are long gone
  try {
    for (const n of fs.readdirSync(P.shells)) {
      const f = path.join(P.shells, n);
      const pid = parseInt(n, 10);
      let alive = true;
      try { process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      if (!alive && Date.now() - fs.statSync(f).mtimeMs > 3 * 86400e3) fs.unlinkSync(f);
    }
  } catch { /* ignore */ }
}

async function activate(context) {
  ensureDirs();
  if (process.env.REVIVE_TEST_CONTROL === '1' && process.env.REVIVE_TRACKER_OFF === '1') {
    // TEST ONLY: control channel without any tracking (A/B checks of Cursor's own behavior)
    require('./control').start(context, { terms: new Map(), restoredKeys: new Map(), tick: async () => {}, runId: 'off', ws: {} }, null);
    log('activated with tracker OFF (test)');
    return;
  }
  tracker = new Tracker(context);
  tracker.start();
  const restorer = new Restorer(context, tracker);
  log('activated', tracker.runId, tracker.ws.uri, `dataEvents=${tracker.dataEvents} dims=${tracker.dimsEvents}`);

  context.subscriptions.push(
    vscode.commands.registerCommand('revive.restore', () => restorer.restoreLatest({ source: 'command' })),
    vscode.commands.registerCommand('revive.restorePick', () => restorer.restorePick()),
    vscode.commands.registerCommand('revive.snapshotNow', async () => { await tracker.tick(true); vscode.window.setStatusBarMessage('revive: snapshot written', 3000); }),
    vscode.commands.registerCommand('revive.openSnapshot', async () => {
      await tracker.tick(true);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(P.windows, `${tracker.runId}.json`)));
      vscode.window.showTextDocument(doc, { preview: true });
    }),
    vscode.window.registerUriHandler({
      handleUri(uri) { if (uri.path === '/restore') restorer.restoreLatest({ source: 'uri' }); },
    }),
  );

  if (!tracker.dataEvents && !context.globalState.get('revive.warnedProposed')) {
    context.globalState.update('revive.warnedProposed', true);
    log('scrollback capture limited: add "enable-proposed-api": ["aaronbergman.revive"] to ~/.cursor/argv.json and restart Cursor');
  }

  setTimeout(async () => {
    try {
      await restorer.retireAdoptedRuns();
      await restorer.scanRequests();       // a `revive` already waiting (it may have launched Cursor)
      restorer.startRequestWatcher();
      if (!restorer.restoredOnce) await restorer.offerOnStartup();
    } catch (e) { log('startup tasks failed', e); }
  }, 4000);
  setTimeout(() => cleanup(tracker.runId), 60000);

  if (process.env.REVIVE_TEST_CONTROL === '1') require('./control').start(context, tracker, restorer);
}

function deactivate() {
  if (tracker) tracker.finalWrite();
}

module.exports = { activate, deactivate };
