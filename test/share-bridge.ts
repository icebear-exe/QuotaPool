// Preview of the "Share my Claude" panel without VS Code.
// Serves the real sharer webview; a stub acquireVsCodeApi forwards its messages
// here over HTTP (POST) and server-sent events, where a real SharerSession runs
// (mock engine unless PREVIEW_REAL=1), exactly like extension/src/share.ts.
//
//   node dist/share-bridge.mjs   (relay must be running on 127.0.0.1:8787)

import { createServer, ServerResponse } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Header, Message, b64urlDecode, b64urlEncode } from '../shared/protocol';
import { SharerSession, createRelaySession } from '../agent/src/session';

const PORT = Number(process.env.PORT || 5300);
const RELAY = process.env.RELAY || 'http://127.0.0.1:8787';
export const INVITE_FILE = join(tmpdir(), 'qp-share-preview-invite.txt');

let sse: ServerResponse | null = null;
const backlog: string[] = [];
let session: SharerSession | null = null;

function toPage(m: Record<string, unknown>): void {
  const out = { ...m } as Record<string, unknown>;
  if (out.body instanceof Uint8Array) out.body = { b64: b64urlEncode(out.body) };
  const line = `data: ${JSON.stringify(out)}\n\n`;
  if (sse) sse.write(line);
  else backlog.push(line);
}

async function onPage(m: { type: string; [k: string]: any }): Promise<void> {
  if (m.body?.b64) m.body = b64urlDecode(m.body.b64);
  switch (m.type) {
    case 'ready':
      toPage({ type: 'defaults', budget: 2, minutes: 60, relay: RELAY.replace(/^https?:\/\//, ''), p2p: true });
      toPage({ type: 'limits', loading: true });
      // Mock plan limits like a Max subscriber's (PREVIEW_PLAN=0 shows the dollar fallback).
      setTimeout(() => {
        const plan = process.env.PREVIEW_PLAN !== '0';
        toPage({
          type: 'limits',
          loading: false,
          claudeFound: true,
          limits: plan
            ? {
                available: true,
                plan: 'max',
                fiveHour: { used: 35, resetsAt: new Date(Date.now() + 2.2 * 3_600_000).toISOString() },
                weekly: { used: 88, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() },
              }
            : { available: false, plan: null },
          pointsPerTask: 1.5,
          usdPerTask: 0.4,
          learned: false,
        });
      }, 600);
      break;
    case 'start': {
      toPage({ type: 'progress', text: 'Creating the session…' });
      const rs = await createRelaySession(RELAY, Number(m.minutes));
      await writeFile(INVITE_FILE, rs.invite);
      session = await SharerSession.start(
        {
          exp: rs.exp,
          budgetUsd: Number(m.budget) || 0,
          planShare: m.mode === 'plan' ? Number(m.share) : undefined,
          sandbox: true,
          mock: process.env.PREVIEW_REAL !== '1',
          loadSdk: () => import('@anthropic-ai/claude-agent-sdk'),
          ask: async () => false,
        },
        {
          send: async (h: Header, body?: Uint8Array) => toPage({ type: 'send', h, body }),
          print: (l) => console.log(l),
          closeLink: () => toPage({ type: 'close' }),
          onUsage: (u, line) => toPage({ type: 'usage', usage: u, line }),
          onActivity: (a) => toPage({ type: 'activity', ...a }),
          onEnded: (reason) => toPage({ type: 'ended', reason }),
          onPeer: (name) => toPage({ type: 'peer', name }),
        },
      );
      toPage({
        type: 'connect',
        relay: rs.relay,
        sid: rs.sid,
        token: rs.sharerToken,
        key: rs.key,
        exp: rs.exp,
        invite: rs.invite,
        budget: Number(m.budget),
        p2p: true,
        usage: session.usage(),
      });
      break;
    }
    case 'recv':
      await session?.handle({ h: m.h, body: m.body } as Message);
      break;
    case 'copy':
      toPage({ type: 'copied' });
      break;
    case 'stopTask':
      await session?.stopTask();
      break;
    case 'extendInfo': {
      if (!session) break;
      const now = await session.limitsNow();
      const u = session.usage();
      toPage({
        type: 'extendInfo',
        mode: now.planShare ? 'plan' : 'usd',
        windowUsed: now.plan?.fiveHour?.used ?? 35,
        resetsAt: now.plan?.fiveHour?.resetsAt ?? new Date(Date.now() + 2.2 * 3_600_000).toISOString(),
        share: now.planShare ?? 0,
        used: u.plan?.used ?? 0,
        budget: now.budgetUsd,
        usedUsd: u.usedUsd,
      });
      break;
    }
    case 'extend':
      try {
        await session?.extend(Number(m.amount));
        toPage({ type: 'extended' });
      } catch (e) {
        toPage({ type: 'error', message: (e as Error).message });
      }
      break;
    case 'end':
      await session?.shutdown('the sharer ended the session');
      break;
    case 'linkLog':
      console.log('[page link]', m.text);
      break;
  }
}

const stub = `
const es = new EventSource('/events');
const dec = (s) => { const b = atob(s.replace(/-/g,'+').replace(/_/g,'/') + '==='.slice((s.length+3)%4)); const u = new Uint8Array(b.length); for (let i=0;i<b.length;i++) u[i]=b.charCodeAt(i); return u; };
const enc = (u) => { let s=''; for (let i=0;i<u.length;i+=0x8000) s+=String.fromCharCode(...u.subarray(i,i+0x8000)); return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,''); };
es.onmessage = (e) => { const m = JSON.parse(e.data); if (m.body && m.body.b64 !== undefined) m.body = dec(m.body.b64); window.postMessage(m, '*'); };
let q = Promise.resolve();
window.acquireVsCodeApi = () => ({ postMessage: (m) => {
  const out = { ...m }; if (out.body instanceof Uint8Array) out.body = { b64: enc(out.body) };
  q = q.then(() => fetch('/msg', { method: 'POST', body: JSON.stringify(out) }));
}});`;

const theme = `:root{--vscode-font-family:-apple-system,system-ui,sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Menlo,monospace;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#3c3c3c;
--vscode-button-foreground:#fff;--vscode-button-background:#0e639c;--vscode-button-hoverBackground:#1177bb;--vscode-button-secondaryForeground:#ccc;
--vscode-button-secondaryBackground:#3a3d41;--vscode-input-background:#2a2a2a;--vscode-input-foreground:#ccc;--vscode-textCodeBlock-background:#2b2b2b;
--vscode-textLink-foreground:#3794ff;--vscode-focusBorder:#007fd4}`;

createServer(async (req, res) => {
  try {
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      sse = res;
      for (const l of backlog.splice(0)) res.write(l);
      req.on('close', () => sse === res && (sse = null));
      return;
    }
    if (req.url === '/msg' && req.method === 'POST') {
      let data = '';
      for await (const c of req) data += c;
      res.end('ok');
      await onPage(JSON.parse(data)).catch((e) => toPage({ type: 'error', message: (e as Error).message }));
      return;
    }
    if (req.url?.startsWith('/dist/')) {
      const f = join('extension/dist', req.url.slice(6).split('?')[0]);
      res.setHeader('content-type', f.endsWith('.css') ? 'text/css' : 'text/javascript');
      return res.end(await readFile(f));
    }
    const body = await readFile('extension/dist/sharer.html', 'utf8');
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Share my Claude preview</title>
<link rel="stylesheet" href="/dist/webview.css"><style>${theme}</style></head><body>${body}
<script>${stub}</script><script src="/dist/sharer.js"></script></body></html>`);
  } catch (e) {
    res.statusCode = 404;
    res.end(String(e));
  }
}).listen(PORT, () => console.log(`share preview at http://localhost:${PORT}`));

process.on('SIGINT', () => {
  session?.destroySync();
  process.exit(0);
});
process.on('SIGTERM', () => {
  session?.destroySync();
  process.exit(0);
});
