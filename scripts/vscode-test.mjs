// Runs the packaged extension in a real VS Code with a throwaway profile, so your own
// settings and extensions are never touched. Uses the local relay and the mock engine.
//
//   npm run test:vscode            (VS Code must be installed; set VSCODE_PATH if it isn't in /Applications)

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unzipSync } from 'fflate';

const CODE =
  process.env.VSCODE_PATH ||
  (process.platform === 'darwin'
    ? '/Applications/Visual Studio Code.app/Contents/MacOS/Code'
    : process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe')
      : '/usr/share/code/code');
if (!existsSync(CODE)) {
  console.error(`VS Code not found at ${CODE}. Set VSCODE_PATH.`);
  process.exit(2);
}

const PORT = 8789;
const RELAY = `http://127.0.0.1:${PORT}`;
const procs = [];
const cleanup = () => procs.forEach((p) => p.kill('SIGINT'));
process.on('exit', cleanup);

// The real package, unpacked: tests exactly what users install.
const root = await mkdtemp(join(tmpdir(), 'qp-vscode-test-'));
const files = unzipSync(await readFile('quotapool.vsix'));
for (const [name, data] of Object.entries(files)) {
  if (!name.startsWith('extension/') || name.endsWith('/')) continue;
  const to = join(root, 'ext', name.slice('extension/'.length));
  await mkdir(join(to, '..'), { recursive: true });
  await writeFile(to, data);
}
const project = join(root, 'project');
await mkdir(join(project, 'src'), { recursive: true });
await writeFile(join(project, 'README.md'), '# Test project\n');
await writeFile(join(project, 'src', 'index.js'), 'export const add = (a, b) => a + b;\n');

// Local relay with its own state.
const relay = spawn(process.execPath, [join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', join(root, 'relay-state')], {
  cwd: 'relay',
  stdio: 'ignore',
});
procs.push(relay);
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${RELAY}/health`)).ok) break;
  } catch {}
  if (i > 120) throw new Error('relay did not start');
  await new Promise((r) => setTimeout(r, 500));
}

const userData = join(root, 'user-data');
// A leftover from a relay setup VS Code closed mid-way: the extension must remove it at startup.
const leftover = join(userData, 'User', 'globalStorage', 'icebear-py.quotapool', 'wrangler', '4.168.0', 'node_modules');
await mkdir(leftover, { recursive: true });
await writeFile(join(leftover, 'big.bin'), Buffer.alloc(1024));
const out = join(root, 'results.json');
const env = { ...process.env, QUOTAPOOL_TEST: '1', QUOTAPOOL_TEST_MOCK: '1', QUOTAPOOL_TEST_RELAY: RELAY, QUOTAPOOL_TEST_OUT: out, QUOTAPOOL_TEST_STORAGE: userData };
for (const k of Object.keys(env)) if (k.startsWith('VSCODE_') || k === 'ELECTRON_RUN_AS_NODE') delete env[k];

console.log(`VS Code: ${CODE}\nprofile: ${root}`);
const code = await new Promise((done) => {
  const p = spawn(
    CODE,
    [
      project,
      `--extensionDevelopmentPath=${join(root, 'ext')}`,
      `--extensionTestsPath=${resolve('test/vscode/suite.cjs')}`,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${join(root, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-gpu-sandbox',
      '--new-window',
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  procs.push(p);
  const show = (d) => {
    // Only our results and errors from QuotaPool (VS Code itself logs plenty of unrelated noise).
    for (const line of String(d).split('\n')) if (/^(PASS|FAIL) |quotapool/i.test(line.trim())) console.log(`  ${line.trim()}`);
  };
  p.stdout.on('data', show);
  p.stderr.on('data', show);
  p.on('exit', done);
  setTimeout(() => p.kill('SIGTERM'), 240_000);
});

const results = existsSync(out) ? JSON.parse(await readFile(out, 'utf8')) : [];
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed in real VS Code (exit ${code})`);
cleanup();
if (!failed.length && results.length) await rm(root, { recursive: true, force: true });
else console.log(`kept for debugging: ${root}`);
process.exit(failed.length || !results.length ? 1 : 0);
