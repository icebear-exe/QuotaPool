// The relay connection: set up once (create one on the user's own Cloudflare account,
// or enter an existing URL), saved, and changed only from "Change relay".
// Sessions are separate: each one is created on this relay when someone shares.

import * as vscode from 'vscode';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { normalizeRelayUrl } from '../../agent/src/session';
import { cleanName } from '../../shared/protocol';
import { ensureSdk, sdkFile } from './sdk';

const WRANGLER = 'wrangler@4.168.0';
const WORKER_NAME = 'quotapool-relay';
const WELCOMED_KEY = 'quotapool.welcomed';
const NODE_DOWNLOAD = 'https://nodejs.org/en/download';

/** Your display name, shown to the people you share with ('' = none). */
export function myName(): string {
  return cleanName(vscode.workspace.getConfiguration('quotapool').get<string>('yourName', ''));
}

export async function saveName(name: string): Promise<void> {
  await vscode.workspace.getConfiguration('quotapool').update('yourName', cleanName(name), vscode.ConfigurationTarget.Global);
}

/** Carry over the relay saved under the extension's old name (Claude Limit Sharer). */
export async function migrateOldSettings(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration();
  const old = cfg.inspect<string>('claudeLimitSharer.relayUrl')?.globalValue;
  if (old && !configuredRelay()) await saveRelay(normalizeRelayUrl(old));
}

/** The saved relay, normalized ('' when none). */
export function configuredRelay(): string {
  return normalizeRelayUrl(vscode.workspace.getConfiguration('quotapool').get<string>('relayUrl', ''));
}

async function saveRelay(url: string): Promise<void> {
  await vscode.workspace.getConfiguration('quotapool').update('relayUrl', url, vscode.ConfigurationTarget.Global);
}

export function relayHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Checks that a URL is one of our relays and is up. */
export async function checkRelay(url: string, timeoutMs = 8000): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => ({}))) as { service?: string; ok?: boolean };
    // Relays deployed before the rename still answer with the old name.
    if (body.service !== 'quotapool-relay' && body.service !== 'claude-limit-sharer-relay') return { ok: false, message: 'That address answers, but it is not a QuotaPool relay.' };
    return { ok: true, message: 'Connected' };
  } catch (e) {
    const why = (e as Error).name === 'TimeoutError' ? 'it did not answer in time' : 'it could not be reached';
    return { ok: false, message: `That relay isn't reachable (${why}). Check the URL and your internet connection.` };
  }
}

// ---------------------------------------------------------------- status bar

let statusItem: vscode.StatusBarItem | undefined;
let sharingInfo: () => { count: number; usedUsd: number } = () => ({ count: 0, usedUsd: 0 });

export function setSharingInfo(fn: typeof sharingInfo): void {
  sharingInfo = fn;
  refreshStatus();
}

export function refreshStatus(): void {
  if (!statusItem) return;
  const relay = configuredRelay();
  const { count, usedUsd } = sharingInfo();
  if (count) {
    statusItem.text = `$(broadcast) Sharing with ${count} · $${usedUsd.toFixed(2)}`;
    statusItem.tooltip = `QuotaPool: ${count} active session${count === 1 ? '' : 's'} on ${relayHost(relay)}`;
  } else if (relay) {
    statusItem.text = '$(broadcast) QuotaPool';
    statusItem.tooltip = `QuotaPool · relay: ${relayHost(relay)}`;
  } else {
    statusItem.text = '$(broadcast) Set up QuotaPool';
    statusItem.tooltip = 'QuotaPool: connect to a relay to start';
  }
  statusItem.show();
}

// ---------------------------------------------------------------- setup panel

let panel: RelaySetupPanel | null = null;
let waiters: ((url: string | undefined) => void)[] = [];

/** Opens the relay setup. `reason` is shown at the top (e.g. why it opened now). */
export function openRelaySetup(ctx: vscode.ExtensionContext, reason?: string): void {
  if (panel) panel.reveal(reason);
  else panel = new RelaySetupPanel(ctx, reason);
}

/** The saved relay, or opens setup and waits for one (undefined if the user closes it). */
export async function ensureRelay(ctx: vscode.ExtensionContext, reason: string): Promise<string | undefined> {
  const r = configuredRelay();
  if (r) return r;
  openRelaySetup(ctx, reason);
  return new Promise((resolve) => waiters.push(resolve));
}

function settle(url: string | undefined): void {
  const w = waiters;
  waiters = [];
  for (const f of w) f(url);
}

export function registerRelay(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'quotapool.menu';
  ctx.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand('quotapool.setupRelay', () => openRelaySetup(ctx)),
    vscode.commands.registerCommand('quotapool.setName', async () => {
      const name = await vscode.window.showInputBox({
        title: 'Your name (optional)',
        prompt: 'Shown to the people you share with, e.g. "Rahul asked…" or "You used 20% of Rahul\u2019s limit". Leave empty to stay anonymous.',
        value: myName(),
        ignoreFocusOut: true,
        validateInput: (v) => (v.length > 32 ? 'Keep it under 32 characters' : null),
      });
      if (name !== undefined) await saveName(name);
    }),
    vscode.commands.registerCommand('quotapool.menu', async () => {
      const relay = configuredRelay();
      const items: (vscode.QuickPickItem & { run: () => unknown })[] = [
        { label: '$(broadcast) Share my Claude', description: 'start a new session', run: () => vscode.commands.executeCommand('quotapool.share') },
        { label: '$(plug) Join a shared session', description: 'paste an invite', run: () => vscode.commands.executeCommand('quotapool.join') },
        ...(relay
          ? [{ label: '$(copy) Copy relay URL', description: relayHost(relay), run: () => vscode.env.clipboard.writeText(relay) }]
          : []),
        { label: relay ? '$(gear) Change relay' : '$(gear) Set up relay', run: () => openRelaySetup(ctx) },
        { label: '$(person) Your name', description: myName() || 'not set', run: () => vscode.commands.executeCommand('quotapool.setName') },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: 'QuotaPool' });
      await pick?.run();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('quotapool.relayUrl') && refreshStatus()),
  );
  void out;
  // Settings saved under the old name come along first, then the first-run check.
  void migrateOldSettings()
    .catch(() => {})
    .then(() => {
      refreshStatus();
      // Already set up (e.g. after an update that moved to a newer SDK): fetch it quietly.
      if (configuredRelay() && !sdkFile(ctx)) void ensureSdk(ctx, (m) => out.appendLine(m)).catch((e: Error) => out.appendLine(e.message));
      // First time the extension runs: set up the relay straight away.
      if (!configuredRelay() && !ctx.globalState.get<boolean>(WELCOMED_KEY)) {
        void ctx.globalState.update(WELCOMED_KEY, true);
        openRelaySetup(ctx);
      }
    });
}

class SetupError extends Error {
  constructor(
    message: string,
    readonly action?: { label: string; url?: string; retry?: boolean },
  ) {
    super(message);
  }
}

class RelaySetupPanel {
  private panel: vscode.WebviewPanel;
  private procs = new Set<ChildProcess>();
  private busy = false;
  private disposed = false;
  private result: string | undefined;

  constructor(
    private ctx: vscode.ExtensionContext,
    private reason?: string,
  ) {
    const dist = vscode.Uri.joinPath(ctx.extensionUri, 'dist');
    this.panel = vscode.window.createWebviewPanel('quotapoolRelay', 'QuotaPool: relay', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    this.panel.webview.html = this.html(dist);
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    this.panel.onDidDispose(() => {
      this.disposed = true;
      for (const p of this.procs) p.kill();
      panel = null;
      settle(this.result ?? (configuredRelay() || undefined));
    });
  }

  reveal(reason?: string): void {
    this.panel.reveal();
    if (reason) this.post({ type: 'reason', text: reason });
  }

  private post(m: unknown): void {
    void this.panel.webview.postMessage(m);
  }

  private async onMessage(m: { type: string; [k: string]: any }): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.post({ type: 'init', current: configuredRelay(), reason: this.reason, platform: process.platform, name: myName() });
        break;
      case 'setName':
        await saveName(String(m.name ?? ''));
        break;
      case 'useUrl': {
        const url = normalizeRelayUrl(String(m.url ?? ''));
        if (!url) return this.post({ type: 'urlResult', ok: false, message: 'Enter the relay URL.' });
        const r = await checkRelay(url);
        if (r.ok) await this.finish(url, false);
        else this.post({ type: 'urlResult', ok: false, message: r.message });
        break;
      }
      case 'create':
        if (this.busy) return;
        this.busy = true;
        try {
          const url = await this.create();
          await this.finish(url, true);
        } catch (e) {
          const err = e as SetupError;
          this.post({ type: 'createError', message: err.message, action: err.action });
        } finally {
          this.busy = false;
        }
        break;
      case 'cancel':
        for (const p of this.procs) p.kill();
        break;
      case 'openUrl':
        await vscode.env.openExternal(vscode.Uri.parse(String(m.url)));
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'close':
        this.panel.dispose();
        break;
    }
  }

  private async finish(url: string, created: boolean): Promise<void> {
    await saveRelay(url);
    this.result = url;
    refreshStatus();
    this.post({ type: 'done', url, created });
    settle(url);
    // Sharing needs the Claude Agent SDK: fetch it now so the first Share is instant.
    if (!sdkFile(this.ctx)) {
      this.post({ type: 'sdk', state: 'busy', text: 'Getting the Claude Agent SDK from npm (one time, a few seconds)…' });
      ensureSdk(this.ctx, (m) => this.log(m)).then(
        () => this.post({ type: 'sdk', state: 'ready', text: 'Ready to share.' }),
        (e: Error) => this.post({ type: 'sdk', state: 'error', text: `${e.message} It will be tried again when you share.` }),
      );
    }
  }

  private step(id: string, state: 'active' | 'done' | 'error', text?: string): void {
    this.post({ type: 'step', id, state, text });
  }

  private log(text: string): void {
    this.post({ type: 'log', text });
  }

  /** Create a relay on the user's own Cloudflare account. */
  private async create(): Promise<string> {
    // 1. Node.js (needed to run Cloudflare's tool, wrangler).
    this.step('node', 'active');
    const node = await findNpx();
    if (!node)
      throw new SetupError("Node.js is needed to create a relay. Install it (the LTS version), then click Try again.", {
        label: 'Download Node.js',
        url: NODE_DOWNLOAD,
      });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(node.npx)}${delimiter}${process.env.PATH ?? ''}`, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' };
    const major = Number((await this.run(node.npx.replace(/npx(\.cmd)?$/i, process.platform === 'win32' ? 'node.exe' : 'node'), ['--version'], env, { quiet: true }).catch(() => ({ out: 'v0' }))).out.trim().replace(/^v/, '').split('.')[0]);
    if (major && major < 20)
      throw new SetupError(`Your Node.js is version ${major}; Cloudflare's tool needs 20 or newer. Update it, then click Try again.`, {
        label: 'Download Node.js',
        url: NODE_DOWNLOAD,
      });
    this.step('node', 'done');

    // 2. Cloudflare login (the browser opens; the user clicks Allow).
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, 'relay').fsPath;
    await mkdir(dir, { recursive: true });
    const wrangler = (args: string[], quiet = false) => this.run(node.npx, ['--yes', WRANGLER, ...args], env, { cwd: dir, quiet });
    this.step('login', 'active', 'Getting Cloudflare\'s tool ready (first time only, about a minute)…');
    let me = await whoami(wrangler);
    if (!me?.loggedIn) {
      this.step('login', 'active', 'A Cloudflare page opened in your browser. Log in (or sign up free) and click Allow.');
      await wrangler(['login']).catch(() => {
        throw new SetupError('Cloudflare login did not finish. Click Try again to open it again.', { label: 'Try again', retry: true });
      });
      me = await whoami(wrangler);
      if (!me?.loggedIn) throw new SetupError('Cloudflare login did not finish. Click Try again to open it again.', { label: 'Try again', retry: true });
    }
    let account = me.accounts[0];
    if (me.accounts.length > 1) {
      const pick = await vscode.window.showQuickPick(
        me.accounts.map((a) => ({ label: a.name, description: a.id, a })),
        { title: 'Which Cloudflare account should host the relay?', ignoreFocusOut: true },
      );
      if (!pick) throw new SetupError('Pick a Cloudflare account to continue.', { label: 'Try again', retry: true });
      account = pick.a;
    }
    if (!account) throw new SetupError('Your Cloudflare login has no account to deploy to.', { label: 'Open Cloudflare', url: 'https://dash.cloudflare.com/' });
    env.CLOUDFLARE_ACCOUNT_ID = account.id;
    this.step('login', 'done', me.email ? `Logged in as ${me.email}` : undefined);

    // 3. Deploy the relay that ships inside this extension.
    this.step('deploy', 'active');
    await copyFile(join(this.ctx.extensionUri.fsPath, 'dist', 'relay', 'worker.js'), join(dir, 'worker.js'));
    await writeFile(join(dir, 'wrangler.toml'), RELAY_TOML);
    let out: string;
    try {
      out = (await wrangler(['deploy'])).out;
    } catch (e) {
      const text = (e as Error).message;
      if (/workers\.dev subdomain/i.test(text)) {
        const url = `https://dash.cloudflare.com/${account.id}/workers/onboarding`;
        void vscode.env.openExternal(vscode.Uri.parse(url));
        throw new SetupError(
          'Cloudflare needs a free workers.dev name for your account (one time only). Pick any name on the page that just opened, then click Continue.',
          { label: 'Continue', retry: true },
        );
      }
      throw new SetupError(`Deploying the relay failed: ${lastLines(text)}`, { label: 'Try again', retry: true });
    }
    const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
    if (!url) throw new SetupError("The relay was deployed, but its address wasn't in Cloudflare's reply. Click Try again.", { label: 'Try again', retry: true });
    this.step('deploy', 'done', relayHost(url));

    // 4. A new address takes a moment to get its certificate.
    this.step('live', 'active', 'Cloudflare is getting your relay ready. This usually takes under 2 minutes.');
    const until = Date.now() + 6 * 60_000;
    while (!(await checkRelay(url, 5000)).ok) {
      if (this.disposed) throw new SetupError('Closed.');
      if (Date.now() > until)
        throw new SetupError('Your relay is deployed but not reachable yet. Wait a few minutes, then click Try again (it will be quick).', {
          label: 'Try again',
          retry: true,
        });
      await new Promise((r) => setTimeout(r, 4000));
    }
    this.step('live', 'done');
    return normalizeRelayUrl(url);
  }

  /** Runs a command, streaming its output to the details log. Rejects with the output on failure. */
  private run(cmd: string, args: string[], env: NodeJS.ProcessEnv, o: { cwd?: string; quiet?: boolean } = {}): Promise<{ out: string }> {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { cwd: o.cwd, env, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      this.procs.add(p);
      let out = '';
      const onData = (b: Buffer) => {
        const s = b.toString();
        out += s;
        if (!o.quiet) for (const line of s.split(/\r?\n/)) if (line.trim()) this.log(stripAnsi(line));
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.on('error', (e) => {
        this.procs.delete(p);
        reject(new Error(`${e.message}\n${out}`));
      });
      p.on('close', (code) => {
        this.procs.delete(p);
        if (code === 0) resolve({ out });
        else reject(new Error(out || `exited with code ${code}`));
      });
    });
  }

  private html(dist: vscode.Uri): string {
    const w = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const script = w.asWebviewUri(vscode.Uri.joinPath(dist, 'setup.js'));
    const style = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style}"><title>QuotaPool: relay</title></head>
<body>
${readFileSync(join(dist.fsPath, 'setup.html'), 'utf8')}
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
  }
}

const RELAY_TOML = `# Created by the QuotaPool extension.
name = "${WORKER_NAME}"
main = "worker.js"
compatibility_date = "2025-11-01"
# No limits: it's your relay. Limits set later in the Cloudflare dashboard are kept.
keep_vars = true

[[durable_objects.bindings]]
name = "ROOMS"
class_name = "Room"

[[durable_objects.bindings]]
name = "LIMITS"
class_name = "Limits"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]

[[migrations]]
tag = "v2"
new_sqlite_classes = ["Limits"]
`;

interface WhoAmI {
  loggedIn: boolean;
  email?: string;
  accounts: { id: string; name: string }[];
}

async function whoami(wrangler: (args: string[], quiet?: boolean) => Promise<{ out: string }>): Promise<WhoAmI | null> {
  // Exits non-zero when not logged in; the JSON is printed either way.
  const out = await wrangler(['whoami', '--json'], true).then(
    (r) => r.out,
    (e: Error) => e.message,
  );
  const start = out.indexOf('{');
  if (start < 0) return { loggedIn: false, accounts: [] };
  try {
    const j = JSON.parse(out.slice(start, out.lastIndexOf('}') + 1)) as WhoAmI;
    return { loggedIn: !!j.loggedIn, email: j.email, accounts: (j.accounts ?? []).map((a) => ({ id: a.id, name: a.name })) };
  } catch {
    return { loggedIn: false, accounts: [] };
  }
}

/** Finds npx even when VS Code was started from the Dock (without the shell's PATH). */
async function findNpx(): Promise<{ npx: string } | null> {
  const win = process.platform === 'win32';
  const which = (cmd: string, args: string[]) =>
    new Promise<string>((resolve) =>
      execFile(cmd, args, { timeout: 8000 }, (err, stdout) => resolve(err ? '' : String(stdout))),
    );
  if (win) {
    const found = (await which('where', ['npx.cmd'])).split(/\r?\n/)[0].trim();
    if (found) return { npx: found };
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], join(process.env.APPDATA ?? '', 'npm')]) {
      const c = base && join(base, base.endsWith('npm') ? '' : 'nodejs', 'npx.cmd');
      if (c && existsSync(c)) return { npx: c };
    }
    return null;
  }
  const direct = (await which('/usr/bin/which', ['npx'])).trim();
  if (direct) return { npx: direct };
  // The login shell knows about Homebrew, nvm, volta, fnm, ...
  const shell = process.env.SHELL || '/bin/zsh';
  const viaShell = (await which(shell, ['-ilc', 'command -v npx']))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('/') && l.endsWith('/npx'));
  if (viaShell && existsSync(viaShell)) return { npx: viaShell };
  const home = homedir();
  const candidates = ['/opt/homebrew/bin/npx', '/usr/local/bin/npx', join(home, '.volta', 'bin', 'npx')];
  const nvm = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvm)) {
    const versions = readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) candidates.push(join(nvm, v, 'bin', 'npx'));
  }
  const c = candidates.find((x) => existsSync(x));
  return c ? { npx: c } : null;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

function lastLines(text: string): string {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^npm (notice|warn)/i.test(l));
  return lines.slice(-3).join(' ').slice(0, 400) || 'unknown error';
}
