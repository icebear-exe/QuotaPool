// VS Code extension host side: owns the files (snapshot, deltas, applying changes).
// The webview owns the network (relay + WebRTC) and the Claude-style UI.

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { cleanName, decodeInvite, isSafeRelativePath, PatchFile } from '../../shared/protocol';
import { ProjectMirror } from './mirror';
import { disposeShare, registerShare } from './share';
import { configuredRelay, ensureRelay, myName, openRelaySetup, registerRelay, switchRelay } from './relay';
import { normalizeRelayUrl } from '../../agent/src/session';
import { ContextLevel, LEVELS, ParsedSession, buildContext, listSessions, parseSession, timeAgo } from './sessions';

const LEVEL_KEY = 'quotapool.contextLevel';

const SCHEME = 'qp-remote';

interface Pending {
  op: 'write' | 'delete';
  data?: Uint8Array;
}

class PendingStore implements vscode.TextDocumentContentProvider {
  readonly files = new Map<string, Pending>();
  private emitter = new vscode.EventEmitter<vscode.Uri>();
  onDidChange = this.emitter.event;
  provideTextDocumentContent(uri: vscode.Uri): string {
    const p = this.files.get(uri.path.replace(/^\//, ''));
    if (!p || p.op === 'delete' || !p.data) return '';
    return new TextDecoder().decode(p.data);
  }
  changed(path: string): void {
    this.emitter.fire(vscode.Uri.from({ scheme: SCHEME, path: '/' + path }));
  }
}

let current: Session | null = null;

export function activate(ctx: vscode.ExtensionContext): void {
  const store = new PendingStore();
  const out = vscode.window.createOutputChannel('QuotaPool');
  ctx.subscriptions.push(out, vscode.workspace.registerTextDocumentContentProvider(SCHEME, store));
  registerRelay(ctx, out);
  registerShare(ctx, out);
  registerTestHooks(ctx);

  ctx.subscriptions.push(
    vscode.commands.registerCommand('quotapool.join', async (inviteArg?: string) => {
      // The connection comes from your own relay setting; the invite only has to match it.
      const relay = await ensureRelay(ctx, 'Connect to a relay before joining. Use the same relay as the person sharing with you.');
      if (!relay) return;
      // The panel asks for the invite (and shows the relay); an invite passed in is checked there.
      if (current && !current.joined) {
        current.reveal(inviteArg);
        return;
      }
      current?.dispose();
      current = new Session(ctx, store, typeof inviteArg === 'string' ? inviteArg : '');
    }),
  );
}

/** Hooks for the automated VS Code test (scripts/vscode-test.mjs); only exist when QUOTAPOOL_TEST is set. */
function registerTestHooks(ctx: vscode.ExtensionContext): void {
  if (!process.env.QUOTAPOOL_TEST) return;
  ctx.subscriptions.push(
    vscode.commands.registerCommand('quotapool._test.recipient', (action: string, text?: string) => current?.testAction(action, text)),
    vscode.commands.registerCommand('quotapool._test.recipientState', () => current?.testState() ?? null),
  );
}

export function deactivate(): void {
  current?.dispose();
  // If VS Code closes while sharing, never leave the other person's project behind.
  disposeShare();
}

class Session {
  private panel: vscode.WebviewPanel;
  /** Set only when the recipient chose to share a folder (otherwise: chat only). */
  private folder: vscode.WorkspaceFolder | undefined;
  private mirror: ProjectMirror | null = null;
  private disposed = false;
  /** Parsed sessions, by file, so switching levels is instant. */
  private parsed = new Map<string, ParsedSession>();
  private sessionFiles = new Map<string, string>(); // id -> file
  /** Files written to the project this session, with what was there before Claude's first change (null = no file). */
  private applied = new Map<string, { before: Uint8Array | null; op: 'write' | 'delete' }>();

  /** The checked invite ('' until the user pastes one and clicks Continue). */
  private invite = '';
  private relayWatch: vscode.Disposable;

  constructor(
    private ctx: vscode.ExtensionContext,
    private store: PendingStore,
    /** An invite passed to the command: filled in and checked when the panel opens. */
    private prefill = '',
  ) {
    store.files.clear();
    const dist = vscode.Uri.joinPath(ctx.extensionUri, 'dist');
    this.relayWatch = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('quotapool.relayUrl')) this.post({ type: 'relay', relay: configuredRelay() });
    });
    this.panel = vscode.window.createWebviewPanel('quotapool', 'Join a shared Claude', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    this.panel.webview.html = this.html(dist);
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m).catch((e) => this.error(e)));
    this.panel.onDidDispose(() => this.dispose());
  }

  private webviewState: Record<string, unknown> = {};
  private webviewReady = false;

  /** True once the invite was accepted (the panel moved past step 1). */
  get joined(): boolean {
    return !!this.invite;
  }

  reveal(invite?: string): void {
    this.panel.reveal();
    if (invite) this.post({ type: 'askInvite', relay: configuredRelay(), invite });
  }

  /** Step 1: checks the pasted invite; on success the panel moves on to the session options. */
  private async checkInvite(raw: string, switchIfNeeded = false): Promise<void> {
    const text = raw.trim().replace(/\s+/g, '');
    const fail = (message: string) => this.post({ type: 'inviteResult', ok: false, message });
    if (/^https?:\/\//i.test(text))
      return fail("That's a relay URL, not an invite. Paste the invite (it starts with qp1_). To use this relay, click Change below.");
    let invite: ReturnType<typeof decodeInvite>;
    try {
      invite = decodeInvite(text);
    } catch {
      return fail("That doesn't look like an invite. It's the long code starting with qp1_ that the sharer copied.");
    }
    if (invite.exp < Date.now()) return fail('This invite has expired. Ask the sharer to start a new session and send a new invite.');
    const inviteRelay = normalizeRelayUrl(invite.relay);
    if (inviteRelay !== configuredRelay()) {
      if (!switchIfNeeded) return this.post({ type: 'inviteResult', ok: false, mismatch: { invite: inviteRelay, mine: configuredRelay() } });
      const err = await switchRelay(inviteRelay);
      if (err) return fail(`Couldn't switch to the invite's relay (${inviteRelay}): ${err}`);
    }
    this.invite = text;
    this.post({ type: 'inviteResult', ok: true });
    await this.sendInit();
  }

  /** Test only: drive the panel (join, prompt, end, undo) like a user would. */
  async testAction(action: string, text?: string): Promise<void> {
    for (let i = 0; i < 100 && !(this.webviewReady && this.invite); i++) await new Promise((r) => setTimeout(r, 100));
    if (action === 'undo') return this.undo([...this.applied.keys()]);
    this.post({ type: '__test', action, text });
  }

  testState(): Record<string, unknown> {
    this.post({ type: '__test', action: 'state' });
    return {
      ...this.webviewState,
      pending: [...this.store.files.keys()],
      applied: [...this.applied.keys()],
      folder: this.folder?.uri.fsPath ?? '',
    };
  }

  /** Step 2: the session options (share a folder or chat only, earlier context). */
  private async sendInit(): Promise<void> {
    await this.onMessage({ type: 'initAgain' });
    this.panel.title = 'Remote Claude';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.relayWatch.dispose();
    this.store.files.clear();
    try {
      this.panel.dispose();
    } catch {}
    if (current === this) current = null;
  }

  private post(m: unknown): void {
    void this.panel.webview.postMessage(m);
  }

  private error(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    this.post({ type: 'error', message });
    void vscode.window.showErrorMessage(`QuotaPool: ${message}`);
  }

  private async onMessage(m: { type: string; [k: string]: any }): Promise<void> {
    switch (m.type) {
      case 'support':
        await vscode.commands.executeCommand('quotapool.support');
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case '__testState':
        this.webviewState = m.state ?? {};
        break;
      case 'ready':
        this.webviewReady = true;
        if (this.invite) await this.sendInit();
        else this.post({ type: 'askInvite', relay: configuredRelay(), invite: this.prefill });
        break;
      case 'checkInvite':
        await this.checkInvite(String(m.text ?? ''));
        break;
      case 'switchRelay':
        await this.checkInvite(String(m.text ?? ''), true);
        break;
      case 'changeRelay':
        openRelaySetup(this.ctx);
        break;
      case 'initAgain': {
        const cfg = vscode.workspace.getConfiguration('quotapool');
        const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.name);
        this.post({
          type: 'init',
          invite: this.invite,
          folders,
          p2p: cfg.get<boolean>('peerToPeer', true),
          levels: LEVELS,
          level: this.ctx.globalState.get<ContextLevel>(LEVEL_KEY, 'balanced'),
          autoApply: this.autoApply,
          relay: configuredRelay(),
          test: !!process.env.QUOTAPOOL_TEST,
          myName: myName(),
          sharerName: (() => {
            try {
              return cleanName(decodeInvite(this.invite).name);
            } catch {
              return '';
            }
          })(),
        });
        if (folders.length) await this.sendSessions(0);
        break;
      }
      case 'listSessions':
        await this.sendSessions(Number(m.folder) || 0);
        break;
      case 'pickSession': {
        if (!m.id) return;
        const p = await this.loadSession(String(m.id), Number(m.folder) || 0);
        const share = !!m.share;
        this.post({
          type: 'ctxInfo',
          id: m.id,
          exchanges: p.exchanges.length,
          files: p.files.length,
          levels: LEVELS.map((l) => {
            const c = buildContext(p, l.id, { filesShared: share });
            return { level: l.id, tokens: c.tokens, masked: c.masked };
          }),
        });
        break;
      }
      case 'previewContext': {
        const p = await this.loadSession(String(m.id), Number(m.folder) || 0);
        const c = buildContext(p, m.level as ContextLevel, { filesShared: !!m.share });
        const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: c.text });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
        break;
      }
      case 'join': {
        const folders = vscode.workspace.workspaceFolders ?? [];
        this.folder = m.share ? folders[Number(m.folder) || 0] : undefined;
        if (m.share && !this.folder) throw new Error('Open the folder you want to share first, or join without sharing.');
        if (this.folder) {
          const cfg = vscode.workspace.getConfiguration('quotapool');
          this.mirror = new ProjectMirror(this.folder.uri.fsPath, {
            exclude: cfg.get<string[]>('exclude', []),
            maxFileBytes: cfg.get<number>('maxFileSizeMB', 5) * 1024 * 1024,
          });
        }
        let context: { title: string; level: string; text: string; tokens: number; masked: number } | undefined;
        if (m.ctxId) {
          const level = (m.ctxLevel as ContextLevel) || 'balanced';
          await this.ctx.globalState.update(LEVEL_KEY, level);
          const p = await this.loadSession(String(m.ctxId), Number(m.folder) || 0);
          const c = buildContext(p, level, { filesShared: !!this.folder });
          context = { title: p.title, level: LEVELS.find((l) => l.id === level)?.label ?? level, text: c.text, tokens: c.tokens, masked: c.masked };
        }
        this.post({ type: 'joined', share: !!this.folder, folderName: this.folder?.name ?? '', context });
        break;
      }
      case 'copyText':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'needSnapshot': {
        if (!this.mirror) throw new Error('No folder is shared in this session.');
        const t0 = Date.now();
        const s = await this.mirror!.snapshot();
        this.post({ type: 'snapshot', zip: s.zip, files: s.files, skipped: s.skipped.length, ms: Date.now() - t0 });
        break;
      }
      case 'prepareDelta': {
        if (!this.mirror) {
          // Chat only: nothing to sync.
          this.post({ type: 'delta', reqId: m.reqId, zip: new Uint8Array(), deletes: [], changed: 0 });
          return;
        }
        if (this.store.files.size > 0) {
          const pick = await vscode.window.showWarningMessage(
            `${this.store.files.size} change(s) from Claude are not applied yet. If you send now, the remote copy goes back to your version of those files.`,
            { modal: true },
            'Apply all and send',
            'Discard and send',
          );
          if (!pick) {
            this.post({ type: 'delta', reqId: m.reqId, cancelled: true });
            return;
          }
          if (pick === 'Apply all and send') await this.apply([...this.store.files.keys()]);
          else this.discard([...this.store.files.keys()]);
        }
        const d = await this.mirror!.delta();
        this.post({ type: 'delta', reqId: m.reqId, zip: d.zip, deletes: d.deletes, changed: d.changed });
        break;
      }
      case 'patch':
        this.onPatch(m.files as PatchFile[], m.zip as Uint8Array | undefined);
        break;
      case 'viewDiff':
        await this.viewDiff(m.path);
        break;
      case 'apply':
        await this.apply(m.paths ?? [...this.store.files.keys()]);
        break;
      case 'discard':
        this.discard(m.paths ?? [...this.store.files.keys()]);
        break;
      case 'setAutoApply':
        await vscode.workspace.getConfiguration('quotapool').update('autoApply', !!m.on, vscode.ConfigurationTarget.Global);
        // Turning it on also applies whatever is waiting.
        if (m.on && this.store.files.size) await this.apply([...this.store.files.keys()], true);
        break;
      case 'undo':
        await this.undo(m.paths ?? [...this.applied.keys()]);
        break;
      case 'openFile':
        if (this.folder) await vscode.window.showTextDocument(this.target(String(m.path)), { preview: true });
        break;
      case 'notify':
        if (m.level === 'error') void vscode.window.showErrorMessage(m.text);
        else void vscode.window.showInformationMessage(m.text);
        break;
      case 'ended': {
        // Keep Claude's changes reviewable after the session ends.
        const n = this.store.files.size;
        if (n)
          void vscode.window.showInformationMessage(
            `The shared Claude session ended. ${n} change(s) are waiting for review in the Remote Claude panel.`,
          );
        break;
      }
    }
  }

  /** Claude Code sessions recorded for a workspace folder (works even when not sharing files). */
  private async sendSessions(folderIndex: number): Promise<void> {
    const f = (vscode.workspace.workspaceFolders ?? [])[folderIndex];
    const list = f ? await listSessions(f.uri.fsPath).catch(() => []) : [];
    for (const s of list) this.sessionFiles.set(s.id, s.file);
    this.post({
      type: 'sessions',
      folder: folderIndex,
      sessions: list.map((s) => ({ id: s.id, title: s.title, ago: timeAgo(s.updated), prompts: s.prompts })),
    });
  }

  private async loadSession(id: string, folderIndex: number): Promise<ParsedSession> {
    const file = this.sessionFiles.get(id);
    const f = (vscode.workspace.workspaceFolders ?? [])[folderIndex];
    if (!file || !f) throw new Error('That session is no longer available.');
    let p = this.parsed.get(file);
    if (!p) {
      p = await parseSession(file, f.uri.fsPath);
      this.parsed.set(file, p);
    }
    return p;
  }

  private get autoApply(): boolean {
    return vscode.workspace.getConfiguration('quotapool').get<boolean>('autoApply', true);
  }

  private onPatch(files: PatchFile[], zip?: Uint8Array): void {
    if (!this.mirror) return;
    const contents = zip && zip.length ? unzipSync(zip) : {};
    for (const f of files) {
      if (!isSafeRelativePath(f.path)) continue;
      if (f.op === 'delete') {
        this.store.files.set(f.path, { op: 'delete' });
        this.mirror!.markRemote(f.path, null);
      } else {
        const data = contents[f.path];
        if (!data) continue;
        this.store.files.set(f.path, { op: 'write', data });
        this.mirror!.markRemote(f.path, data);
      }
      this.store.changed(f.path);
    }
    this.postPending();
    if (this.autoApply) void this.apply(files.map((f) => f.path).filter((x) => this.store.files.has(x)), true).catch((e) => this.error(e));
  }

  private postPending(): void {
    this.post({
      type: 'pending',
      files: [...this.store.files.entries()].map(([path, p]) => ({ path, op: p.op, size: p.data?.length ?? 0 })),
      applied: [...this.applied.entries()].map(([path, a]) => ({ path, op: a.op, created: a.before === null })),
    });
  }

  private target(path: string): vscode.Uri {
    if (!isSafeRelativePath(path)) throw new Error(`Refusing unsafe path ${path}`);
    if (!this.folder) throw new Error('No folder is shared in this session.');
    return vscode.Uri.joinPath(this.folder.uri, ...path.split('/'));
  }

  private async viewDiff(path: string): Promise<void> {
    const p = this.store.files.get(path);
    if (!p) return;
    const local = this.target(path);
    const exists = await vscode.workspace.fs.stat(local).then(
      () => true,
      () => false,
    );
    const right = vscode.Uri.from({ scheme: SCHEME, path: '/' + path });
    const left = exists ? local : vscode.Uri.from({ scheme: SCHEME, path: '/__empty__' });
    const label = p.op === 'delete' ? `${path} (deleted by Claude)` : `${path} (yours ↔ Claude's)`;
    await vscode.commands.executeCommand('vscode.diff', left, right, label, { preview: true });
  }

  private async apply(paths: string[], auto = false): Promise<void> {
    const done: string[] = [];
    const held: string[] = [];
    for (const path of paths) {
      const p = this.store.files.get(path);
      if (!p) continue;
      const uri = this.target(path);
      // Never overwrite something you're editing: it waits until you apply it yourself.
      if (auto && vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.fsPath === uri.fsPath)) {
        held.push(path);
        continue;
      }
      // Keep your version from before Claude's first change, for Undo.
      if (!this.applied.has(path)) {
        const before = await vscode.workspace.fs.readFile(uri).then(
          (b) => b,
          () => null,
        );
        this.applied.set(path, { before, op: p.op });
      } else this.applied.get(path)!.op = p.op;
      if (p.op === 'delete') await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, () => {});
      else await vscode.workspace.fs.writeFile(uri, p.data!);
      this.store.files.delete(path);
      done.push(path);
    }
    this.postPending();
    if (done.length) this.post({ type: 'applied', count: done.length, paths: done, auto });
    if (held.length)
      this.post({ type: 'error', message: `Not applied automatically because you have unsaved edits: ${held.join(', ')}. Save or close them, then click Apply.` });
  }

  /** Put your own version back (the one from before Claude's first change). */
  private async undo(paths: string[]): Promise<void> {
    let n = 0;
    for (const path of paths) {
      const a = this.applied.get(path);
      if (!a) continue;
      const uri = this.target(path);
      if (a.before === null) await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, () => {});
      else await vscode.workspace.fs.writeFile(uri, a.before);
      this.applied.delete(path);
      n++;
    }
    this.postPending();
    // The next prompt sends your restored version, so Claude's copy matches again.
    if (n) this.post({ type: 'undone', count: n });
  }

  private discard(paths: string[]): void {
    for (const path of paths) this.store.files.delete(path);
    this.postPending();
  }

  private html(dist: vscode.Uri): string {
    const w = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const script = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    const style = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}'; connect-src https: wss: http: ws:; img-src ${w.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style}"><title>Remote Claude</title></head>
<body>
${readFileSync(join(dist.fsPath, 'body.html'), 'utf8')}
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
  }
}
