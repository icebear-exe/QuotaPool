// The Claude Agent SDK is Anthropic's code ("All rights reserved"), so the extension does
// not ship it. It is downloaded once, straight from Anthropic's official npm package, the
// first time this computer is set up to share (or on the first Share if that was skipped).
// No Node.js or npm is needed: the tarball is fetched, checked against npm's integrity
// hash, and only the files the extension uses are unpacked.

import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** The SDK version this extension was built and tested with (set at build time). */
declare const __SDK_VERSION__: string;
export const SDK_VERSION = __SDK_VERSION__;

const PACKAGE = '@anthropic-ai/claude-agent-sdk';
const REGISTRY = 'https://registry.npmjs.org';
/** Files unpacked from the package (sdk.mjs only imports Node built-ins). */
const WANTED = ['package/sdk.mjs', 'package/LICENSE.md', 'package/package.json'];

let inFlight: Promise<string> | null = null;

function sdkDir(ctx: vscode.ExtensionContext): string {
  return join(ctx.globalStorageUri.fsPath, 'agent-sdk', SDK_VERSION);
}

/** Path of the SDK's sdk.mjs if it has been downloaded already. */
export function sdkFile(ctx: vscode.ExtensionContext): string | null {
  const f = join(sdkDir(ctx), 'sdk.mjs');
  return existsSync(f) ? f : null;
}

/** The SDK's sdk.mjs, downloading it first if needed. Safe to call many times at once. */
export function ensureSdk(ctx: vscode.ExtensionContext, log: (m: string) => void = () => {}): Promise<string> {
  const have = sdkFile(ctx);
  if (have) return Promise.resolve(have);
  inFlight ??= download(ctx, log).finally(() => (inFlight = null));
  return inFlight;
}

async function download(ctx: vscode.ExtensionContext, log: (m: string) => void): Promise<string> {
  const fail = (why: string) =>
    new Error(`Couldn't download the Claude Agent SDK from npm (${why}). Check your internet connection and try again.`);
  log(`Downloading ${PACKAGE}@${SDK_VERSION} from npm…`);

  let meta: { dist?: { tarball?: string; integrity?: string } };
  try {
    const r = await fetch(`${REGISTRY}/${PACKAGE.replace('/', '%2F')}/${SDK_VERSION}`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw fail(`registry answered ${r.status}`);
    meta = (await r.json()) as typeof meta;
  } catch (e) {
    throw e instanceof Error && e.message.startsWith("Couldn't") ? e : fail((e as Error).message);
  }
  const url = meta.dist?.tarball;
  const integrity = meta.dist?.integrity;
  // Only Anthropic's package on the official registry, and only with a sha512 to check against.
  if (!url?.startsWith(`${REGISTRY}/${PACKAGE}/-/`) || !integrity?.startsWith('sha512-')) throw fail('unexpected package details');

  let tgz: Buffer;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw fail(`download answered ${r.status}`);
    tgz = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    throw e instanceof Error && e.message.startsWith("Couldn't") ? e : fail((e as Error).message);
  }
  const got = 'sha512-' + createHash('sha512').update(tgz).digest('base64');
  if (got !== integrity) throw fail('the download did not match npm’s checksum');

  const files = untar(gunzipSync(tgz), WANTED);
  if (!files.has('package/sdk.mjs')) throw fail('sdk.mjs is missing from the package');

  // Unpack next to the final folder, then swap it in, so a half-written SDK is never used.
  const dir = sdkDir(ctx);
  const tmp = `${dir}.tmp-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  for (const [name, data] of files) await writeFile(join(tmp, name.slice('package/'.length)), data);
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  // Remove other versions left from earlier extension updates.
  await removeOtherVersions(ctx);
  log(`Claude Agent SDK ${SDK_VERSION} is ready.`);
  return join(dir, 'sdk.mjs');
}

async function removeOtherVersions(ctx: vscode.ExtensionContext): Promise<void> {
  const root = vscode.Uri.joinPath(ctx.globalStorageUri, 'agent-sdk');
  const entries = await vscode.workspace.fs.readDirectory(root).then(
    (e) => e,
    () => [] as [string, vscode.FileType][],
  );
  for (const [name] of entries) {
    if (name !== SDK_VERSION) await rm(join(root.fsPath, name), { recursive: true, force: true }).catch(() => {});
  }
}

/** Minimal tar reader: returns the regular files whose names are in `want`. */
function untar(buf: Buffer, want: string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let pos = 0;
  let longName: string | null = null;
  while (pos + 512 <= buf.length) {
    const h = buf.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o: number, n: number) => h.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = str(345, 155);
    let name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const data = buf.subarray(pos + 512, pos + 512 + size);
    if (type === 'x') {
      // PAX header: may carry a long path for the next entry.
      const m = data.toString('utf8').match(/\d+ path=([^\n]+)\n/);
      if (m) longName = m[1];
    } else if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if ((type === '0' || type === '\0') && want.includes(name)) {
      out.set(name, Buffer.from(data));
    }
    name = '';
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
