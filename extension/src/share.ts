// "Share my Claude": the sharer side inside VS Code.
// The webview owns the network link (relay + WebRTC); this file owns the session:
// the temporary workspace and Claude Code (through the Agent SDK and the sharer's
// own installed `claude`).

import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Header, Message } from '../../shared/protocol';
import { SharerSession, createRelaySession } from '../../agent/src/session';
import { SdkModule, readPlanLimits, sandboxSupported, readAccount, ClaudeAccount } from '../../agent/src/runner';
import type { PlanLimits } from '../../shared/protocol';
import { ensureSdk } from './sdk';
import { friendlyLocalError } from '../../shared/errors';
import { configuredRelay, ensureRelay, myName, openRelaySetup, refreshStatus, setSharingInfo } from './relay';

// A real dynamic import (the bundler must not turn it into require()).
const nativeImport = new Function('u', 'return import(u)') as (u: string) => Promise<SdkModule>;

/** What a typical task costs, learned from this sharer's past sessions. */
const PPT_KEY = 'quotapool.pointsPerTask';
const USD_KEY = 'quotapool.usdPerTask';
/** Until a session teaches us: share of a 5-hour window one typical task uses, per plan. */
const DEFAULT_PPT: Record<string, number> = { pro: 6, max: 1.5, team: 3, enterprise: 3 };
const DEFAULT_USD_PER_TASK = 0.4;

interface Learned {
  value: number;
  sessions: number;
}

/** Every open "Share my Claude" panel: one per session, several can run at once. */
const panels = new Set<SharePanel>();
let opened = 0;

export function registerShare(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  setSharingInfo(() => {
    const live = [...panels].filter((p) => p.live);
    return { count: live.length, usedUsd: live.reduce((n, p) => n + p.usedUsd, 0) };
  });
  ctx.subscriptions.push(
    vscode.commands.registerCommand('quotapool.share', async () => {
      const relay = await ensureRelay(ctx, 'Connect to a relay before sharing. The person you share with must use the same one.');
      if (!relay) return;
      // A panel that hasn't started yet is reused; otherwise each Share is a new session.
      const idle = [...panels].find((p) => !p.started);
      if (idle) idle.reveal();
      else panels.add(new SharePanel(ctx, out, ++opened));
    }),
  );
  registerTestHooks(ctx, out);
}

/** Hooks for the automated VS Code test (scripts/vscode-test.mjs); only exist when QUOTAPOOL_TEST is set. */
function registerTestHooks(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  if (!process.env.QUOTAPOOL_TEST) return;
  const latest = () => [...panels].pop();
  ctx.subscriptions.push(
    vscode.commands.registerCommand('quotapool._test.share', async (budget = 1, minutes = 30) => {
      await vscode.commands.executeCommand('quotapool.share');
      const p = latest();
      if (!p) throw new Error('no share panel');
      return p.testStart(Number(budget), Number(minutes));
    }),
    vscode.commands.registerCommand('quotapool._test.shareState', () => latest()?.testState() ?? null),
  );
  void out;
}

export function disposeShare(): void {
  for (const p of panels) p.destroySync();
}

/** Remembered choice: auto-run commands when there's no sandbox (default on). */
const AUTO_RUN_KEY = 'quotapool.autoRun';

export interface ClaudeInstall {
  path: string;
  /** e.g. "2.1.322"; '' when it couldn't be read. */
  version: string;
  /** Every copy found, newest first (for the Output log). */
  all: { path: string; version: string }[];
}

let findCache: { at: number; p: Promise<ClaudeInstall | null> } | null = null;

/**
 * Find the sharer's Claude Code. A computer often has several copies (native installer,
 * Homebrew, npm, the VS Code extension's own); an old one only knows old models, so use
 * the newest, not the first found. The quotapool.claudePath setting always wins.
 */
export function findClaude(): Promise<ClaudeInstall | null> {
  if (findCache && Date.now() - findCache.at < 30_000) return findCache.p;
  const p = findClaudeNow();
  findCache = { at: Date.now(), p };
  return p;
}

async function findClaudeNow(): Promise<ClaudeInstall | null> {
  const configured = vscode.workspace.getConfiguration('quotapool').get<string>('claudePath', '').trim();
  if (configured) {
    if (!existsSync(configured)) return null;
    const version = await claudeVersion(configured);
    return { path: configured, version, all: [{ path: configured, version }] };
  }
  const home = homedir();
  const listed = [
    join(home, '.local', 'bin', 'claude'),
    join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    join(home, '.npm-global', 'bin', 'claude'),
    // Windows: the native installer, then npm's global shim.
    join(home, '.local', 'bin', 'claude.exe'),
    join(home, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
    ...(await onPath()),
  ];
  const bundled = bundledClaude();
  if (bundled) listed.push(bundled);
  // One entry per real program (symlinks and shims point at the same one).
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const c of listed) {
    if (!existsSync(c)) continue;
    const real = resolveWindowsShim(c);
    let key = real;
    try {
      key = realpathSync(real);
    } catch {}
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(real);
  }
  if (!paths.length) return null;
  const all = await Promise.all(paths.map(async (path) => ({ path, version: await claudeVersion(path) })));
  // Newest first; unreadable versions last; ties keep the search order.
  const ranked = all.map((c, i) => ({ c, i })).sort((a, b) => cmpVersion(b.c.version, a.c.version) || a.i - b.i).map((x) => x.c);
  return { ...ranked[0], all: ranked };
}

/** Every `claude` on PATH (`which -a` / `where`). */
function onPath(): Promise<string[]> {
  const [cmd, args] = process.platform === 'win32' ? ['where', ['claude']] : ['which', ['-a', 'claude']];
  return new Promise((resolve) =>
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => {
      if (err && !stdout) return resolve([]);
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      // `where` can list an extensionless shell script; keep only what Windows can start.
      resolve(process.platform === 'win32' ? lines.filter((l) => /\.(exe|cmd)$/i.test(l)) : lines);
    }),
  );
}

/** "2.1.322" from `claude --version` (or the npm package's package.json for cli.js). */
function claudeVersion(p: string): Promise<string> {
  if (/\.m?js$/i.test(p)) {
    try {
      return Promise.resolve(String(JSON.parse(readFileSync(join(dirname(p), 'package.json'), 'utf8')).version ?? ''));
    } catch {
      return Promise.resolve('');
    }
  }
  return new Promise((resolve) =>
    execFile(p, ['--version'], { timeout: 8000, windowsHide: true }, (_err, stdout) => {
      resolve(String(stdout ?? '').match(/\d+\.\d+\.\d+/)?.[0] ?? '');
    }),
  );
}

export function cmpVersion(a: string, b: string): number {
  if (!a || !b) return a ? 1 : b ? -1 : 0;
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The claude program inside the installed Claude Code VS Code extension, if any. */
function bundledClaude(): string | null {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const ext of vscode.extensions.all) {
    if (ext.id.toLowerCase() !== 'anthropic.claude-code') continue;
    const p = join(ext.extensionPath, 'resources', 'native-binary', exe);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * npm installs `claude.cmd` on Windows, a batch shim Node can't start directly. Point at
 * the real program behind it (the bundled claude.exe, or cli.js run with node).
 */
export function resolveWindowsShim(p: string): string {
  if (!/\.(cmd|ps1)$/i.test(p)) return p;
  const pkg = join(dirname(p), 'node_modules', '@anthropic-ai', 'claude-code');
  for (const c of [join(pkg, 'bin', 'claude.exe'), join(pkg, 'cli.js')]) if (existsSync(c)) return c;
  return p;
}

class SharePanel {
  private panel: vscode.WebviewPanel;
  private session: SharerSession | null = null;
  private invite = '';
  private watch: vscode.Disposable;

  constructor(
    private ctx: vscode.ExtensionContext,
    private out: vscode.OutputChannel,
    private n: number,
  ) {
    const dist = vscode.Uri.joinPath(ctx.extensionUri, 'dist');
    this.panel = vscode.window.createWebviewPanel('quotapoolShare', 'Share my Claude', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    this.panel.webview.html = this.html(dist);
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m).catch((e) => this.fail(e)));
    this.panel.onDidDispose(() => {
      // Closing the panel ends sharing; the workspace is always deleted.
      if (this.session && !this.session.ended) void this.session.shutdown('the sharer closed the sharing panel');
      panels.delete(this);
      this.watch.dispose();
      refreshStatus();
    });
    this.watch = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('quotapool.relayUrl') && !this.started) this.post({ type: 'relay', host: configuredRelay() });
    });
  }

  private webviewReady = false;
  private limitsSent = false;

  /** Test only: start sharing as if the form was submitted, once the panel has loaded. */
  async testStart(budget: number, minutes: number): Promise<string> {
    for (let i = 0; i < 200 && !(this.webviewReady && this.limitsSent); i++) await new Promise((r) => setTimeout(r, 100));
    await this.start({ budget }, minutes);
    return this.invite;
  }

  testState(): Record<string, unknown> {
    return {
      invite: this.invite,
      live: this.live,
      ended: !!this.session?.ended,
      peerName: this.session?.peerName ?? '',
      tasks: this.session?.stats().tasks ?? 0,
      workspace: this.session?.ws.dir ?? '',
      title: this.panel.title,
    };
  }

  get started(): boolean {
    return !!this.session;
  }

  get live(): boolean {
    return !!this.session && !this.session.ended;
  }

  get usedUsd(): number {
    return this.session?.usage().usedUsd ?? 0;
  }

  reveal(): void {
    this.panel.reveal();
  }

  destroySync(): void {
    this.session?.destroySync();
  }

  private post(m: unknown): void {
    void this.panel.webview.postMessage(m);
  }

  private fail(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.out.appendLine(`Error: ${message}`);
    this.post({ type: 'error', message: friendlyLocalError(message) });
  }

  private print = (line: string) => this.out.appendLine(line);

  private async onMessage(m: { type: string; [k: string]: any }): Promise<void> {
    switch (m.type) {
      case 'recheck':
        await this.sendLimits();
        break;
      case 'ready': {
        const cfg = vscode.workspace.getConfiguration('quotapool');
        this.post({
          type: 'defaults',
          // Native Windows has no command sandbox: each command is approved in a dialog instead.
          noSandbox: !sandboxSupported() || !vscode.workspace.getConfiguration('quotapool').get<boolean>('sandbox', true),
          windows: process.platform === 'win32',
          autoRun: this.ctx.globalState.get<boolean>(AUTO_RUN_KEY, true),
          budget: cfg.get<number>('defaultBudgetUsd', 5),
          minutes: cfg.get<number>('defaultMinutes', 120),
          relay: configuredRelay(),
          p2p: cfg.get<boolean>('peerToPeer', true),
        });
        this.webviewReady = true;
        await this.sendLimits();
        this.limitsSent = true;
        break;
      }
      case 'refreshLimits':
        await this.sendLimits();
        break;
      case 'start':
        if (typeof m.autoRun === 'boolean') await this.ctx.globalState.update(AUTO_RUN_KEY, m.autoRun);
        await this.start(m.mode === 'plan' ? { share: Number(m.share) } : { budget: Number(m.budget) }, Number(m.minutes));
        break;
      case 'peer':
        this.session?.setPeerOnline(!!m.online);
        break;
      case 'recv':
        await this.session?.handle({ h: m.h as Header, body: m.body as Uint8Array | undefined } as Message);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(this.invite);
        this.post({ type: 'copied' });
        break;
      case 'support':
        await vscode.commands.executeCommand('quotapool.support');
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'stopTask': {
        const ok = await this.session?.stopTask();
        this.post({ type: 'activity', kind: 'info', text: ok ? 'Stopping the current task…' : 'Claude is not working on anything.' });
        break;
      }
      case 'extendInfo': {
        if (!this.session || this.session.ended) break;
        const now = await this.session.limitsNow();
        const u = this.session.usage();
        this.post({
          type: 'extendInfo',
          mode: now.planShare ? 'plan' : 'usd',
          windowUsed: now.plan?.fiveHour?.used,
          resetsAt: now.plan?.fiveHour?.resetsAt ?? null,
          share: now.planShare ?? 0,
          used: u.plan?.used ?? 0,
          budget: now.budgetUsd,
          usedUsd: u.usedUsd,
        });
        break;
      }
      case 'extend':
        if (!this.session || this.session.ended) throw new Error('The session has ended.');
        await this.session.extend(Number(m.amount));
        refreshStatus();
        this.post({ type: 'extended' });
        break;
      case 'end':
        await this.session?.shutdown('the sharer ended the session');
        break;
      case 'closedByRelay':
        await this.session?.shutdown(`the relay closed the session: ${m.reason}`);
        break;
      case 'changeRelay':
        openRelaySetup(this.ctx);
        break;
      case 'linkLog':
        this.out.appendLine(`[link] ${m.text}`);
        break;
    }
  }

  /** The sharer's real Claude plan limits (or why they can't be read), plus what a task usually costs. */
  private async sendLimits(): Promise<void> {
    this.post({ type: 'limits', loading: true });
    findCache = null; // "Check again" must look afresh (e.g. after an update).
    const install = await findClaude();
    const claudePath = install?.path;
    if (install) {
      this.print(`Claude Code ${install.version || '(version unknown)'}: ${install.path}`);
      for (const o of install.all.slice(1)) this.print(`  also found ${o.version || '(version unknown)'}: ${o.path} (not used, older)`);
    }
    let limits: PlanLimits | null = null;
    let account: ClaudeAccount | null = null;
    if (claudePath) {
      try {
        const sdkUrl = pathToFileURL(await ensureSdk(this.ctx, this.print)).href;
        const load = () => nativeImport(sdkUrl);
        account = await readAccount(load, claudePath).catch(() => null);
        if (account?.loggedIn) limits = await readPlanLimits(load, claudePath).catch(() => null);
      } catch (e) {
        this.print((e as Error).message);
      }
    }
    // Sharing needs a logged-in Claude: without one there's nothing to share.
    const mock = !!process.env.QUOTAPOOL_TEST_MOCK;
    if (!mock && !account?.loggedIn) {
      this.post({
        type: 'limits',
        loading: false,
        blocked: !claudePath
          ? 'Claude Code was not found on this computer. Install Claude Code (or the Claude Code extension) and sign in, then click Check again.'
          : account
            ? "Claude Code isn't logged in on this computer. Run claude in a terminal and log in (or sign in in the Claude Code extension), then click Check again."
            : "Couldn't check your Claude login. Make sure Claude Code starts and is logged in, then click Check again.",
      });
      return;
    }
    const ppt = this.ctx.globalState.get<Learned>(PPT_KEY);
    const usd = this.ctx.globalState.get<Learned>(USD_KEY);
    this.post({
      type: 'limits',
      loading: false,
      claudeFound: !!claudePath,
      limits,
      pointsPerTask: ppt?.value ?? DEFAULT_PPT[limits?.plan ?? ''] ?? 3,
      usdPerTask: usd?.value ?? DEFAULT_USD_PER_TASK,
      learned: !!(limits?.available ? ppt : usd),
      account: account?.label ?? '',
      claudeVersion: install?.version ?? '',
    });
  }

  /** Remember what a task cost in this session, so the next estimate is closer. */
  private async learn(): Promise<void> {
    const st = this.session?.stats();
    if (!st || st.tasks < 1) return;
    const update = async (key: string, sample: number) => {
      if (!(sample > 0)) return;
      const old = this.ctx.globalState.get<Learned>(key);
      // Weighted toward recent sessions, but one odd session can't swing it too far.
      const value = old ? old.value * 0.6 + sample * 0.4 : sample;
      await this.ctx.globalState.update(key, { value, sessions: (old?.sessions ?? 0) + 1 });
    };
    if (st.planMode) await update(PPT_KEY, st.planUsed / st.tasks);
    await update(USD_KEY, st.usedUsd / st.tasks);
  }

  private async start(alloc: { budget?: number; share?: number }, minutes: number): Promise<void> {
    if (this.session && !this.session.ended) return;
    const budget = alloc.budget ?? 0;
    if (alloc.share !== undefined && !(alloc.share >= 1 && alloc.share <= 100)) throw new Error('Pick how much of your limit to share.');
    if (!(budget >= 0) || !(minutes >= 5)) throw new Error('Enter an allocation (0 or more) and at least 5 minutes.');
    const cfg = vscode.workspace.getConfiguration('quotapool');
    const relay = configuredRelay() || (await ensureRelay(this.ctx, 'Connect to a relay to start sharing.'));
    if (!relay) throw new Error('Connect to a relay first (Change relay).');

    this.post({ type: 'progress', text: 'Looking for Claude Code…' });
    const install = await findClaude();
    const claudePath = install?.path;
    if (!claudePath)
      throw new Error(
        'Claude Code was not found on this computer. Install it and log in (run `claude` once in a terminal), or set "QuotaPool: Claude Path" in Settings.',
      );
    if (!process.env.QUOTAPOOL_TEST_MOCK) {
      this.post({ type: 'progress', text: 'Checking your Claude login…' });
      const sdkUrl0 = pathToFileURL(await ensureSdk(this.ctx, this.print)).href;
      const acct = await readAccount(() => nativeImport(sdkUrl0), claudePath).catch(() => null);
      if (!acct?.loggedIn) throw new Error("Claude Code isn't logged in on this computer. Log in first (run claude in a terminal), then try again.");
    }

    this.post({ type: 'progress', text: 'Creating the session…' });
    // A full relay (503) or too many starts (429) comes back with a readable message.
    const rs = await createRelaySession(relay, minutes, myName());
    this.invite = rs.invite;

    this.post({ type: 'progress', text: 'Getting the Claude Agent SDK ready…' });
    const sdkUrl = pathToFileURL(await ensureSdk(this.ctx, this.print)).href;
    this.session = await SharerSession.start(
      {
        exp: rs.exp,
        budgetUsd: budget,
        planShare: alloc.share,
        // Automated tests run the mock engine (no Claude, no tokens).
        mock: !!process.env.QUOTAPOOL_TEST_MOCK,
        name: myName(),
        sandbox: cfg.get<boolean>('sandbox', true),
        claudePath,
        loadSdk: () => nativeImport(sdkUrl),
        // Without the sandbox: auto-run (default) or approve each command; the guard applies either way.
        autoRun: this.ctx.globalState.get<boolean>(AUTO_RUN_KEY, true),
        ask: async (q) =>
          (await vscode.window.showWarningMessage(`The person you share with wants to run a command:\n\n${q}`, { modal: true }, 'Allow')) ===
          'Allow',
        log: (...a) => this.out.appendLine(a.map(String).join(' ')),
      },
      {
        // The webview sends these in order over the link.
        send: async (h, body) => this.post({ type: 'send', h, body }),
        print: this.print,
        closeLink: () => this.post({ type: 'close' }),
        onUsage: (u, line) => {
          this.post({ type: 'usage', usage: u, line });
          refreshStatus();
        },
        onActivity: (a) => this.post({ type: 'activity', ...a }),
        onPeer: (name) => {
          this.post({ type: 'peer', name });
          this.panel.title = `Sharing with ${name}`;
        },
        onEnded: (reason) => {
          this.post({ type: 'ended', reason, line: this.session?.usageLine() });
          void this.learn();
          this.panel.title = `Shared #${this.n} (ended)`;
          refreshStatus();
          void vscode.window.showInformationMessage(`Sharing ended: ${reason}. The temporary copy of their project was deleted.`);
        },
      },
    );
    this.panel.title = `Sharing #${this.n}`;
    refreshStatus();
    this.print(`Sharing started. Claude Code ${install?.version ?? ''}: ${claudePath}. Workspace: ${this.session.ws.dir}`);
    this.post({
      type: 'connect',
      relay: rs.relay,
      sid: rs.sid,
      token: rs.sharerToken,
      key: rs.key,
      exp: rs.exp,
      invite: rs.invite,
      budget,
      sandbox: cfg.get<boolean>('sandbox', true),
      p2p: cfg.get<boolean>('peerToPeer', true),
      usage: this.session.usage(),
    });
  }

  private html(dist: vscode.Uri): string {
    const w = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const script = w.asWebviewUri(vscode.Uri.joinPath(dist, 'sharer.js'));
    const style = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}'; connect-src https: wss: http: ws:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style}"><title>Share my Claude</title></head>
<body>
${readFileSync(join(dist.fsPath, 'sharer.html'), 'utf8')}
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
  }
}
