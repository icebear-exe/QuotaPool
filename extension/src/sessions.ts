// Read the recipient's own Claude Code sessions (stored locally by Claude Code) and
// turn one into a context brief for the sharer's Claude, at three levels of detail.
// Only the user's requests and Claude's written replies are kept: tool calls, tool
// output, thinking and internal entries are left out. Obvious secrets are masked.

import { createReadStream, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';

export type ContextLevel = 'overview' | 'balanced' | 'deep';

export const LEVELS: { id: ContextLevel; label: string; hint: string }[] = [
  { id: 'overview', label: 'Overview', hint: 'Goal, latest requests and the last reply' },
  { id: 'balanced', label: 'Balanced', hint: 'Every request and reply, condensed; the latest exchanges in full' },
  { id: 'deep', label: 'Deep', hint: 'Every request and reply word for word (high token usage)' },
];

export interface SessionInfo {
  id: string;
  file: string;
  title: string;
  updated: number;
  prompts: number;
}

export interface Exchange {
  user: string;
  assistant: string;
}

export interface ParsedSession {
  title: string;
  updated: number;
  exchanges: Exchange[];
  files: string[];
  todos: { content: string; status: string }[];
  branch?: string;
}

export interface BuiltContext {
  level: ContextLevel;
  text: string;
  tokens: number; // estimate
  masked: number; // secrets masked
  exchanges: number;
}

/** Where Claude Code keeps sessions for a folder: every non-alphanumeric character becomes "-". */
export function sessionDir(folder: string): string {
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(root, 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** Most recent sessions for a folder (newest first). */
export async function listSessions(folder: string, limit = 25): Promise<SessionInfo[]> {
  const dir = sessionDir(folder);
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  const withTime = await Promise.all(
    files.map(async (f) => {
      const st = await stat(join(dir, f)).catch(() => null);
      return st ? { f, t: st.mtimeMs, size: st.size } : null;
    }),
  );
  const recent = withTime
    .filter((x): x is { f: string; t: number; size: number } => !!x && x.size > 0)
    .sort((a, b) => b.t - a.t)
    .slice(0, limit);
  const out: SessionInfo[] = [];
  for (const r of recent) {
    const p = await parseSession(join(dir, r.f), folder).catch(() => null);
    if (!p || p.exchanges.length === 0) continue;
    out.push({ id: r.f.replace(/\.jsonl$/, ''), file: join(dir, r.f), title: p.title, updated: r.t, prompts: p.exchanges.length });
  }
  return out;
}

/** Wrapper tags Claude Code adds around non-conversation text. */
const NOISE_TAGS = [
  'system-reminder',
  'command-name',
  'command-message',
  'command-args',
  'command-contents',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'ide_selection',
  'ide_opened_file',
  'ide_diagnostics',
  'user-memory-input',
  'task-notification',
  'pasted_content',
];
const NOISE_RE = new RegExp(`<(${NOISE_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*(?:id="[^"]*")?\\s*>`, 'g');

function clean(text: string): string {
  return text
    .replace(NOISE_RE, '')
    .replace(/\[Request interrupted by user[^\]]*\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type Block = { type: string; text?: string; name?: string; input?: Record<string, unknown> };

/** Stream a session file and keep only the conversation. */
export async function parseSession(file: string, folder: string): Promise<ParsedSession> {
  const exchanges: Exchange[] = [];
  const files = new Set<string>();
  let todos: { content: string; status: string }[] = [];
  let title = '';
  let firstPrompt = '';
  let branch: string | undefined;
  let updated = 0;
  let cur: Exchange | null = null;

  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let o: Record<string, any>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') title = o.customTitle;
    if (o.timestamp) updated = Math.max(updated, Date.parse(o.timestamp) || 0);
    if (o.isSidechain || o.isMeta) continue;
    if (o.gitBranch) branch = o.gitBranch;
    const content = o.message?.content as string | Block[] | undefined;

    if (o.type === 'user' && content !== undefined) {
      // Tool results also arrive as "user" entries; only plain text is a human request.
      const text =
        typeof content === 'string'
          ? content
          : content
              .filter((b) => b.type === 'text')
              .map((b) => b.text ?? '')
              .join('\n');
      const hasImage = Array.isArray(content) && content.some((b) => b.type === 'image');
      const c = clean(text) + (hasImage ? '\n[image attached]' : '');
      if (!c.trim()) continue;
      cur = { user: c.trim(), assistant: '' };
      exchanges.push(cur);
      if (!firstPrompt) firstPrompt = c.trim();
    } else if (o.type === 'assistant' && Array.isArray(content) && !o.isApiErrorMessage) {
      for (const b of content) {
        if (b.type === 'text' && b.text && cur) {
          const t = clean(b.text);
          if (t) cur.assistant += (cur.assistant ? '\n\n' : '') + t;
        } else if (b.type === 'tool_use' && b.input) {
          const p = (b.input.file_path ?? b.input.notebook_path) as string | undefined;
          if (p && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(b.name ?? '')) files.add(rel(p, folder));
          if (b.name === 'TodoWrite' && Array.isArray(b.input.todos)) todos = b.input.todos as typeof todos;
        }
      }
    }
  }
  return {
    title: title || firstLine(firstPrompt) || 'Untitled session',
    updated,
    exchanges,
    files: [...files],
    todos,
    branch,
  };
}

function rel(p: string, folder: string): string {
  const r = relative(folder, p);
  return r && !r.startsWith('..') ? r.split(sep).join('/') : p;
}

function firstLine(s: string): string {
  const l = s.split('\n').find((x) => x.trim()) ?? '';
  return l.length > 80 ? l.slice(0, 77) + '…' : l;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()} […]` : s);
const estTokens = (s: string) => Math.ceil(s.length / 3.7);

/** Build the brief at the chosen level. */
export function buildContext(p: ParsedSession, level: ContextLevel, opts: { filesShared: boolean }): BuiltContext {
  const ex = p.exchanges;
  const parts: string[] = [];
  const when = p.updated ? new Date(p.updated).toLocaleString() : 'recently';
  parts.push(
    `# Context from the user's own Claude Code session\n\n` +
      `The user was working on this in their own Claude Code session ("${p.title}", last active ${when}${p.branch ? `, git branch ${p.branch}` : ''}) before it stopped. ` +
      `Below is that conversation with tool calls and their output removed. ` +
      (opts.filesShared
        ? 'The files in your working directory are the current state of their project, including any edits made in that session. '
        : 'No project files were shared in this session. ') +
      `Treat this as background: continue from where it left off when the user asks, and do not redo finished work.`,
  );

  const openTodos = p.todos.filter((t) => t.status !== 'completed');
  const doneTodos = p.todos.filter((t) => t.status === 'completed');
  const extras = (): string => {
    const x: string[] = [];
    if (p.todos.length)
      x.push(
        '## Task list at the end of the session\n\n' +
          [...openTodos.map((t) => `- [ ] ${t.content}${t.status === 'in_progress' ? ' (in progress)' : ''}`), ...doneTodos.map((t) => `- [x] ${t.content}`)].join('\n'),
      );
    if (p.files.length) x.push(`## Files edited in that session\n\n${p.files.slice(0, 60).map((f) => `- ${f}`).join('\n')}${p.files.length > 60 ? `\n- …and ${p.files.length - 60} more` : ''}`);
    return x.join('\n\n');
  };
  const exchange = (e: Exchange, i: number, userMax: number, asstMax: number) =>
    `### Exchange ${i + 1}\n\n**User:**\n${cut(e.user, userMax)}\n\n**Claude:**\n${e.assistant ? cut(e.assistant, asstMax) : '(no written reply; it worked with tools)'}`;

  if (level === 'overview') {
    parts.push(`## Original goal\n\n${cut(ex[0].user, 800)}`);
    const recent = ex.slice(-3).filter((e) => e !== ex[0]);
    if (recent.length) parts.push(`## Latest requests\n\n${recent.map((e) => `- ${cut(e.user.replace(/\s+/g, ' '), 400)}`).join('\n')}`);
    const lastReply = [...ex].reverse().find((e) => e.assistant)?.assistant;
    if (lastReply) parts.push(`## Claude's last reply\n\n${cut(lastReply, 2000)}`);
    const x = extras();
    if (x) parts.push(x);
  } else if (level === 'balanced') {
    const FULL = 3;
    const head = ex.slice(0, Math.max(0, ex.length - FULL));
    const tail = ex.slice(-FULL);
    // Keep the start and the most recent condensed exchanges if the session is very long.
    const MAX_CONDENSED = 40;
    const condensed = head.length > MAX_CONDENSED ? [...head.slice(0, 5), null, ...head.slice(-(MAX_CONDENSED - 5))] : head;
    if (condensed.length)
      parts.push(
        '## Earlier in the session (condensed)\n\n' +
          condensed
            .map((e) =>
              e === null
                ? `_…${head.length - MAX_CONDENSED} more exchanges omitted…_`
                : `- **User:** ${cut(e.user.replace(/\s+/g, ' '), 300)}\n  **Claude:** ${e.assistant ? cut(e.assistant.replace(/\s+/g, ' '), 260) : '(worked with tools)'}`,
            )
            .join('\n'),
      );
    parts.push(`## Latest exchanges (in full)\n\n${tail.map((e, i) => exchange(e, ex.length - tail.length + i, 6000, 8000)).join('\n\n')}`);
    const x = extras();
    if (x) parts.push(x);
  } else {
    // Deep: everything, word for word, up to a hard cap (oldest dropped first, the opening kept).
    const CAP = 320_000;
    const blocks = ex.map((e, i) => exchange(e, i, 40_000, 40_000));
    let total = blocks.reduce((n, b) => n + b.length, 0);
    let dropped = 0;
    while (total > CAP && blocks.length - dropped > 2) {
      total -= blocks[1 + dropped].length;
      dropped++;
    }
    const kept = dropped ? [blocks[0], `_…${dropped} earlier exchanges omitted to stay within size…_`, ...blocks.slice(1 + dropped)] : blocks;
    parts.push(`## The conversation\n\n${kept.join('\n\n')}`);
    const x = extras();
    if (x) parts.push(x);
  }

  const { text, count } = maskSecrets(parts.join('\n\n'));
  return { level, text, tokens: estTokens(text), masked: count, exchanges: ex.length };
}

/** Mask things that look like credentials before anything leaves the machine. */
export function maskSecrets(text: string): { text: string; count: number } {
  let count = 0;
  const rules: RegExp[] = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    /\bsk-[A-Za-z0-9_-]{20,}\b/g, // Anthropic / OpenAI style keys
    /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{35}\b/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWTs
    /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/g, // passwords in connection strings
  ];
  let out = text;
  for (const r of rules)
    out = out.replace(r, () => {
      count++;
      return '[secret removed]';
    });
  // KEY=value / "password": "value" style assignments
  out = out.replace(
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)(\s*[:=]\s*["']?)([^\s"'`]{6,})/gi,
    (_m, k, sepr) => {
      count++;
      return `${k}${sepr}[secret removed]`;
    },
  );
  return { text: out, count };
}

export function timeAgo(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
