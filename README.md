# QuotaPool

Out of Claude Code usage? Borrow a teammate's.

A recipient uses a sharer's Claude Code from their own VS Code. Claude runs on the
sharer's laptop, inside a temporary copy of the recipient's project. The recipient sees
everything live and applies the changes they want.

```
VS Code extension (recipient)  ──WebRTC P2P (DTLS)──  Sharer agent (Node + Claude Agent SDK)
          │                                                    │
          └──── wss, AES-GCM end-to-end ── Cloudflare relay ───┘
                 (signaling + fallback; one Durable Object per session)
```

- **Relay** (`relay/`): Cloudflare Worker + Durable Object. Nothing to configure: each
  session's room keeps the hashes of its own two random tokens (no secrets, no database).
  Optional limits for a public relay. It pairs the two sides, forwards frames it can't read, and tells each side when
  the other is online. Uses WebSocket hibernation and an auto-answered ping, so idle
  sessions cost nothing on the free plan.
- **Transport** (`shared/link.ts`): both sides connect to the relay, swap WebRTC
  offers/answers through it (encrypted with the invite key, so the relay can't swap them),
  then move all traffic onto a direct data channel. If P2P can't open, everything stays on
  the relay. Messages are chunked (60 KB P2P, 512 KB relay) with backpressure.
- **Sharer agent** (`agent/`): creates the session, prints the invite, unpacks the
  snapshot into a temp folder, runs Claude Code there and streams text, tool calls and
  command output. After each prompt it sends back the changed files. The folder is
  deleted when the session ends.
- **Extension** (`extension/`): Claude-style panel. It sends the project once and then
  only local edits with each prompt. Each change can be compared (VS Code diff) and
  applied or discarded.

## Setup

```bash
npm install
npm run build
```

### 1. The relay (Cloudflare free plan)

Both people connect through the same relay. The extension sets it up the first time it
opens: **Create my relay** deploys it to your own Cloudflare account (it needs Node.js,
then you approve a short code on a Cloudflare page once), or **Already have a relay URL?**
uses one someone gave you.

How "Create my relay" stays reliable (`extension/src/cloudflare.ts`): Cloudflare's tool
(wrangler) is installed once into VS Code's storage; login uses Cloudflare's device flow
(a code on dash.cloudflare.com, no localhost callback, so it also works over SSH, WSL and
in containers), with an API token as a fallback; network errors are retried with backoff,
an expired code is replaced, an expired saved login is renewed, and a new account's
workers.dev name is picked up as soon as it exists. Change it later with **QuotaPool: Set up or change relay**.

By hand:

```bash
cd relay
npx wrangler login
npx wrangler deploy
```

There are no secrets to set and no limits: it's your account, so use it as much as you
like. Deploying prints the relay URL (`https://quotapool-relay.<you>.workers.dev`).

**Opening your relay to the public?** Add limits as variables in the Cloudflare dashboard
(Workers → quotapool-relay → Settings → Variables). They're kept when you deploy
again (`keep_vars`).

| Var | When reached |
|---|---|
| `MAX_ACTIVE_SESSIONS` | New sessions get "This relay is full right now" (503) |
| `MAX_SESSIONS_PER_IP_HOUR` | New sessions from that network get 429 |
| `MAX_SESSION_MINUTES` | Longer sessions are shortened (default 480) |

With limits set, a session's slot is freed when it ends, when it expires, or after 10
minutes with nobody connected.

### 2. Sharer: start sharing

Claude Code must already be logged in on this machine.

**From VS Code (recommended):** install the extension (step 3), then run **Claude Limit
Sharer: Share my Claude (start a session)**. Pick the allocation and duration, click
**Start sharing**, then **Copy invite**. The extension uses your installed `claude`. It
looks in `~/.local/bin`, `~/.claude/local`, Homebrew and your `PATH`, or you can set
`quotapool.claudePath`. Each **Share** click is a separate session with its own
invite, allocation and panel, so you can share with several people at once on the same
relay. The status bar shows how many sessions are active and what they've used.

The panel networks the same way the recipient's does (WebRTC in the webview), so the
`.vsix` has no native modules and works on any OS. The Claude Agent SDK is not shipped
(it's Anthropic's code, all rights reserved): after the relay is set up, the extension
downloads the exact SDK version it was built with from Anthropic's official npm package,
checks it against npm's sha512, and unpacks only `sdk.mjs` into VS Code's storage
(`extension/src/sdk.ts`). No Node.js is needed for that.

**From a terminal (no VS Code needed):**

```bash
node dist/agent.mjs share --relay https://quotapool-relay.<you>.workers.dev --minutes 120
```

Send the printed `qp1_…` invite to the recipient privately. It contains the session's
encryption key. Press Ctrl+C to end; the workspace is deleted.

| Option | Meaning |
|---|---|
| `--share <percent>` | Share this much of your 5-hour Claude plan limit (e.g. `20`), measured on your real plan usage. Replaces `--budget` |
| `--budget <usd>` | Allocation for the session in Claude Code's estimated USD (default 5, `0` = no limit). Claude stops when it's used up |
| `--minutes <n>` | Session length (relay caps it at 480) |
| `--model <id>` | Claude model for the session |
| `--allow-domain <d>` | Extra domain sandboxed commands may reach (npm, PyPI and GitHub are allowed by default) |
| `--no-sandbox` | Run commands without the sandbox; you approve each one in the terminal |
| `--no-p2p` | Keep all traffic on the relay |
| `-v` | Log transport details |

While sharing, type these in the sharer's terminal:

| Command | What it does |
|---|---|
| `status` | Shows usage (% of allocation), tasks done and time left |
| `stop` | Stops the task Claude is working on |
| `end` (or Ctrl+C) | Ends the session. The recipient gets Claude's latest changes first |

### Usage and ending a session

- **The allocation is shown as a percentage, not tokens.** The recipient's panel shows
  "35% used", "Enough for about 3 more tasks like the last one", and each task's share
  ("used 18% of the allocation"). The numbers come from Claude Code's own cost estimate.
  For subscription users they're an estimate, not a bill.
- **Share of the 5-hour limit** (subscriptions): the sharer picks a percentage with a
  slider, and the session reads the real plan usage from Claude Code (the data behind
  `/usage`, through the Agent SDK). It counts only what changes while a task runs, so the
  sharer's own use between tasks isn't charged. Readings are whole percentages.
- **Live usage:** both sides get fresh numbers every minute while a task runs (tokens,
  an estimated cost, and the plan share) and again when it ends. If the share runs out
  mid-task, Claude is stopped at the next reading.
- At 80% both sides get a warning. At 100% Claude stops mid-task (`maxBudgetUsd`), the
  latest changes are sent, and the session ends.
- **Wrap up** (recipient): Claude stops starting new work, leaves files consistent, and
  writes a handover (what changed, what's unfinished, what to run locally). Then the
  session ends.
- **End session** (either side): Claude is stopped right away. Everything it changed up
  to that point is still sent to the recipient's **Files changed** list, which stays
  usable after the session ends.
- **Cleanup on the sharer's machine:** the workspace, including temp files and package
  caches of commands Claude ran, is deleted at the end. If the agent crashes, it deletes
  the workspace on exit. Anything a hard kill leaves behind is removed the next time the
  agent starts.

### What the sharer's Claude is told

Claude gets extra instructions on the sharer's machine. They say that the project really
runs on the recipient's machine, and that this copy has no `.env`, dependencies, databases
or services. Claude is told not to recreate them or edit config to make things run, to
avoid tests, builds and installs (they fail here and use up the shared allocation), and
to end each task with the files it changed plus what the user must run locally. See
`REMOTE_CONTEXT` and `CONCLUDE_PROMPT` in `agent/src/runner.ts`.

### 3. Recipient: install the extension

```bash
code --install-extension quotapool.vsix
```

Or in VS Code: Extensions → `…` → **Install from VSIX…** → `quotapool.vsix`.

Then open your project, run **QuotaPool: Join a shared Claude session** from the
Command Palette and paste the invite. Your relay must be the same one the sharer uses: the
invite carries the sharer's relay URL only so the extension can check that, and it tells
you if they differ.

Settings: `quotapool.exclude` (extra patterns never sent),
`quotapool.maxFileSizeMB`, `quotapool.peerToPeer`.

## What protects the sharer

- Claude runs with `settingSources: []`, so hooks, MCP servers or settings in the
  recipient's project are never loaded. `CLAUDE.md` is read as plain text only.
- File tools may only touch the temp workspace.
- Commands run in Claude Code's sandbox (Seatbelt on macOS, bubblewrap on Linux). Writes
  are limited to the workspace, reads of `~/.ssh`, `~/.aws`, `~/.claude`, `~/.config` and
  similar are denied, and network access is limited to an allowlist. If the sandbox can't
  start, the session reports an error instead of running unsandboxed.
- Commands get a minimal environment, not the sharer's full shell environment.
- No transcripts are saved (`persistSession: false`). The workspace is deleted at the end.

## What protects the recipient

- `.env`, keys, `.git`, `node_modules` and files over the size limit are never sent.
- Claude's changes are applied as they arrive (or only when you click **Apply**, if you
  turn auto-apply off). Every applied file can be undone back to your version, and files
  with unsaved edits are never overwritten.
- Traffic is P2P over DTLS, or AES-GCM through the relay with a key the relay never sees.

## Development

```bash
npm run build
npm run typecheck
npm run test:e2e
E2E_REAL=1 npm run test:e2e
npm run test:vscode
npm run test:relay-setup
REAL=1 npm run test:relay-setup
node scripts/preview.mjs
npm run package
```

- `test:e2e` runs the local relay, a mock agent and a headless recipient. It covers P2P,
  relay-only, Wrap up, the allocation running out, ending mid-task (changes still
  arrive), and deleting leftovers from a crashed run.
- `E2E_REAL=1` does one run with real Claude Code. It uses the sharer's Claude usage.
- `test:vscode` packages the extension and runs it in your installed VS Code with a
  throwaway profile (your settings and extensions aren't touched). In one window it
  shares, joins, runs a task, checks the change is applied and can be undone, then ends
  the session. It also downloads the Agent SDK from npm and reads your plan limits.
  Test-only hooks exist only while `QUOTAPOOL_TEST` is set.
- `test:relay-setup` runs "Create my relay" against a fake wrangler: network retries, an
  expired code, a declined login, a missing workers.dev name, an expired saved login,
  Cancel, and a relay that never answers. `REAL=1` also installs the real wrangler and
  starts a real Cloudflare device login; `DEPLOY=1` deploys a throwaway relay with your
  wrangler login, checks it, and deletes it.
- `scripts/preview.mjs` serves the webview UI in a browser on port 5299, with a mock agent.
- `npm run package` rebuilds `quotapool.vsix`.

## Limits and next steps

- Plan usage is read from Claude Code in whole percentages, and it covers the whole account:
  if the sharer uses Claude themselves during one of the recipient's tasks, that counts too.
  API-key users share a dollar estimate instead.
- P2P uses public STUN only. Behind strict NATs it falls back to the relay, which counts
  against the Cloudflare free-plan request quota. A TURN server would avoid that.
- Messages lost during a reconnect aren't replayed. Resend the prompt if that happens.
- Sharing a personal Claude subscription with another person may conflict with
  Anthropic's terms. Check before using it beyond your own machines.
