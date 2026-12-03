// Webview for "Share my Claude": setup form, invite, live status, and the network link.
// The extension host runs the session (workspace + Claude); this side moves bytes.

import { Link, LinkState } from '../../../shared/link';
import { Header, PlanLimits, Usage, allocationRatio } from '../../../shared/protocol';

import { follow } from './follow';
import { renderTokenDetails } from './tokens';
import { keepButtonsVisible } from './theme';
keepButtonsVisible();
declare function acquireVsCodeApi(): { postMessage(m: unknown): void };
const vscode = acquireVsCodeApi();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const dot = $('dot');
const statusEl = $('status');
const timerEl = $('timer');
const setup = $('setup');
const live = $('live');
const form = $<HTMLFormElement>('startForm');
const budgetIn = $<HTMLInputElement>('budget');
const minutesIn = $<HTMLSelectElement>('minutes');
const startBtn = $<HTMLButtonElement>('start');
const formError = $('formError');
const progress = $('progress');
const inviteEl = $('invite');
const copyBtn = $<HTMLButtonElement>('copy');
const stopBtn = $<HTMLButtonElement>('stopTask');
const endBtn = $<HTMLButtonElement>('end');
const activity = $('activity');
const usageBox = $('usage');
const usagePct = $('usagePct');
const usageLabel = $('usageLabel');
const usageBar = $('usageBar');
const usageLeft = $('usageLeft');
const usageDetail = $('usageDetail');
const usageTokens = $<HTMLDetailsElement>('usageTokens');
const limitsNote = $('limitsNote');
const planBox = $('planBox');
const usdBox = $('usdBox');
const shareIn = $<HTMLInputElement>('share');
const shareOut = $('shareOut');
const estimateEl = $('estimate');
const usdEstimate = $('usdEstimate');
const fiveText = $('fiveText');
const fiveUsed = $('fiveUsed');
const fiveShare = $('fiveShare');
const weekText = $('weekText');
const autoRunIn = $<HTMLInputElement>('autoRun');
/** Explains what auto-run means without a sandbox (native Windows, or the setting is off). */
function renderAutoRun(windows: boolean): void {
  const why = windows ? "Windows has no command sandbox." : 'The command sandbox is off (setting quotapool.sandbox).';
  $('sandboxNote').textContent = autoRunIn.checked
    ? `${why} Commands run without asking, but QuotaPool blocks any that reach outside the shared folder, touch credentials or change your system. The folder is deleted when the session ends.`
    : `${why} A dialog asks you to Allow each command Claude wants to run.`;
}
follow(activity);

/** The recipient's display name ('' until they join, or if they gave none). */
let peerName = '';
let lastState: { s: LinkState; online: boolean } | null = null;
const them = () => peerName || 'them';

/** 'plan' = a share of the real 5-hour limit; 'usd' = Claude Code's dollar estimate. */
let mode: 'plan' | 'usd' = 'usd';
let est = { pointsPerTask: 3, usdPerTask: 0.4, learned: false };
let five: { used: number; resetsAt: string | null } | undefined;

let link: Link | null = null;
let chain: Promise<void> = Promise.resolve();
/** Messages held while the recipient is offline (the relay would drop them). */
const outbox: { h: Header; body?: Uint8Array }[] = [];
/** Cap the held messages; live text and tool events go first, never changes or results. */
const OUTBOX_MAX = 3000;
const sendNow = (h: Header, body?: Uint8Array) => {
  chain = chain.then(() => link?.send(h, body)).catch((err) => log(`send failed: ${err}`));
};
let expAt = 0;
let ended = false;
let firstActivity = true;
let busy = false;
/** Start stays disabled until the limits are read: the allocation depends on them. */
let limitsReady = false;

window.addEventListener('message', (e) => {
  const m = e.data as { type: string; [k: string]: any };
  switch (m.type) {
    case 'defaults':
      budgetIn.value = String(m.budget);
      if ([...minutesIn.options].some((o) => o.value === String(m.minutes))) minutesIn.value = String(m.minutes);
      $('relayHost').textContent = m.relay || 'not set';
      if (m.noSandbox) {
        $('autoRunBox').hidden = false;
        autoRunIn.checked = m.autoRun !== false;
        renderAutoRun(m.windows);
        autoRunIn.addEventListener('change', () => renderAutoRun(m.windows));
      }
      break;
    case 'relay':
      $('relayHost').textContent = m.host || 'not set';
      showError('');
      break;
    case 'peer':
      peerName = String(m.name || '');
      addActivity('info', `${peerName} joined.`);
      if (lastState) onState(lastState.s, lastState.online);
      break;
    case 'limits':
      onLimits(m as unknown as Parameters<typeof onLimits>[0]);
      break;
    case 'progress':
      progress.textContent = m.text;
      break;
    case 'error':
      ($('extendGo') as HTMLButtonElement).disabled = false;
      startBtn.disabled = !limitsReady;
      progress.textContent = '';
      if (live.hidden) showError(m.message);
      else addActivity('info', `Error: ${m.message}`);
      break;
    case 'connect':
      void connect(m as unknown as Parameters<typeof connect>[0]);
      break;
    case 'send': {
      const h = m.h as Header;
      const body = m.body as Uint8Array | undefined;
      // Keep order: a large patch must arrive before "end". While the recipient is offline
      // (asleep, network down) hold everything and send it when they're back.
      if (link && !lastState?.online && h.t !== 'end') {
        outbox.push({ h, body });
        if (outbox.length > OUTBOX_MAX) {
          const i = outbox.findIndex((x) => x.h.t === 'ev');
          outbox.splice(i >= 0 ? i : 0, 1);
        }
        break;
      }
      sendNow(h, body);
      break;
    }
    case 'extendInfo':
      showExtend(m as unknown as Parameters<typeof showExtend>[0]);
      break;
    case 'extended':
      $('extendBox').hidden = true;
      ($('extendGo') as HTMLButtonElement).disabled = false;
      break;
    case 'close':
      // Whatever is still held goes out first, in case they come back in time.
      for (const x of outbox.splice(0)) sendNow(x.h, x.body);
      chain = chain.then(() => link?.flushAndClose());
      break;
    case 'usage':
      renderUsage(m.usage);
      break;
    case 'activity':
      addActivity(m.kind, m.text);
      break;
    case 'copied':
      copyBtn.textContent = 'Copied';
      setTimeout(() => (copyBtn.textContent = 'Copy invite'), 1500);
      break;
    case 'ended':
      onEnded(m.reason);
      break;
  }
});
vscode.postMessage({ type: 'ready' });

// "Buy me a chai" links: the extension opens the page.
document.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest?.('[data-support]')) vscode.postMessage({ type: 'support' });
});


form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!limitsReady) return;
  if (mode === 'plan') {
    showError('');
    startBtn.disabled = true;
    vscode.postMessage({ type: 'start', mode: 'plan', share: Number(shareIn.value), minutes: Number(minutesIn.value), autoRun: autoRunIn.checked });
    return;
  }
  const budget = Number(budgetIn.value);
  if (!(budget >= 0) || budgetIn.value.trim() === '') return showError('Enter an allocation of 0 or more.');
  showError('');
  startBtn.disabled = true;
  vscode.postMessage({ type: 'start', mode: 'usd', budget, minutes: Number(minutesIn.value), autoRun: autoRunIn.checked });
});
budgetIn.addEventListener('input', () => {
  showError('');
  renderUsdEstimate();
});
shareIn.addEventListener('input', renderPlanEstimate);
$('useUsd').addEventListener('click', () => setMode('usd'));
$('usePlan').addEventListener('click', () => setMode('plan'));

function setMode(m: 'plan' | 'usd'): void {
  mode = m;
  planBox.hidden = m !== 'plan';
  usdBox.hidden = m !== 'usd';
  budgetIn.required = m === 'usd';
  if (m === 'plan') renderPlanEstimate();
  else renderUsdEstimate();
}

function onLimits(m: {
  loading: boolean;
  claudeFound?: boolean;
  limits?: PlanLimits | null;
  pointsPerTask?: number;
  usdPerTask?: number;
  learned?: boolean;
  blocked?: string;
  account?: string;
  claudeVersion?: string;
}): void {
  $('blockedBox').hidden = true;
  if (m.loading) {
    limitsReady = false;
    startBtn.disabled = true;
    progress.textContent = 'Reading your Claude limits…';
    limitsNote.hidden = false;
    limitsNote.textContent = 'Checking your Claude limits…';
    return;
  }
  if (m.blocked) {
    // No Claude, or not logged in: nothing to share, so Start stays off.
    limitsReady = false;
    startBtn.disabled = true;
    progress.textContent = '';
    limitsNote.hidden = true;
    planBox.hidden = true;
    usdBox.hidden = true;
    $('blockedBox').hidden = false;
    $('blockedText').textContent = m.blocked;
    return;
  }
  limitsReady = true;
  startBtn.disabled = false;
  progress.textContent = '';
  const line = [m.account ? `Sharing from Claude account: ${m.account}` : '', m.claudeVersion ? `Claude Code ${m.claudeVersion}` : ''].filter(Boolean).join(' · ');
  $('accountLine').hidden = !line;
  $('accountLine').textContent = line;
  $('accountLine').title = 'The newest Claude Code on this computer is used. Its version decides which models they can pick';
  est = { pointsPerTask: m.pointsPerTask ?? 3, usdPerTask: m.usdPerTask ?? 0.4, learned: !!m.learned };
  const l = m.limits;
  five = l?.available ? l.fiveHour : undefined;
  if (five) {
    limitsNote.hidden = true;
    const left = Math.max(0, 100 - five.used);
    fiveText.textContent = `${five.used}% used · ${left}% left${five.resetsAt ? ` · resets ${whenReset(five.resetsAt)}` : ''}`;
    shareIn.max = String(Math.max(1, left));
    shareIn.value = String(Math.min(Number(shareIn.value) || 20, Math.max(1, left)));
    shareIn.disabled = left < 1;
    const w = l!.weekly;
    weekText.textContent = w
      ? `Weekly limit: ${w.used}% used${w.resetsAt ? `, resets ${whenReset(w.resetsAt)}` : ''}.${w.used >= 85 ? ' It is nearly used up, so it may stop the session before this share does.' : ''}`
      : '';
    weekText.classList.toggle('warn-text', !!w && w.used >= 85);
    $('usePlan').hidden = false;
    setMode('plan');
    if (left < 1) {
      estimateEl.textContent = `Your 5-hour limit is used up. It resets ${five.resetsAt ? whenReset(five.resetsAt) : 'soon'}.`;
      startBtn.disabled = true;
    }
  } else {
    limitsNote.hidden = false;
    limitsNote.textContent = !m.claudeFound
      ? 'Claude Code was not found on this computer, so your limits could not be read.'
      : l && !l.available
        ? 'Your Claude Code uses an API key or a cloud provider, so the allocation is set in dollars.'
        : "Your Claude limits couldn't be read right now, so the allocation is set in dollars.";
    setMode('usd');
  }
}

/** "in 2h 10m (4:20 PM)" or "Mon 4:30 PM" */
function whenReset(iso: string): string {
  const t = new Date(iso);
  const ms = t.getTime() - Date.now();
  if (!(ms > 0)) return 'soon';
  const time = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (ms < 24 * 3_600_000) {
    const h = Math.floor(ms / 3_600_000);
    const mm = Math.floor((ms % 3_600_000) / 60_000);
    return `in ${h ? `${h}h ` : ''}${mm}m (${time})`;
  }
  return `${t.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

const guess = () => (est.learned ? 'based on your past sessions' : 'rough guess until your first session');

function renderPlanEstimate(): void {
  if (!five) return;
  const share = Number(shareIn.value);
  const left = Math.max(0, 100 - five.used);
  shareOut.textContent = `${share}%`;
  fiveUsed.style.width = `${Math.min(100, five.used)}%`;
  fiveShare.style.width = `${Math.min(share, left)}%`;
  const tasks = Math.max(0, Math.floor(share / est.pointsPerTask));
  const keep = Math.max(0, left - share);
  estimateEl.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = tasks >= 1 ? `About ${tasks} typical task${tasks === 1 ? '' : 's'}` : 'Less than one typical task';
  estimateEl.append(
    strong,
    document.createTextNode(` (about ${Math.max(1, tasks * 2)} on Sonnet) · you keep ${keep}% for yourself`),
    Object.assign(document.createElement('span'), { className: 'muted tok-detail', textContent: guess() }),
  );
}

function renderUsdEstimate(): void {
  const b = Number(budgetIn.value);
  if (!(b > 0)) {
    usdEstimate.textContent = b === 0 && budgetIn.value.trim() !== '' ? 'No limit: they can use as much as they like.' : '';
    return;
  }
  const tasks = Math.floor(b / est.usdPerTask);
  usdEstimate.textContent = `${tasks >= 1 ? `About ${tasks} typical task${tasks === 1 ? '' : 's'}` : 'Less than one typical task'} (${guess()}).`;
}
$('recheck').addEventListener('click', () => vscode.postMessage({ type: 'recheck' }));
$('changeRelay').addEventListener('click', () => vscode.postMessage({ type: 'changeRelay' }));
$('copyMyRelay').addEventListener('click', () => {
  vscode.postMessage({ type: 'copyText', text: $('relayHost').textContent });
  $('copyMyRelay').textContent = 'Copied';
  setTimeout(() => ($('copyMyRelay').textContent = 'Copy'), 1500);
});
copyBtn.addEventListener('click', () => vscode.postMessage({ type: 'copy' }));
$('copyRelay').addEventListener('click', () => {
  vscode.postMessage({ type: 'copyText', text: $('inviteRelay').textContent });
  $('copyRelay').textContent = 'Copied';
  setTimeout(() => ($('copyRelay').textContent = 'Copy relay URL'), 1500);
});
stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stopTask' }));
confirmClick(endBtn, 'Click again to end', () => {
  if (ended) return;
  endBtn.disabled = true;
  stopBtn.disabled = true;
  addActivity('info', 'Ending the session and sending them the latest changes…');
  vscode.postMessage({ type: 'end' });
});

async function connect(m: {
  relay: string;
  sid: string;
  token: string;
  key: string;
  exp: number;
  invite: string;
  budget: number;
  p2p: boolean;
  usage: Usage;
}): Promise<void> {
  setup.hidden = true;
  live.hidden = false;
  endBtn.hidden = false;
  stopBtn.hidden = false;
  stopBtn.disabled = true;
  inviteEl.textContent = m.invite;
  $('inviteRelay').textContent = m.relay;
  expAt = m.exp;
  tickTimer();
  setInterval(tickTimer, 15_000);
  renderUsage(m.usage);
  const rtc = m.p2p && typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null;
  link = new Link({
    relay: m.relay,
    sid: m.sid,
    token: m.token,
    key: m.key,
    role: 'sharer',
    rtc,
    onMessage: (msg) => {
      if (msg.h.t === 'prompt') setBusy(true);
      vscode.postMessage({ type: 'recv', h: msg.h, body: msg.body });
    },
    onState,
    onClosedByRelay: (_c, reason) => vscode.postMessage({ type: 'closedByRelay', reason }),
    log: (...a) => log(a.map(String).join(' ')),
  });
  await link.start();
}

function onState(s: LinkState, peerOnline: boolean): void {
  if (peerOnline !== lastState?.online) vscode.postMessage({ type: 'peer', online: peerOnline });
  lastState = { s, online: peerOnline };
  if (peerOnline && (s === 'relay' || s === 'p2p') && outbox.length) {
    log(`recipient back: sending ${outbox.length} held message(s)`);
    for (const x of outbox.splice(0)) sendNow(x.h, x.body);
  }
  if (ended) return;
  const to = peerName ? ` to ${peerName}` : '';
  if (s === 'p2p') setStatus('ok', `Connected${to} directly (peer to peer)`);
  else if (s === 'relay') setStatus(peerOnline ? 'warn' : 'off', peerOnline ? `Connected${to} through the relay` : `Waiting for ${them()} to join…`);
  else if (s === 'offline') setStatus('off', 'Reconnecting…');
  else if (s === 'connecting') setStatus('off', 'Connecting…');
}

function setBusy(b: boolean): void {
  busy = b;
  stopBtn.disabled = !b || ended;
}

function addActivity(kind: string, text: string): void {
  if (firstActivity) {
    activity.replaceChildren();
    firstActivity = false;
  }
  if (kind === 'done') setBusy(false);
  if (kind === 'prompt') setBusy(true);
  const li = document.createElement('li');
  li.className = `act act-${kind}`;
  const time = document.createElement('span');
  time.className = 'muted';
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const label = document.createElement('span');
  label.textContent = kind === 'prompt' ? `${peerName || 'They'} asked: ${text}` : text;
  li.append(time, label);
  // Newest at the bottom, like a log; follow.ts keeps it in view unless the sharer scrolled up.
  activity.append(li);
  while (activity.children.length > 200) activity.firstChild?.remove();
}

const pct = (r: number) => Math.min(100, Math.max(0, Math.round(r * 100)));
const pts = (n: number) => (n <= 0 ? '0%' : n < 0.1 ? 'under 0.1%' : `${n < 10 && n % 1 ? n.toFixed(1) : Math.round(n)}%`);
const usd = (n: number) => `$${n.toFixed(2)}`;

function renderUsage(u: Usage): void {
  usageBox.classList.toggle('warn', u.state === 'warn');
  usageBox.classList.toggle('exhausted', u.state === 'exhausted');
  const live = u.live ? ' · live' : '';
  extendBtn.hidden = !(u.plan || u.budgetUsd > 0) || ended;
  extendBtn.classList.toggle('secondary', u.state === 'ok');
  const tasks = `${u.tasks} task${u.tasks === 1 ? '' : 's'} done`;
  const setBar = (ratio: number) => {
    const p = pct(ratio);
    usageBar.style.width = `${p}%`;
    usageBar.parentElement!.setAttribute('aria-valuenow', String(p));
  };
  const usedUp = 'Used up. The session stays open: Extend limit to let them continue, or End session.';
  if (u.plan) {
    // Points of your 5-hour limit: the same numbers the recipient sees.
    usagePct.textContent = pts(u.plan.used);
    usageLabel.textContent = `of the ${u.plan.share}% you shared`;
    setBar(allocationRatio(u) ?? 0);
    usageLeft.textContent = u.state === 'exhausted' ? usedUp : `${pts(Math.max(0, u.plan.share - u.plan.used))} left`;
    usageLeft.title = `At ${WRAP_PCT}% Claude stops and writes them a hand-over; at 100% it stops.`;
    const win = u.plan.windowUsed !== undefined ? ` · your 5-hour limit: ${u.plan.windowUsed}% used` : '';
    usageDetail.textContent = `${tasks}${win}${live}`;
    usageDetail.title = `About ${usd(u.usedUsd)} by Claude Code's estimate.`;
  } else if (u.budgetUsd > 0) {
    usagePct.textContent = usd(u.usedUsd);
    usageLabel.textContent = `of the ${usd(u.budgetUsd)} you shared`;
    setBar(u.usedUsd / u.budgetUsd);
    usageLeft.textContent = u.state === 'exhausted' ? usedUp : `${usd(Math.max(0, u.budgetUsd - u.usedUsd))} left`;
    usageLeft.title = `At ${WRAP_PCT}% Claude stops and writes them a hand-over; at 100% it stops.`;
    usageDetail.textContent = `${tasks}${live}`;
    usageDetail.title = "Claude Code's cost estimate.";
  } else {
    usagePct.textContent = usd(u.usedUsd);
    usageLabel.textContent = 'used · no limit';
    setBar(0);
    usageLeft.textContent = 'No limit set for this session.';
    usageDetail.textContent = `${tasks} · Claude Code's cost estimate${live}`;
  }
  renderTokenDetails(usageTokens, u.tokens, u.lastTaskTokens);
}

// ---------------- Extend limit ----------------

const WRAP_PCT = 90;
const extendBtn = $<HTMLButtonElement>('extendBtn');
const extendShare = $<HTMLInputElement>('extendShare');
const extendBudget = $<HTMLInputElement>('extendBudget');
let extendMode: 'plan' | 'usd' = 'plan';
extendBtn.addEventListener('click', () => {
  $('extendBox').hidden = false;
  $('extendNow').textContent = 'Reading your limit…';
  $('extendPlan').hidden = $('extendUsd').hidden = true;
  ($('extendGo') as HTMLButtonElement).disabled = true;
  vscode.postMessage({ type: 'extendInfo' });
});
$('extendCancel').addEventListener('click', () => ($('extendBox').hidden = true));
extendShare.addEventListener('input', () => ($('extendOut').textContent = `${extendShare.value}%`));
$('extendGo').addEventListener('click', () => {
  const amount = extendMode === 'plan' ? Number(extendShare.value) : Number(extendBudget.value);
  if (!(amount > 0)) return;
  ($('extendGo') as HTMLButtonElement).disabled = true;
  vscode.postMessage({ type: 'extend', amount });
});

/** Fresh numbers from your 5-hour limit: you can add up to what's left of it. */
function showExtend(m: { mode: 'plan' | 'usd'; windowUsed?: number; resetsAt: string | null; share: number; used: number; budget: number; usedUsd: number }): void {
  extendMode = m.mode;
  ($('extendGo') as HTMLButtonElement).disabled = false;
  if (m.mode === 'plan') {
    const left = m.windowUsed !== undefined ? Math.max(0, 100 - m.windowUsed) : 100;
    $('extendNow').textContent =
      m.windowUsed !== undefined
        ? `Your 5-hour limit: ${m.windowUsed}% used, ${left}% left${m.resetsAt ? ` · resets ${whenReset(m.resetsAt)}` : ''}. This session: ${pts(m.used)} of ${m.share}% used.`
        : `Your limit couldn't be read right now. This session: ${pts(m.used)} of ${m.share}% used.`;
    extendShare.max = String(Math.max(1, left));
    extendShare.value = String(Math.min(Math.max(1, left), Number(extendShare.value) || 10));
    $('extendOut').textContent = `${extendShare.value}%`;
    $('extendPlan').hidden = false;
    if (left < 1) {
      $('extendNow').textContent += ' Nothing left to add until it resets.';
      ($('extendGo') as HTMLButtonElement).disabled = true;
    }
  } else {
    $('extendNow').textContent = `This session: ${usd(m.usedUsd)} of ${usd(m.budget)} used (Claude Code's estimate).`;
    $('extendUsd').hidden = false;
  }
}

function onEnded(reason: string): void {
  ended = true;
  setBusy(false);
  endBtn.disabled = true;
  stopBtn.hidden = true;
  copyBtn.disabled = true;
  extendBtn.hidden = true;
  $('extendBox').hidden = true;
  setStatus('off', 'Session ended');
  timerEl.textContent = '';
  addActivity('info', `Session ended: ${reason}. ${peerName ? `${peerName}'s` : 'Their'} project was deleted from this computer.`);
}

function setStatus(kind: 'ok' | 'warn' | 'off', text: string): void {
  dot.className = `dot ${kind}`;
  statusEl.textContent = text;
}

function showError(text: string): void {
  formError.textContent = text;
}

function tickTimer(): void {
  if (!expAt || ended) return;
  const left = Math.max(0, expAt - Date.now());
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  timerEl.textContent = left ? `${h ? `${h}h ` : ''}${m}m left` : 'Expired';
}

/** First click arms the button ("Click again to end"), a second click within 4s confirms. */
function confirmClick(btn: HTMLButtonElement, armedLabel: string, run: () => void): void {
  const label = btn.textContent;
  let timer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener('click', () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      btn.textContent = label;
      btn.classList.remove('armed');
      run();
      return;
    }
    btn.textContent = armedLabel;
    btn.classList.add('armed');
    timer = setTimeout(() => {
      timer = null;
      btn.textContent = label;
      btn.classList.remove('armed');
    }, 4000);
  });
}

function log(text: string): void {
  vscode.postMessage({ type: 'linkLog', text });
}

void busy;
