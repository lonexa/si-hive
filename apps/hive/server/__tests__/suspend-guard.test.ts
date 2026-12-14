import { describe, it, expect } from 'vitest';
import { createSuspendWatcher, stripSuspendKeys } from '../terminal-pty/suspend-guard.js';

// What Claude Code wrote when Ctrl+Z suspended it in a Hive tab.
const SUSPEND_OUTPUT =
  '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[>4m\x1b[?2031l\x1b[?2004l\n' +
  'Claude Code is suspended. Run `fg` to bring it back · ctrl+_ to undo typing\n';

describe('stripSuspendKeys', () => {
  it('drops Ctrl+Z in every encoding a terminal sends it in', () => {
    expect(stripSuspendKeys('\x1a')).toBe('');
    expect(stripSuspendKeys('a\x1ab\x1a')).toBe('ab');
    expect(stripSuspendKeys('\x1b[122;5u')).toBe('');
    expect(stripSuspendKeys('\x1b[27;5;122~')).toBe('');
  });

  it('leaves other keys alone, including other Ctrl and Ctrl+Shift+Z', () => {
    for (const key of ['hello\r', '\x03', '\x1f', '\x1b[D', '\x1b[122;6u', '\x1b[90;5u', '\x1b[200~paste\x1b[201~']) {
      expect(stripSuspendKeys(key)).toBe(key);
    }
  });
});

describe('createSuspendWatcher', () => {
  it('fires when Claude announces it is suspended', () => {
    let calls = 0;
    const feed = createSuspendWatcher(() => calls++);
    feed('some normal output\r\n');
    expect(calls).toBe(0);
    feed(SUSPEND_OUTPUT);
    expect(calls).toBe(1);
  });

  it('finds the notice split across chunks and interrupted by escapes', () => {
    let calls = 0;
    const feed = createSuspendWatcher(() => calls++);
    const text = 'Claude Code is \x1b[1msuspended\x1b[22m. Run `fg` to bring it back';
    for (const ch of text) feed(ch);
    expect(calls).toBe(1);
  });

  it('fires once per suspend, not again for the output after it', () => {
    let calls = 0;
    const feed = createSuspendWatcher(() => calls++);
    feed(SUSPEND_OUTPUT);
    feed('\x1b[?1049h redraw after resume');
    expect(calls).toBe(1);
    feed(SUSPEND_OUTPUT);
    expect(calls).toBe(2);
  });
});
