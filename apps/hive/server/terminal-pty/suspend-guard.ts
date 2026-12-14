/**
 * Keeps Ctrl+Z from freezing a Claude Code tab.
 *
 * In a normal terminal Ctrl+Z suspends Claude Code and the shell's `fg` brings
 * it back. A Hive tab runs the CLI directly, with no shell, so there is no
 * `fg`. Claude prints "Claude Code is suspended. Run `fg` to bring it back",
 * leaves raw mode and waits for a SIGCONT that never comes. From then on the
 * tab only echoes keystrokes (`^Z`, `^[[D`) and the session looks dead.
 *
 * Two layers:
 *  - `stripSuspendKeys` drops Ctrl+Z from viewer input before it reaches the
 *    PTY, so the usual path never happens.
 *  - `createSuspendWatcher` spots the suspend notice in the output and calls
 *    back so the caller can send SIGCONT. This covers suspends that arrive
 *    some other way, such as a rebound key.
 */

/**
 * Ctrl+Z in the encodings a terminal may send it in: the raw SUB byte (legacy),
 * CSI-u (kitty keyboard protocol) and modifyOtherKeys. Only Ctrl+Z exactly:
 * with Shift or other modifiers it is a different key.
 */
const CTRL_Z = /\x1a|\x1b\[122;5u|\x1b\[27;5;122~/g;

export function stripSuspendKeys(data: string): string {
  return data.replace(CTRL_Z, '');
}

/** The notice Claude Code prints right before it waits for SIGCONT. */
const NOTICE = 'Claude Code is suspended. Run `fg` to bring it back';
const ANSI = /\x1b\[[0-9;?>=]*[A-Za-z~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** Enough raw output to hold the notice even when escapes surround it. */
const TAIL = 512;

/**
 * Returns a function to feed every output chunk. It calls `onSuspend` once
 * each time the notice appears, also when the notice is split across chunks.
 */
export function createSuspendWatcher(onSuspend: () => void): (chunk: string) => void {
  let tail = '';
  return (chunk: string) => {
    const raw = tail + chunk;
    if (raw.replace(ANSI, '').includes(NOTICE)) {
      tail = '';
      onSuspend();
      return;
    }
    tail = raw.slice(-TAIL);
  };
}
