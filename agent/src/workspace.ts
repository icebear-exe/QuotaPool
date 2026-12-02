// The temporary folder on the sharer's machine where the recipient's project lives
// while Claude works on it. Deleted when the session ends.

import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { unzipSync, zipSync, Zippable } from 'fflate';
import ignore, { Ignore } from 'ignore';
import { PatchFile, isSafeRelativePath, withZip64 } from '../../shared/protocol';

const MAX_UNZIPPED = 1024 * 1024 * 1024; // 1 GiB guard against zip bombs
const MAX_FILES = 200_000;
const MAX_PATCH_FILE = 20 * 1024 * 1024;
const MAX_PATCH_TOTAL = 200 * 1024 * 1024;

/** Never sent back to the recipient, whatever .gitignore says. */
const ALWAYS_IGNORE = ['.git/', 'node_modules/', '.claude/', '.DS_Store', '.qp-cache/'];

/**
 * What tools leave behind when Claude installs or downloads something (packages, skills,
 * virtualenvs, caches, downloaded browsers). Kept on the sharer's machine and deleted with
 * the workspace, unless the recipient's own project already had that folder.
 */
const TOOL_OUTPUT = [
  '.agents/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.cache/',
  '.npm/',
  '.pnpm-store/',
  '.yarn/cache/',
  '.yarn/install-state.gz',
  '.turbo/',
  '.parcel-cache/',
  '.next/',
  '.remotion/',
  'chrome-headless-shell/',
  'skills-lock.json',
  '*.pyc',
];

/** Workspace folders are named qp-<pid>-xxxx so leftovers from crashed runs can be found. */
const PREFIX = 'qp-';

/** Delete workspaces left behind by agents that crashed or were killed. */
/** Claude Code's per-folder data dir (~/.claude/projects/<folder with non-alphanumerics as "-">). */
function claudeProjectDir(folder: string): string {
  const root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(root, 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
}

/** Only ever touch Claude Code folders named after one of our own temp workspaces. */
const OUR_PROJECT_DIR = /-(?:qp|cls)-(\d+)-[A-Za-z0-9]{6}$/;

export async function sweepStaleWorkspaces(log: (m: string) => void): Promise<number> {
  let n = 0;
  // Claude Code data folders left by earlier sessions whose agent is gone.
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  for (const name of await readdir(projects).catch(() => [] as string[])) {
    const m = name.match(OUR_PROJECT_DIR);
    if (!m || !name.includes(tmpdir().replace(/[^a-zA-Z0-9]/g, '-').slice(-12))) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isAlive(pid)) continue;
    await rm(join(projects, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
  }
  for (const name of await readdir(tmpdir()).catch(() => [] as string[])) {
    const m = name.match(/^(?:qp|cls)-(\d+)-/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isAlive(pid)) continue;
    await rm(join(tmpdir(), name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    n++;
  }
  if (n) log(`Removed ${n} leftover workspace(s) from earlier sessions.`);
  return n;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sha1 = (b: Uint8Array) => createHash('sha1').update(b).digest('hex');

export class Workspace {
  dir = '';
  /** Paths that are realpath-equivalent to dir (macOS /var -> /private/var). */
  /** TOOL_OUTPUT patterns that apply to this project (see loadSnapshot). */
  private toolOutput: string[] = TOOL_OUTPUT;
  roots: string[] = [];
  private baseline = new Map<string, string>(); // path -> sha1 the recipient has
  private ig: Ignore = ignore().add(ALWAYS_IGNORE);
  ready = false;
  fileCount = 0;
  bytes = 0;

  async create(): Promise<void> {
    const d = await mkdtemp(join(tmpdir(), `${PREFIX}${process.pid}-`));
    this.dir = d;
    this.roots = [...new Set([resolve(d), await realpath(d)])];
    await mkdir(join(this.cacheDir, 'tmp'), { recursive: true });
    await mkdir(this.homeDir, { recursive: true });
    await writeFile(this.envFile, this.envScript());
  }

  /**
   * The home folder Claude's commands see: inside the workspace, so tools that write to ~
   * (npx skills, npm and pip caches, downloaded browsers, ~/.claude, ~/.agents) work in
   * the sandbox and are deleted with the workspace. Claude Code itself keeps the real home.
   */
  get homeDir(): string {
    return join(this.cacheDir, 'home');
  }

  /** Run by Claude Code before every Bash command (CLAUDE_ENV_FILE). */
  get envFile(): string {
    return join(this.cacheDir, 'env.sh');
  }

  private envScript(): string {
    const win = process.platform === 'win32';
    // Git Bash on Windows reads C:/x/y; single quotes keep any path literal.
    const sh = (p: string) => `'${(win ? p.replace(/\\/g, '/') : p).replace(/'/g, `'\\''`)}'`;
    const lines = [
      '# QuotaPool: keep everything this command writes inside the temporary workspace.',
      `export HOME=${sh(this.homeDir)}`,
      `export XDG_CONFIG_HOME=${sh(join(this.homeDir, '.config'))}`,
      `export XDG_DATA_HOME=${sh(join(this.homeDir, '.local', 'share'))}`,
      `export XDG_STATE_HOME=${sh(join(this.homeDir, '.local', 'state'))}`,
      `export XDG_CACHE_HOME=${sh(this.cacheDir)}`,
      `export TMPDIR=${sh(join(this.cacheDir, 'tmp'))}`,
      `export TMP=${sh(join(this.cacheDir, 'tmp'))}`,
      `export TEMP=${sh(join(this.cacheDir, 'tmp'))}`,
    ];
    // Windows programs (node's os.homedir(), python) look at USERPROFILE, in Windows form.
    if (win) lines.push(`export USERPROFILE='${this.homeDir.replace(/'/g, `'\\''`)}'`);
    return lines.join('\n') + '\n';
  }

  /** Temp files and package caches of commands Claude runs; deleted with the workspace. */
  get cacheDir(): string {
    return join(this.dir, '.qp-cache');
  }

  /** Last-resort synchronous delete, for process exit and crashes. */
  destroySync(): void {
    if (!this.dir) return;
    for (const d of [this.dir, ...this.claudeDirs()]) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch {}
    }
    this.ready = false;
  }

  /** Folders Claude Code created for this workspace (named after its path). */
  private claudeDirs(): string[] {
    return [...new Set(this.roots.map(claudeProjectDir))].filter((d) => OUR_PROJECT_DIR.test(d));
  }

  /** True when an absolute or relative path stays inside the workspace. */
  contains(p: string): boolean {
    const abs = resolve(this.dir, p);
    return this.roots.some((r) => abs === r || abs.startsWith(r + sep));
  }

  /** Show paths relative to the project, which also hides the sharer's temp path. */
  rel(p: string): string {
    for (const r of this.roots) {
      if (p === r) return '.';
      if (p.startsWith(r + sep)) return p.slice(r.length + 1);
    }
    return p;
  }

  relText(text: string): string {
    let out = text;
    for (const r of [...this.roots].sort((a, b) => b.length - a.length)) out = out.split(r + sep).join('').split(r).join('.');
    return out;
  }

  /** Unpack a snapshot zip, refusing unsafe paths and oversized content. */
  async loadSnapshot(zip: Uint8Array): Promise<void> {
    let total = 0;
    let count = 0;
    const files = unzipSync(zip, {
      filter: (f) => {
        if (!isSafeRelativePath(f.name)) throw new Error(`unsafe path in snapshot: ${f.name}`);
        total += f.originalSize;
        count++;
        if (total > MAX_UNZIPPED) throw new Error('snapshot too large');
        if (count > MAX_FILES) throw new Error('too many files in snapshot');
        return true;
      },
    });
    await this.writeFiles(files);
    // Tool folders the project already had are the user's: those still sync both ways.
    const names = Object.keys(files);
    this.toolOutput = TOOL_OUTPUT.filter((pat) => {
      const one = ignore().add(pat);
      return !names.some((n) => one.ignores(n));
    });
    this.loadIgnore();
    this.baseline = await this.hashAll();
    this.fileCount = this.baseline.size;
    this.bytes = total;
    this.ready = true;
  }

  /** Chat-only session: an empty workspace, nothing copied from the recipient. */
  markEmpty(): void {
    this.loadIgnore();
    this.baseline = new Map();
    this.fileCount = 0;
    this.bytes = 0;
    this.ready = true;
  }

  /** Apply the recipient's local edits that arrive with each prompt. */
  async applyDelta(zip: Uint8Array | undefined, deletes: string[]): Promise<void> {
    if (zip && zip.length) {
      const files = unzipSync(zip, {
        filter: (f) => {
          if (!isSafeRelativePath(f.name)) throw new Error(`unsafe path in update: ${f.name}`);
          return true;
        },
      });
      await this.writeFiles(files);
      for (const [p, data] of Object.entries(files)) if (!p.endsWith('/')) this.baseline.set(p, sha1(data));
    }
    for (const p of deletes) {
      if (!isSafeRelativePath(p) || !this.contains(p)) continue;
      await unlink(join(this.dir, p)).catch(() => {});
      this.baseline.delete(p);
    }
    this.loadIgnore();
  }

  /** Compare the workspace with what the recipient has and package the differences. */
  async collectChanges(): Promise<{ files: PatchFile[]; zip: Uint8Array; skipped: string[] }> {
    const now = await this.hashAll();
    const files: PatchFile[] = [];
    const skipped: string[] = [];
    const z: Zippable = {};
    let total = 0;
    for (const [p, h] of now) {
      if (this.baseline.get(p) === h) continue;
      const data = new Uint8Array(await readFile(join(this.dir, p)));
      if (data.length > MAX_PATCH_FILE || total + data.length > MAX_PATCH_TOTAL) {
        skipped.push(p);
        continue;
      }
      total += data.length;
      z[p] = [data, { level: 6 }];
      files.push({ path: p, op: 'write', size: data.length });
      this.baseline.set(p, h);
    }
    for (const p of [...this.baseline.keys()]) {
      if (!now.has(p)) {
        files.push({ path: p, op: 'delete' });
        this.baseline.delete(p);
      }
    }
    return { files, zip: files.some((f) => f.op === 'write') ? withZip64(zipSync(z), Object.keys(z).length) : new Uint8Array(), skipped };
  }

  /** Project instructions (CLAUDE.md) are read as text, never as executable settings. */
  projectInstructions(): string {
    const p = join(this.dir, 'CLAUDE.md');
    if (!existsSync(p)) return '';
    try {
      return readFileSync(p, 'utf8').slice(0, 40_000);
    } catch {
      return '';
    }
  }

  async destroy(): Promise<void> {
    if (this.dir) {
      for (const d of [this.dir, ...this.claudeDirs()]) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
    }
    this.ready = false;
  }

  // ---------------- helpers ----------------

  private async writeFiles(files: Record<string, Uint8Array>): Promise<void> {
    for (const [p, data] of Object.entries(files)) {
      if (p.endsWith('/')) continue;
      if (!this.contains(p)) throw new Error(`path escapes workspace: ${p}`);
      const abs = join(this.dir, p);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, data);
    }
  }

  private loadIgnore(): void {
    this.ig = ignore().add(ALWAYS_IGNORE).add(this.toolOutput);
    const gi = join(this.dir, '.gitignore');
    if (existsSync(gi)) {
      try {
        this.ig.add(readFileSync(gi, 'utf8'));
      } catch {}
    }
  }

  private async hashAll(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const abs = join(dir, e.name);
        const rel = relative(this.dir, abs).split(sep).join('/');
        if (e.isDirectory()) {
          if (this.ig.ignores(rel + '/')) continue;
          await walk(abs);
        } else if (e.isFile()) {
          if (this.ig.ignores(rel)) continue;
          const st = await stat(abs);
          if (st.size > MAX_PATCH_FILE * 5) continue;
          out.set(rel, sha1(new Uint8Array(await readFile(abs))));
        }
        // symlinks are ignored on purpose: they could point outside the workspace
      }
    };
    await walk(this.dir);
    return out;
  }
}
