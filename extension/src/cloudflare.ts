// Creates a QuotaPool relay on the user's own Cloudflare account, using Cloudflare's tool
// (wrangler). No VS Code here, so the whole flow can be tested with plain Node.
//
// What makes it robust:
// - wrangler is installed once into the extension's storage (npm, with retries), not
//   fetched by `npx` on every call (that looked like an endless spinner on slow networks).
// - Login uses Cloudflare's device flow (`wrangler login --device`): a page on
//   dash.cloudflare.com and a short code. No localhost callback, so nothing can land on a
//   "not found" localhost page, and it works in SSH / WSL / containers. The browser page is
//   opened by us, and the code and link stay on screen. An expired code gets a fresh one.
// - An API token can be used instead of the login (pre-filled token page).
// - Every network step retries on transient errors with backoff; every command has a
//   timeout; Cancel stops everything at once.
// - A new account without a workers.dev name: the page opens and deploying is retried by
//   itself until the name exists.

import { ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const WRANGLER_VERSION = '4.168.0';
export const DEFAULT_WORKER_NAME = 'quotapool-relay';
export const NODE_DOWNLOAD = 'https://nodejs.org/en/download';
/** What wrangler needs (its package.json "engines"). */
export const MIN_NODE = 'v22.12.0';

/** True when version a (e.g. "v22.14.0") is at least b. */
export function atLeast(a: string, b: string): boolean {
  const pa = a.replace(/^v/, '').split('.').map(Number);
  const pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return true;
}

/** Pre-filled "create API token" page (Workers edit + read the account), for the token fallback. */
export const TOKEN_PAGE =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' +
  encodeURIComponent(
    JSON.stringify([
      { key: 'workers_scripts', type: 'edit' },
      { key: 'account_settings', type: 'read' },
      { key: 'user_details', type: 'read' },
    ]),
  ) +
  '&name=' +
  encodeURIComponent('QuotaPool relay') +
  '&accountId=*&zoneId=all';

export type StepId = 'node' | 'tool' | 'login' | 'deploy' | 'live';
export interface Account {
  id: string;
  name: string;
}
export interface LoginCode {
  url: string;
  code: string;
  expiresAt: number;
}

export interface CreatorHooks {
  step(id: StepId, state: 'active' | 'done' | 'error', text?: string): void;
  log(line: string): void;
  /** Show (or with null, hide) the login code and link. */
  loginCode(info: LoginCode | null): void;
  openUrl(url: string): void;
  pickAccount(accounts: Account[]): Promise<Account | undefined>;
}

export interface CreatorOptions {
  /** Extension storage: wrangler and the relay's files go here. */
  storageDir: string;
  /** The relay worker that ships in the extension. */
  workerJs: string;
  workerName?: string;
  hooks: CreatorHooks;
  signal: AbortSignal;
  /** Log in with this Cloudflare API token instead of the browser login. */
  apiToken?: string;
  /** Checks that a URL is a live QuotaPool relay. */
  isLive(url: string): Promise<boolean>;
  /** Tests: run this argv prefix instead of the installed wrangler (skips installing it). */
  wranglerCmd?: string[];
  /** Tests: Cloudflare API base URL. */
  apiBase?: string;
  /** Tests: download Node.js even when one is installed. */
  forceNodeDownload?: boolean;
  /** Tests: shorter waits. */
  timing?: Partial<typeof TIMING>;
}

const TIMING = {
  /** Waits between attempts of a step that failed for a network reason. */
  backoffMs: [2_000, 5_000, 10_000],
  installTimeoutMs: 10 * 60_000,
  commandTimeoutMs: 90_000,
  deployTimeoutMs: 5 * 60_000,
  /** A device code is valid for 5 minutes; wrangler stops waiting then. */
  loginTimeoutMs: 6 * 60_000,
  /** Fresh codes after one expires unused, before asking the user. */
  loginCodes: 2,
  subdomainPollMs: 15_000,
  subdomainWaitMs: 10 * 60_000,
  livePollMs: 4_000,
  /** A brand-new workers.dev name can take several minutes to resolve. */
  liveWaitMs: 10 * 60_000,
};

export class SetupError extends Error {
  constructor(
    message: string,
    readonly action?: { label: string; url?: string; retry?: boolean },
    readonly kind: 'cancelled' | 'failed' = 'failed',
  ) {
    super(message);
  }
}

const TRANSIENT =
  /fetch failed|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|network|other side closed|timed out|timeout|\b50[0-9]\b|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Too Many Requests|\b429\b|rate.?limit|ECONNABORTED|getaddrinfo/i;
const AUTH = /Authentication error|\[code: 10000\]|\[code: 9109\]|Invalid access token|not (logged in|authenticated)|refresh token|Unable to authenticate|Invalid API Token|\[code: 10001\]/i;
const NO_SUBDOMAIN = /workers\.dev subdomain/i;

export const isTransient = (text: string) => TRANSIENT.test(text) && !AUTH.test(text);

/** Creates (or updates) the relay and returns its URL once it answers. */
export async function createRelay(o: CreatorOptions): Promise<string> {
  return new RelayCreator(o).run();
}

class RelayCreator {
  private t: typeof TIMING;
  private h: CreatorHooks;
  private procs = new Set<ChildProcess>();
  private env: NodeJS.ProcessEnv = {};
  private wrangler: string[] = [];
  private dir: string;

  constructor(private o: CreatorOptions) {
    this.t = { ...TIMING, ...o.timing };
    this.h = o.hooks;
    this.dir = join(o.storageDir, 'relay');
    o.signal.addEventListener('abort', () => this.procs.forEach((p) => killTree(p)), { once: true });
  }

  async run(): Promise<string> {
    try {
      await this.node();
      await this.tool();
      const account = await this.login();
      const url = await this.deploy(account);
      await this.live(url);
      return url;
    } catch (e) {
      if (this.o.signal.aborted) throw new SetupError('Cancelled.', undefined, 'cancelled');
      throw e;
    } finally {
      this.h.loginCode(null);
    }
  }

  // ------------------------------------------------------------ 1. Node.js

  private async node(): Promise<void> {
    this.h.step('node', 'active');
    if (this.o.wranglerCmd) {
      this.wrangler = this.o.wranglerCmd;
      this.env = { ...process.env, ...this.baseEnv() };
      this.h.step('node', 'done');
      return;
    }
    const win = process.platform === 'win32';
    // 1. The user's own Node.js, if it's new enough for wrangler.
    const npx = this.o.forceNodeDownload ? null : await findNpx();
    if (npx) {
      const bin = dirname(npx);
      const node = join(bin, win ? 'node.exe' : 'node');
      const nodeCmd = existsSync(node) ? node : 'node';
      this.env = { ...process.env, ...this.baseEnv(), PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
      const version = (await this.exec([nodeCmd, '--version'], { quiet: true, timeoutMs: 20_000 }).catch(() => '')).trim();
      if (version && atLeast(version, MIN_NODE)) {
        // npm's own JS entry, run with node: no .cmd shim or shell (which break on paths with
        // spaces on Windows). Falls back to the npm command.
        const npmCli = [join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((c) => existsSync(c));
        const npm = join(bin, win ? 'npm.cmd' : 'npm');
        this.npmArgv = npmCli ? [nodeCmd, npmCli] : [existsSync(npm) ? npm : win ? 'npm.cmd' : 'npm'];
        this.nodeCmd = nodeCmd;
        this.h.step('node', 'done', `Node.js ${version}`);
        return;
      }
      this.h.log(version ? `Your Node.js is ${version}; Cloudflare's tool needs ${MIN_NODE} or newer. Using a private copy instead.` : 'Your Node.js did not answer. Using a private copy instead.');
    }
    // 2. Missing or too old: download Node.js just for this (not installed system-wide).
    const own = await this.downloadNode();
    this.nodeCmd = own.node;
    this.npmArgv = [own.node, own.npmCli];
    this.env = { ...process.env, ...this.baseEnv(), PATH: `${dirname(own.node)}${delimiter}${process.env.PATH ?? ''}` };
    this.h.step('node', 'done', `Node.js ${own.version} (private copy, removed after setup)`);
  }

  /**
   * Downloads the current Node.js LTS from nodejs.org into the extension's storage,
   * checks it against nodejs.org's SHA-256 list, and unpacks it. Nothing is installed on
   * the system; it's deleted with wrangler once the relay exists.
   */
  private async downloadNode(): Promise<{ node: string; npmCli: string; version: string }> {
    const win = process.platform === 'win32';
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : '';
    const os = win ? 'win' : process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : '';
    if (!arch || !os)
      throw new SetupError(`Node.js ${MIN_NODE} or newer is needed, and it can't be downloaded automatically for this computer. Install it, then click Try again.`, {
        label: 'Download Node.js',
        url: NODE_DOWNLOAD,
      });
    const base = join(this.o.storageDir, 'node');
    const paths = (root: string) =>
      win
        ? { node: join(root, 'node.exe'), npmCli: join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js') }
        : { node: join(root, 'bin', 'node'), npmCli: join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js') };
    // Already downloaded (e.g. Try again after a later step failed).
    if (existsSync(base))
      for (const v of readdirSync(base)) {
        const p = paths(join(base, v));
        if (existsSync(join(base, v, '.ok')) && existsSync(p.node) && existsSync(p.npmCli)) return { ...p, version: v };
      }

    this.h.step('node', 'active', 'Node.js not found or too old. Downloading a private copy (one time, about 50 MB)…');
    let result: { node: string; npmCli: string; version: string } | undefined;
    await this.retry('node', 'Downloading Node.js', async () => {
      const dist = 'https://nodejs.org/dist';
      const index = (await (await fetch(`${dist}/index.json`, { signal: AbortSignal.timeout(30_000) })).json()) as { version: string; lts: string | false }[];
      const release = index.find((r) => r.lts && atLeast(r.version, MIN_NODE));
      if (!release) throw new Error('no Node.js LTS release found');
      const v = release.version;
      const file = `node-${v}-${os}-${arch}.${win ? 'zip' : 'tar.gz'}`;
      const sums = await (await fetch(`${dist}/${v}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30_000) })).text();
      const want = sums.split('\n').find((l) => l.trim().endsWith(`  ${file}`))?.split(/\s+/)[0];
      if (!want) throw new Error(`no checksum for ${file}`);
      const res = await fetch(`${dist}/${v}/${file}`, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!res.ok) throw new Error(`nodejs.org answered ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      if (createHash('sha256').update(data).digest('hex') !== want) throw new SetupError('The Node.js download was damaged (checksum mismatch). Click Try again.', { label: 'Try again', retry: true });
      // Unpack next to its final place, then move it in one step.
      await mkdir(base, { recursive: true });
      const tmp = join(base, `.tmp-${process.pid}-${Date.now()}`);
      await mkdir(tmp, { recursive: true });
      try {
        const archive = join(tmp, file);
        await writeFile(archive, data);
        // tar ships with macOS, Linux and Windows 10+ (it also reads .zip there).
        await this.exec(['tar', '-xf', archive, '-C', tmp], { quiet: true, timeoutMs: 5 * 60_000 });
        await rm(archive, { force: true });
        const root = join(tmp, file.replace(/\.(zip|tar\.gz)$/, ''));
        const p = paths(root);
        if (!existsSync(p.node) || !existsSync(p.npmCli)) throw new Error('the Node.js download was missing files');
        await writeFile(join(root, '.ok'), v);
        const final = join(base, v);
        await rm(final, { recursive: true, force: true });
        await rename(root, final);
        result = { ...paths(final), version: v };
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }, (text) => isTransient(text) || /fetch|missing files|checksum/i.test(text));
    return result!;
  }

  private npmArgv: string[] = ['npm'];
  private nodeCmd = 'node';

  private baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      WRANGLER_SEND_METRICS: 'false',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      // Never wait for an answer on a prompt nobody can see.
      CI: '1',
      npm_config_yes: 'true',
      npm_config_update_notifier: 'false',
    };
    if (this.o.apiToken) env.CLOUDFLARE_API_TOKEN = this.o.apiToken;
    return env;
  }

  // ------------------------------------------------------------ 2. Cloudflare's tool

  private async tool(): Promise<void> {
    if (this.o.wranglerCmd) {
      this.h.step('tool', 'done');
      return;
    }
    const base = join(this.o.storageDir, 'wrangler');
    const home = join(base, WRANGLER_VERSION);
    const entry = join(home, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const marker = join(home, '.installed');
    if (existsSync(entry) && existsSync(marker)) {
      this.wrangler = [this.nodeCmd, entry];
      this.h.step('tool', 'done');
      return;
    }
    this.h.step('tool', 'active', "Downloading Cloudflare's tool (one time, takes 2–3 minutes)…");
    await mkdir(base, { recursive: true });
    let privateCache = false;
    await this.retry('tool', 'Downloading Cloudflare’s tool', async () => {
      const tmp = join(base, `.tmp-${process.pid}-${Date.now()}`);
      await mkdir(tmp, { recursive: true });
      await writeFile(join(tmp, 'package.json'), '{"private":true}');
      const args = [...this.npmArgv, 'install', `wrangler@${WRANGLER_VERSION}`, '--no-audit', '--no-fund', '--no-save', '--loglevel=error', '--prefix', tmp];
      // A broken or root-owned ~/.npm cache is common; a private cache sidesteps it.
      if (privateCache) args.push('--cache', join(base, 'npm-cache'));
      try {
        await this.exec(args, { timeoutMs: this.t.installTimeoutMs, cwd: tmp });
      } catch (e) {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
        const text = (e as Error).message;
        if (/EACCES|EPERM|cache/i.test(text) && !privateCache) {
          privateCache = true;
          throw new RetryNow(text);
        }
        throw e;
      }
      await writeFile(join(tmp, '.installed'), WRANGLER_VERSION);
      await rm(home, { recursive: true, force: true });
      await rename(tmp, home);
    }, (text) => isTransient(text) || /ENOTEMPTY|EBUSY|EINTEGRITY|ECONNRESET|code E\d{3}/.test(text));
    // Older versions are no longer needed.
    for (const v of readdirSync(base)) if (v !== WRANGLER_VERSION && v !== 'npm-cache') await rm(join(base, v), { recursive: true, force: true }).catch(() => {});
    this.wrangler = [this.nodeCmd, entry];
    this.h.step('tool', 'done');
  }

  // ------------------------------------------------------------ 3. Login

  private async login(): Promise<Account> {
    this.h.step('login', 'active', 'Checking your Cloudflare login…');
    let me = await this.whoami();
    if (!me.loggedIn) {
      if (this.o.apiToken)
        throw new SetupError('Cloudflare did not accept that API token. Check it was copied in full, or create a new one.', {
          label: 'Create a token',
          url: TOKEN_PAGE,
        });
      await this.deviceLogin();
      // The token was just written; a moment's network trouble shouldn't undo the login.
      me = await this.whoami();
      for (let i = 0; !me.loggedIn && i < 2; i++) {
        await this.sleep(2_000);
        me = await this.whoami();
      }
      if (!me.loggedIn) throw new SetupError('Cloudflare login did not finish. Click Try again.', { label: 'Try again', retry: true });
    }
    let account = me.accounts[0];
    if (me.accounts.length > 1) {
      this.h.step('login', 'active', 'Pick the Cloudflare account for the relay (at the top of the window).');
      account = (await this.h.pickAccount(me.accounts))!;
      if (!account) throw new SetupError('Pick a Cloudflare account to continue.', { label: 'Try again', retry: true });
    }
    if (!account)
      throw new SetupError('Your Cloudflare login has no account to deploy to. Open Cloudflare once to finish signing up, then click Try again.', {
        label: 'Open Cloudflare',
        url: 'https://dash.cloudflare.com/',
      });
    this.env.CLOUDFLARE_ACCOUNT_ID = account.id;
    this.h.step('login', 'done', me.email ? `Logged in as ${me.email}` : `Account: ${account.name}`);
    return account;
  }

  private async whoami(): Promise<{ loggedIn: boolean; email?: string; accounts: Account[] }> {
    let out = '';
    await this.retry('login', 'Checking your Cloudflare login', async () => {
      try {
        out = await this.exec([...this.wrangler, 'whoami', '--json'], { quiet: true, timeoutMs: this.t.commandTimeoutMs });
      } catch (e) {
        // Exits non-zero when logged out, with the JSON printed anyway.
        out = (e as Error).message;
        if (!out.includes('{') && isTransient(out)) throw e;
      }
    });
    const start = out.indexOf('{');
    if (start < 0) return { loggedIn: false, accounts: [] };
    try {
      const j = JSON.parse(out.slice(start, out.lastIndexOf('}') + 1)) as { loggedIn?: boolean; email?: string; accounts?: Account[] };
      return { loggedIn: !!j.loggedIn, email: j.email, accounts: (j.accounts ?? []).map((a) => ({ id: a.id, name: a.name })) };
    } catch {
      return { loggedIn: false, accounts: [] };
    }
  }

  /**
   * Browser login. First Cloudflare's device flow: we open a dash.cloudflare.com page with
   * the code filled in, the user clicks Allow. If that flow itself is unavailable, the
   * classic login (Cloudflare sends the browser back to localhost) is tried by itself.
   * The user only ever clicks Allow in the browser.
   */
  private async deviceLogin(): Promise<void> {
    try {
      await this.deviceFlow();
    } catch (e) {
      if (this.o.signal.aborted || (e instanceof SetupError && e.kind === 'cancelled')) throw e;
      const text = (e as Error).message;
      // Only when the device flow couldn't start (no code was shown); not after a decline or expiry.
      if (!(e instanceof FlowUnavailable)) throw e;
      this.h.log(`Code login unavailable (${lastLines(text)}). Using the classic browser login.`);
      await this.classicLogin();
    }
  }

  private async deviceFlow(): Promise<void> {
    for (let codes = 0; ; codes++) {
      this.h.step('login', 'active', 'Opening the Cloudflare login in your browser…');
      let shown = false;
      let buf = '';
      const onOutput = (chunk: string) => {
        if (shown) return;
        buf += chunk;
        const code = parseDeviceCode(buf);
        if (!code) return;
        shown = true;
        this.h.loginCode(code);
        this.h.openUrl(code.url);
        this.h.step('login', 'active', 'Click Allow on the Cloudflare page that opened (log in or sign up free first if asked).');
      };
      try {
        await this.retry('login', 'Starting the Cloudflare login', () =>
          this.exec([...this.wrangler, 'login', '--device', '--browser=false'], { timeoutMs: this.t.loginTimeoutMs, onOutput }).then(() => undefined),
          // Before a code is shown, network errors are worth retrying; after, only expiry is.
          (text) => !shown && isTransient(text),
        );
        this.h.loginCode(null);
        return;
      } catch (e) {
        this.h.loginCode(null);
        if (this.o.signal.aborted || e instanceof SetupError) throw e;
        const text = (e as Error).message;
        if (/denied/i.test(text))
          throw new SetupError('The Cloudflare login was declined. Click Try again and choose Allow.', { label: 'Try again', retry: true });
        const expired = /expired|timed out|time.?out/i.test(text);
        if (shown && expired && codes + 1 < this.t.loginCodes) {
          this.h.log('The login page expired. Opening a fresh one…');
          continue;
        }
        if (shown && expired)
          throw new SetupError('The Cloudflare page expired before Allow was clicked. Click Try again to open a fresh one.', { label: 'Try again', retry: true });
        if (!shown && !isTransient(text)) throw new FlowUnavailable(text);
        throw new SetupError(`Cloudflare login failed: ${lastLines(text)}`, { label: 'Try again', retry: true });
      }
    }
  }

  /** `wrangler login`: Cloudflare redirects the browser to wrangler on localhost:8976. */
  private async classicLogin(): Promise<void> {
    this.h.step('login', 'active', 'Opening the Cloudflare login in your browser…');
    let shown = false;
    let buf = '';
    const onOutput = (chunk: string) => {
      if (shown) return;
      buf += chunk;
      const m = buf.match(/https:\/\/dash\.cloudflare\.com\/oauth2\/auth\?\S+/);
      if (!m) return;
      shown = true;
      this.h.loginCode({ url: m[0], code: '', expiresAt: Date.now() + 2 * 60_000 });
      this.h.openUrl(m[0]);
      this.h.step('login', 'active', 'Click Allow on the Cloudflare page that opened, within 2 minutes.');
    };
    try {
      await this.retry('login', 'Starting the Cloudflare login', () =>
        this.exec([...this.wrangler, 'login', '--browser=false'], { timeoutMs: this.t.loginTimeoutMs, onOutput }).then(() => undefined),
        (text) => !shown && isTransient(text) && !/EADDRINUSE|already in use/.test(text),
      );
    } catch (e) {
      if (this.o.signal.aborted || e instanceof SetupError) throw e;
      const text = (e as Error).message;
      if (/denied/i.test(text)) throw new SetupError('The Cloudflare login was declined. Click Try again and choose Allow.', { label: 'Try again', retry: true });
      if (/EADDRINUSE|already in use/.test(text))
        throw new SetupError('Another Cloudflare login is already running on this computer (port 8976). Close it, then click Try again.', { label: 'Try again', retry: true });
      throw new SetupError(`Cloudflare login did not finish: ${lastLines(text)}`, { label: 'Try again', retry: true });
    } finally {
      this.h.loginCode(null);
    }
  }

  // ------------------------------------------------------------ 4. Deploy

  private async deploy(account: Account): Promise<string> {
    this.h.step('deploy', 'active', 'Uploading the relay to your account…');
    await mkdir(this.dir, { recursive: true });
    await copyFile(this.o.workerJs, join(this.dir, 'worker.js'));
    await writeFile(join(this.dir, 'wrangler.toml'), relayToml(this.o.workerName ?? DEFAULT_WORKER_NAME));
    // New accounts have no workers.dev address yet: give them one first, no page to visit.
    let hasSubdomain = await this.ensureSubdomain(account);
    this.h.step('deploy', 'active', 'Uploading the relay to your account…');
    const subdomainUntil = Date.now() + this.t.subdomainWaitMs;
    let openedOnboarding = false;
    let reloggedIn = false;
    for (;;) {
      let out = '';
      try {
        await this.retry('deploy', 'Deploying', async () => {
          out = await this.exec([...this.wrangler, 'deploy'], { cwd: this.dir, timeoutMs: this.t.deployTimeoutMs });
        });
      } catch (e) {
        if (this.o.signal.aborted || e instanceof SetupError) throw e;
        const text = (e as Error).message;
        if (NO_SUBDOMAIN.test(text)) {
          // Still no workers.dev address: try registering one again, once.
          if (!hasSubdomain) {
            hasSubdomain = await this.ensureSubdomain(account);
            if (hasSubdomain) continue;
          }
          // Last resort: Cloudflare creates the address when its Workers page is first opened.
          const page = `https://dash.cloudflare.com/${account.id}/workers-and-pages`;
          if (!openedOnboarding) {
            openedOnboarding = true;
            this.h.openUrl(page);
          }
          if (Date.now() > subdomainUntil)
            throw new SetupError("Cloudflare hasn't created a workers.dev address for your account yet. Open its Workers page once, then click Try again.", {
              label: 'Open the page',
              url: page,
            });
          this.h.step('deploy', 'active', "One time only: Cloudflare's Workers page opened to finish setting up your account. Nothing to pick there; this continues by itself.");
          await this.sleep(this.t.subdomainPollMs);
          continue;
        }
        if (AUTH.test(text) && !reloggedIn && !this.o.apiToken) {
          // The saved login expired or was revoked: log in again once, then deploy again.
          reloggedIn = true;
          this.h.log('Cloudflare asked to log in again.');
          this.h.step('deploy', 'active', 'Waiting for the Cloudflare login…');
          await this.deviceLogin();
          continue;
        }
        if (AUTH.test(text) && this.o.apiToken)
          throw new SetupError('That API token cannot deploy Workers. Create one with the "Edit Cloudflare Workers" permissions.', {
            label: 'Create a token',
            url: TOKEN_PAGE,
          });
        throw new SetupError(`Deploying the relay failed: ${lastLines(text)}`, { label: 'Try again', retry: true });
      }
      const url = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
      if (!url) throw new SetupError("The relay was deployed, but its address wasn't in Cloudflare's reply. Click Try again.", { label: 'Try again', retry: true });
      this.h.step('deploy', 'done', new URL(url).host);
      return url.replace(/\/+$/, '');
    }
  }

  /**
   * Makes sure the account has a workers.dev address (needed for the relay's URL). If it has
   * none, registers a random one (`quotapool-xxxxxx`): nothing personal, since it's public.
   * Returns false when it couldn't tell or couldn't register; deploying then decides.
   */
  private async ensureSubdomain(account: Account): Promise<boolean> {
    const token = this.o.apiToken ?? (await this.authToken());
    if (!token) return false;
    const api = async (path: string, init?: RequestInit) => {
      let res: { success?: boolean; result?: { subdomain?: string } | null; errors?: { code: number; message: string }[] } = {};
      await this.retry('deploy', 'Talking to Cloudflare', async () => {
        const r = await fetch(`${this.o.apiBase ?? 'https://api.cloudflare.com/client/v4'}${path}`, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(20_000),
        });
        if (r.status >= 500 || r.status === 429) throw new Error(`Cloudflare API ${r.status}`);
        res = (await r.json().catch(() => ({}))) as typeof res;
      });
      return res;
    };
    const code = (r: { errors?: { code: number }[] }, c: number) => !!r.errors?.some((e) => e.code === c);
    try {
      const cur = await api(`/accounts/${account.id}/workers/subdomain`);
      if (cur.success && cur.result?.subdomain) return true;
      if (!code(cur, 10007)) return false;
      this.h.step('deploy', 'active', 'Your Cloudflare account has no workers.dev address yet. Creating one for you…');
      for (let i = 0; i < 5; i++) {
        const name = `quotapool-${randomBytes(4).toString('hex').slice(0, 6)}`;
        const avail = await api(`/accounts/${account.id}/workers/subdomains/${name}`);
        if (code(avail, 10031)) continue; // taken by someone else
        const put = await api(`/accounts/${account.id}/workers/subdomain`, { method: 'PUT', body: JSON.stringify({ subdomain: name }) });
        if (put.success) {
          this.h.log(`Created your workers.dev address: ${put.result?.subdomain ?? name}.workers.dev`);
          return true;
        }
        if (!code(put, 10031)) {
          this.h.log(`Couldn't create a workers.dev address: ${put.errors?.map((e) => e.message).join('; ') || 'unknown error'}`);
          return false;
        }
      }
      return false;
    } catch (e) {
      if (this.o.signal.aborted || e instanceof SetupError) throw e;
      this.h.log(`Couldn't check the workers.dev address: ${(e as Error).message}`);
      return false;
    }
  }

  /** The Cloudflare token wrangler is logged in with (never logged or shown). */
  private async authToken(): Promise<string | undefined> {
    try {
      const out = await this.exec([...this.wrangler, 'auth', 'token', '--json'], { quiet: true, timeoutMs: this.t.commandTimeoutMs });
      const j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)) as { token?: string };
      return j.token || undefined;
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------------------ 5. Live

  private async live(url: string): Promise<void> {
    this.h.step('live', 'active', 'Cloudflare is getting your relay ready. This can take up to 5 minutes for a new account.');
    const until = Date.now() + this.t.liveWaitMs;
    while (!(await this.o.isLive(url))) {
      if (Date.now() > until)
        throw new SetupError('Your relay is deployed but not reachable yet. Wait a few minutes, then click Try again (it will be quick).', {
          label: 'Try again',
          retry: true,
        });
      await this.sleep(this.t.livePollMs);
    }
    this.h.step('live', 'done');
  }

  // ------------------------------------------------------------ helpers

  /** Runs `fn`; on a transient failure waits and tries again (TIMING.backoffMs). */
  private async retry(step: StepId, what: string, fn: () => Promise<void>, transient: (text: string) => boolean = isTransient): Promise<void> {
    const waits = this.t.backoffMs;
    for (let attempt = 0; ; attempt++) {
      if (this.o.signal.aborted) throw new SetupError('Cancelled.', undefined, 'cancelled');
      try {
        return await fn();
      } catch (e) {
        if (this.o.signal.aborted) throw new SetupError('Cancelled.', undefined, 'cancelled');
        const text = (e as Error).message;
        if (e instanceof RetryNow) {
          this.h.log(`${what}: trying again with a fresh npm cache.`);
          continue;
        }
        if (e instanceof SetupError || attempt >= waits.length || !transient(text)) throw e;
        const s = Math.round(waits[attempt] / 1000);
        this.h.log(`${what} failed (${lastLines(text)}). Trying again in ${s}s (${attempt + 2}/${waits.length + 1})…`);
        this.h.step(step, 'active', `Connection trouble. Trying again in ${s}s (attempt ${attempt + 2} of ${waits.length + 1})…`);
        await this.sleep(waits[attempt]);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.o.signal.aborted) return reject(new SetupError('Cancelled.', undefined, 'cancelled'));
      const t = setTimeout(done, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(new SetupError('Cancelled.', undefined, 'cancelled'));
      };
      function done() {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
      const signal = this.o.signal;
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Runs a command; resolves with its output, rejects with the output (or a timeout). */
  private exec(argv: string[], o: { cwd?: string; quiet?: boolean; timeoutMs: number; onOutput?: (s: string) => void }): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.o.signal.aborted) return reject(new SetupError('Cancelled.', undefined, 'cancelled'));
      const [cmd, ...rawArgs] = argv;
      const win = process.platform === 'win32';
      const viaShell = win && /\.(cmd|bat)$/i.test(cmd);
      // cmd.exe splits on spaces: quote anything with spaces when a shell is involved.
      const q = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
      const args = viaShell ? rawArgs.map(q) : rawArgs;
      const p = spawn(viaShell ? q(cmd) : cmd, args, {
        cwd: o.cwd,
        env: this.env,
        shell: viaShell,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !win,
      });
      this.procs.add(p);
      let out = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(p);
      }, o.timeoutMs);
      const onData = (b: Buffer) => {
        const s = stripAnsi(b.toString());
        out += s;
        if (out.length > 400_000) out = out.slice(-200_000);
        o.onOutput?.(s);
        if (!o.quiet) for (const line of s.split(/\r?\n/)) if (line.trim()) this.h.log(line);
      };
      p.stdout!.on('data', onData);
      p.stderr!.on('data', onData);
      const end = (err: Error | null) => {
        clearTimeout(timer);
        this.procs.delete(p);
        if (err) reject(err);
        else resolve(out);
      };
      p.on('error', (e) => end(new Error(`${e.message}\n${out}`)));
      p.on('close', (code) => {
        if (this.o.signal.aborted) end(new SetupError('Cancelled.', undefined, 'cancelled'));
        else if (timedOut) end(new Error(`${out}\n(timed out after ${Math.round(o.timeoutMs / 1000)}s)`));
        else if (code === 0) end(null);
        else end(new Error(out || `exited with code ${code}`));
      });
    });
  }
}

class RetryNow extends Error {}
/** The device login couldn't start at all (so the classic login is tried). */
class FlowUnavailable extends Error {}

/**
 * Deletes Cloudflare's tool (wrangler, ~270 MB with its local Workers runtime) from the
 * extension's storage. It's only needed while creating a relay; the Cloudflare login lives
 * in wrangler's own config folder, so it survives this.
 */
export async function removeTool(storageDir: string): Promise<void> {
  if (!storageDir) return;
  // wrangler, and the private Node.js downloaded when the user's was missing or too old.
  for (const name of ['wrangler', 'node']) {
    const dir = join(storageDir, name);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/** Finds the URL and code in `wrangler login --device` output. */
export function parseDeviceCode(text: string): LoginCode | null {
  const uri = text.match(/https:\/\/dash\.cloudflare\.com\/oauth2\/device\/verify[^\s]*/)?.[0];
  const code = text.match(/enter the code:\s*\n\s*([A-Za-z0-9-]{4,16})\s*\n/)?.[1];
  if (!uri || !code) return null;
  const url = new URL(uri);
  if (url.protocol !== 'https:' || url.host !== 'dash.cloudflare.com') return null;
  if (!url.searchParams.has('user_code')) url.searchParams.set('user_code', code);
  const minutes = Number(text.match(/You have (\d+) minutes?/)?.[1] ?? 5);
  return { url: url.toString(), code, expiresAt: Date.now() + minutes * 60_000 };
}

export function relayToml(name: string): string {
  return `# Created by the QuotaPool extension.
name = "${name}"
main = "worker.js"
compatibility_date = "2025-11-01"
# No limits: it's your relay. Limits set later in the Cloudflare dashboard are kept.
keep_vars = true

[[durable_objects.bindings]]
name = "ROOMS"
class_name = "Room"

[[durable_objects.bindings]]
name = "LIMITS"
class_name = "Limits"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]

[[migrations]]
tag = "v2"
new_sqlite_classes = ["Limits"]
`;
}

/** Stops a command and anything it started (npm and wrangler start their own children). */
function killTree(p: ChildProcess): void {
  if (p.exitCode !== null || p.pid === undefined) return;
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], () => {});
    else process.kill(-p.pid, 'SIGTERM');
  } catch {
    p.kill();
  }
}

/** Finds npx even when VS Code was started from the Dock (without the shell's PATH). */
export async function findNpx(): Promise<string | null> {
  const win = process.platform === 'win32';
  const which = (cmd: string, args: string[]) =>
    new Promise<string>((resolve) => execFile(cmd, args, { timeout: 8000 }, (err, stdout) => resolve(err ? '' : String(stdout))));
  if (win) {
    const found = (await which('where', ['npx.cmd'])).split(/\r?\n/)[0].trim();
    if (found) return found;
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], join(process.env.APPDATA ?? '', 'npm')]) {
      const c = base && join(base, base.endsWith('npm') ? '' : 'nodejs', 'npx.cmd');
      if (c && existsSync(c)) return c;
    }
    return null;
  }
  const direct = (await which('/usr/bin/which', ['npx'])).trim();
  if (direct) return direct;
  // The login shell knows about Homebrew, nvm, volta, fnm, ...
  const shell = process.env.SHELL || '/bin/zsh';
  const viaShell = (await which(shell, ['-ilc', 'command -v npx']))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('/') && l.endsWith('/npx'));
  if (viaShell && existsSync(viaShell)) return viaShell;
  const home = homedir();
  const candidates = ['/opt/homebrew/bin/npx', '/usr/local/bin/npx', join(home, '.volta', 'bin', 'npx')];
  const nvm = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvm)) {
    const versions = readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) candidates.push(join(nvm, v, 'bin', 'npx'));
  }
  return candidates.find((x) => existsSync(x)) ?? null;
}

export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

export function lastLines(text: string): string {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^npm (notice|warn)/i.test(l) && !/^[─⛅️\s]+$/.test(l) && !/^⛅️ wrangler/.test(l));
  return lines.slice(-3).join(' ').slice(0, 400) || 'unknown error';
}
