// Tests "Create my relay" (extension/src/cloudflare.ts) without VS Code.
//
//   node dist/relay-setup-test.mjs            fake wrangler: retries, login codes, cancel, errors
//   REAL=1 node dist/relay-setup-test.mjs     + installs the real wrangler from npm and starts a
//                                              real Cloudflare device login (logged out, then cancelled)
//   DEPLOY=1 ...                              + deploys a throwaway relay with your own wrangler
//                                              login, checks it answers, then deletes it

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { atLeast, createRelay, CreatorHooks, LoginCode, parseDeviceCode, removeTool, SetupError, WRANGLER_VERSION } from '../extension/src/cloudflare';

let failed = 0;
function check(name: string, ok: unknown, detail = ''): void {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}

interface Seen {
  steps: string[];
  codes: LoginCode[];
  opened: string[];
  logs: string[];
}
function hooks(seen: Seen, onCode?: (c: LoginCode) => void): CreatorHooks {
  return {
    step: (id, state, text) => seen.steps.push(`${id}:${state}${text ? `:${text}` : ''}`),
    log: (l) => seen.logs.push(l),
    loginCode: (c) => {
      if (c) {
        seen.codes.push(c);
        onCode?.(c);
      }
    },
    openUrl: (u) => seen.opened.push(u),
    pickAccount: async (a) => a[0],
  };
}
const FAST = { backoffMs: [50, 50, 50], subdomainPollMs: 50, livePollMs: 20, liveWaitMs: 2000 };

async function fake(scenario: string, o: { loggedIn?: boolean; liveAfter?: number; abortOnCode?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qp-relay-test-'));
  const state = join(dir, 'state.json');
  await writeFile(state, JSON.stringify({ loggedIn: !!o.loggedIn }));
  await writeFile(join(dir, 'worker.js'), 'export default {}');
  process.env.FAKE_SCENARIO = scenario;
  process.env.FAKE_STATE = state;
  const seen: Seen = { steps: [], codes: [], opened: [], logs: [] };
  const ac = new AbortController();
  let polls = 0;
  // Mock Cloudflare API: "nosub" accounts have no workers.dev name until one is PUT.
  const api: string[] = [];
  const server = createServer((req, res) => {
    const st = JSON.parse(readFileSync(state, 'utf8'));
    api.push(`${req.method} ${req.url}`);
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== 'Bearer fake-token') return send(403, { success: false, errors: [{ code: 10000, message: 'auth' }] });
    if (req.method === 'GET' && /\/workers\/subdomain$/.test(req.url!))
      return scenario === 'nosub' && !st.sub
        ? send(404, { success: false, errors: [{ code: 10007, message: 'no subdomain' }] })
        : send(200, { success: true, result: { subdomain: 'me' } });
    if (req.method === 'GET' && /\/workers\/subdomains\//.test(req.url!)) return send(404, { success: false, errors: [{ code: 10032, message: 'available' }] });
    if (req.method === 'PUT') {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        st.sub = JSON.parse(body).subdomain;
        writeFileSync(state, JSON.stringify(st));
        send(200, { success: true, result: { subdomain: st.sub } });
      });
      return;
    }
    send(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const t0 = Date.now();
  let result: string | undefined;
  let error: SetupError | undefined;
  try {
    result = await createRelay({
      storageDir: dir,
      workerJs: join(dir, 'worker.js'),
      signal: ac.signal,
      hooks: hooks(seen, () => o.abortOnCode && setTimeout(() => ac.abort(), 200)),
      isLive: async () => ++polls > (o.liveAfter ?? 0),
      wranglerCmd: [process.execPath, resolve('test/fake-wrangler.mjs')],
      apiBase,
      timing: FAST,
    });
  } catch (e) {
    error = e as SetupError;
  }
  server.close();
  const calls = JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(state)},'utf8'))`]).toString());
  await rm(dir, { recursive: true, force: true });
  return { result, error, seen, calls, api, ms: Date.now() - t0 };
}

async function fakeTests(): Promise<void> {
  const url = 'https://quotapool-relay.me.workers.dev';

  check('device code is parsed from wrangler output', (() => {
    const c = parseDeviceCode('please visit:\n\n  https://dash.cloudflare.com/oauth2/device/verify\n\nand enter the code:\n\n  kQVpdjvk\n\nYou have 5 minutes');
    return c?.code === 'kQVpdjvk' && c.url === 'https://dash.cloudflare.com/oauth2/device/verify?user_code=kQVpdjvk';
  })());
  check('Node.js version check (wrangler needs 22.12+)', atLeast('v22.12.0', 'v22.12.0') && atLeast('v24.1.0', 'v22.12.0') && !atLeast('v22.11.9', 'v22.12.0') && !atLeast('v20.18.0', 'v22.12.0'));
  check('a login link on another site is ignored', parseDeviceCode('https://evil.example/oauth2/device/verify\nand enter the code:\n  abcd1234\n') === null);

  let r = await fake('ok', { liveAfter: 2 });
  check('logged out: device login, deploy, live', r.result === url, r.error?.message);
  check('the Cloudflare page is opened with the code filled in', r.seen.opened[0]?.endsWith('?user_code=CODE1xyz'), r.seen.opened[0]);
  check('the code is shown on screen', r.seen.codes[0]?.code === 'CODE1xyz');
  check('every step finishes', ['node', 'tool', 'login', 'deploy', 'live'].every((s) => r.seen.steps.includes(`${s}:done`) || r.seen.steps.some((x) => x.startsWith(`${s}:done`))));

  r = await fake('ok', { loggedIn: true });
  check('already logged in: no login page', r.result === url && r.seen.codes.length === 0 && !r.calls.login);

  r = await fake('transient');
  check('network errors are retried (whoami x2, deploy x1)', r.result === url && r.calls.whoami >= 3 && r.calls.deploy === 2, JSON.stringify(r.calls));
  check('retries are shown to the user', r.seen.steps.some((s) => /Trying again/.test(s)));

  r = await fake('expired');
  check('an expired code gets a fresh one by itself', r.result === url && r.seen.codes.length === 2 && r.seen.codes[1].code === 'CODE2xyz', r.error?.message);

  r = await fake('nodevice');
  check('device login unavailable: classic browser login takes over by itself', r.result === url && r.calls.classic === 1 && r.seen.opened[0]?.startsWith('https://dash.cloudflare.com/oauth2/auth?'), r.error?.message ?? JSON.stringify(r.calls));
  check('no token is asked for on the normal path', !r.seen.steps.some((x) => /token/i.test(x)));

  r = await fake('denied');
  check('declined login: clear error with Try again', r.error?.message.includes('declined') && r.error.action?.retry === true, r.error?.message);

  r = await fake('nosub', { loggedIn: true });
  const put = r.api.find((x) => x.startsWith('PUT '));
  check('new account: a workers.dev name is created automatically (nothing to pick)', r.result === url && !!put && r.calls.deploy === 1 && r.seen.opened.length === 0, r.error?.message ?? JSON.stringify(r.api));
  check('the name is random, not personal', /^quotapool-[0-9a-f]{6}$/.test(String(r.calls.sub)), String(r.calls.sub));

  r = await fake('subdomain', { loggedIn: true });
  check('no workers.dev name yet: page opens once, deploy continues by itself', r.result === url && r.calls.deploy === 3 && r.seen.opened.filter((u) => u.includes('/workers-and-pages')).length === 1, JSON.stringify(r.calls));

  r = await fake('reauth', { loggedIn: true });
  check('expired saved login: logs in again and deploys', r.result === url && r.calls.login === 1 && r.calls.deploy === 2, r.error?.message);

  r = await fake('broken', { loggedIn: true });
  check('a real deploy error is not retried and is explained', r.error && r.calls.deploy === 1 && /size limits/.test(r.error.message), r.error?.message);

  r = await fake('cancel', { abortOnCode: true });
  check('Cancel during login stops right away', r.error?.kind === 'cancelled' && r.ms < 3000, `${r.ms} ms`);

  r = await fake('ok', { loggedIn: true, liveAfter: 1e9 });
  check('relay never answers: error after the wait, with Try again', /not reachable yet/.test(r.error?.message ?? '') && r.error?.action?.retry, r.error?.message);
}

async function realTests(): Promise<void> {
  const storage = await mkdtemp(join(tmpdir(), 'qp-relay-real-'));
  const worker = resolve('extension/dist/relay/worker.js');
  const isLive = async (u: string) => {
    try {
      const r = await fetch(`${u}/health`, { signal: AbortSignal.timeout(5000) });
      return ((await r.json()) as { service?: string }).service === 'quotapool-relay';
    } catch {
      return false;
    }
  };

  // Logged out (a throwaway wrangler config dir): installs wrangler, then a real device login.
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(storage, 'no-login');
  const seen: Seen = { steps: [], codes: [], opened: [], logs: [] };
  const ac = new AbortController();
  const t0 = Date.now();
  let err: SetupError | undefined;
  // Forces the private Node.js download, as for someone with no (or too old) Node.js.
  await createRelay({ storageDir: storage, workerJs: worker, signal: ac.signal, isLive, forceNodeDownload: true, hooks: hooks(seen, () => setTimeout(() => ac.abort(), 500)) }).catch(
    (e) => (err = e),
  );
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  const installed = seen.steps.some((s) => s.startsWith('tool:done'));
  check(`real: wrangler ${WRANGLER_VERSION} installed from npm`, installed, `${Math.round((Date.now() - t0) / 1000)}s`);
  check('real: Cloudflare gives a device code (no localhost)', seen.codes[0] && /^https:\/\/dash\.cloudflare\.com\/oauth2\/device\/verify\?user_code=/.test(seen.codes[0].url), seen.codes[0]?.url);
  check('real: Cancel stops the login', err?.kind === 'cancelled', err?.message);
  const nodeStep = seen.steps.find((x) => x.startsWith('node:done'));
  check('real: Node.js missing/too old: a private copy is downloaded and verified', /private copy/.test(nodeStep ?? ''), nodeStep);
  check('real: wrangler installs and runs on that Node.js', installed && seen.codes.length > 0);
  await removeTool(storage);
  check('real: the private Node.js and wrangler are removed afterwards', !existsSync(join(storage, 'node')) && !existsSync(join(storage, 'wrangler')));

  if (process.env.DEPLOY) {
    const name = `quotapool-selftest-${Date.now().toString(36)}`;
    const s2: Seen = { steps: [], codes: [], opened: [], logs: [] };
    const t1 = Date.now();
    let url: string | undefined;
    let e2: Error | undefined;
    try {
      url = await createRelay({
        storageDir: storage,
        workerJs: worker,
        workerName: name,
        signal: new AbortController().signal,
        isLive,
        hooks: { ...hooks(s2), loginCode: (c) => { if (c) throw new Error('not logged in to wrangler on this machine'); } },
      });
    } catch (e) {
      e2 = e as Error;
    }
    check('real: deploys to your account and answers /health', url && (await isLive(url)), `${url ?? e2?.message} in ${Math.round((Date.now() - t1) / 1000)}s`);
    if (!url) console.log(s2.logs.slice(-15).join('\n'));
    // Clean up the throwaway worker.
    try {
      const wrangler = join(storage, 'wrangler', WRANGLER_VERSION, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
      const acct = s2.steps.find((x) => x.startsWith('login:done'));
      execFileSync(process.execPath, [wrangler, 'delete', '--name', name, '--force'], { stdio: 'pipe', env: { ...process.env, CI: '1' } });
      check('real: throwaway relay deleted', true, `${name} ${acct ?? ''}`);
    } catch (e) {
      check('real: throwaway relay deleted', false, `delete ${name} by hand: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  await rm(storage, { recursive: true, force: true });
}

await fakeTests();
if (process.env.REAL || process.env.DEPLOY) await realTests();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
