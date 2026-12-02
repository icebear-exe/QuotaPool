// Keeps track of what the sharer's copy of the project contains, so the extension
// sends the full project once and then only what changed.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { zip as zipAsync, Zippable } from 'fflate';
import { withZip64 } from '../../shared/protocol';
import ignore, { Ignore } from 'ignore';

const run = promisify(execFile);
const sha1 = (b: Uint8Array) => createHash('sha1').update(b).digest('hex');

/** Never leaves the recipient's machine. */
const DEFAULT_EXCLUDES = [
  '.git/',
  'node_modules/',
  '.DS_Store',
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  '.npmrc',
  '.netrc',
  '.aws/',
  '.ssh/',
];

export interface MirrorOptions {
  exclude: string[];
  maxFileBytes: number;
}

interface Entry {
  mtimeMs: number;
  size: number;
  hash: string;
}

const zipFiles = (files: Zippable) =>
  new Promise<Uint8Array>((resolve, reject) =>
    zipAsync(files, { level: 6 }, (err, data) => (err ? reject(err) : resolve(withZip64(data, Object.keys(files).length)))),
  );

export class ProjectMirror {
  private cache = new Map<string, Entry>();
  /** path -> hash of the file in the sharer's workspace (as far as we know). */
  private remote = new Map<string, string>();
  private ig: Ignore;

  constructor(readonly root: string, private o: MirrorOptions) {
    this.ig = ignore().add(DEFAULT_EXCLUDES).add(o.exclude);
  }

  /** Full project as a zip. Also resets what we believe the sharer has. */
  async snapshot(): Promise<{ zip: Uint8Array; files: number; skipped: string[] }> {
    const { files, skipped } = await this.scan();
    const z: Zippable = {};
    this.remote.clear();
    for (const [p, e] of files) {
      z[p] = new Uint8Array(await readFile(join(this.root, p)));
      this.remote.set(p, e.hash);
    }
    return { zip: await zipFiles(z), files: files.size, skipped };
  }

  /** Files changed locally since the sharer last saw them. */
  async delta(): Promise<{ zip: Uint8Array; deletes: string[]; changed: number }> {
    const { files } = await this.scan();
    const z: Zippable = {};
    let changed = 0;
    for (const [p, e] of files) {
      if (this.remote.get(p) === e.hash) continue;
      z[p] = new Uint8Array(await readFile(join(this.root, p)));
      this.remote.set(p, e.hash);
      changed++;
    }
    const deletes = [...this.remote.keys()].filter((p) => !files.has(p));
    for (const p of deletes) this.remote.delete(p);
    return { zip: changed ? await zipFiles(z) : new Uint8Array(), deletes, changed };
  }

  /** The sharer changed a file (Claude edited it): remember its new content. */
  markRemote(path: string, data: Uint8Array | null): void {
    if (data) this.remote.set(path, sha1(data));
    else this.remote.delete(path);
  }

  // ---------------- scanning ----------------

  private async scan(): Promise<{ files: Map<string, Entry>; skipped: string[] }> {
    const paths = (await this.gitFiles()) ?? (await this.walk());
    const files = new Map<string, Entry>();
    const skipped: string[] = [];
    for (const p of paths) {
      if (this.ig.ignores(p)) continue;
      const abs = join(this.root, p);
      let st;
      try {
        st = await stat(abs);
      } catch {
        continue; // deleted but still in the git index
      }
      if (!st.isFile()) continue;
      if (st.size > this.o.maxFileBytes) {
        skipped.push(p);
        continue;
      }
      const c = this.cache.get(p);
      if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) {
        files.set(p, c);
        continue;
      }
      const e = { mtimeMs: st.mtimeMs, size: st.size, hash: sha1(new Uint8Array(await readFile(abs))) };
      this.cache.set(p, e);
      files.set(p, e);
    }
    return { files, skipped };
  }

  /** Fast path: let git list tracked + untracked-but-not-ignored files. */
  private async gitFiles(): Promise<string[] | null> {
    try {
      const { stdout } = await run('git', ['-C', this.root, 'ls-files', '-co', '--exclude-standard', '-z'], {
        maxBuffer: 256 * 1024 * 1024,
      });
      return stdout.split('\0').filter(Boolean);
    } catch {
      return null;
    }
  }

  /** Not a Git repo: walk the folder, honoring every .gitignore (nested ones apply to their own folder). */
  private async walk(): Promise<string[]> {
    type Rules = { base: string; ig: Ignore };
    const load = (dir: string): Rules | null => {
      const f = join(dir, '.gitignore');
      if (!existsSync(f)) return null;
      try {
        return { base: dir, ig: ignore().add(readFileSync(f, 'utf8')) };
      } catch {
        return null;
      }
    };
    const ignored = (abs: string, isDir: boolean, stack: Rules[]) =>
      stack.some((r) => {
        const p = relative(r.base, abs).split(sep).join('/');
        return p && r.ig.ignores(isDir ? p + '/' : p);
      });
    const out: string[] = [];
    const visit = async (dir: string, stack: Rules[]): Promise<void> => {
      const own = load(dir);
      const rules = own ? [...stack, own] : stack;
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const abs = join(dir, e.name);
        const rel = relative(this.root, abs).split(sep).join('/');
        if (e.isDirectory()) {
          if (this.ig.ignores(rel + '/') || ignored(abs, true, rules)) continue;
          await visit(abs, rules);
        } else if (e.isFile() && !ignored(abs, false, rules)) out.push(rel);
      }
    };
    await visit(this.root, []);
    return out;
  }
}
