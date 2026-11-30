# QuotaPool

Hit your Claude limit mid-flow? Borrow a teammate's. QuotaPool pools spare Claude quota
across your team: chat or code on their plan from your own VS Code.

[![Buy me a chai](https://img.shields.io/badge/Buy%20me%20a%20chai-%E2%98%95-orange)](https://buymeachai.in/icebear)

A **sharer** lends a % of their Claude Code 5-hour limit (or a $ amount on an API key). A
**recipient** uses it from their own VS Code: Claude runs on the sharer's machine against a
sandboxed copy of the recipient's project, and the changes are applied to the recipient's
workspace.

## How it works

```mermaid
flowchart LR
  subgraph REC["Recipient · VS Code"]
    RP["QuotaPool panel<br/>snapshot + local edits<br/>auto-apply · undo"]
  end
  subgraph SHR["Sharer · VS Code or CLI"]
    SP["QuotaPool panel"] --> AG["Claude Agent SDK → Claude Code<br/>sandboxed temp copy<br/>share of the 5-hour limit enforced"]
  end
  RLY[("Cloudflare Worker relay<br/>1 Durable Object per session<br/>signaling + fallback")]
  RP <== "WebRTC data channel (DTLS)" ==> SP
  RP <-. "wss · AES-GCM end-to-end" .-> RLY
  SP <-. "wss · AES-GCM end-to-end" .-> RLY
```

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

## Security

- **Sharer**: `settingSources: []` (no project hooks, MCP or settings), file tools limited
  to the workspace, commands in Claude Code's sandbox (Seatbelt / bubblewrap; credential
  dirs unreadable; network allowlist), minimal env, `persistSession: false`, workspace
  deleted on end, crash or next start.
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
- Sharing a personal Claude subscription may conflict with Anthropic's terms.

## Support

Free and open source. If QuotaPool saved your flow, [buy me a chai ☕](https://buymeachai.in/icebear).

MIT
