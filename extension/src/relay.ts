// The relay connection: set up once (create one on the user's own Cloudflare account,
// or enter an existing URL), saved, and changed only from "Change relay".
// Sessions are separate: each one is created on this relay when someone shares.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeRelayUrl } from '../../agent/src/session';
import { cleanName } from '../../shared/protocol';
import { createRelay, removeTool, SetupError, TOKEN_PAGE } from './cloudflare';
import { ensureSdk, sdkFile } from './sdk';

const WELCOMED_KEY = 'quotapool.welcomed';
/** Buy Me a Chai (an Indian Buy Me a Coffee): the author's tip jar. */
export const SUPPORT_URL = 'https://buymeachai.in/icebear';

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
    statusItem.tooltip = `QuotaPool: ${count} active session${count === 1 ? '' : 's'}\nRelay: ${relay}`;
  } else if (relay) {
    statusItem.text = '$(broadcast) QuotaPool';
    statusItem.tooltip = `QuotaPool\nRelay: ${relay}\nClick for the menu (copy the relay URL, share, join…)`;
  } else {
    statusItem.text = '$(broadcast) Set up QuotaPool';
    statusItem.tooltip = 'QuotaPool: connect to a relay to start';
  }
  statusItem.show();
}

// ---------------------------------------------------------------- setup panel

let panel: RelaySetupPanel | null = null;
let waiters: ((url: string | undefined) => void)[] = [];

/**
 * Opens the relay setup. `reason` is shown at the top (e.g. why it opened now);
 * `suggest` pre-fills the URL field (e.g. the relay from an invite).
 */
export function openRelaySetup(ctx: vscode.ExtensionContext, reason?: string, suggest?: string): void {
  if (panel) panel.reveal(reason, suggest);
  else panel = new RelaySetupPanel(ctx, reason, suggest);
}

async function copyRelay(relay: string): Promise<void> {
  await vscode.env.clipboard.writeText(relay);
  void vscode.window.setStatusBarMessage(`$(check) Copied ${relay}`, 3000);
}

/** Checks a relay and makes it yours. Returns an error message, or '' when switched. */
export async function switchRelay(url: string): Promise<string> {
  const u = normalizeRelayUrl(url);
  let r = await checkRelay(u);
  if (!r.ok && /reachable/.test(r.message)) r = await checkRelay(u, 12_000);
  if (!r.ok) return r.message;
  await saveRelay(u);
  refreshStatus();
  return '';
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
    vscode.commands.registerCommand('quotapool.showRelay', async () => {
      const relay = configuredRelay();
      if (!relay) return openRelaySetup(ctx);
      const pick = await vscode.window.showInformationMessage(
        `Your relay URL: ${relay}`,
        { detail: 'Send it to the people you share with. They paste it under "Already have a relay URL?".' },
        'Copy',
        'Change relay',
      );
      if (pick === 'Copy') await copyRelay(relay);
      else if (pick === 'Change relay') openRelaySetup(ctx);
    }),
    vscode.commands.registerCommand('quotapool.support', () => vscode.env.openExternal(vscode.Uri.parse(SUPPORT_URL))),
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
          ? [{ label: '$(copy) Copy relay URL', description: relay, detail: 'Send it to the people you share with', run: () => copyRelay(relay) }]
          : []),
        { label: relay ? '$(gear) Change relay' : '$(gear) Set up relay', run: () => openRelaySetup(ctx) },
        { label: '$(person) Your name', description: myName() || 'not set', run: () => vscode.commands.executeCommand('quotapool.setName') },
        { label: '$(heart) Buy me a chai', description: 'support QuotaPool', run: () => vscode.commands.executeCommand('quotapool.support') },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: 'QuotaPool' });
      await pick?.run();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('quotapool.relayUrl') && refreshStatus()),
  );
  // Automated test only (scripts/vscode-test.mjs): act on the setup page like its buttons do.
  if (process.env.QUOTAPOOL_TEST)
    ctx.subscriptions.push(
      vscode.commands.registerCommand('quotapool._test.setup', (m: { type: string; [k: string]: unknown }) => panel?.testMessage(m)),
    );
  void out;
  // Settings saved under the old name come along first, then the first-run check.
  // Left over from a relay setup that VS Code closed mid-way: free the space.
  // (Done first, so it can't race a download started from the setup page.)
  void removeTool(ctx.globalStorageUri.fsPath)
    .then(() => migrateOldSettings())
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


/** A relay that was deployed but wasn't reachable yet; Try again checks it first. */
const PENDING_KEY = 'quotapool.pendingRelay';

class RelaySetupPanel {
  private panel: vscode.WebviewPanel;
  private abort: AbortController | null = null;
  private running: Promise<void> | null = null;
  private disposed = false;
  private result: string | undefined;
  /** Set when the user chose "Use an API token instead"; kept only while the panel is open. */
  private apiToken: string | undefined;

  constructor(
    private ctx: vscode.ExtensionContext,
    private reason?: string,
    private suggest?: string,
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
      this.abort?.abort();
      panel = null;
      settle(this.result ?? (configuredRelay() || undefined));
      // Cloudflare's tool is only needed on this page: free the space once it's closed
      // (after any running step has stopped). A later "Create my relay" downloads it again.
      void (this.running ?? Promise.resolve()).catch(() => {}).then(() => removeTool(this.ctx.globalStorageUri.fsPath));
    });
  }

  testMessage(m: { type: string; [k: string]: any }): Promise<void> {
    return this.onMessage(m);
  }

  reveal(reason?: string, suggest?: string): void {
    this.panel.reveal();
    if (reason) this.post({ type: 'reason', text: reason, suggest });
  }

  private post(m: unknown): void {
    if (!this.disposed) void this.panel.webview.postMessage(m);
  }

  private async onMessage(m: { type: string; [k: string]: any }): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.post({ type: 'init', current: configuredRelay(), reason: this.reason, platform: process.platform, name: myName(), tokenPage: TOKEN_PAGE, suggest: this.suggest });
        break;
      case 'setName':
        await saveName(String(m.name ?? ''));
        break;
      case 'useUrl': {
        const url = normalizeRelayUrl(String(m.url ?? ''));
        if (!url) return this.post({ type: 'urlResult', ok: false, message: 'Enter the relay URL.' });
        // One retry: a pasted URL on a flaky network shouldn't fail on the first hiccup.
        let r = await checkRelay(url);
        if (!r.ok && /reachable/.test(r.message)) r = await checkRelay(url, 12_000);
        if (r.ok) await this.finish(url, false);
        else this.post({ type: 'urlResult', ok: false, message: r.message });
        break;
      }
      case 'create':
        await this.startCreate();
        break;
      case 'useToken': {
        const token = String(m.token ?? '').trim();
        if (!/^[A-Za-z0-9_-]{30,}$/.test(token)) return this.post({ type: 'tokenResult', ok: false, message: "That doesn't look like a Cloudflare API token." });
        this.apiToken = token;
        this.post({ type: 'tokenResult', ok: true });
        await this.startCreate();
        break;
      }
      case 'useBrowser':
        this.apiToken = undefined;
        await this.startCreate();
        break;
      case 'cancel':
        this.abort?.abort();
        break;
      case 'openUrl': {
        const url = String(m.url);
        if (/^https:\/\//.test(url)) await vscode.env.openExternal(vscode.Uri.parse(url, true));
        break;
      }
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'support':
        await vscode.commands.executeCommand('quotapool.support');
        break;
      case 'close':
        this.panel.dispose();
        break;
    }
  }

  /** Starts creating; a running attempt (e.g. waiting for the login) is stopped first. */
  private async startCreate(): Promise<void> {
    if (this.running) {
      this.abort?.abort();
      await this.running.catch(() => {});
    }
    const ac = new AbortController();
    this.abort = ac;
    this.post({ type: 'createStarted', token: !!this.apiToken });
    this.running = this.create(ac.signal)
      .then(
        (url) => this.finish(url, true),
        (e) => {
          const err = e as SetupError;
          if (ac.signal.aborted || err.kind === 'cancelled') return;
          this.post({ type: 'createError', message: err.message, action: err.action });
        },
      )
      .finally(() => {
        if (this.abort === ac) {
          this.abort = null;
          this.running = null;
        }
      });
    await this.running;
  }

  private async create(signal: AbortSignal): Promise<string> {
    const isLive = async (url: string) => (await checkRelay(url, 5000)).ok;
    // Deployed last time but wasn't reachable yet: often it is by now.
    const pending = this.ctx.globalState.get<string>(PENDING_KEY);
    if (pending && (await isLive(pending))) {
      for (const s of ['node', 'tool', 'login', 'deploy'] as const) this.step(s, 'done');
      this.step('live', 'done', relayHost(pending));
      return pending;
    }
    const url = await createRelay({
      storageDir: this.ctx.globalStorageUri.fsPath,
      workerJs: join(this.ctx.extensionUri.fsPath, 'dist', 'relay', 'worker.js'),
      apiToken: this.apiToken,
      signal,
      isLive: async (u) => {
        await this.ctx.globalState.update(PENDING_KEY, u);
        return isLive(u);
      },
      hooks: {
        step: (id, state, text) => this.step(id, state, text),
        log: (line) => this.post({ type: 'log', text: line }),
        loginCode: (info) => this.post({ type: 'loginCode', info }),
        openUrl: (url) => void vscode.env.openExternal(vscode.Uri.parse(url, true)),
        pickAccount: async (accounts) =>
          (
            await vscode.window.showQuickPick(
              accounts.map((a) => ({ label: a.name, description: a.id, a })),
              { title: 'Which Cloudflare account should host the relay?', ignoreFocusOut: true },
            )
          )?.a,
      },
    });
    return normalizeRelayUrl(url);
  }

  private async finish(url: string, created: boolean): Promise<void> {
    await saveRelay(url);
    // The relay exists now; Cloudflare's tool isn't needed any more.
    if (created) void removeTool(this.ctx.globalStorageUri.fsPath);
    await this.ctx.globalState.update(PENDING_KEY, undefined);
    this.result = url;
    refreshStatus();
    // Share / Join waiting for the relay continue only when this page is closed (Done),
    // so the user can copy the URL first.
    this.post({ type: 'done', url, created, next: waiters.length > 0 });
    // Sharing needs the Claude Agent SDK: fetch it now so the first Share is instant.
    if (!sdkFile(this.ctx)) {
      this.post({ type: 'sdk', state: 'busy', text: 'Getting the Claude Agent SDK from npm (one time, a few seconds)…' });
      ensureSdk(this.ctx, (m) => this.post({ type: 'log', text: m })).then(
        () => this.post({ type: 'sdk', state: 'ready', text: 'Ready to share.' }),
        (e: Error) => this.post({ type: 'sdk', state: 'error', text: `${e.message} It will be tried again when you share.` }),
      );
    }
  }

  private step(id: string, state: 'active' | 'done' | 'error', text?: string): void {
    this.post({ type: 'step', id, state, text });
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
