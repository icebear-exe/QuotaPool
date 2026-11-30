# QuotaPool

Share your Claude Code with a teammate for a while, or use theirs, without leaving VS Code.

## First time: connect to a relay

A relay is a small meeting point on the internet that passes messages between your computer
and the other person's. Everything is encrypted before it leaves your computer, so the relay
only sees scrambled data. You both need the same relay.

When the extension first opens, you can also enter **your name** (optional). It's shown to
the people you share with: "Rahul asked…", "You used 20% of Rahul's limit". Change it any
time with **QuotaPool: Set your name**.

Then pick a relay:

- **Create my own relay**: free on your Cloudflare account, about 2 minutes. You need
  Node.js; you log in to Cloudflare once in the browser and the rest is automatic. Then
  send the relay URL to the people you'll share with.
- **Already have a relay URL?**: paste the one someone gave you.

Right after the relay is set up, QuotaPool downloads the **Claude Agent SDK** (Anthropic's
library that drives your Claude Code when you share) straight from Anthropic's official npm
package. It takes a few seconds, happens once, and needs no Node.js. The download is checked
against npm's checksum.

Change it any time with **QuotaPool: Set up or change relay** or from the status
bar item.

## Share your Claude

You need Claude Code installed and logged in on this computer (run `claude` once in a terminal).

1. Run **QuotaPool: Share my Claude (start a session)** from the Command Palette.
2. Choose how much to give with the slider: a percentage of your Claude **5-hour limit**,
   read live from Claude Code (the same numbers as `/usage`). The bar shows what you've
   already used, what you share and what you keep, plus an estimate of how many typical
   tasks that is. The estimate gets closer after your first session. On an API key the
   allocation is set in dollars instead. Pick a duration and click **Start sharing**.
3. Click **Copy invite** and send it to the person privately.
4. Watch what Claude does in the panel. Click **Stop current task** or **End session** at any time.

Usage updates every minute while Claude works, and again when each task finishes. Only
usage while one of their tasks runs counts toward the share. If you use Claude yourself
during one of their tasks, that counts too, because Claude Code reports one total for your
account.

Each **Share** is a separate session with its own invite and allocation, so you can share
with several people at once. If you use someone's public relay and it's full, you'll see "This relay is full right
now"; try again later or change to your own relay.

Their project is copied to a temporary folder on your computer. Claude works on it in a
sandbox and can't read your other files or secrets. The folder is deleted when the session
ends.

## Use someone's Claude

1. Run **QuotaPool: Join a shared Claude session** and paste the invite. You must
   be on the same relay as the sharer; you're told if you aren't.
2. Choose whether to **share this folder**. Untick it to just chat: no files leave your
   computer, and Claude answers with code in its replies.
3. Optionally **continue one of your own Claude Code sessions** (for example one that hit
   its limit). Pick the session and how much to send:
   - **Overview**: the goal, your latest requests and Claude's last reply.
   - **Balanced**: every request and reply, condensed, with the latest exchanges in full.
   - **Deep**: everything word for word (high token usage).

   Only your requests and Claude's written replies are sent. Tool calls and their output
   are left out, and obvious secrets are masked. Use **Preview what will be sent** to check
   first, then **Continue where I left off** once you're connected.
4. Ask Claude for changes. You see its messages, tool calls and commands live, plus how much
   of the allocation is left. Pick the model next to **Send**: it's the sharer's own Claude Code
   list, the latest of each family plus older versions (e.g. Opus 4.8, Sonnet 4.6). Sonnet
   costs about half as much as Opus and Haiku much less, so the same allocation goes further.
   Press **Esc** to stop a task.
5. Claude's changes are written to your project as soon as they arrive (**Apply Claude's
   changes automatically**, on by default). Each file is listed under **Applied to your
   project** with **Undo**, which puts back your version from before Claude changed it.
   Files you have unsaved edits in are never overwritten; they wait for you. Untick the
   box to review each change first (compare, then **Apply** or **Discard**).
6. Click **Wrap up** to have Claude finish and summarize, or **End session** to stop. You get
   Claude's changes either way.

`.env` files, keys, `.git` and `node_modules` are never sent.

## Settings

- `quotapool.relayUrl`: your relay (set by the relay setup).
- `quotapool.defaultBudgetUsd`, `quotapool.defaultMinutes`: defaults for new
  sessions.
- `quotapool.claudePath`: your Claude Code executable, if it isn't found automatically.
- `quotapool.sandbox`: run Claude's commands in the sandbox when sharing (on by default).
- `quotapool.yourName`: your name, shown to the people you share with (optional).
- `quotapool.autoApply`: apply Claude's changes as they arrive (on by default).
- `quotapool.exclude`, `quotapool.maxFileSizeMB`: what is never sent when you join.
