# QuotaPool

**Hit your Claude limit mid-flow? Borrow someone else's.**

QuotaPool lets anyone with spare Claude quota share it with you. Chat or code on their plan
from your own VS Code: Claude works on their machine (on a sandboxed copy of your project),
and the changes land in yours.

## Quick start

Open the Command Palette: **⌘ Cmd + Shift + P** on Mac, **Ctrl + Shift + P** on Windows/Linux.

**Share your Claude** (needs Claude Code, or just the Claude Code extension, signed in)
1. Run *QuotaPool: Share my Claude*
2. First time only, pick a relay: **Create my relay** (click **Allow** on the Cloudflare page, up to 5 minutes, free) or paste a relay URL. Then **Done, continue**
3. Set the % with the slider, then **Start sharing**
4. **Copy invite** and send it privately, with your relay URL if they don't have it yet

**Use someone's Claude**
1. Run *QuotaPool: Join a shared Claude session*
2. First time only: paste the sharer's relay URL, **Connect**, then **Done, continue**
3. Paste the invite (the `qp1_…` code), then **Continue**
4. Choose to share this folder or just chat, then **Join session**
5. Ask Claude anything; changes land in your project

**Change or copy your relay**
Both of you must use the same relay URL, so you may need to switch.
- Change: Command Palette → *QuotaPool: Set up or change relay*
- Copy: status bar **QuotaPool** → *Copy relay URL*
- An invite for a different relay? Join shows **Switch to the invite's relay and continue**

## Features

- **Share a % of your 5-hour limit**: slider over your live plan usage (same data as
  `/usage`), with an estimate of how many tasks it covers. API-key users share a $ amount.
- **Hand-over, not a cliff**: at 90% of the share Claude stops and writes what's done,
  what changed and what's left, so you can carry on later. At 100% it stops.
- **Extend limit**: when the share runs out the session stays open; the sharer adds more
  from their live 5-hour limit in one click and you keep going.
- **Survives a dropped connection**: every message is numbered and confirmed; anything lost
  when the direct link drops, the network blips or a laptop naps is sent again, in order.
- **Stays awake while sharing**: the sharer's computer won't idle-sleep during a session
  (the screen can still lock). VS Code has to stay open; a closed MacBook lid still sleeps
  unless it's on power with an external display.
- **Continue a session that hit its limit**: carry an earlier Claude Code session over as
  context (overview, balanced or deep), with secrets masked and tool output dropped.
- **Live view**: messages, tool calls and a terminal of the commands Claude runs.
- **Auto-apply with undo**: changes are written as they arrive; per-file **Undo**. Files
  with unsaved edits are never overwritten.
- **Model picker**: the sharer's model list, older versions included. Cheaper models make
  the share last longer.
- **Chat only**: join without sending any files.
- **Several sessions at once** per sharer, each with its own invite and limit.
- **Your own relay in up to 5 minutes**: one click deploys it to your free Cloudflare account.
  There's no QuotaPool server in between: traffic goes peer-to-peer, or through your own
  relay, end-to-end encrypted either way.

## How it works

![How QuotaPool works: you, the relay and the sharer](https://raw.githubusercontent.com/icebear-exe/QuotaPool/main/extension/media/how-it-works.png)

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
  commands can write only inside the temp copy; their home and temp folders point there too).
  Claude can download what a task needs from any site; installs, downloads and tool folders
  stay in the copy and are never sent back. No transcripts are saved; the copy is deleted
  when the session ends.
- **Sharer on Windows** (no sandbox there): commands auto-run through a command guard that
  blocks anything outside the shared folder, credentials, system changes, uploads and
  remote scripts, and Claude is told the same rules. Untick *Auto-run* to approve each one.
- **Recipient**: `.env`, keys, `.git`, `node_modules` and large files are never sent.
- **Transport**: P2P over DTLS, or AES-GCM through the relay with a key only the two
  sides have (it's in the invite).

## FAQ

**Does the recipient need a Claude plan?** No. Only the sharer needs Claude Code (the
terminal app or just the Claude Code extension), signed in. Sharing is blocked until it is. The recipient only needs VS Code and QuotaPool.

**Does it cost anything?** No. QuotaPool is free, and the relay runs on Cloudflare's free
plan, where idle sessions cost nothing.

**What does the sharer see?** Your prompts, Claude's replies and the files you chose to
share, in a temporary copy that's deleted when the session ends. `.env` files, keys and
`.git` are never sent. Untick the *Share …* box when joining to send no files at all.

**What happens when the share runs out?** Claude stops, the changes made so far are sent
to you, and the session ends. Your applied changes stay, with Undo.

**Can the relay read my code?** No. Everything is encrypted on your computer with a key
that's only in the invite. The relay passes along bytes it can't read.

**Can the sharer stop at any time?** Yes. *Stop current task* stops Claude right away, and
*End session* ends it for both sides. The recipient still gets the changes made so far.

**What if a direct connection isn't possible?** Nothing changes for you: on strict networks
(office firewalls, some hotspots) traffic simply stays on the relay, still end-to-end
encrypted.

## Support

QuotaPool is free and open source. If it saved your flow,
[buy me a chai ☕](https://buymeachai.in/icebear) (or run *QuotaPool: Buy me a chai*).

Source and self-hosting: [github.com/icebear-exe/QuotaPool](https://github.com/icebear-exe/QuotaPool). MIT.
