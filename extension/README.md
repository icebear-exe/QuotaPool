# QuotaPool

**Hit your Claude limit mid-flow? Borrow a teammate's.**

QuotaPool pools spare Claude quota across your team. Chat or code on a teammate's plan from
your own VS Code: Claude works on their machine (on a sandboxed copy of your project), and
the changes land in yours.

## Features

- **Share a % of your 5-hour limit**: slider over your live plan usage (same data as
  `/usage`), with an estimate of how many tasks it covers. API-key users share a $ amount.
- **Hard cap**: the session stops when the share is used up; usage updates every minute.
- **Continue a session that hit its limit**: carry an earlier Claude Code session over as
  context (overview, balanced or deep), with secrets masked and tool output dropped.
- **Live view**: messages, tool calls and a terminal of the commands Claude runs.
- **Auto-apply with undo**: changes are written as they arrive; per-file **Undo**. Files
  with unsaved edits are never overwritten.
- **Model picker**: the sharer's model list, older versions included. Cheaper models make
  the share last longer.
- **Chat only**: join without sending any files.
- **Several sessions at once** per sharer, each with its own invite and limit.
- **Your own relay in 2 minutes**: one click deploys it to your free Cloudflare account.

## How it works

```
 Recipient (VS Code)                                Sharer (VS Code)
 ───────────────────                                ──────────────────────────────
 QuotaPool panel  ◀═══ WebRTC P2P (DTLS) ═══▶  QuotaPool panel
  snapshot + edits                                   └─ Claude Agent SDK → Claude Code
        ╲                                               sandboxed temp copy of the project
         ╲  wss · AES-GCM (end-to-end)     ╱
          ▼                               ▼
          Cloudflare Worker relay: 1 Durable Object per session
          (signaling + fallback; sees only encrypted bytes)
```

## Quick start

1. **Relay** (first launch): **Create my relay** (needs Node.js; you click *Allow* on a
   Cloudflare page) or paste a relay URL. **Both people must use the same relay URL.**
2. **Share**: *QuotaPool: Share my Claude*, pick the share and duration, **Start sharing**,
   send the invite privately.
3. **Join**: *QuotaPool: Join a shared Claude session*, paste the invite. If your relay
   differs, you're told which one the invite uses and can switch in one click.

Sharing needs Claude Code installed and logged in. The Claude Agent SDK is downloaded once
from Anthropic's npm package and checked against its sha512.

## Security

- **Sharer**: Claude runs with no project hooks, MCP servers or settings, in Claude Code's
  sandbox (writes limited to the temp copy, `~/.ssh`, `~/.aws`, `~/.claude`… unreadable,
  network allowlist). No transcripts are saved; the copy is deleted when the session ends.
- **Recipient**: `.env`, keys, `.git`, `node_modules` and large files are never sent.
- **Transport**: P2P over DTLS, or AES-GCM through the relay with a key only the two
  sides have (it's in the invite).

## Settings

| Setting | |
|---|---|
| `quotapool.relayUrl` | Your relay (set by the setup page) |
| `quotapool.yourName` | Name shown to the other person (optional) |
| `quotapool.autoApply` | Apply changes as they arrive (default on) |
| `quotapool.sandbox` | Sandbox Claude's commands when sharing (default on) |
| `quotapool.claudePath` | Claude Code executable, if not found automatically |
| `quotapool.exclude`, `quotapool.maxFileSizeMB` | What is never sent when joining |
| `quotapool.defaultBudgetUsd`, `quotapool.defaultMinutes` | Defaults for new sessions |

## Support

QuotaPool is free and open source. If it saved your flow,
[buy me a chai ☕](https://buymeachai.in/icebear) (or run *QuotaPool: Buy me a chai*).

Source and self-hosting: [github.com/icebear-exe/QuotaPool](https://github.com/icebear-exe/QuotaPool). MIT.
