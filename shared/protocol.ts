// Wire protocol shared by the sharer agent, the VS Code extension and the tests.
// Uses only standard web APIs (TextEncoder, crypto.subtle, btoa/atob) so the same
// code runs in Node 22+ and in a VS Code webview.

export const PROTOCOL_VERSION = 1;

export type Role = 'sharer' | 'recipient';

/** Something Claude did on the sharer's machine, shown live in the recipient's UI. */
export type AgentEvent =
  | { k: 'text'; text: string }
  | { k: 'tool'; tid: string; name: string; summary: string; detail?: string }
  | { k: 'tool_result'; tid: string; output: string; isError: boolean }
  | { k: 'status'; text: string };

export interface PatchFile {
  path: string;
  op: 'write' | 'delete';
  size?: number;
}

/** Token counts, as Claude Code reports them (all models, subagents included). */
export interface TokenCounts {
  input: number; // new input tokens
  output: number; // tokens Claude wrote (thinking included)
  cacheRead: number; // input served from the prompt cache (cheap)
  cacheWrite: number; // input written to the prompt cache
}

export const ZERO_TOKENS: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

export function subTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  const d = (x: number, y: number) => Math.max(0, x - y);
  return { input: d(a.input, b.input), output: d(a.output, b.output), cacheRead: d(a.cacheRead, b.cacheRead), cacheWrite: d(a.cacheWrite, b.cacheWrite) };
}

export const totalTokens = (t: TokenCounts) => t.input + t.output + t.cacheRead + t.cacheWrite;

/** 950 -> "950", 12_400 -> "12.4k", 1_230_000 -> "1.23M" */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** How much of the sharer's allocation is used. Costs are Claude Code's own estimates. */
export interface Usage {
  usedUsd: number;
  budgetUsd: number; // 0 = no limit
  tasks: number;
  lastTaskUsd: number;
  /** Model the last task actually ran on (e.g. "claude-sonnet-5-5"). */
  lastModel?: string;
  /** Tokens used in the whole session, and by the last task. */
  tokens?: TokenCounts;
  lastTaskTokens?: TokenCounts;
  /**
   * Set when the allocation is a share of the sharer's Claude plan limit (the 5-hour
   * window) instead of dollars. Points = percentage points of that window.
   */
  plan?: PlanShare;
  /** True for the per-minute updates sent while a task is still running. */
  live?: boolean;
  state: 'ok' | 'warn' | 'exhausted';
}

export interface PlanShare {
  /** Points of the 5-hour limit the sharer gave (e.g. 20 = 20% of the window). */
  share: number;
  /** Points used by this session's tasks so far. */
  used: number;
  /** Points the last task used (0 if too small to register). */
  lastTask: number;
  /** The sharer's whole 5-hour window: % used right now, and when it resets. */
  windowUsed?: number;
  resetsAt?: string;
}

/** The sharer's Claude plan limits, read from Claude Code (subscriptions only). */
export interface PlanLimits {
  available: boolean;
  /** 'pro', 'max', 'team', 'enterprise', or null for API keys. */
  plan: string | null;
  fiveHour?: { used: number; resetsAt: string | null };
  weekly?: { used: number; resetsAt: string | null };
}

/** How much of the allocation is used (0..1+), or null when there is no limit. */
export function allocationRatio(u: Usage): number | null {
  if (u.plan) return u.plan.share > 0 ? u.plan.used / u.plan.share : null;
  return u.budgetUsd > 0 ? u.usedUsd / u.budgetUsd : null;
}

/** A model the recipient may pick. `id` is a Claude Code alias; '' = the sharer's default. */
export interface ModelChoice {
  id: string;
  label: string;
  hint: string;
  /** 'latest' = an alias that always means the newest of its family; 'older' = a specific version. */
  group?: 'latest' | 'older';
}

/**
 * Models offered to the recipient. Aliases always mean the latest model of that family.
 * The allocation is in dollars, so cheaper models let the same allocation go further.
 */
export const MODEL_CHOICES: ModelChoice[] = [
  { id: '', label: 'Model: default', hint: 'Whatever model the sharer normally uses' },
  { id: 'opus', label: 'Opus', hint: 'Most capable, uses the allocation fastest' },
  { id: 'sonnet', label: 'Sonnet', hint: 'About half the cost of Opus' },
  { id: 'haiku', label: 'Haiku', hint: 'Much cheaper, for simple tasks' },
];

/**
 * Rough relative cost per task by model family (Opus = 1), from list prices.
 * Only used to estimate "tasks left" when the recipient switches models.
 */
export function modelWeight(model: string | undefined): number {
  const m = (model || '').toLowerCase();
  if (m.includes('haiku')) return 0.03;
  if (m.includes('sonnet')) return 0.5;
  if (m.includes('fable') || m.includes('mythos')) return 2;
  return 1; // opus or unknown
}

export function modelFamily(model: string | undefined): string {
  const m = (model || '').toLowerCase();
  for (const f of ['opus', 'sonnet', 'haiku', 'fable', 'mythos']) if (m.includes(f)) return f[0].toUpperCase() + f.slice(1);
  return model || '';
}

export type Header =
  | {
      t: 'hello';
      role: Role;
      v: number;
      hasWorkspace?: boolean;
      exp?: number;
      sandbox?: boolean;
      model?: string;
      usage?: Usage;
      /** Models the recipient may choose from (sharer -> recipient). */
      models?: ModelChoice[];
      /** Recipient -> sharer: false = chat only, no project is shared. */
      share?: boolean;
      /** Sharer -> recipient: the session runs in chat-only mode. */
      chatOnly?: boolean;
      /** Optional display name of whoever sends this hello. */
      name?: string;
      /**
       * Sharer -> recipient: the task Claude is working on now (null = idle). After a
       * reconnect the recipient uses it to clear a task that ended while it was offline.
       */
      busy?: string | null;
      /**
       * Recipient -> sharer: which window/app this is (kept across reconnects). The sharer
       * serves one recipient per session: a different one gets 'in_use'.
       */
      cid?: string;
    }
  | { t: 'sig'; sdp?: { type: string; sdp: string }; cand?: { candidate: string; sdpMid: string | null } }
  // Link-level delivery (shared/link.ts): "I have everything up to n". resend = please send
  // what comes after n again; want = please tell me what you have (answered with resend).
  | { t: 'ack'; n: number; resend?: boolean; want?: boolean }
  | { t: 'snapshot'; files: number } // body: zip of the project
  | { t: 'ready'; files: number; bytes: number }
  // body: zip of locally changed files (may be empty). conclude = "wrap up": the sharer
  // uses its own wrap-up instructions and ends the session after this task.
  | { t: 'prompt'; id: string; text: string; deletes: string[]; conclude?: boolean; model?: string; /** Don't show the text on the sharer's screen. */ private?: boolean }
  | { t: 'cancel'; id: string }
  // Recipient -> sharer: background from the recipient's own Claude Code session.
  | { t: 'context'; title: string; level: string; text: string; tokens: number }
  | { t: 'ev'; id: string; ev: AgentEvent }
  | { t: 'turn_done'; id: string; ok: boolean; error?: string; costUsd?: number; ms?: number; model?: string; tokens?: TokenCounts; points?: number }
  | { t: 'usage'; usage: Usage }
  | { t: 'patch'; id: string; files: PatchFile[]; skipped?: string[]; final?: boolean } // body: zip of written files
  | { t: 'error'; message: string }
  // Sharer -> recipient: the sharer started a task on its own (the hand-over written
  // when the limit is nearly used up). Events and turn_done follow with this id.
  | { t: 'auto'; id: string; text: string }
  // Sharer -> recipient: something the recipient should know (limit extended, limit reached).
  | { t: 'notice'; text: string; kind?: 'info' | 'limit' }
  // Recipient -> sharer: please end (sharer sends the final changes first).
  // Sharer -> recipient: the session is over; nothing more will follow.
  | { t: 'end'; reason: string }
  // Sharer -> recipient: this invite is already being used by another window or computer.
  | { t: 'in_use' };

export interface Message {
  h: Header;
  body?: Uint8Array;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- message encoding: [u32 headerLen][header json][body] ----------

export function encodeMessage(h: Header, body?: Uint8Array): Uint8Array {
  const hb = enc.encode(JSON.stringify(h));
  const out = new Uint8Array(4 + hb.length + (body?.length ?? 0));
  new DataView(out.buffer).setUint32(0, hb.length);
  out.set(hb, 4);
  if (body) out.set(body, 4 + hb.length);
  return out;
}

export function decodeMessage(bytes: Uint8Array): Message {
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const h = JSON.parse(dec.decode(bytes.subarray(4, 4 + len))) as Header;
  const body = bytes.length > 4 + len ? bytes.subarray(4 + len) : undefined;
  return { h, body };
}

// ---------- framing: big messages are split into frames ----------
// frame = [u8 version][u32 msgId][u32 index][u32 total][payload]

const FRAME_HEADER = 13;

export function* splitFrames(msg: Uint8Array, msgId: number, chunkSize: number): Generator<Uint8Array> {
  const total = Math.max(1, Math.ceil(msg.length / chunkSize));
  for (let i = 0; i < total; i++) {
    const part = msg.subarray(i * chunkSize, Math.min(msg.length, (i + 1) * chunkSize));
    const f = new Uint8Array(FRAME_HEADER + part.length);
    const dv = new DataView(f.buffer);
    dv.setUint8(0, PROTOCOL_VERSION);
    dv.setUint32(1, msgId);
    dv.setUint32(5, i);
    dv.setUint32(9, total);
    f.set(part, FRAME_HEADER);
    yield f;
  }
}

export class Reassembler {
  private pending = new Map<number, { total: number; got: number; parts: Uint8Array[] }>();
  /** Max bytes a single message may grow to (guards memory). */
  constructor(private maxBytes = 512 * 1024 * 1024) {}

  /** Returns the full message once its last frame arrives. */
  push(frame: Uint8Array): Uint8Array | null {
    if (frame.length < FRAME_HEADER) throw new Error('short frame');
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    if (dv.getUint8(0) !== PROTOCOL_VERSION) throw new Error('protocol version mismatch');
    const id = dv.getUint32(1);
    const idx = dv.getUint32(5);
    const total = dv.getUint32(9);
    const payload = frame.subarray(FRAME_HEADER);
    if (total === 1) return payload;
    let p = this.pending.get(id);
    // A different message under the same id: the old one was cut off and never finished.
    if (p && p.total !== total) p = undefined;
    if (!p) {
      if (total > 1_000_000) throw new Error('too many frames');
      p = { total, got: 0, parts: new Array(total) };
      this.pending.set(id, p);
      // Keep only a few unfinished messages around (cut-off uploads would pile up).
      if (this.pending.size > 8) this.pending.delete(this.pending.keys().next().value!);
    }
    if (idx >= p.total || p.parts[idx]) return null;
    p.parts[idx] = payload.slice();
    p.got++;
    if (p.got < p.total) return null;
    this.pending.delete(id);
    const size = p.parts.reduce((n, x) => n + x.length, 0);
    if (size > this.maxBytes) throw new Error('message too large');
    const out = new Uint8Array(size);
    let off = 0;
    for (const x of p.parts) {
      out.set(x, off);
      off += x.length;
    }
    return out;
  }
}

// ---------- end-to-end encryption for anything that passes through the relay ----------
// The relay never sees the key: it lives only in the invite, which is shared out of band.

export async function importKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

export async function open(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const iv = data.slice(0, 12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data.subarray(12) as BufferSource);
  return new Uint8Array(pt);
}

// ---------- invite ----------

export interface Invite {
  relay: string; // https://relay.example.workers.dev
  sid: string; // session id
  token: string; // recipient token signed by the relay
  key: string; // base64url AES key (never sent to the relay)
  exp: number; // unix ms
  name?: string; // the sharer's display name (optional)
}

/** A display name safe to show anywhere: one line, no control characters, at most 32 characters. */
export function cleanName(s: unknown): string {
  return typeof s === 'string'
    ? s
        .replace(/[\u0000-\u001f\u007f<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 32)
    : '';
}

const INVITE_PREFIX = 'qp1_';

export function encodeInvite(i: Invite): string {
  return INVITE_PREFIX + b64urlEncode(enc.encode(JSON.stringify(i)));
}

export function decodeInvite(s: string): Invite {
  const v = s.trim();
  // "cls1_" = invites made before the rename to QuotaPool.
  const prefix = [INVITE_PREFIX, 'cls1_'].find((p) => v.startsWith(p));
  if (!prefix) throw new Error('Not a QuotaPool invite');
  const i = JSON.parse(dec.decode(b64urlDecode(v.slice(prefix.length)))) as Invite;
  if (!i.relay || !i.sid || !i.token || !i.key || !i.exp) throw new Error('Invite is incomplete');
  return i;
}

export function b64urlEncode(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

/** Reject zip entry paths that could escape the target folder. */
export function isSafeRelativePath(p: string): boolean {
  if (!p || p.length > 4096) return false;
  if (p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) return false;
  if (p.includes('\0')) return false;
  const parts = p.split(/[\\/]/);
  return parts.every((x) => x !== '..' && x !== '');
}

// ---------- zip: more than 65,535 files ----------
// fflate writes the file count in 16 bits, so a zip of a bigger project lists only
// (count % 65536) files. Add the standard ZIP64 end records, which carry the full count;
// fflate's unzip (any version) reads them.

export function withZip64(zip: Uint8Array, count: number): Uint8Array {
  if (count < 0xffff) return zip;
  const e = zip.length - 22; // fflate writes no zip comment
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  if (e < 0 || dv.getUint32(e, true) !== 0x06054b50) return zip;
  const cdSize = dv.getUint32(e + 12, true);
  const cdOff = dv.getUint32(e + 16, true);
  const out = new Uint8Array(e + 56 + 20 + 22);
  out.set(zip.subarray(0, e));
  const o = new DataView(out.buffer);
  const big = (at: number, v: number) => o.setBigUint64(at, BigInt(v), true);
  // ZIP64 end of central directory record
  o.setUint32(e, 0x06064b50, true);
  big(e + 4, 44);
  o.setUint16(e + 12, 45, true);
  o.setUint16(e + 14, 45, true);
  big(e + 24, count);
  big(e + 32, count);
  big(e + 40, cdSize);
  big(e + 48, cdOff);
  // ZIP64 locator
  const l = e + 56;
  o.setUint32(l, 0x07064b50, true);
  big(l + 8, e);
  o.setUint32(l + 16, 1, true);
  // classic end record, counts marked "see ZIP64"
  const c = l + 20;
  o.setUint32(c, 0x06054b50, true);
  o.setUint16(c + 8, 0xffff, true);
  o.setUint16(c + 10, 0xffff, true);
  o.setUint32(c + 12, cdSize, true);
  o.setUint32(c + 16, cdOff, true);
  return out;
}

/** "fix the login bug" -> "f** t** l**** b**": enough to see there's a message, not what it says. */
export function maskText(text: string): string {
  return text.replace(/[\p{L}\p{N}_]+/gu, (w) => w[0] + '*'.repeat(Math.min(w.length - 1, 8)));
}
