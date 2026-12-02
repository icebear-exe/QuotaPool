# QuotaPool

Hit your Claude limit mid-flow? Borrow someone else's. QuotaPool lets anyone share spare
Claude quota with you: chat or code on their plan from your own VS Code.

[![Buy me a chai](https://img.shields.io/badge/Buy%20me%20a%20chai-%E2%98%95-orange)](https://buymeachai.in/icebear)

A **sharer** lends a % of their Claude Code 5-hour limit (or a $ amount on an API key). A
**recipient** uses it from their own VS Code: Claude runs on the sharer's machine against a
sandboxed copy of the recipient's project, and the changes are applied to the recipient's
workspace.

## How it works

```mermaid
flowchart LR
  U["👤 <b>You</b> (recipient)<br/>VS Code + QuotaPool<br/><i>your project and prompts</i>"]
  R["🔒 <b>Relay</b><br/>a Cloudflare Worker<br/>one of you owns<br/><i>passes encrypted messages,<br/>can't read them</i>"]
  S["💻 <b>Sharer</b><br/>VS Code + QuotaPool<br/><i>Claude works on a sandboxed<br/>copy of your project</i>"]

  U <-- "prompts, files →<br/>← replies, changes" --> R
  R <-- "prompts, files →<br/>← replies, changes" --> S
  U -. "direct peer-to-peer link when the network allows (skips the relay)" .- S
```

Everything is encrypted on your computer before it leaves, with a key that only exists in the
invite. The relay is just a meeting point: it forwards bytes it can't read, and once a direct
link is up, traffic skips it entirely.

1. The sharer creates a session on the relay and sends the `qp1_…` invite (relay URL,
   session id, per-role token, AES key). Both sides must use the **same relay**.
2. Both connect to the session's Durable Object, swap WebRTC offers through it (encrypted
   with the invite key), then move to a direct data channel. If P2P fails, traffic stays
   on the relay, still end-to-end encrypted.
3. The recipient sends a project snapshot once, then local edits with each prompt. The
   sharer runs Claude Code on a temp copy and streams events, commands and changed files.
4. Usage is read from Claude Code's plan data (`/usage`) and counted only while a
   recipient task runs; the task is stopped when the share is used up.

| Part | Path | Notes |
|---|---|---|
| Relay | `relay/` | Worker + Durable Objects (`Room` per session, `Limits`). Stores only token hashes. Hibernating WebSockets, so idle sessions cost nothing. |
| Transport | `shared/link.ts` | WebRTC P2P with relay fallback; chunked (60 KB P2P / 512 KB relay) with backpressure. |
| Sharer agent | `agent/` | Session, workspace, Claude Agent SDK runner, plan accounting. Also a CLI. |
| Extension | `extension/` | Recipient and sharer panels, relay setup (`cloudflare.ts`), SDK download (`sdk.ts`). |

## Relay

The extension sets it up on first launch: **Create my relay** deploys `relay/` to the
user's own Cloudflare account (wrangler installed once into VS Code storage, Cloudflare
device login, retries with backoff), or **Already have a relay URL?** connects to one.

By hand:

```bash
cd relay && npx wrangler login && npx wrangler deploy
```

No secrets and no limits by default. For a public relay, set these vars in the dashboard
(kept across deploys via `keep_vars`):

| Var | Effect |
|---|---|
| `MAX_ACTIVE_SESSIONS` | New sessions get 503 "relay is full" |
| `MAX_SESSIONS_PER_IP_HOUR` | New sessions from that IP get 429 |
| `MAX_SESSION_MINUTES` | Caps session length (default 480) |

## Sharing from a terminal

```bash
node dist/agent.mjs share --relay https://quotapool-relay.<you>.workers.dev --share 20 --minutes 120
```

`--share <percent>` of the 5-hour limit, or `--budget <usd>` · `--model <id>` ·
`--name <name>` · `--allow-domain <d>` · `--no-sandbox` · `--no-p2p` · `-v`. Type `status`,
`stop` or `end` while sharing.

## Reliability

- Every message carries a sequence number; the receiver delivers in order exactly once and
  acks. Unacked messages are resent after a reconnect, a P2P ↔ relay switch, or when acks
  stop for 15 s (checked over the relay, in case the direct channel died silently).
- While a session is live the sharer's computer is kept from idle sleep (`caffeinate` on
  macOS, `SetThreadExecutionState` on Windows, `systemd-inhibit` on Linux), tied to the
  VS Code process and released when the session ends.

## Security

- **Sharer**: `settingSources: []` (no project hooks, MCP or settings), file tools limited
  to the workspace, commands in Claude Code's sandbox (Seatbelt / bubblewrap; credential
  dirs unreadable; writes only inside the workspace, with `HOME`/`TMPDIR` pointed there via
  `CLAUDE_ENV_FILE`; downloads from any host), minimal env,
  `persistSession: false`, workspace deleted on end, crash or next start. Installs and
  downloads (`node_modules`, `.venv`, `.agents`, caches) stay in the workspace and are never
  sent back.
- **Sharer without a sandbox** (native Windows, or `quotapool.sandbox` off): commands
  auto-run through `agent/src/guard.ts`, which refuses absolute/home/`..` paths outside
  the workspace, credentials, admin, registry, services, installs, uploads and remote
  scripts. Claude also gets `SAFETY_RULES`. `--ask` (CLI) or unticking *Auto-run* asks per command.
- **Recipient**: `.env`, keys, `.git`, `node_modules` and large files are never sent; files
  with unsaved edits are never overwritten; every applied change can be undone.
- **Claude Agent SDK**: not bundled (Anthropic, all rights reserved). Downloaded once from
  npm at the exact build version, sha512-verified, only `sdk.mjs` kept.

## Development

```bash
npm install && npm run build
npm run typecheck
npm run test:e2e              # relay + mock agent + headless recipient
npm run test:vscode           # packaged extension in real VS Code, throwaway profile
npm run test:relay-setup      # "Create my relay" vs a fake wrangler (REAL=1 / DEPLOY=1 for Cloudflare)
node scripts/preview.mjs      # webview UI on :5299 (PREVIEW_SHARE=20 for plan mode)
npm run package               # quotapool.vsix
```

## Limits

- Plan usage is account-wide and in whole percent: the sharer's own use during a recipient
  task counts too.
- STUN only; strict NATs fall back to the relay.
- Messages lost during a reconnect aren't replayed.

## Support

Free and open source. If QuotaPool saved your flow, [buy me a chai ☕](https://buymeachai.in/icebear).

MIT
