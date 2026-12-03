// QuotaPool relay: a Cloudflare Worker plus one Durable Object per session.
//
// - GET  /health         -> { ok, service, version }
// - POST /sessions       -> creates a session and returns one random token per side
// - GET  /s/:sid (ws)    -> checks the token, then joins the session's room
//
// Nothing to configure: no secrets, no database. Each room stores the hashes of its
// own two tokens. The room only pairs the two sockets and forwards binary frames it
// cannot read (they are end-to-end encrypted with a key that never reaches the relay).
//
// Limits are OFF unless you set them (only useful for a relay you open to the public).
// Set them as variables in the Cloudflare dashboard or wrangler.toml:
//   MAX_ACTIVE_SESSIONS        sessions open at once; then 503 "This relay is full"
//   MAX_SESSIONS_PER_IP_HOUR   new sessions per network per hour; then 429
//   MAX_SESSION_MINUTES        longest session (default 480)

import { DurableObject } from 'cloudflare:workers';

const VERSION = 3;

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  LIMITS: DurableObjectNamespace<Limits>;
  MAX_SESSION_MINUTES?: string;
  MAX_ACTIVE_SESSIONS?: string;
  MAX_SESSIONS_PER_IP_HOUR?: string;
}

type Role = 'sharer' | 'recipient';
const ROLES: Role[] = ['sharer', 'recipient'];
const enc = new TextEncoder();
/** A room nobody is connected to is closed after this long (frees its slot). */
const IDLE_MS = 10 * 60_000;
/** After a side leaves on purpose, the other gets this long to finish. */
const BYE_GRACE_MS = 30_000;
/** A recipient window that pinged within this long still owns the session. */
const IN_USE_MS = 70_000;

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...cors } });
}

function b64url(b: ArrayBuffer | Uint8Array): string {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = '';
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(24)));
const sha256 = async (s: string) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const num = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
/** A limit that is set, or 0 = no limit. */
const limit = (v: string | undefined) => (v && Number(v) > 0 ? Math.floor(Number(v)) : 0);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, service: 'quotapool-relay', version: VERSION });
    }

    if (url.pathname === '/sessions' && req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as { minutes?: number };
      const minutes = Math.min(num(env.MAX_SESSION_MINUTES, 480), Math.max(5, Math.floor(body.minutes || 120)));
      const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const exp = Date.now() + minutes * 60_000;

      // Only a relay with limits set counts sessions (an unlimited one never touches the counter).
      const lim = { maxActive: limit(env.MAX_ACTIVE_SESSIONS), perIpHour: limit(env.MAX_SESSIONS_PER_IP_HOUR) };
      const counted = lim.maxActive > 0 || lim.perIpHour > 0;
      if (counted) {
        const limits = env.LIMITS.get(env.LIMITS.idFromName('global'));
        const verdict = await limits.reserve(sid, exp, req.headers.get('cf-connecting-ip') || 'unknown', lim);
        if (verdict === 'busy')
          return json({ error: 'busy', message: 'This relay is full right now. Try again in a few minutes, or use another relay.' }, 503);
        if (verdict === 'rate')
          return json({ error: 'rate_limited', message: 'Too many sessions started from your network in the last hour. Try again later.' }, 429);
      }

      const sharerToken = randomToken();
      const recipientToken = randomToken();
      const room = env.ROOMS.get(env.ROOMS.idFromName(sid));
      await room.init(sid, exp, counted, { sharer: await sha256(sharerToken), recipient: await sha256(recipientToken) });
      return json({ sid, exp, sharerToken, recipientToken });
    }

    const m = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{10,64})$/);
    if (m) {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'expected websocket' }, 426);
      const role = url.searchParams.get('role') as Role;
      if (!ROLES.includes(role)) return json({ error: 'bad role' }, 400);
      return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
    }

    return json({ error: 'not found' }, 404);
  },
};

/** One per session: pairs the two sockets and forwards encrypted frames. */
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalives are answered without waking the object (and are not billed).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async init(sid: string, exp: number, counted: boolean, hashes: Record<Role, string>): Promise<void> {
    await this.ctx.storage.put({ sid, exp, counted, hashes });
    // Nobody joins within the idle window: close it and free the slot.
    await this.ctx.storage.setAlarm(Math.min(exp, Date.now() + IDLE_MS));
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const role = url.searchParams.get('role') as Role;
    const token = url.searchParams.get('token') || '';
    const [exp, hashes, ended] = await Promise.all([
      this.ctx.storage.get<number>('exp'),
      this.ctx.storage.get<Record<Role, string>>('hashes'),
      this.ctx.storage.get<boolean>('ended'),
    ]);
    if (ended) return new Response('session ended', { status: 410 });
    if (!exp || !hashes || exp < Date.now()) return new Response('unknown or expired session', { status: 401 });
    if (!sameString(await sha256(token), hashes[role])) return new Response('invalid token', { status: 401 });

    // One recipient window per session. A recipient says which window it is (cid): the
    // same one reconnecting replaces its old socket; another one is turned away while the
    // first is still alive (its keepalive pings within IN_USE_MS). A recipient without a
    // cid (older extension) keeps the old behaviour.
    const cid = (url.searchParams.get('cid') || '').slice(0, 64);
    if (role === 'recipient' && cid) {
      const others = this.live(role).filter((w) => {
        const a = w.deserializeAttachment() as { cid?: string } | null;
        return a?.cid && a.cid !== cid;
      });
      const alive = others.some((w) => {
        const a = w.deserializeAttachment() as { at?: number };
        const pong = this.ctx.getWebSocketAutoResponseTimestamp(w)?.getTime() ?? 0;
        return Date.now() - Math.max(a.at ?? 0, pong) < IN_USE_MS;
      });
      if (alive) {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();
        server.close(4009, 'This invite is already in use in another window or on another computer');
        return new Response(null, { status: 101, webSocket: client });
      }
      // The other window went quiet: tell the sharer it left, then this one takes over.
      if (others.length)
        for (const s of this.live(this.other(role)))
          try {
            s.send(JSON.stringify({ t: 'peer', online: false }));
          } catch {}
    }

    // A reconnect replaces the old socket for the same role.
    for (const old of this.ctx.getWebSockets(role)) {
      try {
        old.close(4001, 'replaced by a new connection');
      } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, cid: cid || undefined, at: Date.now() });
    await this.ctx.storage.setAlarm(exp);

    const other = this.other(role);
    server.send(JSON.stringify({ t: 'peer', online: this.live(other).length > 0 }));
    for (const ws of this.live(other)) ws.send(JSON.stringify({ t: 'peer', online: true }));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string): Promise<void> {
    if (typeof msg === 'string') return; // only "ping" is expected and that is auto-answered
    const { role } = ws.deserializeAttachment() as { role: Role };
    for (const peer of this.live(this.other(role))) {
      try {
        peer.send(msg);
      } catch {}
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const { role } = ws.deserializeAttachment() as { role: Role };
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {}
    if (this.live(role).filter((x) => x !== ws).length === 0) {
      for (const peer of this.live(this.other(role))) {
        try {
          peer.send(JSON.stringify({ t: 'peer', online: false }));
        } catch {}
      }
    }
    const exp = (await this.ctx.storage.get<number>('exp')) ?? Date.now();
    const anyoneLeft = this.ctx.getWebSockets().some((x) => x !== ws && x.readyState === WebSocket.OPEN);
    // "bye" = the side ended the session on purpose: give the other a moment, then free the slot.
    if (code === 1000 && reason === 'bye') await this.ctx.storage.setAlarm(Math.min(exp, Date.now() + BYE_GRACE_MS));
    else if (!anyoneLeft) await this.ctx.storage.setAlarm(Math.min(exp, Date.now() + IDLE_MS));
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, 'error');
  }

  /** Expired, ended or abandoned: close everything, free the slot and remember it ended. */
  async alarm(): Promise<void> {
    const exp = (await this.ctx.storage.get<number>('exp')) ?? 0;
    const open = this.ctx.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN);
    // Both sides still here after a "bye" grace (e.g. one reconnected): keep going.
    if (Date.now() < exp && open.length === 2) {
      await this.ctx.storage.setAlarm(exp);
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4000, Date.now() >= exp ? 'session expired' : 'session ended');
      } catch {}
    }
    const sid = await this.ctx.storage.get<string>('sid');
    const counted = await this.ctx.storage.get<boolean>('counted');
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put('ended', true);
    if (sid && counted) await this.env.LIMITS.get(this.env.LIMITS.idFromName('global')).release(sid);
  }

  private other(role: Role): Role {
    return role === 'sharer' ? 'recipient' : 'sharer';
  }

  private live(role: Role): WebSocket[] {
    return this.ctx.getWebSockets(role).filter((w) => w.readyState === WebSocket.OPEN);
  }
}

/** A single instance that counts open sessions and recent session starts per IP. */
export class Limits extends DurableObject<Env> {
  private active = new Map<string, number>(); // sid -> exp
  private starts = new Map<string, number[]>(); // ip hash -> start times (memory only)

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.active = new Map(Object.entries((await ctx.storage.get<Record<string, number>>('active')) ?? {}));
    });
  }

  async reserve(sid: string, exp: number, ip: string, lim: { maxActive: number; perIpHour: number }): Promise<'ok' | 'busy' | 'rate'> {
    const now = Date.now();
    for (const [k, e] of this.active) if (e < now) this.active.delete(k);
    if (lim.maxActive && this.active.size >= lim.maxActive) return 'busy';

    const key = await sha256(ip);
    const recent = (this.starts.get(key) ?? []).filter((t) => t > now - 3_600_000);
    if (lim.perIpHour && recent.length >= lim.perIpHour) return 'rate';
    recent.push(now);
    this.starts.set(key, recent);
    if (this.starts.size > 5000) this.starts.clear();

    this.active.set(sid, exp);
    await this.save();
    return 'ok';
  }

  async release(sid: string): Promise<void> {
    if (this.active.delete(sid)) await this.save();
  }

  private save(): Promise<void> {
    return this.ctx.storage.put('active', Object.fromEntries(this.active));
  }
}
