// UI preview without VS Code: starts the relay (wrangler dev) and a mock sharer
// agent, then serves the real webview bundle with a stub in place of the VS Code host.
//   node scripts/preview.mjs   ->  http://localhost:5299
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const PORT = Number(process.env.PORT || 5299);
const RELAY = 'http://127.0.0.1:8787';
const inviteFile = join(tmpdir(), `qp-preview-invite-${process.pid}.txt`);
const procs = [];
const kill = () => procs.forEach((p) => p.kill('SIGINT'));
process.on('exit', kill);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

const relay = spawn(process.execPath, [join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev', '--port', '8787', '--ip', '127.0.0.1'], { cwd: 'relay', stdio: 'inherit' });
procs.push(relay);
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${RELAY}/health`)).ok) break;
  } catch {}
  if (i > 120) throw new Error('relay did not start');
  await new Promise((r) => setTimeout(r, 500));
}
// PREVIEW_SHARE=20 previews a share of the 5-hour limit (each mock task uses 3%) instead of $2.
const share = process.env.PREVIEW_SHARE;
const agentArgs = ['dist/agent.mjs', 'share', '--relay', RELAY, '--minutes', '60', ...(share ? ['--share', share] : ['--budget', '2']), '--invite-file', inviteFile, '--name', 'Rahul'];
if (process.env.PREVIEW_REAL !== '1') agentArgs.push('--mock');
const mockPlan = share ? { CLS_MOCK_PLAN: process.env.CLS_MOCK_PLAN || '30', CLS_MOCK_PLAN_STEP: process.env.CLS_MOCK_PLAN_STEP || '3' } : {};
procs.push(spawn('node', agentArgs, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...mockPlan, CLS_MOCK_COST: process.env.CLS_MOCK_COST || '0.35', CLS_MOCK_MODELS: '1' } }));

const demo = zipSync({
  'README.md': strToU8('# Demo project\n'),
  'src/index.js': strToU8('export const add = (a, b) => a + b;\n'),
});

const stub = `
const host = { pending: [], applied: [], auto: true };
const toPage = (m) => window.postMessage(m, '*');
window.acquireVsCodeApi = () => ({
  getState: () => null,
  setState: () => {},
  postMessage: async (m) => {
    console.log('[host] <-', m.type);
    // Step 1, like the extension: ask for the invite (pre-filled here), then the session options.
    if (m.type === 'ready') { toPage({ type: 'askInvite', relay: '${RELAY}', invite: '' }); return; }
    if (m.type === 'checkInvite' || m.type === 'switchRelay') {
      const real = await (await fetch('/invite')).text();
      if (m.text.trim() !== real.trim()) { toPage({ type: 'inviteResult', ok: false, message: m.text.trim().startsWith('http') ? "That's a relay URL, not an invite. Paste the invite (it starts with qp1_)." : "That doesn't look like an invite. It's the long code starting with qp1_ that the sharer copied." }); return; }
      toPage({ type: 'inviteResult', ok: true });
      toPage({ type: 'init', invite: await (await fetch('/invite')).text(), folders: ['demo-project'], p2p: true,
        level: 'balanced', myName: 'Ansh', sharerName: 'Rahul',
        levels: [
          { id: 'overview', label: 'Overview', hint: 'Goal, latest requests and the last reply' },
          { id: 'balanced', label: 'Balanced', hint: 'Every request and reply, condensed; the latest exchanges in full' },
          { id: 'deep', label: 'Deep', hint: 'Every request and reply word for word (high token usage)' },
        ] });
      toPage({ type: 'sessions', folder: 0, sessions: [
        { id: 's1', title: 'Fix BigQuery report cursors', ago: '25 min ago', prompts: 32 },
        { id: 's2', title: 'Add refund report endpoint', ago: '2 d ago', prompts: 14 },
      ] });
    }
    if (m.type === 'pickSession') toPage({ type: 'ctxInfo', id: m.id, exchanges: 32, files: 33, levels: [
      { level: 'overview', tokens: 1340, masked: 0 }, { level: 'balanced', tokens: 5453, masked: 0 }, { level: 'deep', tokens: 21468, masked: 2 } ] });
    if (m.type === 'join') toPage({ type: 'joined', share: !!m.share, folderName: m.share ? 'demo-project' : '',
      context: m.ctxId ? { title: 'Fix BigQuery report cursors', level: m.ctxLevel, text: '# Context (demo)\\n\\nThe user was fixing report cursors.', tokens: 5453, masked: 0 } : undefined });
    if (m.type === 'needSnapshot') toPage({ type: 'snapshot', zip: new Uint8Array(await (await fetch('/snapshot.zip')).arrayBuffer()), files: 2, skipped: 0 });
    if (m.type === 'prepareDelta') toPage({ type: 'delta', reqId: m.reqId, zip: new Uint8Array(), deletes: [], changed: 0 });
    // Like the extension host: auto-apply (default on) moves files to "applied", each undoable.
    const show = () => toPage({ type: 'pending', files: host.pending, applied: host.applied });
    const applyNow = (auto) => {
      const paths = host.pending.map((f) => f.path);
      for (const f of host.pending) if (!host.applied.some((a) => a.path === f.path)) host.applied.push({ path: f.path, op: f.op, created: f.path === 'MOCK_OUTPUT.md' });
      host.pending = []; show();
      if (paths.length) toPage({ type: 'applied', count: paths.length, paths, auto });
    };
    if (m.type === 'patch') { host.pending = m.files.map((f) => ({ path: f.path, op: f.op, size: f.size || 0 })); show(); if (host.auto) applyNow(true); }
    if (m.type === 'apply') applyNow(false);
    if (m.type === 'discard') { host.pending = []; show(); }
    if (m.type === 'setAutoApply') { host.auto = m.on; if (m.on) applyNow(true); }
    if (m.type === 'undo') { const n = m.paths ? m.paths.length : host.applied.length; host.applied = m.paths ? host.applied.filter((a) => !m.paths.includes(a.path)) : []; show(); toPage({ type: 'undone', count: n }); }
  },
});`;

const theme = `:root{--vscode-font-family:-apple-system,system-ui,sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Menlo,monospace;
--vscode-foreground:#cccccc;--vscode-editor-background:#1e1e1e;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#3c3c3c;
--vscode-button-foreground:#fff;--vscode-button-background:#0e639c;--vscode-button-hoverBackground:#1177bb;--vscode-button-secondaryForeground:#ccc;
--vscode-button-secondaryBackground:#3a3d41;--vscode-input-background:#2a2a2a;--vscode-input-foreground:#ccc;--vscode-textCodeBlock-background:#2b2b2b;
--vscode-textLink-foreground:#3794ff;--vscode-focusBorder:#007fd4}`;

createServer(async (req, res) => {
  try {
    if (req.url === '/invite') return res.end(await readFile(inviteFile, 'utf8'));
    if (req.url === '/snapshot.zip') return res.end(demo);
    if (req.url?.startsWith('/dist/')) {
      const f = join('extension/dist', req.url.slice(6).split('?')[0]);
      res.setHeader('content-type', f.endsWith('.css') ? 'text/css' : 'text/javascript');
      return res.end(await readFile(f));
    }
    const body = await readFile('extension/dist/body.html', 'utf8');
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Remote Claude preview</title>
<link rel="stylesheet" href="/dist/webview.css"><style>${theme}</style></head><body>${body}
<script>${stub}</script><script src="/dist/webview.js"></script></body></html>`);
  } catch (e) {
    res.statusCode = 404;
    res.end(String(e));
  }
}).listen(PORT, () => console.log(`preview at http://localhost:${PORT}`));
