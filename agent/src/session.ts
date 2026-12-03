// The sharer's side of one session, independent of where it runs (CLI or VS Code).
// It owns the workspace and Claude; the caller owns the network link and the UI.

import { friendlyError } from '../../shared/errors';
import {
  Header,
  Invite,
  MODEL_CHOICES,
  Message,
  ModelChoice,
  cleanName,
  maskText,
  PlanLimits,
  allocationRatio,
  PROTOCOL_VERSION,
  TokenCounts,
  Usage,
  b64urlEncode,
  encodeInvite,
  fmtTokens,
  modelFamily,
  totalTokens,
} from '../../shared/protocol';
import { CONCLUDE_PROMPT, LIMIT_WRAP_PROMPT, ClaudeEngine, Engine, MockEngine, SdkModule, sandboxSupported } from './runner';
import { Workspace, sweepStaleWorkspaces } from './workspace';
import { KeepAwake, keepAwake } from './keepawake';

export const WARN_AT = 0.8;
/**
 * At this share of the allocation Claude stops and writes a hand-over (what's done, what's
 * left) with what remains, instead of being cut off at 100% with nothing said.
 */
export const WRAP_AT = 0.9;
/** How often a running task is checked against the allocation (no network, cheap). */
const LIMIT_CHECK_MS = Number(process.env.CLS_LIMIT_CHECK_MS) || 10_000;

/**
 * Hosts sandboxed commands reach without a round trip. Any other host is allowed too
 * (ClaudeEngine answers the sandbox's network question with yes): downloads land in the
 * workspace, which is the only place commands can write, and are never sent back.
 */
export const DEFAULT_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'nodejs.org',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'storage.googleapis.com',
  'cdn.playwright.dev',
  'playwright.download.prss.microsoft.com',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
];

export interface RelaySession {
  relay: string;
  sid: string;
  exp: number;
  sharerToken: string;
  key: string;
  invite: string;
}

export class RelayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** One canonical form so the same relay always compares equal (scheme, host, no trailing slash). */
export function normalizeRelayUrl(url: string): string {
  let u = url.trim();
  if (!u) return '';
  if (!/^[a-z]+:\/\//i.test(u)) u = `https://${u}`;
  try {
    const p = new URL(u);
    return `${p.protocol}//${p.host.toLowerCase()}${p.pathname.replace(/\/+$/, '')}`;
  } catch {
    return u.replace(/\/+$/, '');
  }
}

/** Ask the relay for a new session and build the invite (the key never goes to the relay). */
export async function createRelaySession(relayUrl: string, minutes: number, name?: string): Promise<RelaySession> {
  const relay = normalizeRelayUrl(relayUrl);
  let res: Response;
  try {
    res = await fetch(`${relay}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minutes }),
    });
  } catch (e) {
    throw new RelayError(`Could not reach the relay at ${relay}: ${(e as Error).message}`, 0);
  }
  if (!res.ok) {
    const text = await res.text();
    let message = '';
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? '';
    } catch {}
    // 503 = the relay is full, 429 = too many sessions from this network.
    throw new RelayError(message || `The relay refused to create a session (${res.status}): ${text.slice(0, 200)}`, res.status);
  }
  const s = (await res.json()) as { sid: string; exp: number; sharerToken: string; recipientToken: string };
  const key = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const inv: Invite = { relay, sid: s.sid, token: s.recipientToken, key, exp: s.exp, ...(cleanName(name) ? { name: cleanName(name) } : {}) };
  return { relay, sid: s.sid, exp: s.exp, sharerToken: s.sharerToken, key, invite: encodeInvite(inv) };
}

/** How often usage is refreshed while a task runs. */
export const LIVE_USAGE_MS = Number(process.env.CLS_LIVE_MS) || 60_000;
/** Plan usage can show up a little late; one more look this long after a task ends. */
const LATE_PLAN_MS = 30_000;

export interface SharerOptions {
  exp: number;
  budgetUsd: number; // 0 = no limit (ignored when planShare is set)
  /**
   * Share of the sharer's 5-hour Claude limit, in percentage points (e.g. 20).
   * When set, the allocation is measured on the real plan usage instead of dollars.
   */
  planShare?: number;
  /** The sharer's display name, shown to the recipient (optional). */
  name?: string;
  sandbox: boolean;
  model?: string;
  allowedDomains?: string[];
  mock?: boolean;
  claudePath?: string;
  loadSdk: () => Promise<SdkModule>;
  /** Approve a command when the sandbox is off. */
  ask: (question: string) => Promise<boolean>;
  /** Without the sandbox: run commands without asking (the command guard still applies). */
  autoRun?: boolean;
  log?: (...a: unknown[]) => void;
}

export interface SharerDeps {
  /** Send a message to the recipient, in order. */
  send: (h: Header, body?: Uint8Array) => Promise<void>;
  /** A line for the sharer to read (terminal or panel). */
  print: (line: string) => void;
  onUsage?: (u: Usage, line: string) => void;
  onActivity?: (a: { kind: 'prompt' | 'tool' | 'done' | 'info'; text: string }) => void;
  /** Called once the session is over and the workspace is deleted. */
  onEnded?: (reason: string) => void;
  /** The recipient told us their name. */
  onPeer?: (name: string) => void;
  /** Close the network link after everything queued has been sent. */
  closeLink: () => void;
}

const money = (n: number) => `$${n.toFixed(n < 1 ? 3 : 2)}`;

export class SharerSession {
  readonly ws = new Workspace();
  private engine!: Engine;
  private busy: string | null = null;
  private turnDone: Promise<void> = Promise.resolve();
  private concludeAfter: string | null = null;
  private queue: Message[] = [];
  private tasks = 0;
  private lastTaskUsd = 0;
  private lastModel: string | undefined;
  private lastTaskTokens: TokenCounts | undefined;
  /** The hand-over near the limit runs once per allocation (again after an extension). */
  private autoWrapped = false;
  /** Set when a running task was stopped so the hand-over can run next. */
  private wrapNext = false;
  /** Why the running task was stopped by us (shown instead of a bare "Stopped"). */
  private stopNote: string | null = null;
  /** The running task is the hand-over or a wrap-up (never interrupted for a hand-over). */
  private busyWrap = false;
  /** "Limit used up" was announced (once per allocation). */
  private limitNoted = false;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  /** Stops the computer from sleeping while the session is live. */
  private awake: KeepAwake | null = null;
  /** Decided by the recipient's first hello: share the project, or chat only. */
  mode: 'project' | 'chat' | null = null;
  private warned = false;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private lateTimer: ReturnType<typeof setTimeout> | null = null;
  /** Plan share: points used, the last 5-hour reading taken while a task ran, and the latest reading. */
  private planUsed = 0;
  private planLastTask = 0;
  private planBase: number | null = null;
  private planNow: PlanLimits | null = null;
  /** Models offered to the recipient: the sharer's real list when it can be read. */
  private models: ModelChoice[] = MODEL_CHOICES;
  /** The recipient's display name ('' if they didn't give one). */
  peerName = '';
  /** The recipient window/app this session belongs to, and whether it has left the relay. */
  private ownerCid: string | null = null;
  private ownerAway = true;
  ending = false;
  ended = false;

  private constructor(
    private o: SharerOptions,
    private d: SharerDeps,
  ) {}

  static async start(o: SharerOptions, d: SharerDeps): Promise<SharerSession> {
    const s = new SharerSession(o, d);
    await sweepStaleWorkspaces((m) => d.print(m));
    await s.ws.create();
    const log = o.log ?? (() => {});
    s.engine = o.mock
      ? new MockEngine(s.ws)
      : new ClaudeEngine({
          ws: s.ws,
          model: o.model,
          sandbox: o.sandbox,
          allowedDomains: o.allowedDomains ?? DEFAULT_DOMAINS,
          // With a plan share, the plan usage is the limit (checked every minute).
          budgetUsd: o.planShare ? 0 : o.budgetUsd,
          claudePath: o.claudePath,
          loadSdk: o.loadSdk,
          ask: o.ask,
          autoRun: o.autoRun,
          log,
        });
    // Claude runs here: if this computer sleeps, the session stops. Not in mock test runs.
    if (!o.mock) {
      s.awake = keepAwake((m) => d.print(m));
      if (s.awake.how) {
        d.print(`Keeping this computer awake while sharing (${s.awake.how}). The screen can still turn off and lock.`);
        d.onActivity?.({ kind: 'info', text: 'This computer stays awake while sharing (the screen can still lock). Keep VS Code open.' });
      }
    }
    s.expiryTimer = setTimeout(() => void s.shutdown('the session time is up'), Math.max(0, o.exp - Date.now()));
    const [models] = await Promise.all([s.engine.supportedModels?.().catch(() => null), o.planShare ? s.readPlan('peek') : null]);
    if (models?.length) s.models = models;
    return s;
  }

  /** "Rahul", or "They" when the recipient gave no name. */
  private get who(): string {
    return this.peerName || 'They';
  }

  get planMode(): boolean {
    return !!this.o.planShare;
  }

  /**
   * Plan share accounting. Only usage while one of their tasks runs is counted, so
   * the sharer's own use of Claude in between is never charged to the session.
   *   start: remember the reading;  tick: add what changed since;  peek: just refresh.
   */
  private async readPlan(kind: 'start' | 'tick' | 'peek'): Promise<void> {
    if (!this.o.planShare) return;
    const p = await this.engine.planLimits?.().catch(() => null);
    const now = p?.available ? p.fiveHour?.used : undefined;
    if (p) this.planNow = p;
    if (now === undefined) return;
    if (kind !== 'peek' && this.planBase !== null) {
      // A drop means the 5-hour window reset: nothing to add.
      const d = now - this.planBase;
      if (d > 0) {
        this.planUsed += d;
        this.planLastTask += d;
      }
    }
    if (kind === 'start' || (kind === 'tick' && this.planBase !== null)) this.planBase = now;
  }

  /** A fresh reading of the sharer's limits (for "Extend limit"). */
  async limitsNow(): Promise<{ planShare?: number; budgetUsd: number; plan: PlanLimits | null }> {
    if (this.o.planShare) await this.readPlan('peek');
    return { planShare: this.o.planShare, budgetUsd: this.o.budgetUsd, plan: this.planNow };
  }

  get isBusy(): boolean {
    return !!this.busy;
  }

  usage(): Usage {
    const used = this.engine.spentUsd();
    const u: Usage = {
      usedUsd: used,
      budgetUsd: this.o.planShare ? 0 : this.o.budgetUsd,
      tasks: this.tasks,
      lastTaskUsd: this.lastTaskUsd,
      lastModel: this.lastModel,
      tokens: this.engine.tokens(),
      lastTaskTokens: this.lastTaskTokens,
      live: !!this.liveTimer,
      state: 'ok',
    };
    if (this.o.planShare)
      u.plan = {
        share: this.o.planShare,
        used: this.planUsed,
        lastTask: this.planLastTask,
        windowUsed: this.planNow?.fiveHour?.used,
        resetsAt: this.planNow?.fiveHour?.resetsAt ?? undefined,
      };
    const ratio = allocationRatio(u) ?? 0;
    u.state = ratio >= 1 ? 'exhausted' : ratio >= WARN_AT ? 'warn' : 'ok';
    return u;
  }

  /** What this session used, for estimates next time. */
  stats(): { tasks: number; planUsed: number; usedUsd: number; planMode: boolean } {
    return { tasks: this.tasks, planUsed: this.planUsed, usedUsd: this.engine.spentUsd(), planMode: this.planMode };
  }

  private async publishUsage(): Promise<Usage> {
    const u = this.usage();
    await this.send({ t: 'usage', usage: u });
    this.d.onUsage?.(u, this.usageLine());
    return u;
  }

  /** Every minute while a task runs: fresh numbers for both sides, and a hard stop at 100%. */
  private async liveTick(): Promise<void> {
    if (!this.busy || this.ending) return;
    await this.readPlan('tick');
    await this.publishUsage();
    await this.checkLimit();
  }

  /**
   * While a task runs: at WRAP_AT, stop it so Claude can write a hand-over with what is
   * left; at 100%, stop it outright.
   */
  private async checkLimit(): Promise<void> {
    if (!this.busy || this.ending || this.stopNote) return;
    const r = allocationRatio(this.usage()) ?? 0;
    if (r >= 1) {
      this.stopNote = 'Stopped: the shared limit is used up.';
      this.d.print('  The allocation is used up: stopping the current task.');
      await this.engine.interrupt();
    } else if (r >= WRAP_AT && !this.autoWrapped && !this.busyWrap) {
      this.wrapNext = true;
      this.stopNote = 'Paused: the shared limit is nearly used up, so Claude is writing a hand-over with what is left.';
      this.d.print('  The allocation is nearly used up: stopping the task so Claude can write a hand-over.');
      await this.engine.interrupt();
    }
  }

  /**
   * Give the session more: points of the 5-hour limit (plan share) or dollars. The
   * session must still be running; the hand-over near the limit can run again.
   */
  async extend(amount: number): Promise<Usage> {
    if (this.ending) throw new Error('The session has ended.');
    if (!(amount > 0)) throw new Error('Choose how much to add.');
    if (this.o.planShare) this.o.planShare = Math.round((this.o.planShare + amount) * 10) / 10;
    else if (this.o.budgetUsd > 0) this.o.budgetUsd = Math.round((this.o.budgetUsd + amount) * 100) / 100;
    else throw new Error('This session has no limit to extend.');
    this.warned = false;
    this.autoWrapped = false;
    this.limitNoted = false;
    const added = this.o.planShare ? `${amount}% more of their 5-hour limit` : `${money(amount)} more`;
    this.d.print(`Limit extended: ${added}.`);
    this.d.onActivity?.({ kind: 'info', text: `You added ${added.replace('their', 'your')}.` });
    await this.send({ t: 'notice', kind: 'info', text: `The sharer added ${added}. You can keep going.` });
    return this.publishUsage();
  }

  /** The allocation is used up: say so once. The session stays open so it can be extended. */
  private async noteLimit(): Promise<void> {
    if (this.limitNoted || this.ending) return;
    this.limitNoted = true;
    this.d.print('  The allocation is used up. Extend it, or end the session.');
    this.d.onActivity?.({ kind: 'info', text: 'Your share is used up. Click Extend limit to give more, or End session.' });
    await this.send({ t: 'notice', kind: 'limit', text: 'The shared limit is used up.' });
  }

  usageLine(): string {
    const u = this.usage();
    const left = Math.max(0, this.o.exp - Date.now());
    const r = allocationRatio(u);
    const pct = u.plan
      ? `${u.plan.used}% of the ${u.plan.share}% of your 5-hour limit you shared${u.plan.windowUsed !== undefined ? ` (whole limit: ${u.plan.windowUsed}% used)` : ''}`
      : r !== null
        ? `${money(u.usedUsd)} of the ${money(u.budgetUsd)} you shared`
        : `${money(u.usedUsd)} used, no limit`;
    const tok = u.tokens ? ` · ${fmtTokens(totalTokens(u.tokens))} tokens` : '';
    return `Usage: ${pct}${tok} · ${u.tasks} task(s) · ${Math.floor(left / 3_600_000)}h ${Math.floor((left % 3_600_000) / 60_000)}m left`;
  }

  /** The recipient's connection to the relay came or went (a new window may then take over). */
  setPeerOnline(online: boolean): void {
    if (!online) this.ownerAway = true;
  }

  /** Stop the task Claude is working on (the session keeps going). */
  async stopTask(): Promise<boolean> {
    if (!this.busy) return false;
    this.stopNote ??= `Stopped by ${this.o.name ? cleanName(this.o.name) || 'the sharer' : 'the sharer'}.`;
    await this.engine.interrupt();
    return true;
  }

  async handle(m: Message): Promise<void> {
    try {
      await this.handleInner(m);
    } catch (e) {
      this.d.print(`Error: ${(e as Error).message}`);
      await this.send({ t: 'error', message: friendlyError((e as Error).message) });
    }
  }

  private async handleInner(m: Message): Promise<void> {
    const h = m.h;
    switch (h.t) {
      case 'hello':
        if (h.role === 'recipient' && h.cid) {
          // One recipient per session. Another window or computer with the same invite is
          // turned away while the first is still connected (it may take over once it left).
          if (this.ownerCid && h.cid !== this.ownerCid && !this.ownerAway) {
            this.d.print('Someone else tried to join with the same invite from another window or computer: turned away.');
            this.d.onActivity?.({ kind: 'info', text: 'Someone tried to join with the same invite from another window or computer. They were turned away.' });
            await this.send({ t: 'in_use' });
            return;
          }
          this.ownerCid = h.cid;
          this.ownerAway = false;
        }
        if (cleanName(h.name) && cleanName(h.name) !== this.peerName) {
          this.peerName = cleanName(h.name);
          this.d.print(`${this.peerName} joined.`);
          this.d.onPeer?.(this.peerName);
        }
        if (this.mode === null) {
          this.mode = h.share === false ? 'chat' : 'project';
          if (this.mode === 'chat') {
            this.ws.markEmpty();
            this.engine.setChatOnly?.(true);
            this.d.print('The recipient joined in chat-only mode: no project files are shared.');
            this.d.onActivity?.({ kind: 'info', text: `${this.who} joined to chat only. No project files were shared.` });
          }
        }
        await this.send({
          t: 'hello',
          role: 'sharer',
          v: PROTOCOL_VERSION,
          hasWorkspace: this.ws.ready,
          exp: this.o.exp,
          sandbox: this.o.sandbox && sandboxSupported(),
          model: this.o.model,
          usage: this.usage(),
          models: this.models,
          chatOnly: this.mode === 'chat',
          name: cleanName(this.o.name) || undefined,
          busy: this.busy,
        });
        if (this.ws.ready) await this.send({ t: 'ready', files: this.ws.fileCount, bytes: this.ws.bytes });
        break;
      case 'snapshot': {
        if (!m.body) throw new Error("Your project didn't arrive. Leave the session and join again to send it once more.");
        const t0 = Date.now();
        if (this.ws.ready) {
          await this.ws.destroy();
          await this.ws.create();
        }
        await this.ws.loadSnapshot(m.body);
        this.d.print(`Project received: ${this.ws.fileCount} files, ${(m.body.length / 1e6).toFixed(1)} MB zipped, ${Date.now() - t0} ms`);
        this.d.onActivity?.({ kind: 'info', text: `Project received (${this.ws.fileCount} files)` });
        await this.send({ t: 'ready', files: this.ws.fileCount, bytes: this.ws.bytes });
        break;
      }
      case 'prompt':
        if (this.ending) return;
        if (this.usage().state === 'exhausted' && !h.conclude) {
          await this.send({ t: 'turn_done', id: h.id, ok: false, error: 'The allocation for this session is used up.' });
          return;
        }
        this.queue.push(m);
        void this.drain();
        break;
      case 'cancel': {
        if (this.busy === h.id) {
          this.stopNote ??= 'Stopped.';
          await this.engine.interrupt();
          break;
        }
        // Not started yet (queued, or sent again after a reconnect): drop it and say so.
        const i = this.queue.findIndex((q) => q.h.t === 'prompt' && q.h.id === h.id);
        if (i >= 0) this.queue.splice(i, 1);
        await this.send({ t: 'turn_done', id: h.id, ok: false, error: 'Stopped' });
        break;
      }
      case 'context': {
        // Hard cap, whatever the recipient sends (about 90k tokens).
        const text = h.text.length > 340_000 ? h.text.slice(0, 340_000) + '\n\n[…context cut to stay within size…]' : h.text;
        this.engine.setPriorContext?.(text);
        const size = `${h.level}, about ${Math.round(h.tokens / 100) / 10}k tokens`;
        this.d.print(`Context received from their own session "${h.title}" (${size}).`);
        this.d.onActivity?.({ kind: 'info', text: `${this.who} shared context from their session “${h.title}” (${size}).` });
        break;
      }
      case 'end':
        await this.shutdown('the recipient ended the session');
        break;
    }
  }

  private send(h: Header, body?: Uint8Array): Promise<void> {
    return this.d.send(h, body).catch((e) => this.o.log?.('send failed', (e as Error).message));
  }

  private async drain(): Promise<void> {
    if (this.busy || !this.ws.ready || this.ending) return;
    const m = this.queue.shift();
    if (!m || m.h.t !== 'prompt') return;
    const h = m.h;
    // Only the session itself queues the hand-over (see startHandover).
    const auto = (m as { auto?: boolean }).auto === true;
    this.busy = h.id;
    this.busyWrap = auto || !!h.conclude;
    this.stopNote = null;
    let release!: () => void;
    this.turnDone = new Promise((r) => (release = r));
    try {
      await this.ws.applyDelta(m.body, h.deletes);
      const text = auto ? LIMIT_WRAP_PROMPT : h.conclude ? CONCLUDE_PROMPT : h.text;
      // Only models we offer; anything else falls back to the sharer's default.
      const model = this.models.some((c) => c.id && c.id === h.model) ? h.model : undefined;
      if (h.conclude) this.concludeAfter = h.id;
      const shown =
        (model ? `[${modelFamily(model)}] ` : '') + (auto ? '(hand-over: limit nearly used)' : h.conclude ? '(wrap up requested)' : h.private ? `${maskText(h.text.slice(0, 200))} (hidden by them)` : h.text.slice(0, 200));
      this.d.print(`> ${shown}`);
      this.d.onActivity?.({ kind: 'prompt', text: shown });
      if (this.lateTimer) {
        clearTimeout(this.lateTimer);
        this.lateTimer = null;
        await this.readPlan('tick'); // finish counting the previous task first
      }
      this.planLastTask = 0;
      await this.readPlan('start');
      this.liveTimer = setInterval(() => void this.liveTick().catch(() => {}), LIVE_USAGE_MS);
      this.checkTimer = setInterval(() => void this.checkLimit().catch(() => {}), LIMIT_CHECK_MS);
      const r = await this.engine.run(text, (ev) => {
        if (ev.k === 'tool') this.d.onActivity?.({ kind: 'tool', text: `${ev.name} ${ev.summary}`.slice(0, 200) });
        void this.send({ t: 'ev', id: h.id, ev });
      }, model);
      this.stopTimers();
      await this.readPlan('tick');
      if (this.o.planShare && this.planBase !== null) {
        // Usage can be reported a little late: look once more, then stop counting.
        this.lateTimer = setTimeout(() => {
          this.lateTimer = null;
          if (this.busy || this.ending) return;
          void this.readPlan('tick')
            .then(() => {
              this.planBase = null;
              return this.publishUsage();
            })
            .then((u) => {
              if (u.state === 'exhausted') void this.noteLimit();
            })
            .catch(() => {});
        }, LATE_PLAN_MS);
      }
      this.tasks++;
      this.lastTaskUsd = r.costUsd ?? 0;
      if (r.model) this.lastModel = r.model;
      if (r.tokens) this.lastTaskTokens = r.tokens;
      await this.sendChanges(h.id);
      if (!r.ok && r.error) this.d.print(`  Claude Code reported: ${r.error}`);
      const error = r.ok ? undefined : this.stopNote ?? friendlyError(r.error, 'Claude could not finish this request. Send it again to retry.');
      await this.send({ t: 'turn_done', id: h.id, ...r, error, points: this.o.planShare ? this.planLastTask : undefined });
      const u = await this.publishUsage();
      this.d.print(`  ${this.usageLine()}`);
      this.d.onActivity?.({ kind: 'done', text: r.ok ? (auto ? 'Hand-over written' : 'Task finished') : `Task stopped: ${error ?? ''}` });
      const ratio = allocationRatio(u) ?? 0;
      if (this.concludeAfter === h.id) void this.shutdown('the session was wrapped up');
      else if (u.state === 'exhausted') await this.noteLimit();
      else if (!this.autoWrapped && !this.busyWrap && (this.wrapNext || ratio >= WRAP_AT)) this.startHandover();
      else if (u.state === 'warn' && !this.warned) {
        this.warned = true;
        // Same units as the usage panel: points of the limit, or dollars. Never "% of the allocation".
        const left = u.plan
          ? `${Math.max(0, Math.round((u.plan.share - u.plan.used) * 10) / 10)}% of the limit is left (out of ${u.plan.share}% shared)`
          : `${money(Math.max(0, u.budgetUsd - u.usedUsd))} of the ${money(u.budgetUsd)} is left`;
        await this.send({
          t: 'ev',
          id: h.id,
          ev: { k: 'status', text: `Only ${left}. When it's nearly used up, Claude stops and writes a hand-over of what's done and what's left.` },
        });
      }
    } catch (e) {
      this.d.print(`  Task failed: ${(e as Error).message}`);
      await this.send({ t: 'turn_done', id: h.id, ok: false, error: friendlyError((e as Error).message) });
    } finally {
      this.stopTimers();
      this.busy = null;
      this.busyWrap = false;
      this.stopNote = null;
      this.wrapNext = false;
      release();
      void this.drain();
    }
  }

  private stopTimers(): void {
    if (this.liveTimer) clearInterval(this.liveTimer);
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.liveTimer = null;
    this.checkTimer = null;
  }

  /**
   * The limit is nearly used up: Claude stops and writes a hand-over (done, changed,
   * left to do) so the recipient can carry on later, instead of being cut off silently.
   */
  private startHandover(): void {
    if (this.ending || this.autoWrapped) return;
    this.autoWrapped = true;
    const id = `auto-${Math.random().toString(36).slice(2, 10)}`;
    void this.send({ t: 'auto', id, text: 'The shared limit is nearly used up. Claude is writing a hand-over: what is done and what is left.' });
    const m = { h: { t: 'prompt', id, text: '', deletes: [] }, auto: true } as Message & { auto: true };
    // Before anything else they queued: it's the last thing the allocation pays for.
    this.queue.unshift(m);
  }

  /** Package everything Claude changed since the recipient last heard, and send it. */
  private async sendChanges(id: string, final = false): Promise<void> {
    if (!this.ws.ready || this.mode === 'chat') return;
    const c = await this.ws.collectChanges();
    if (!c.files.length) return;
    await this.send({ t: 'patch', id, files: c.files, skipped: c.skipped, final }, c.zip);
    this.d.print(`  ${c.files.length} file(s) changed${final ? ' (final)' : ''}`);
  }

  /**
   * End the session: stop Claude, send the latest changes and usage, tell the
   * recipient, then delete the workspace. Safe to call more than once.
   */
  async shutdown(reason: string): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.lateTimer) clearTimeout(this.lateTimer);
    this.stopNote = 'Stopped: the session is ending.';
    this.d.print(`Ending session: ${reason}`);
    this.queue.length = 0;
    if (this.busy) {
      await this.engine.interrupt();
      // Give the running task a moment to stop; it sends its own changes when it does.
      await Promise.race([this.turnDone, new Promise((r) => setTimeout(r, 15_000))]);
    }
    try {
      if (this.planBase !== null) await this.readPlan('tick').catch(() => {});
      await this.sendChanges('final', true);
      await this.send({ t: 'usage', usage: this.usage() });
      await this.send({ t: 'end', reason });
      this.d.print(this.usageLine());
    } catch {}
    this.engine.close();
    this.awake?.stop();
    this.d.closeLink();
    await this.ws.destroy();
    this.ended = true;
    this.d.print('Workspace deleted. Nothing from the recipient is left on this machine.');
    this.d.onEnded?.(reason);
  }

  /** Synchronous last resort (process exit). */
  destroySync(): void {
    this.awake?.stop();
    this.ws.destroySync();
  }
}
