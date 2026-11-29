'use strict';
// A headless xterm per terminal, fed with the raw output stream, so we can serialize what the user
// actually sees (colors, wrapping, the final state of redraw-heavy TUIs) instead of a raw log.
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

// Strip trailing cursor-positioning (CSI A/B/C/D/G/H/f), SGR (CSI ... m) and whitespace from a
// serialized buffer, scanning backwards from the end so the cost is linear in what gets removed.
// Do NOT turn this back into one regex like /(?:...|\r?\n|\s)+$/: `\r?\n` and `\s` both match a
// newline, so a run of n blank rows followed by text has 3^n ways to match and the engine tries
// them all. That froze the whole extension host for 18 hours on 2026-11-11.
function stripTrailing(vt) {
  let end = vt.length;
  for (;;) {
    if (end === 0) break;
    const ch = vt[end - 1];
    if (/\s/u.test(ch)) { end--; continue; }
    if ('ABCDGHfm'.includes(ch)) {
      let j = end - 2;
      while (j >= 0) {
        const c = vt.charCodeAt(j);
        if ((c >= 48 && c <= 57) || c === 59) j--; else break; // digits and ';'
      }
      if (j >= 1 && vt[j] === '[' && vt[j - 1] === '\x1b') {
        const params = vt.slice(j + 1, end - 1);
        const ok = ch === 'm' || /^\d*$/.test(params) || ((ch === 'H' || ch === 'f') && /^\d+;\d+$/.test(params));
        if (ok) { end = j - 1; continue; }
      }
    }
    break;
  }
  return vt.slice(0, end);
}

class Mirror {
  constructor(cols, rows, scrollback) {
    this.term = new Terminal({ cols: cols || 120, rows: rows || 30, scrollback, allowProposedApi: true });
    this.ser = new SerializeAddon();
    this.term.loadAddon(this.ser);
    this.dirty = false;
    this.bytes = 0;
    this.lastDataAt = 0;
  }

  write(data) {
    this.term.write(data);
    this.dirty = true;
    this.bytes += data.length;
    this.lastDataAt = Date.now();
  }

  resize(cols, rows) {
    if (!cols || !rows) return;
    if (cols === this.term.cols && rows === this.term.rows) return;
    try { this.term.resize(cols, rows); this.dirty = true; } catch { /* ignore bad sizes */ }
  }

  // Wait until queued writes are parsed (xterm parses asynchronously).
  flush() { return new Promise(res => this.term.write('', res)); }

  snapshot(maxLines) {
    const altActive = this.term.buffer.active.type === 'alternate';
    let vt = this.ser.serialize({ scrollback: maxLines, excludeAltBuffer: true, excludeModes: true });
    // Drop the trailing cursor-positioning the addon appends (we replay into a fresh shell, not
    // into an identical screen) and trailing blank rows.
    vt = stripTrailing(vt);
    const normal = this.term.buffer.normal;
    const tail = [];
    for (let i = normal.length - 1; i >= 0 && tail.length < 8; i--) {
      const s = normal.getLine(i)?.translateToString(true) ?? '';
      if (s.trim()) tail.unshift(s.slice(0, 240));
    }
    let altLines = null;
    if (altActive) {
      const b = this.term.buffer.alternate;
      altLines = [];
      for (let i = 0; i < b.length; i++) altLines.push(b.getLine(i)?.translateToString(true) ?? '');
      while (altLines.length && !altLines[altLines.length - 1].trim()) altLines.pop();
    }
    return { vt, altActive, altLines, tail, cols: this.term.cols, rows: this.term.rows };
  }

  dispose() { try { this.term.dispose(); } catch { /* ignore */ } }
}

module.exports = { Mirror, stripTrailing };
