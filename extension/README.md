# QuotaPool

**Hit your Claude limit mid-flow? Borrow someone else's.**

QuotaPool lets anyone with spare Claude quota share it with you. Chat or code on their plan
from your own VS Code: Claude works on their machine (on a sandboxed copy of your project),
and the changes land in yours.

## Quick start

There are two roles. The **sharer** has Claude quota to spare. The **recipient** wants to use
it. Both install QuotaPool.

### 1. Connect to a relay (once)

The two computers can't reach each other directly over the internet, so they meet at a
**relay**: a tiny server that passes messages between them. Everything is encrypted before
it leaves your computer, so the relay only ever sees scrambled bytes. QuotaPool doesn't run
a server of its own: the relay is one of you.

**Both of you must use the same relay URL.** One person creates it and sends the URL; the
other pastes it. The relay setup opens the first time QuotaPool starts; change it later
from the **QuotaPool** status bar item → *Change relay*.

- **Create my relay**: deploys the relay to your own free Cloudflare account in about
  2 minutes. You need Node.js. A Cloudflare page opens: log in (or sign up free) and click
  **Allow**; everything else is automatic. At the end you get a URL like
  `https://quotapool-relay.<you>.workers.dev`. Send it to the other person.
- **Already have a relay URL?** Paste the one you were sent and click **Connect**.

You can also enter your name here (optional). The other person sees it: "Rahul asked…",
"3% of Rahul's limit used".

### 2. Share (sharer)

Claude Code must be installed and logged in (run `claude` once in a terminal).

1. Run **QuotaPool: Share my Claude** from the Command Palette.
2. Pick how much to share with the slider: a % of your **5-hour limit**, read live from
   Claude Code. The bar shows what you've used, what you share and what you keep, with an
   estimate of how many tasks that covers. On an API key you share a $ amount instead.
3. Pick a duration and click **Start sharing**, then **Copy invite** and send it privately.
   Anyone with the invite can join until the session ends.
4. Watch Claude work in the panel. **Stop current task** or **End session** at any time.

### 3. Join (recipient)

1. Run **QuotaPool: Join a shared Claude session** and paste the invite.
2. Choose whether to share the open folder, or untick it to just chat (no files leave
   your computer). Optionally continue one of your own Claude sessions that ran out.
3. Ask Claude anything. Its changes are applied to your project as they arrive, each with
   **Undo**. The side panel shows how much of the shared limit is left.

If your relay isn't the one in the invite, you're shown both URLs and can switch to the
invite's relay in one click.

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
  There's no QuotaPool server in between: traffic goes peer-to-peer, or through your own
  relay, end-to-end encrypted either way.

## How it works

```
 Recipient (VS Code)                                Sharer (VS Code)
 ───────────────────                                ──────────────────────────────
 QuotaPool panel  ◀═══ WebRTC P2P (DTLS) ═══▶  QuotaPool panel
  snapshot + edits                                   └─ Claude Agent SDK → Claude Code
        ╲                                               sandboxed temp copy of the project
         ╲  wss · AES-GCM (end-to-end)     ╱
          ▼                               ▼
          Your Cloudflare Worker relay: 1 Durable Object per session
          (signaling + fallback; sees only encrypted bytes)
```

1. The sharer creates a session on the relay; the invite carries the session id, a token
   and the encryption key.
2. Both sides meet on the relay, then switch to a direct WebRTC connection. If that's
   blocked, traffic stays on the relay, still encrypted end to end.
3. The recipient's project is sent once, then only local edits with each prompt. Claude
   runs on the sharer's temp copy; messages, commands and changed files stream back.
4. Usage comes from Claude Code's plan data and counts only while the recipient's tasks
   run. When the share is used up, Claude stops.

The Claude Agent SDK is downloaded once from Anthropic's npm package and checked against
its sha512.

## Security

- **Sharer**: Claude runs with no project hooks, MCP servers or settings, in Claude Code's
  sandbox (writes limited to the temp copy, `~/.ssh`, `~/.aws`, `~/.claude`… unreadable,
  network allowlist). No transcripts are saved; the copy is deleted when the session ends.
- **Recipient**: `.env`, keys, `.git`, `node_modules` and large files are never sent.
- **Transport**: P2P over DTLS, or AES-GCM through the relay with a key only the two
  sides have (it's in the invite).

## FAQ

**Does the recipient need a Claude plan?** No. Only the sharer needs Claude Code installed
and logged in. The recipient only needs VS Code and QuotaPool.

**Does it cost anything?** No. QuotaPool is free, and the relay runs on Cloudflare's free
plan, where idle sessions cost nothing.

**What does the sharer see?** Your prompts, Claude's replies and the files you chose to
share, in a temporary copy that's deleted when the session ends. `.env` files, keys and
`.git` are never sent. Untick the *Share …* box when joining to send no files at all.

**What happens when the share runs out?** Claude stops, the changes made so far are sent
to you, and the session ends. Your applied changes stay, with Undo.

**Can the relay read my code?** No. Everything is encrypted on your computer with a key
that's only in the invite. The relay passes along bytes it can't read.

**Is sharing a Claude subscription allowed?** It may conflict with Anthropic's terms for
personal plans. Check them before sharing beyond your own machines.

## Support

QuotaPool is free and open source. If it saved your flow,
[buy me a chai ☕](https://buymeachai.in/icebear) (or run *QuotaPool: Buy me a chai*).

Source and self-hosting: [github.com/icebear-exe/QuotaPool](https://github.com/icebear-exe/QuotaPool). MIT.
