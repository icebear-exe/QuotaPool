// Token numbers, folded away under "Token details" so the usage box stays short.
// They are Claude Code's own per-request counts (summed over every API call, subagents
// included). Most of the total is the conversation being re-read from the prompt cache
// on every step, which is cheap; the % / $ above is what counts against the limit.

import { TokenCounts, fmtTokens, totalTokens } from '../../../shared/protocol';

export function renderTokenDetails(box: HTMLDetailsElement, t?: TokenCounts, last?: TokenCounts): void {
  if (!t || totalTokens(t) === 0) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  let summary = box.querySelector('summary');
  if (!summary) {
    summary = document.createElement('summary');
    box.append(summary);
  }
  summary.textContent = `Token details · ${fmtTokens(totalTokens(t))} processed`;
  summary.title = 'Show how the token count breaks down';
  box.querySelector('.tok-grid')?.remove();
  box.querySelector('.tok-note')?.remove();
  const grid = document.createElement('dl');
  grid.className = 'tok-grid';
  const row = (k: string, v: number, hint: string) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    dt.title = hint;
    const dd = document.createElement('dd');
    dd.textContent = fmtTokens(v);
    dd.title = `${v.toLocaleString()} tokens`;
    grid.append(dt, dd);
  };
  row('Written by Claude', t.output, 'Replies, code and thinking Claude produced');
  row('New input', t.input + t.cacheWrite, 'Text sent to Claude for the first time (files read, your messages, command output)');
  row('Re-read from cache', t.cacheRead, 'Every step re-sends the conversation so far; cached reads cost about a tenth of new input');
  if (last && totalTokens(last)) row('Last task', totalTokens(last), 'All tokens of the most recent task');
  const note = document.createElement('p');
  note.className = 'tok-note muted';
  note.textContent = "Claude Code's own counts. Re-reads make the total large; the % above is what counts against the limit.";
  box.append(grid, note);
}
