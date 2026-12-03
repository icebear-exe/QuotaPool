// Errors shown to people must read like sentences. Claude Code, Node and the network
// produce things like "[ede_diagnostic] result_type=user stop_reason=null" or
// "spawn UNKNOWN": map the ones we know, and replace anything else that looks technical.
// The raw text still goes to the Output log.

const RULES: [RegExp, string][] = [
  [/ede_diagnostic|result_type=|stop_reason=|error_during_execution|aborted by user|request was aborted|AbortError/i,
    'Claude stopped before finishing. The changes made so far are kept; send a message to continue.'],
  [/error_max_turns|max(imum)? turns/i, 'Claude reached its step limit for one task. Send “continue” to keep going.'],
  [/prompt is too long|context (length|window)|too many tokens/i, 'The conversation got too long for Claude. Wrap up, or start a new session and continue from the hand-over.'],
  [/spawn UNKNOWN|ENAMETOOLONG|E2BIG|spawn .*EINVAL/i, "Claude Code couldn't start on the sharer's computer. Try again; if it keeps happening, the sharer should update QuotaPool and Claude Code."],
  [/ENOENT|command not found/i, "Claude Code couldn't be started on the sharer's computer (a program or file was missing). The sharer should check that Claude Code is installed."],
  [/usage limit|limit reached|hit your limit|out of extra usage|credit balance/i, "The sharer's Claude limit is reached. It resets later, or the sharer can extend it."],
  [/rate.?limit|\b429\b|overloaded|\b529\b/i, 'Claude is busy right now. Wait a minute and try again.'],
  [/authenticat|\b401\b|\b403\b|invalid api key|oauth|log ?in again|not logged in/i, "The sharer's Claude login has expired. They need to log in to Claude Code again."],
  [/ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|socket hang up|network/i, "The sharer's computer lost its connection to Claude. Try again in a moment."],
  [/exited with code|process exited|SIGTERM|SIGKILL|terminated|crash/i, "Claude Code stopped unexpectedly on the sharer's computer. Send your message again to continue."],
  [/invalid zip|zip data|unexpected EOF|invalid (block|distance)/i, "Your project didn't arrive complete. Leave the session and join again to send it once more."],
  [/link closed|data channel closed|websocket/i, 'The connection dropped. It reconnects on its own; try again in a moment.'],
];

const TECHNICAL = /[[\]{}=]|_[a-z]|\bat \S+ \(|\b[A-Z]{2,}[A-Z0-9_]*\b|Error:|0x[0-9a-f]|\/[\w.-]+\/|\\[\w.-]+\\|\bnull\b|\bundefined\b/;

/** For errors on this computer (not the sharer's): technical text becomes a pointer to the log. */
export function friendlyLocalError(raw: string | undefined | null): string {
  const text = String(raw ?? '').trim();
  if (/invalid zip|zip data/i.test(text)) return friendlyError(text);
  if (!text || text.length > 240 || TECHNICAL.test(text)) return 'Something went wrong. The details are in Output → QuotaPool.';
  return text;
}

/** A readable message for anything that went wrong. Readable messages pass through. */
export function friendlyError(raw: string | undefined | null, fallback = 'Something went wrong on the sharer’s computer. Try again.'): string {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  for (const [re, msg] of RULES) if (re.test(text)) return msg;
  if (text.length > 240 || TECHNICAL.test(text)) return fallback;
  return text;
}
