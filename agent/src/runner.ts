// Runs Claude Code (through the Claude Agent SDK) inside the session workspace and
// turns its output into small AgentEvents for the recipient's UI.

import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import type { CanUseTool, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { AgentEvent, ModelChoice, PlanLimits, TokenCounts, ZERO_TOKENS, addTokens, modelFamily, modelWeight, subTokens } from '../../shared/protocol';
import type { Workspace } from './workspace';

export interface TurnResult {
  ok: boolean;
  error?: string;
  costUsd?: number;
  ms?: number;
  /** Model the task actually ran on. */
  model?: string;
  /** Tokens this task used. */
  tokens?: TokenCounts;
}

export interface Engine {
  /** Runs one prompt to completion, streaming events. */
  /** `model` is a Claude Code alias (opus/sonnet/haiku); undefined = the sharer's default. */
  run(prompt: string, emit: (ev: AgentEvent) => void, model?: string): Promise<TurnResult>;
  interrupt(): Promise<void>;
  close(): void;
  /** Estimated USD spent in this session so far (Claude Code's own estimate). */
  spentUsd(): number;
  /** Tokens used in this session so far. */
  tokens(): TokenCounts;
  /** Chat only: no project, Claude answers in its replies instead of writing files. */
  setChatOnly?(on: boolean): void;
  /** Background from the recipient's earlier session, given to Claude before the next task. */
  setPriorContext?(text: string): void;
  /** The sharer's Claude plan limits right now (null if they can't be read). */
  planLimits?(): Promise<PlanLimits | null>;
  /** Models the sharer's Claude Code offers, including older versions (null if unknown). */
  supportedModels?(): Promise<ModelChoice[] | null>;
}

export interface ClaudeEngineOptions {
  ws: Workspace;
  model?: string;
  sandbox: boolean;
  allowedDomains: string[];
  /** Hard stop for the whole session, in estimated USD. 0 = no limit. */
  budgetUsd: number;
  /** Use this Claude Code executable instead of the one bundled with the SDK. */
  claudePath?: string;
  /** Loads the Agent SDK (the CLI imports it normally; VS Code loads it from disk). */
  loadSdk: () => Promise<SdkModule>;
  /** Ask the sharer to approve a command (only used when the sandbox is off). */
  ask: (question: string) => Promise<boolean>;
  /** Without the sandbox: run commands without asking (the guard still refuses unsafe ones). */
  autoRun?: boolean;
  log: (...a: unknown[]) => void;
}

export type SdkModule = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'query'>;

type UsageResponse = Awaited<ReturnType<Query['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>>;

function toPlanLimits(u: UsageResponse): PlanLimits {
  const w = (x?: { utilization: number | null; resets_at: string | null } | null) =>
    x && typeof x.utilization === 'number' ? { used: x.utilization, resetsAt: x.resets_at } : undefined;
  return {
    available: !!u.rate_limits_available && !!u.rate_limits,
    plan: u.subscription_type,
    fiveHour: w(u.rate_limits?.five_hour),
    weekly: w(u.rate_limits?.seven_day),
  };
}

/** Ask a running query for the plan limits (the same data as Claude Code's /usage). */
async function queryPlanLimits(q: Query): Promise<PlanLimits> {
  return toPlanLimits(await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
}

/**
 * Read the sharer's plan limits without starting a task: a Claude Code process is
 * started with no prompt, asked for /usage data, then stopped. No tokens are used.
 */
/** Claude Code's command sandbox runs on macOS and Linux (incl. WSL), not native Windows. */
export function sandboxSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'linux';
}

export async function readPlanLimits(loadSdk: () => Promise<SdkModule>, claudePath?: string, timeoutMs = 20_000): Promise<PlanLimits | null> {
  return withIdleQuery(loadSdk, claudePath, queryPlanLimits, timeoutMs);
}

/** Models a Claude Code install offers, in its own order (newest aliases first, then versions). */
export function toModelChoices(list: { value: string; displayName: string; description: string }[]): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const m of list) {
    if (m.value === 'default') {
      out.unshift({ id: '', label: 'Model: default', hint: m.description || 'The sharer\u2019s usual model', group: 'latest' });
      continue;
    }
    out.push({ id: m.value, label: m.displayName, hint: m.description, group: m.value.startsWith('claude-') ? 'older' : 'latest' });
  }
  if (!out.some((m) => m.id === '')) out.unshift({ id: '', label: 'Model: default', hint: 'The sharer\u2019s usual model', group: 'latest' });
  return out;
}

export async function readSupportedModels(loadSdk: () => Promise<SdkModule>, claudePath?: string): Promise<ModelChoice[] | null> {
  return withIdleQuery(loadSdk, claudePath, async (q) => toModelChoices(await q.supportedModels()));
}

export interface ClaudeAccount {
  loggedIn: boolean;
  /** "you@example.com · Claude Max", "API key", "Amazon Bedrock"… ('' when logged out). */
  label: string;
}

/**
 * Whether Claude Code on this computer is logged in. Logged out, Claude Code reports
 * tokenSource "none" and no email, subscription or API key. Cloud providers (Bedrock,
 * Vertex, …) authenticate outside Claude Code, so they count as logged in.
 */
export function toAccount(a: { email?: string; subscriptionType?: string; tokenSource?: string; apiKeySource?: string; apiProvider?: string }): ClaudeAccount {
  if (a.apiProvider && a.apiProvider !== 'firstParty') return { loggedIn: true, label: a.apiProvider };
  if (a.email || a.subscriptionType) return { loggedIn: true, label: [a.email, a.subscriptionType].filter(Boolean).join(' · ') };
  if (a.apiKeySource && a.apiKeySource !== 'none') return { loggedIn: true, label: 'API key' };
  if (a.tokenSource && a.tokenSource !== 'none') return { loggedIn: true, label: 'logged in' };
  return { loggedIn: false, label: '' };
}

/** null when Claude Code couldn't be asked (not started, timed out). */
export async function readAccount(loadSdk: () => Promise<SdkModule>, claudePath?: string): Promise<ClaudeAccount | null> {
  return withIdleQuery(loadSdk, claudePath, async (q) => toAccount(await q.accountInfo()));
}

/** Starts Claude Code with no prompt (no tokens used), asks it something, then stops it. */
async function withIdleQuery<T>(loadSdk: () => Promise<SdkModule>, claudePath: string | undefined, fn: (q: Query) => Promise<T>, timeoutMs = 20_000): Promise<T | null> {
  const { query } = await loadSdk();
  let stop: () => void = () => {};
  const idle: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise((r) => (stop = () => r({ value: undefined as never, done: true }))) }),
  };
  const q = query({ prompt: idle, options: { cwd: tmpdir(), pathToClaudeCodeExecutable: claudePath || undefined, settingSources: [], persistSession: false } });
  try {
    return await Promise.race([fn(q), new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
  } catch {
    return null;
  } finally {
    stop();
    try {
      q.return?.(undefined);
    } catch {}
  }
}

/** Tools Claude gets on the sharer's machine (unknown names are ignored by Claude Code). */
const PROJECT_TOOLS = ['Task', 'Agent', 'Bash', 'Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'Skill', 'ToolSearch', 'TaskStop', 'Monitor', 'BashOutput', 'KillShell'];
const CHAT_TOOLS = ['WebSearch', 'WebFetch'];

/** Longest CLAUDE.md kept in the system prompt (a command-line argument; Windows caps those at 32k characters). */
const SYSTEM_APPEND_MAX = 8_000;

/** Price-weighted tokens (input 1, output 5, cache read 0.1, cache write 1.25), for live cost estimates. */
const weighted = (t: TokenCounts) => t.input + 5 * t.output + 0.1 * t.cacheRead + 1.25 * t.cacheWrite;
/** USD per weighted token before the first task calibrates it (list input price per model family). */
const DEFAULT_USD_PER_TOKEN: Record<string, number> = { Opus: 5e-6, Sonnet: 3e-6, Haiku: 1e-6 };

/**
 * Added to Claude Code's system prompt on the sharer's machine. The project really
 * lives on the recipient's machine; this copy has no secrets, dependencies or services.
 */
import { checkCommand, SAFETY_RULES, SANDBOX_RULES } from './guard';

export const REMOTE_CONTEXT = `
# You are working on someone else's project, on a helper machine

- This folder is a temporary copy of a user's project. The user is on another machine. They see your messages, tool calls and command output live, then review your file changes and apply them to their real project, where the code actually runs.
- This machine is not the project's environment. Secrets and .env files, installed dependencies (node_modules, virtualenvs, vendor folders), databases, services, credentials and local config were NOT copied. Do not try to recreate them, install toolchains, or edit config just to make things run here.
- Prefer reading the code and making careful, self-contained edits. Avoid long test suites, dev servers and migrations: they usually fail here for environment reasons and use up a limited, shared allocation.
- When the task needs it, install packages or tools and download what you need, from any site (npm/pnpm/yarn, npx, pip into a local .venv, git clone, skills, browsers for rendering). Only download what the task needs.
- Your commands run with HOME, TMPDIR and the caches set to folders inside this workspace, so ~/.claude, ~/.agents, ~/.cache and temp files are fine: they all stay here. Never install globally (no -g, sudo or system package managers).
- Installed packages, downloads, caches and tool folders (node_modules, .venv, .agents, .claude, .cache, …) stay on this machine and are NOT sent to the user; everything is deleted when the session ends. Only real project files you create or edit reach the user. If the user needs a package or skill installed on their side, tell them the command.
- If something fails because of missing environment variables, dependencies or services, do not treat it as a bug in the code and do not work around it in the code.
- Keep usage lean: someone else is paying for this session and it has a limited allocation. Do not explore the whole repository when a targeted search is enough.
- Stay inside the current working directory. You can freely read files and run read-only commands there (grep, awk, sed, find, cat, and so on). Use paths relative to the current directory in commands, not absolute paths.
- When you finish a task, end with a short summary: the files you changed, and anything the user must do on their machine (install a package, set an environment variable, run migrations, run the tests).
`.trim();

/** Added instead of REMOTE_CONTEXT when the recipient shares no project (chat only). */
export const CHAT_CONTEXT = `
# You are helping someone else, through a shared session

- The user is chatting with you from another machine. They did not share any project files: this folder is empty and temporary, and nothing written here reaches them.
- Answer questions directly in your reply. When you write code, put it in your reply in fenced code blocks (with the language) instead of creating files.
- Format replies with Markdown: short paragraphs, headings and lists where they help, tables for comparisons.
- Keep usage lean: someone else's limited allocation pays for this session.
`.trim();

/** Run by the session itself when the allocation is nearly used up (see WRAP_AT). */
export const LIMIT_WRAP_PROMPT = `
The shared allocation for this session is nearly used up, so your last task was paused. Use what is left for a hand-over:
1. Do not start new work and do not run commands, tests or installs. If a file is half edited, finish that one edit quickly or revert it so every file is consistent.
2. Reply with a short hand-over the user can continue from later (with their own Claude or after the limit is extended):
   - **Done**: what was completed in this session,
   - **Changed files**: one line each,
   - **Left to do**: the unfinished parts of the last task, as concrete next steps in order,
   - **To run on their machine**: installs, env vars, migrations or tests, if any.
Keep it brief.
`.trim();

/** Sent when the recipient presses "Wrap up". */
export const CONCLUDE_PROMPT = `
The session is about to end. Wrap up now:
1. Do not start new work. If a change is half done, either finish it quickly or revert it so every file is left in a consistent, working state.
2. Do not run tests, builds or installs.
3. Reply with a short handover for the user:
   - what was done in this session,
   - the files that changed,
   - what is unfinished or still needs work,
   - exact steps the user should run on their machine (install, env vars, migrations, tests).
`.trim();

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS']);
const MAX_OUTPUT = 8000;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

/** A tiny async queue that feeds user messages into one long-running query. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private done = false;
  push(text: string): void {
    const m: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false });
    else this.items.push(m);
  }
  end(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const m = this.items.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

export class ClaudeEngine implements Engine {
  private q: Query | null = null;
  private inbox = new Inbox();
  private emit: ((ev: AgentEvent) => void) | null = null;
  private finish: ((r: TurnResult) => void) | null = null;
  private textBuf = '';
  private textTimer: ReturnType<typeof setTimeout> | null = null;
  private pump: Promise<void> | null = null;
  /** Cost of earlier query() runs (a query restarts after an error). */
  private priorUsd = 0;
  /** Running total of the current query() run, as reported by Claude Code. */
  private queryUsd = 0;
  /** Model alias currently set on the query (undefined = sharer's default). */
  private activeModel: string | undefined;
  private chatOnly = false;
  /** Earlier-session context: in the system prompt if Claude has not started yet, else before the next prompt. */
  private priorContext = '';
  private pendingPrefix = '';
  /** Token totals of earlier query() runs, and the running total of the current one. */
  private priorTokens: TokenCounts = ZERO_TOKENS;
  private queryTokens: TokenCounts = ZERO_TOKENS;
  private lastModel: string | undefined;
  /** Tokens of the task in progress, per API message (replaced by Claude Code's totals when it ends). */
  private live = new Map<string, TokenCounts>();
  /** Learned from finished tasks: USD per price-weighted token. */
  private usdPerToken: number | null = null;

  constructor(private o: ClaudeEngineOptions) {
    // Claude Code's sandbox (Seatbelt / bubblewrap) doesn't exist on native Windows. Asking for
    // it there could leave commands unsandboxed yet auto-allowed, so turn it off explicitly:
    // every command then needs the sharer's approval instead.
    if (o.sandbox && !sandboxSupported()) this.o = { ...o, sandbox: false };
    if (!this.o.sandbox) o.log(`Commands run without the sandbox: ${this.o.autoRun ? 'automatically' : 'after you allow each one'}, through the command guard.`);
  }

  /** Settled cost plus an estimate for the task still running. */
  spentUsd(): number {
    return this.priorUsd + this.queryUsd + this.liveUsd();
  }

  private liveTokens(): TokenCounts {
    let t = ZERO_TOKENS;
    for (const v of this.live.values()) t = addTokens(t, v);
    return t;
  }

  private liveUsd(): number {
    if (!this.live.size) return 0;
    const rate = this.usdPerToken ?? DEFAULT_USD_PER_TOKEN[modelFamily(this.lastModel ?? this.activeModel ?? this.o.model ?? 'opus')] ?? 5e-6;
    return weighted(this.liveTokens()) * rate;
  }

  async supportedModels(): Promise<ModelChoice[] | null> {
    try {
      if (this.q) return toModelChoices(await this.q.supportedModels());
      return await readSupportedModels(this.o.loadSdk, this.o.claudePath);
    } catch (e) {
      this.o.log('model list unavailable', (e as Error).message);
      return null;
    }
  }

  async planLimits(): Promise<PlanLimits | null> {
    try {
      if (this.q) return await queryPlanLimits(this.q);
      return await readPlanLimits(this.o.loadSdk, this.o.claudePath);
    } catch (e) {
      this.o.log('plan limits unavailable', (e as Error).message);
      return null;
    }
  }

  setChatOnly(on: boolean): void {
    this.chatOnly = on;
  }

  tokens(): TokenCounts {
    return addTokens(addTokens(this.priorTokens, this.queryTokens), this.liveTokens());
  }

  /** Tokens Claude Code has confirmed (excludes the running task's live count). */
  private settledTokens(): TokenCounts {
    return addTokens(this.priorTokens, this.queryTokens);
  }

  /**
   * Earlier-session context goes in front of the next prompt (sent over stdin), never in the
   * system prompt: that one is a command-line argument, and Windows refuses to start a
   * program whose command line is over 32k characters ("spawn UNKNOWN").
   */
  setPriorContext(text: string): void {
    this.priorContext = text;
    this.pendingPrefix = text;
  }

  private async start(): Promise<void> {
    const { query } = await this.o.loadSdk();
    const ws = this.o.ws;
    const home = homedir();
    let instructions = ws.projectInstructions();
    // A long CLAUDE.md goes with the first prompt too (same command-line limit).
    let firstPrefix = '';
    if (instructions.length > SYSTEM_APPEND_MAX) {
      firstPrefix = `# Project instructions from CLAUDE.md\n\n${instructions}`;
      instructions = '';
    }
    // A restarted Claude starts a fresh conversation: give it the earlier context again.
    if (this.priorContext && !this.pendingPrefix) this.pendingPrefix = this.priorContext;
    if (firstPrefix) this.pendingPrefix = this.pendingPrefix ? `${firstPrefix}\n\n---\n\n${this.pendingPrefix}` : firstPrefix;
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: ws.dir,
        model: this.activeModel ?? this.o.model,
        pathToClaudeCodeExecutable: this.o.claudePath || undefined,
        // No maxBudgetUsd: the session checks the allocation every few seconds, stops for a
        // hand-over near the end, and the sharer can extend it (a fixed cap here couldn't grow).
        includePartialMessages: true,
        // Never load settings from the recipient's project (hooks there could run
        // commands outside the sandbox) or from the sharer's own config.
        settingSources: [],
        persistSession: false,
        permissionMode: 'default',
        canUseTool: this.canUseTool,
        env: safeEnv(ws),
        sandbox: this.o.sandbox
          ? {
              enabled: true,
              autoAllowBashIfSandboxed: true,
              allowUnsandboxedCommands: false,
              filesystem: {
                allowWrite: ws.roots,
                denyRead: ['.ssh', '.aws', '.gnupg', '.config', '.claude', '.docker', '.npmrc', '.netrc', 'Library/Keychains'].map(
                  (p) => join(home, p),
                ),
              },
              network: { allowedDomains: this.o.allowedDomains },
            }
          : undefined,
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append:
            (this.chatOnly ? CHAT_CONTEXT : REMOTE_CONTEXT + (instructions ? `\n\n# Project instructions from CLAUDE.md\n\n${instructions}` : '')) +
            `\n\n${this.o.sandbox ? SANDBOX_RULES : SAFETY_RULES}`,
        },
        // Only the tools a remote task needs. Claude Code's default set (~29 tools) also has
        // ones that act on the sharer's own account or computer (publishing artifacts,
        // scheduling cron jobs, notifications, messaging other sessions), and their
        // definitions alone cost ~17k tokens per request. Chat only: files written here
        // would never reach the user, so it gets web search and fetch only.
        tools: this.chatOnly ? CHAT_TOOLS : PROJECT_TOOLS,
        stderr: (d) => this.o.log('[claude]', d.trim()),
      },
    });
    this.pump = this.consume();
  }

  async run(prompt: string, emit: (ev: AgentEvent) => void, model?: string): Promise<TurnResult> {
    const want = model || undefined;
    if (!this.q) {
      this.activeModel = want;
      await this.start();
    } else if (want !== this.activeModel) {
      // Switch models between tasks; the allocation keeps counting across models.
      await this.q.setModel(want ?? this.o.model);
      this.activeModel = want;
    }
    this.emit = emit;
    if (this.pendingPrefix) {
      prompt = `${this.pendingPrefix}\n\n---\n\n${prompt}`;
      this.pendingPrefix = '';
    }
    this.live.clear();
    const before = this.spentUsd();
    const tokensBefore = this.settledTokens();
    const done = new Promise<TurnResult>((r) => (this.finish = r));
    this.inbox.push(prompt);
    const r = await done;
    this.flushText();
    this.emit = null;
    this.live.clear();
    // Calibrate live estimates from Claude Code's own numbers for this task.
    const cost = this.spentUsd() - before;
    const w = weighted(subTokens(this.settledTokens(), tokensBefore));
    if (cost > 0 && w > 0) this.usdPerToken = cost / w;
    return {
      ...r,
      costUsd: Math.max(0, this.spentUsd() - before),
      model: this.lastModel,
      tokens: subTokens(this.settledTokens(), tokensBefore),
    };
  }

  async interrupt(): Promise<void> {
    await this.q?.interrupt().catch(() => {});
  }

  close(): void {
    this.inbox.end();
    try {
      this.q?.return?.(undefined);
    } catch {}
    this.finish?.({ ok: false, error: 'session closed' });
  }

  private async consume(): Promise<void> {
    try {
      for await (const m of this.q!) this.onMessage(m);
      this.finish?.({ ok: false, error: 'Claude stopped' });
    } catch (e) {
      this.o.log('claude error', e);
      this.finish?.({ ok: false, error: (e as Error).message });
    } finally {
      // Start a fresh query on the next prompt, keeping what was spent so far.
      this.finish = null;
      this.priorUsd += this.queryUsd;
      this.queryUsd = 0;
      this.priorTokens = addTokens(this.priorTokens, this.queryTokens);
      this.queryTokens = ZERO_TOKENS;
      this.live.clear();
      this.q = null;
      this.inbox = new Inbox();
    }
  }

  private onMessage(m: SDKMessage): void {
    const ws = this.o.ws;
    switch (m.type) {
      case 'system':
        if ((m as { subtype?: string }).subtype === 'init') {
          const model = (m as { model?: string }).model;
          this.send({ k: 'status', text: `Claude ready${model ? ` (${model})` : ''}` });
        }
        break;
      case 'stream_event': {
        if (m.parent_tool_use_id) break;
        const ev = m.event as { type: string; delta?: { type: string; text?: string } };
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          this.textBuf += ev.delta.text;
          if (!this.textTimer) this.textTimer = setTimeout(() => this.flushText(), 120);
        }
        break;
      }
      case 'assistant': {
        // Count every API call as it happens (subagents too), for live usage.
        const mu = (m.message as { id?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } }).usage;
        const mid = (m.message as { id?: string }).id;
        if (mu && mid)
          this.live.set(mid, {
            input: mu.input_tokens ?? 0,
            output: mu.output_tokens ?? 0,
            cacheRead: mu.cache_read_input_tokens ?? 0,
            cacheWrite: mu.cache_creation_input_tokens ?? 0,
          });
        if (m.parent_tool_use_id) break;
        if (m.message.model) this.lastModel = m.message.model;
        for (const b of m.message.content as { type: string; id?: string; name?: string; input?: Record<string, unknown> }[]) {
          if (b.type !== 'tool_use') continue;
          this.flushText();
          const { summary, detail } = describeTool(
            b.name!,
            b.input ?? {},
            (p) => ws.rel(p),
            (t) => ws.relText(t),
          );
          this.send({ k: 'tool', tid: b.id!, name: b.name!, summary, detail });
        }
        break;
      }
      case 'user': {
        if (m.parent_tool_use_id) break;
        const content = m.message.content;
        if (!Array.isArray(content)) break;
        for (const b of content as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
          if (b.type !== 'tool_result') continue;
          this.send({
            k: 'tool_result',
            tid: b.tool_use_id!,
            output: clip(ws.relText(resultText(b.content)), MAX_OUTPUT),
            isError: !!b.is_error,
          });
        }
        break;
      }
      case 'result': {
        this.flushText();
        const r = m as { subtype: string; is_error: boolean; total_cost_usd?: number; duration_ms?: number; result?: string; errors?: string[] };
        const ok = r.subtype === 'success' && !r.is_error;
        // Cumulative for this query() run: keep the latest, never sum.
        if (typeof r.total_cost_usd === 'number' && r.total_cost_usd >= this.queryUsd) this.queryUsd = r.total_cost_usd;
        // modelUsage is also a running total for this query() run, per model.
        const mu = (m as { modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }> }).modelUsage;
        if (mu) {
          let t = ZERO_TOKENS;
          for (const u of Object.values(mu))
            t = addTokens(t, {
              input: u.inputTokens ?? 0,
              output: u.outputTokens ?? 0,
              cacheRead: u.cacheReadInputTokens ?? 0,
              cacheWrite: u.cacheCreationInputTokens ?? 0,
            });
          this.queryTokens = t;
          this.live.clear();
        }
        const f = this.finish;
        this.finish = null;
        f?.({
          ok,
          error: ok
            ? undefined
            : r.subtype === 'error_max_budget_usd'
              ? 'The sharer’s allocation for this session is used up.'
              : r.errors?.join('; ') || r.result || r.subtype,
          ms: r.duration_ms,
        });
        break;
      }
    }
  }

  private flushText(): void {
    if (this.textTimer) clearTimeout(this.textTimer);
    this.textTimer = null;
    if (!this.textBuf) return;
    const text = this.textBuf;
    this.textBuf = '';
    this.send({ k: 'text', text });
  }

  private send(ev: AgentEvent): void {
    this.emit?.(ev);
  }

  /** File tools may only touch the workspace. Unsandboxed Bash asks the sharer. */
  private canUseTool: CanUseTool = async (name, input) => {
    const ws = this.o.ws;
    if (FILE_TOOLS.has(name)) {
      const p = (input.file_path ?? input.path ?? input.notebook_path) as string | undefined;
      if (p && !ws.contains(p)) return { behavior: 'deny', message: 'Only files inside the shared project can be used.' };
      return { behavior: 'allow', updatedInput: input };
    }
    // The sandbox asks before a command reaches a host outside allowedDomains. Any host is
    // fine: what's downloaded stays in the workspace (writes are confined to it) and is
    // deleted at the end; nothing from it is sent back.
    if (name === 'SandboxNetworkAccess') return { behavior: 'allow', updatedInput: input };
    if (name === 'Bash') {
      if (this.o.sandbox) {
        // Claude Code asks about some sandboxed commands (awk, sed -i, …). They still run
        // inside the sandbox, so allow them. Only refuse a request to leave the sandbox
        // (allowUnsandboxedCommands is also off, so Claude Code ignores that flag anyway).
        if (input.dangerouslyDisableSandbox === true)
          return { behavior: 'deny', message: 'Commands must run inside the sandbox. Run it again without disabling the sandbox.' };
        return { behavior: 'allow', updatedInput: input };
      }
      // No sandbox (native Windows, or turned off): the guard refuses commands that reach
      // outside the shared folder or touch the system, before anything runs.
      const command = String(input.command ?? '');
      const why = checkCommand(command, ws.roots);
      if (why) {
        this.o.log(`blocked command (${why}): ${command}`);
        return {
          behavior: 'deny',
          message: `Blocked: ${why}. This runs on the sharer's computer, so stay inside the current folder and use relative paths. If the user needs this, give them the command to run on their own machine.`,
        };
      }
      if (this.o.autoRun) return { behavior: 'allow', updatedInput: input };
      const ok = await this.o.ask(`Run this command from the recipient?\n  $ ${command}\nAllow? [y/N] `);
      return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The sharer declined this command.' };
    }
    // Belt and braces: nothing outside the tool list (it acts on the sharer's own setup).
    if (!(this.chatOnly ? CHAT_TOOLS : PROJECT_TOOLS).includes(name)) return { behavior: 'deny', message: 'That tool is not available in a shared session.' };
    return { behavior: 'allow', updatedInput: input };
  };
}

/** Test engine: no Claude call, just edits a file so the transport can be checked. */
export class MockEngine implements Engine {
  private spent = 0;
  /** Pretend cost per task, to exercise the allocation logic (CLS_MOCK_COST). */
  private costPerTask = Number(process.env.CLS_MOCK_COST || 0);
  /** Pretend the task keeps working this long after its first edit (CLS_MOCK_DELAY ms). */
  private delay = Number(process.env.CLS_MOCK_DELAY || 0);
  private wake: (() => void) | null = null;
  private chat = false;
  private context = '';
  private used: TokenCounts = ZERO_TOKENS;
  /** Pretend plan limits (CLS_MOCK_PLAN=<5-hour % used at start>, CLS_MOCK_PLAN_STEP per task). */
  private planUsed = process.env.CLS_MOCK_PLAN ? Number(process.env.CLS_MOCK_PLAN) : null;
  private planStep = Number(process.env.CLS_MOCK_PLAN_STEP || 4);
  constructor(private ws: Workspace) {}
  /** CLS_MOCK_MODELS=1: a model list like a real Claude Code install reports. */
  async supportedModels(): Promise<ModelChoice[] | null> {
    if (!process.env.CLS_MOCK_MODELS) return null;
    return toModelChoices([
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'opus', displayName: 'Opus 5.5', description: 'Best for everyday, complex tasks' },
      { value: 'sonnet', displayName: 'Sonnet 5.5', description: 'Efficient for routine tasks' },
      { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
      { value: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Best for everyday, complex tasks' },
      { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Efficient for routine tasks' },
    ]);
  }
  async planLimits(): Promise<PlanLimits | null> {
    if (this.planUsed === null) return null;
    return {
      available: true,
      plan: 'max',
      fiveHour: { used: Math.min(100, this.planUsed), resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() },
      weekly: { used: 41, resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString() },
    };
  }
  tokens(): TokenCounts {
    return this.used;
  }
  setChatOnly(on: boolean): void {
    this.chat = on;
  }
  setPriorContext(text: string): void {
    this.context = text;
  }
  spentUsd(): number {
    return this.spent;
  }
  async run(prompt: string, emit: (ev: AgentEvent) => void, model?: string): Promise<TurnResult> {
    const cost = this.costPerTask * modelWeight(model || 'opus');
    this.spent += cost;
    if (this.planUsed !== null) this.planUsed += this.planStep * modelWeight(model || 'opus');
    // Pretend token use, in roughly realistic proportions.
    const taskTokens: TokenCounts = { input: 3_200, output: 850, cacheRead: 41_000, cacheWrite: 6_500 };
    this.used = addTokens(this.used, taskTokens);
    emit({ k: 'status', text: 'Mock engine' });
    if (this.context) emit({ k: 'text', text: `(I have context from your earlier session: ${this.context.length} characters.)\n\n` });
    if (this.chat) {
      // Like the real engine in chat-only mode: answer in the reply, never write files.
      emit({ k: 'text', text: `You asked: ${prompt}\n\n\`\`\`js\nconst reverse = (s) => [...s].reverse().join('');\n\`\`\`` });
      return { ok: true, costUsd: cost, ms: 5, model: model ? `claude-${model}-mock` : 'claude-opus-mock', tokens: taskTokens };
    }
    if (/\bcommands\b/i.test(prompt)) {
      // Several commands, one failing, to exercise the terminal panel.
      const cmds: [string, string, boolean][] = [
        ['git status --short', ' M src/index.js\n?? notes.md', false],
        ['grep -rn "bq_client.cursor()" generic | head -3', 'generic/services.py:193:    cursor = bq_client.cursor()\ngeneric/services.py:303:    cursor = bq_client.cursor()\ngeneric/services.py:646:    cursor = bq_client.cursor()', false],
        ['node -e "require(\'missing-module\')"', "Error: Cannot find module 'missing-module'\nRequire stack:\n- [eval]", true],
        ['wc -l src/index.js', '1 src/index.js', false],
      ];
      let n = 0;
      for (const [cmd, out, err] of cmds) {
        const tid = `c${++n}`;
        emit({ k: 'tool', tid, name: 'Bash', summary: cmd });
        await new Promise((r) => setTimeout(r, 400));
        emit({ k: 'tool_result', tid, output: out, isError: err });
      }
      emit({ k: 'text', text: 'Ran four commands. One failed because a module is missing on this machine, which is expected here.' });
      return { ok: true, costUsd: cost, ms: 5, model: model ? `claude-${model}-mock` : 'claude-opus-mock', tokens: taskTokens };
    }
    if (/\bformat\b/i.test(prompt)) {
      // A typical Claude reply, to check Markdown rendering in the UI.
      const reply = [
        '## Adding a `multiply` helper\n\n',
        'Here is a small, **typed** version. It keeps the same style as `add`:\n\n',
        '```ts\nexport const multiply = (a: number, b: number): number => a * b;\n\n// usage\nconsole.log(multiply(3, 4)); // 12\n```\n\n',
        'Things to know:\n\n',
        '1. It works with negative numbers.\n2. Floating point rules apply, so `0.1 * 3` is `0.30000000000000004`.\n3. No input checks.\n\n',
        '| Function | Returns |\n|---|---|\n| `add(2, 3)` | `5` |\n| `multiply(2, 3)` | `6` |\n\n',
        '> Run your tests locally after applying the change.\n',
      ];
      for (const part of reply) {
        emit({ k: 'text', text: part });
        await new Promise((r) => setTimeout(r, 80));
      }
      return { ok: true, costUsd: cost, ms: 5, model: model ? `claude-${model}-mock` : 'claude-opus-mock', tokens: taskTokens };
    }
    if (/\blong\b/i.test(prompt)) {
      // Stream a long answer slowly, to exercise scrolling and table rendering in the UI.
      emit({ k: 'text', text: '## Report\n\n| Endpoint | What it does |\n|---|---|\n' });
      for (let i = 1; i <= 12; i++) emit({ k: 'text', text: `| \`report-${i}/\` | Builds report number ${i} from BigQuery |\n` });
      emit({ k: 'text', text: '\n---\n\n' });
      for (let i = 1; i <= 40; i++) {
        emit({ k: 'text', text: `Paragraph ${i}: streaming a long explanation so the panel has to keep scrolling. ` });
        await new Promise((r) => setTimeout(r, 60));
        if (i % 4 === 0) emit({ k: 'text', text: '\n\n' });
      }
    }
    emit({ k: 'text', text: `You said: ${prompt}\nI will write a file.` });
    emit({ k: 'tool', tid: 't1', name: 'Write', summary: 'MOCK_OUTPUT.md' });
    // Echo a file the test edits locally, which proves the per-prompt sync reached the sharer.
    const echo = await readFile(join(this.ws.dir, 'delta-check.txt'), 'utf8').catch(() => '');
    await writeFile(join(this.ws.dir, 'MOCK_OUTPUT.md'), `# Mock\n\n${prompt}\n${echo}`);
    emit({ k: 'tool_result', tid: 't1', output: 'File written', isError: false });
    if (this.delay) {
      let stopped = false;
      await new Promise<void>((r) => {
        const t = setTimeout(r, this.delay);
        this.wake = () => {
          stopped = true;
          clearTimeout(t);
          r();
        };
      });
      this.wake = null;
      if (stopped) return { ok: false, error: 'Stopped', costUsd: cost, ms: 5, model: model || 'mock', tokens: taskTokens };
    }
    emit({ k: 'tool', tid: 't2', name: 'Bash', summary: 'echo done' });
    emit({ k: 'tool_result', tid: 't2', output: 'done', isError: false });
    emit({ k: 'text', text: 'Finished.' });
    return { ok: true, costUsd: cost, ms: 5, model: model ? `claude-${model}-mock` : 'claude-opus-mock', tokens: taskTokens };
  }
  async interrupt(): Promise<void> {
    this.wake?.();
  }
  close(): void {}
}

function describeTool(
  name: string,
  input: Record<string, unknown>,
  rel: (p: string) => string,
  relText: (t: string) => string,
): { summary: string; detail?: string } {
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'Bash':
      // Show project-relative paths instead of the sharer's temp folder.
      return { summary: relText(s(input.command)) };
    case 'Read':
    case 'Write':
    case 'NotebookEdit':
      return {
        summary: rel(s(input.file_path || input.notebook_path)),
        detail: name === 'Write' ? clip(s(input.content), 3000) : undefined,
      };
    case 'Edit':
      return {
        summary: rel(s(input.file_path)),
        detail: diffText(s(input.old_string), s(input.new_string)),
      };
    case 'MultiEdit': {
      const edits = (input.edits as { old_string: string; new_string: string }[]) || [];
      return { summary: rel(s(input.file_path)), detail: edits.map((e) => diffText(e.old_string, e.new_string)).join('\n…\n') };
    }
    case 'Glob':
    case 'Grep':
      return { summary: s(input.pattern) + (input.path ? `  in ${rel(s(input.path))}` : '') };
    case 'WebFetch':
      return { summary: s(input.url) };
    case 'WebSearch':
      return { summary: s(input.query) };
    case 'TodoWrite': {
      const todos = (input.todos as { content: string; status: string }[]) || [];
      return { summary: `${todos.length} tasks`, detail: todos.map((t) => `[${t.status === 'completed' ? 'x' : ' '}] ${t.content}`).join('\n') };
    }
    default:
      return { summary: clip(JSON.stringify(input), 200) };
  }
}

function diffText(a: string, b: string): string {
  const minus = a.split('\n').map((l) => `- ${l}`);
  const plus = b.split('\n').map((l) => `+ ${l}`);
  return clip([...minus, ...plus].join('\n'), 3000);
}

function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : '')).join('\n');
  return '';
}

/**
 * Only pass what Claude Code needs; keep the sharer's other secrets out of commands.
 * Temp files and package caches go inside the workspace so they are deleted with it.
 */
function safeEnv(ws: Workspace): Record<string, string> {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  const cache = ws.cacheDir;
  env.TMPDIR = join(cache, 'tmp');
  env.XDG_CACHE_HOME = cache;
  env.npm_config_cache = join(cache, 'npm');
  env.YARN_CACHE_FOLDER = join(cache, 'yarn');
  env.PIP_CACHE_DIR = join(cache, 'pip');
  env.GOCACHE = join(cache, 'go');
  // Bash commands get a home folder inside the workspace (Claude Code keeps the real one,
  // which holds its login): see Workspace.envScript.
  env.CLAUDE_ENV_FILE = ws.envFile;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'quotapool/0.2.0';
  return env;
}
