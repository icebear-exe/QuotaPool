// Sharer agent CLI (the VS Code extension can do the same from its "Share my Claude" panel).
//
//   quotapool share --relay https://<your-relay>.workers.dev [--minutes 120] [--budget 5]

import { readAccount, sandboxSupported } from './runner';
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { Link } from '../../shared/link';
import { Header } from '../../shared/protocol';
import { sharerConsole } from './console';
import { DEFAULT_DOMAINS, SharerSession, createRelaySession } from './session';

interface Args {
  relay: string;
  minutes: number;
  budget: number;
  /** Points of the 5-hour plan limit to share (replaces --budget). */
  share?: number;
  name?: string;
  model?: string;
  claudePath?: string;
  sandbox: boolean;
  /** Without the sandbox: approve each command instead of running them automatically. */
  ask: boolean;
  p2p: boolean;
  mock: boolean;
  verbose: boolean;
  inviteFile?: string;
  allowedDomains: string[];
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    relay: process.env.CLS_RELAY || '',
    minutes: 120,
    budget: Number(process.env.CLS_BUDGET || 5),
    claudePath: process.env.CLS_CLAUDE_PATH,
    sandbox: true,
    ask: false,
    p2p: true,
    mock: false,
    verbose: false,
    allowedDomains: DEFAULT_DOMAINS,
  };
  if (argv[0] !== 'share') usage();
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i] ?? usage();
    if (k === '--relay') a.relay = v();
    else if (k === '--minutes') a.minutes = Number(v());
    else if (k === '--budget') a.budget = Number(v());
    else if (k === '--share') a.share = Number(v());
    else if (k === '--name') a.name = v();
    else if (k === '--model') a.model = v();
    else if (k === '--claude-path') a.claudePath = v();
    else if (k === '--no-sandbox') a.sandbox = false;
    else if (k === '--ask') a.ask = true;
    else if (k === '--no-p2p') a.p2p = false;
    else if (k === '--mock') a.mock = true;
    else if (k === '--verbose' || k === '-v') a.verbose = true;
    else if (k === '--invite-file') a.inviteFile = v();
    else if (k === '--allow-domain') a.allowedDomains = [...a.allowedDomains, v()];
    else usage();
  }
  if (!a.relay) usage('--relay is required (or set CLS_RELAY)');
  if (!(a.budget >= 0)) usage('--budget must be a number (0 = no limit)');
  if (a.share !== undefined && !(a.share > 0 && a.share <= 100)) usage('--share must be a percentage between 1 and 100');
  return a;
}

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(`Usage: quotapool share --relay <url> [options]

Options:
  --minutes <n>        Session length (default 120)
  --name <name>        Your name, shown to the person you share with (optional)
  --share <percent>    Share this much of your 5-hour Claude plan limit (e.g. 20).
                       Measured on your real plan usage; replaces --budget.
  --budget <usd>       Allocation for the session, in Claude Code's estimated USD
                       (default 5, 0 = no limit). Claude stops when it is used up.
  --model <id>         Claude model for the session
  --claude-path <p>    Use this Claude Code executable
  --no-sandbox         Run commands without the sandbox (Windows has none). The command
                       guard still refuses commands outside the shared folder
  --ask                Without the sandbox: approve each command instead of auto-running
  --allow-domain <d>   Extra domain commands may reach (repeatable)
  --no-p2p             Keep all traffic on the relay (debugging)
  --mock               Do not call Claude; use a test engine
  -v, --verbose        Log transport details

While sharing, type in this terminal:
  status   show usage and time left
  stop     stop the task Claude is working on
  end      end the session (the recipient gets the latest changes first)`);
  process.exit(2);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const log = (...m: unknown[]) => args.verbose && console.error('[agent]', ...m);

  // Sharing needs a logged-in Claude Code (checked before a session is created).
  if (!args.mock) {
    const acct = await readAccount(() => import('@anthropic-ai/claude-agent-sdk'), args.claudePath).catch(() => null);
    if (!acct?.loggedIn) {
      console.error(acct ? 'Claude Code is not logged in. Run claude and log in, then share again.' : 'Could not check the Claude login. Make sure Claude Code is installed and logged in.');
      process.exit(1);
    }
    console.log(`Claude account: ${acct.label}`);
  }
  const rs = await createRelaySession(args.relay, args.minutes, args.name);
  let link!: Link;
  // Keep messages in order (a big patch must arrive before "end").
  let chain: Promise<void> = Promise.resolve();
  const send = (h: Header, body?: Uint8Array): Promise<void> =>
    (chain = chain
      .then(() => link.send(h, body))
      .catch((e) => {
        log('send failed', e);
      }));

  const session = await SharerSession.start(
    {
      exp: rs.exp,
      budgetUsd: args.budget,
      planShare: args.share,
      name: args.name,
      sandbox: args.sandbox,
      model: args.model,
      allowedDomains: args.allowedDomains,
      mock: args.mock,
      claudePath: args.claudePath,
      loadSdk: () => import('@anthropic-ai/claude-agent-sdk'),
      ask: (q) => sharerConsole.ask(q),
      autoRun: !args.ask,
      log,
    },
    {
      send,
      print: (l) => console.log(l),
      closeLink: () => void chain.then(() => link.flushAndClose()),
      onEnded: () => {
        sharerConsole.close();
        setTimeout(() => process.exit(0), 2500);
      },
    },
  );

  // Whatever happens, do not leave the recipient's code on this machine.
  process.on('exit', () => session.destroySync());
  const crash = (e: unknown) => {
    console.error('Unexpected error:', e);
    session.destroySync();
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);

  link = new Link({
    relay: rs.relay,
    sid: rs.sid,
    token: rs.sharerToken,
    key: rs.key,
    role: 'sharer',
    rtc: args.p2p ? (RTCPeerConnection as unknown as new (c: RTCConfiguration) => globalThis.RTCPeerConnection) : null,
    log,
    onState: (st, peer) => {
      console.log(`[link] ${st}${peer ? ', recipient online' : ', waiting for recipient'}`);
      session.setPeerOnline(peer);
    },
    onClosedByRelay: (_c, reason) => void session.shutdown(`relay closed the session: ${reason}`),
    onMessage: (m) => void session.handle(m),
  });

  console.log('\nSession ready. Send this invite to the recipient (keep it private):\n');
  console.log(rs.invite + '\n');
  console.log(`Expires: ${new Date(rs.exp).toLocaleString()}`);
  console.log(
    `Allocation: ${args.share ? `${args.share}% of your 5-hour Claude limit` : args.budget > 0 ? `$${args.budget.toFixed(2)} of estimated usage` : 'no limit'}`,
  );
  const sandboxOn = args.sandbox && sandboxSupported();
  const how = args.ask ? 'you approve each command' : 'commands auto-run through the command guard';
  console.log(`Sandbox: ${sandboxOn ? 'on' : args.sandbox ? `not available on Windows (${how})` : `OFF (${how})`}`);
  console.log('Type "status", "stop", "extend <amount>" or "end" here. Ctrl+C also ends the session.\n');
  if (args.inviteFile) await import('node:fs/promises').then((f) => f.writeFile(args.inviteFile!, rs.invite));

  process.on('SIGINT', () => void session.shutdown('the sharer ended the session'));
  process.on('SIGTERM', () => void session.shutdown('the sharer ended the session'));
  sharerConsole.start((cmd) => {
    if (cmd === 'status') console.log(session.usageLine());
    else if (cmd === 'stop') void session.stopTask().then((ok) => console.log(ok ? 'Stopping the current task…' : 'Claude is not working on anything.'));
    else if (cmd === 'end' || cmd === 'quit' || cmd === 'exit') void session.shutdown('the sharer ended the session');
    else if (/^extend\s+\d+(\.\d+)?$/.test(cmd))
      void session
        .extend(Number(cmd.split(/\s+/)[1]))
        .then(() => console.log(session.usageLine()))
        .catch((e) => console.log((e as Error).message));
    else console.log(`Commands: status, stop, extend <${session.planMode ? '% of your 5-hour limit' : 'dollars'}>, end`);
  });

  await link.start();
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
