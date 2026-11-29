'use strict';
// TEST ONLY (enabled by REVIVE_TEST_CONTROL=1 in the environment Cursor was launched with): lets the
// sandbox test scripts drive a Cursor instance through files in $REVIVE_HOME/control/.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { P, writeAtomic, readJSON, log } = require('./paths');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function mirrorText(T) {
  const b = T.mirror.term.buffer.active;
  const lines = [];
  for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return { type: b.type, lines };
}

async function handle(cmd, tracker, restorer) {
  const terms = () => vscode.window.terminals;
  const pidOf = new Map();
  for (const t of terms()) pidOf.set(t, await t.processId);
  const find = sel => (sel && typeof sel === 'object' && sel.pid ? terms().find(t => pidOf.get(t) === sel.pid)
    : typeof sel === 'number' ? terms()[sel] : terms().find(t => t.name === sel));
  switch (cmd.op) {
    case 'exec': return { result: await vscode.commands.executeCommand(cmd.command, ...(cmd.args || [])) ?? null };
    case 'newTerminal': {
      const o = cmd.options || {};
      let location;
      if (o.location === 'panel') location = vscode.TerminalLocation.Panel;
      else if (o.location === 'editor') location = vscode.TerminalLocation.Editor;
      else if (o.location && o.location.viewColumn) location = { viewColumn: o.location.viewColumn, preserveFocus: true };
      else if (o.location && o.location.parent !== undefined) location = { parentTerminal: find(o.location.parent) };
      const t = vscode.window.createTerminal({ name: o.name, cwd: o.cwd, location, env: o.env });
      if (cmd.text) { await sleep(cmd.delay || 1500); t.sendText(cmd.text, true); }
      return { index: terms().indexOf(t), pid: await t.processId };
    }
    case 'send': { const t = find(cmd.target); if (!t) throw new Error('no such terminal'); t.sendText(cmd.text, cmd.enter !== false); return {}; }
    case 'state': {
      const out = [];
      for (const t of terms()) {
        const T = tracker.terms.get(t);
        const co = t.creationOptions || {};
        out.push({ name: t.name, pid: await t.processId, key: T && T.key, revivedFrom: tracker.restoredKeys.get(t) || null,
          envRestore: (co.env && co.env.REVIVE_RESTORE) || null, carry: !!(tracker.carry && tracker.carry.get(t)) });
      }
      return {
        runId: tracker.runId, ws: tracker.ws, dataEvents: tracker.dataEvents, dimsEvents: tracker.dimsEvents,
        terminals: out,
        groups: vscode.window.tabGroups.all.map(g => ({ viewColumn: g.viewColumn, active: g.isActive, tabs: g.tabs.map(x => ({ label: x.label, active: x.isActive, terminal: x.input instanceof vscode.TabInputTerminal, input: x.input ? x.input.constructor.name : null, viewType: x.input && x.input.viewType || null })) })),
        layout: await vscode.commands.executeCommand('vscode.getEditorLayout'),
        focused: vscode.window.state.focused,
        activeGroup: vscode.window.tabGroups.activeTabGroup ? vscode.window.tabGroups.activeTabGroup.viewColumn : null,
      };
    }
    case 'dump': {
      const t = find(cmd.target);
      const T = t && tracker.terms.get(t);
      if (!T) throw new Error('no such terminal');
      await T.mirror.flush();
      return mirrorText(T);
    }
    case 'tick': await tracker.tick(true); return { runId: tracker.runId };
    case 'restore': return await restorer.restoreLatest({ source: 'control', quiet: true });
    case 'candidates': return { list: (await restorer.candidates({ includeRevived: !!cmd.includeRevived })).map(c => ({ runId: c.snap.runId, dead: c.dead.map(d => d.key), summary: restorer.summary(c), sel: { duplicates: c.sel.duplicates, alreadyRunning: c.sel.alreadyRunning, alreadyOpen: c.sel.alreadyOpen } })) };
    // the startup notification's "Revive" button, minus the click (a background window can't be clicked)
    case 'acceptOffer': return await restorer.acceptOffer(cmd.runId);
    case 'restoreLatestNoWait': restorer.restoreLatest({ source: 'control', quiet: true }).then(r => log('control restoreLatestNoWait', r)); return {};
    case 'quit': setTimeout(() => vscode.commands.executeCommand('workbench.action.quit'), 300); return { quitting: true };
    case 'reload': setTimeout(() => vscode.commands.executeCommand('workbench.action.reloadWindow'), 300); return { reloading: true };
    case 'closeAll': for (const t of terms()) t.dispose(); return {};
    default: throw new Error(`unknown op ${cmd.op}`);
  }
}

function start(context, tracker, restorer) {
  fs.mkdirSync(P.control, { recursive: true });
  log('TEST control channel enabled at', P.control);
  let busy = false;
  const scan = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const n of fs.readdirSync(P.control).filter(n => n.endsWith('.cmd.json')).sort()) {
        const f = path.join(P.control, n);
        const cmd = readJSON(f);
        try { fs.unlinkSync(f); } catch { continue; }
        if (!cmd) continue;
        let out;
        try { out = { ok: true, ...(await handle(cmd, tracker, restorer)) }; } catch (e) { out = { ok: false, error: String(e && e.stack || e) }; }
        writeAtomic(path.join(P.control, n.replace('.cmd.json', '.out.json')), JSON.stringify(out, null, 1));
      }
    } catch (e) { log('control scan failed', e); } finally { busy = false; }
  };
  const iv = setInterval(scan, 300);
  context.subscriptions.push({ dispose: () => clearInterval(iv) });
}

module.exports = { start };
