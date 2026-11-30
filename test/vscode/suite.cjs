// Runs inside a real VS Code (started by scripts/vscode-test.mjs) with the packaged
// extension loaded. Drives a whole session in one window: sharer panel and recipient
// panel talk through the local relay, with the mock engine (no Claude, no tokens).

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}
async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}
const tabLabels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));

async function run() {
  const out = process.env.QUOTAPOOL_TEST_OUT;
  try {
    await scenario();
  } catch (e) {
    check('scenario finished', false, e.message);
  } finally {
    if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
  }
  if (results.some((r) => !r.ok)) throw new Error(`${results.filter((r) => !r.ok).length} check(s) failed`);
}

async function scenario() {
  // 1. Activation and commands.
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'quotapool');
  check('extension is installed', ext);
  await ext.activate();
  check('extension activates', ext.isActive);
  const tool = path.join(process.env.QUOTAPOOL_TEST_STORAGE || '', 'User', 'globalStorage', ext.id.toLowerCase(), 'wrangler');
  await until('leftover wrangler to be removed', () => !fs.existsSync(tool), 10_000).catch(() => null);
  check('leftover Cloudflare tool is removed at startup (frees ~270 MB)', !fs.existsSync(tool));
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ['quotapool.share', 'quotapool.join', 'quotapool.setupRelay', 'quotapool.setName', 'quotapool.menu', 'quotapool.showRelay', 'quotapool.support'])
    check(`command ${c}`, cmds.includes(c));

  // 2. First run: the relay setup opens by itself.
  const setupTab = await until('relay setup tab', () => tabLabels().find((l) => /relay/i.test(l)), 15_000).catch(() => null);
  check('relay setup opens on first run', setupTab, setupTab || tabLabels().join(', '));

  // 3. Share before a relay is set up: the setup page asks for one, and Share opens only
  //    after the user clicks Done (so they can copy the relay URL first).
  const cfg = vscode.workspace.getConfiguration('quotapool');
  const isShareTab = (l) => /^(Share|Sharing)/i.test(l);
  const relayNow = () => vscode.workspace.getConfiguration('quotapool').get('relayUrl');
  void vscode.commands.executeCommand('quotapool.share');
  await sleep(1500);
  await vscode.commands.executeCommand('quotapool._test.setup', { type: 'useUrl', url: process.env.QUOTAPOOL_TEST_RELAY });
  await until('the relay to be saved', () => relayNow(), 10_000).catch(() => null);
  await sleep(1500);
  check('relay connected from the setup page', relayNow(), relayNow());
  check('Share waits on the setup page until Done', !tabLabels().some(isShareTab), tabLabels().join(', '));
  await vscode.commands.executeCommand('quotapool._test.setup', { type: 'close' });
  const shareTab = await until('Share to open after Done', () => tabLabels().find(isShareTab), 10_000).catch(() => null);
  check('Share opens after Done', shareTab, tabLabels().join(', '));
  for (const g of vscode.window.tabGroups.all) for (const t of g.tabs) if (isShareTab(t.label)) await vscode.window.tabGroups.close(t);
  await cfg.update('yourName', 'Rahul', vscode.ConfigurationTarget.Global);

  // 4. Share: SDK download from npm, relay session, invite.
  const t0 = Date.now();
  const invite = await vscode.commands.executeCommand('quotapool._test.share', 1, 30);
  check('share starts and makes an invite', typeof invite === 'string' && invite.startsWith('qp1_'), `${Date.now() - t0} ms`);
  const sdk = path.join(process.env.QUOTAPOOL_TEST_STORAGE || '', 'User', 'globalStorage', ext.id.toLowerCase(), 'agent-sdk');
  check('Claude Agent SDK was downloaded', fs.existsSync(sdk) && fs.readdirSync(sdk).some((v) => fs.existsSync(path.join(sdk, v, 'sdk.mjs'))));

  // 5. Join in the same window (the extension supports both roles at once).
  await vscode.commands.executeCommand('quotapool.join', invite);
  await vscode.commands.executeCommand('quotapool._test.recipient', 'join');
  const state = () => vscode.commands.executeCommand('quotapool._test.recipientState');
  const joined = await until('the recipient to be ready', async () => {
    const s = await state();
    return s && s.ready ? s : null;
  }, 45_000);
  check('recipient connects and the project reaches the sharer', joined.ready, joined.status);
  check('recipient sees the sharer’s name', joined.sharerName === 'Rahul', `${joined.usageTitle}`);
  const share = await until('the sharer to see the recipient', async () => {
    const s = await vscode.commands.executeCommand('quotapool._test.shareState');
    return s && s.peerName ? s : null;
  }, 15_000).catch(() => null);
  check('sharer sees the recipient’s name', share && share.peerName === 'Rahul', share && share.title);

  // 6. A task: the change is applied to the project automatically.
  await vscode.commands.executeCommand('quotapool._test.recipient', 'prompt', 'add a hello file');
  const folder = joined.folder;
  const file = path.join(folder, 'MOCK_OUTPUT.md');
  await until('the change to be applied', async () => {
    const s = await state();
    return s && s.applied.includes('MOCK_OUTPUT.md') && fs.existsSync(file);
  }, 30_000).catch(() => null);
  check('Claude’s change is applied to the project automatically', fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('add a hello file'));

  // 7. Undo removes the file Claude created.
  await vscode.commands.executeCommand('quotapool._test.recipient', 'undo');
  await until('undo', () => !fs.existsSync(file), 10_000).catch(() => null);
  check('Undo puts the project back', !fs.existsSync(file));

  // 8. End: both sides finish, and the sharer's copy is deleted.
  const ws = (await vscode.commands.executeCommand('quotapool._test.shareState')).workspace;
  await vscode.commands.executeCommand('quotapool._test.recipient', 'end');
  const ended = await until('the session to end', async () => {
    const s = await vscode.commands.executeCommand('quotapool._test.shareState');
    return s && s.ended ? s : null;
  }, 30_000).catch(() => null);
  check('ending from the recipient ends the session for the sharer', ended);
  check('the sharer’s copy of the project is deleted', ws && !fs.existsSync(ws), ws);
  const finalState = await until('the recipient panel to show the end', async () => {
    const s = await state();
    return s && s.ended ? s : null;
  }, 10_000).catch(() => null);
  check('recipient panel shows the session ended', finalState);
}

module.exports = { run };
