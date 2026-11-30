// The sharer's terminal: simple commands (status / stop / end) and yes-no questions.

import { createInterface, Interface } from 'node:readline';

type Handler = (cmd: string) => void;

class SharerConsole {
  private rl: Interface | null = null;
  private handler: Handler | null = null;
  private pending: { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }[] = [];

  /** Start reading commands (only when attached to a terminal). */
  start(handler: Handler): void {
    this.handler = handler;
    if (!process.stdin.isTTY || this.rl) return;
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
    this.rl.on('line', (line) => {
      const q = this.pending.shift();
      if (q) {
        clearTimeout(q.timer);
        q.resolve(/^y(es)?$/i.test(line.trim()));
        return;
      }
      const cmd = line.trim().toLowerCase();
      if (cmd) this.handler?.(cmd);
    });
    // Ctrl+C inside readline: forward as a normal SIGINT.
    this.rl.on('SIGINT', () => process.emit('SIGINT'));
  }

  /** Ask a yes/no question. No terminal or no answer in 60s means no. */
  ask(question: string, timeoutMs = 60_000): Promise<boolean> {
    if (!this.rl) return Promise.resolve(false);
    process.stdout.write(question);
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          this.pending = this.pending.filter((p) => p !== entry);
          process.stdout.write('\n(no answer, declined)\n');
          resolve(false);
        }, timeoutMs),
      };
      this.pending.push(entry);
    });
  }

  close(): void {
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.resolve(false);
    }
    this.rl?.close();
    this.rl = null;
  }
}

export const sharerConsole = new SharerConsole();
