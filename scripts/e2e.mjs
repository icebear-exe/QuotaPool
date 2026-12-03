// Local end-to-end test: real relay (wrangler dev), real agent (mock engine unless
// E2E_REAL=1), headless recipient. Runs once over P2P and once relay-only.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8787;
const RELAY = `http://127.0.0.1:${PORT}`;
const real = process.env.E2E_REAL === '1';
const procs = [];

function start(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  procs.push(p);
  return p;
}
function cleanup() {
  for (const p of procs) {
    try {
      p.kill('SIGINT');
    } catch {}
  }
}
process.on('exit', cleanup);

async function waitHealthy() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${RELAY}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('relay did not start');
}

async function makeProject() {
  const dir = await mkdtemp(join(tmpdir(), 'qp-e2e-project-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'README.md'), '# Test project\n');
  await writeFile(join(dir, 'src/index.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(join(dir, '.env'), 'SECRET=never-sent\n');
  // ~3 MB of incompressible data to see real transfer speed
  const big = new Uint8Array(3 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 65536) crypto.getRandomValues(big.subarray(i, i + 65536));
  await writeFile(join(dir, 'src/blob.bin'), big);
  return dir;
}

async function runCase(name, { recipientFlag = null, scenario = 'end', agentArgs: extra = [], agentEnv = {} } = {}) {
  const project = await makeProject();
  const inviteFile = join(project, '..', `invite-${Date.now()}.txt`);
  const agentArgs = ['dist/agent.mjs', 'share', '--relay', RELAY, '--minutes', '10', '--invite-file', inviteFile, ...extra];
  // E2E_SHARE=<percent>: share that much of the 5-hour plan limit instead of dollars.
  if (process.env.E2E_SHARE && !extra.length) agentArgs.push('--share', process.env.E2E_SHARE);
  if (!real) agentArgs.push('--mock');
  const agent = start(process.execPath, agentArgs, { env: { ...process.env, ...agentEnv } });
  const agentExit = new Promise((r) => agent.on('exit', r));
  let agentOut = '';
  agent.stdout.on('data', (d) => (agentOut += d));
  agent.stderr.on('data', (d) => (agentOut += d));

  const env = { ...process.env, ...agentEnv, E2E_SCENARIO: scenario, ...(real ? {} : { E2E_EXPECT_MOCK: '1' }) };
  const test = start(process.execPath, ['dist/e2e.mjs', inviteFile, project, ...(recipientFlag ? [recipientFlag] : [])], { env });
  let out = '';
  test.stdout.on('data', (d) => process.stdout.write(`  ${d}`.replace(/\n(?=.)/g, '\n  ')));
  test.stderr.on('data', (d) => (out += d));
  const code = await new Promise((r) => test.on('exit', r));
  // The agent should exit on its own after the session ends.
  const exited = await Promise.race([agentExit.then(() => true), new Promise((r) => setTimeout(() => r(false), 10_000))]);
  if (!exited) agent.kill('SIGINT');
  const leftover = (await readdir(tmpdir())).filter((n) => n.startsWith(`qp-${agent.pid}-`));
  const agentLines = agentOut.split('\n').filter((l) => !l.startsWith('qp1_'));
  console.log(`  --- agent output ---\n  ${agentLines.join('\n  ')}`);
  if (out) console.log(`  --- test stderr ---\n  ${out}`);
  await rm(project, { recursive: true, force: true });
  await rm(inviteFile, { force: true });
  const ok = code === 0 && exited && leftover.length === 0;
  const why = [!exited && 'agent did not exit', leftover.length && `workspace left behind: ${leftover}`].filter(Boolean).join(', ');
  console.log(`${ok ? 'PASSED' : 'FAILED'}: ${name}${why ? ` (${why})` : ''}\n`);
  return ok;
}

const relayDir = 'relay';
const relay = start(process.execPath, [join(process.cwd(), 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev', '--port', String(PORT), '--ip', '127.0.0.1'], { cwd: relayDir });
let relayLog = '';
relay.stdout.on('data', (d) => (relayLog += d));
relay.stderr.on('data', (d) => (relayLog += d));
try {
  await waitHealthy();
} catch (e) {
  console.error(relayLog);
  throw e;
}
console.log(`relay up at ${RELAY}\n`);

const results = [];
// A leftover from a "crashed" agent (pid that cannot exist) must be swept on start.
const stale = join(tmpdir(), 'qp-999999-stale');
await mkdir(stale, { recursive: true });
await writeFile(join(stale, 'secret.txt'), 'left behind');
results.push(
  await runCase(process.env.E2E_SCENARIO === 'model' ? 'Switch to Sonnet for the second task' : 'P2P: task, then recipient ends the session', {
    scenario: process.env.E2E_SCENARIO || 'end',
  }),
);
const swept = !existsSync(stale);
console.log(`${swept ? 'PASSED' : 'FAILED'}: leftover workspace from a crashed run is deleted on start\n`);
results.push(swept);
if (!real) {
  results.push(await runCase('Ending mid-task still delivers the changes made so far', {
    scenario: 'midtask',
    agentEnv: { CLS_MOCK_DELAY: '5000' },
  }));
  results.push(await runCase('Relay only: task, then recipient ends the session (with names)', {
    recipientFlag: '--relay-only',
    agentArgs: ['--name', 'Rahul'],
    agentEnv: { E2E_EXPECT_NAME: 'Rahul' },
  }));
  results.push(await runCase('Connection silently drops mid-task: everything is resent', {
    scenario: 'drop',
    agentEnv: { CLS_MOCK_DELAY: '4000' },
  }));
  results.push(await runCase('Drop mid-task over the relay only', {
    scenario: 'drop',
    recipientFlag: '--relay-only',
    agentEnv: { CLS_MOCK_DELAY: '4000' },
  }));
  results.push(await runCase('Wrap up ends the session', { scenario: 'wrap' }));
  results.push(await runCase('Same invite in a second window: turned away by the relay', { scenario: 'second', recipientFlag: '--relay-only' }));
  results.push(await runCase('Same invite, older relay: the sharer turns it away, first window keeps going', { scenario: 'second-old', recipientFlag: '--relay-only' }));
  results.push(await runCase('Chat only: no project is shared', { scenario: 'chat' }));
  results.push(await runCase('Allocation used up: session stays open for an extension', {
    scenario: 'budget',
    agentArgs: ['--budget', '1'],
    agentEnv: { CLS_MOCK_COST: '0.6' },
  }));
  results.push(await runCase('Nearly used up: Claude writes a hand-over first', {
    scenario: 'handover',
    agentArgs: ['--budget', '1'],
    agentEnv: { CLS_MOCK_COST: '0.45' },
  }));
  results.push(await runCase('Share of the 5-hour limit used up: session stays open', {
    scenario: 'budget',
    agentArgs: ['--share', '10'],
    agentEnv: { CLS_MOCK_PLAN: '20', CLS_MOCK_PLAN_STEP: '6', E2E_EXPECT_PLAN: '1' },
  }));
}
cleanup();
process.exit(results.every(Boolean) ? 0 : 1);
