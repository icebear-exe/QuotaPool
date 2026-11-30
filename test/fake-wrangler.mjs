// Stand-in for wrangler in test/relay-setup.ts. Behaviour comes from FAKE_SCENARIO; a state
// file (FAKE_STATE) counts calls so a command can fail a few times and then succeed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const [cmd, ...args] = process.argv.slice(2);
const file = process.env.FAKE_STATE;
const st = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { loggedIn: false };
const n = (k) => (st[k] = (st[k] ?? 0) + 1);
const save = () => writeFileSync(file, JSON.stringify(st));
const s = process.env.FAKE_SCENARIO;
const fail = (msg) => {
  save();
  process.stderr.write(`✘ [ERROR] ${msg}\n`);
  process.exit(1);
};

if (cmd === 'auth' && args[0] === 'token') {
  save();
  console.log(JSON.stringify({ type: 'oauth', token: 'fake-token' }));
  process.exit(0);
}

if (cmd === 'whoami') {
  const i = n('whoami');
  if (s === 'transient' && i <= 2) fail('fetch failed');
  save();
  console.log(JSON.stringify(st.loggedIn ? { loggedIn: true, email: 'me@example.com', accounts: [{ id: 'acc1', name: 'Mine' }] } : { loggedIn: false }));
  process.exit(st.loggedIn ? 0 : 1);
}

if (cmd === 'login' && !args.includes('--device')) {
  // Classic login (used only when the device login can't start).
  n('classic');
  console.log('Visit this link to authenticate: https://dash.cloudflare.com/oauth2/auth?response_type=code&client_id=x&state=y');
  save();
  setTimeout(() => {
    st.loggedIn = true;
    save();
    process.exit(0);
  }, 300);
} else if (cmd === 'login') {
  if (s === 'nodevice') fail('Unknown arguments: device');
  const i = n('login');
  console.log(`Attempting to login via OAuth Device Authorization Grant...
To authorize Wrangler, please visit:

  https://dash.cloudflare.com/oauth2/device/verify

and enter the code:

  CODE${i}xyz

You have 5 minutes to approve this request.
`);
  save();
  if (s === 'cancel') setTimeout(() => {}, 600_000);
  else
    setTimeout(() => {
      if (s === 'expired' && i === 1) fail('Device code expired before the request was approved.');
      if (s === 'denied') fail('Consent denied. You must grant consent to Wrangler in order to login.');
      st.loggedIn = true;
      save();
      console.log('Successfully logged in.');
      process.exit(0);
    }, 300);
}

if (cmd === 'deploy') {
  const i = n('deploy');
  if (s === 'transient' && i === 1) fail('A request to the Cloudflare API failed. 503 Service Unavailable');
  if (s === 'subdomain' && i <= 2) fail('You need to register a workers.dev subdomain before publishing to workers.dev');
  // Brand-new account: deploying fails until the mock Cloudflare API registered a name.
  if (s === 'nosub' && !st.sub) fail('You need to register a workers.dev subdomain before publishing to workers.dev');
  if (s === 'reauth' && i === 1) {
    st.loggedIn = false;
    fail('Authentication error [code: 10000]');
  }
  if (s === 'broken') fail('Your Worker failed validation because it exceeded size limits.');
  save();
  console.log('Uploaded quotapool-relay\nDeployed quotapool-relay triggers\n  https://quotapool-relay.me.workers.dev\nCurrent Version ID: x');
  process.exit(0);
}
