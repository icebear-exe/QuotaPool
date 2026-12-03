// Webview: the Claude-style UI plus the network link (relay + WebRTC P2P).
// Files are handled by the extension host; this side only moves bytes and renders.

import { friendlyError, friendlyLocalError } from '../../../shared/errors';
import { Link, LinkState } from '../../../shared/link';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import {
  AgentEvent,
  Header,
  Invite,
  Message,
  ModelChoice,
  PROTOCOL_VERSION,
  TokenCounts,
  Usage,
  allocationRatio,
  cleanName,
  decodeInvite,
  fmtTokens,
  modelFamily,
  modelWeight,
  totalTokens,
} from '../../../shared/protocol';

import { follow } from './follow';
import { renderTokenDetails } from './tokens';
import { keepButtonsVisible } from './theme';
keepButtonsVisible();
declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
const vscode = acquireVsCodeApi();
/**
 * This panel's identity for the session. Kept in the panel's state, so reloading the panel
 * is still "the same window"; another window or computer has a different one and is turned
 * away while this one is connected.
 */
const cid: string = (() => {
  const st = (vscode.getState() ?? {}) as { cid?: string };
  if (st.cid) return st.cid;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');
  vscode.setState({ ...st, cid: id });
  return id;
})();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $('log');
const input = $<HTMLTextAreaElement>('input');
const sendBtn = $<HTMLButtonElement>('send');
const stopBtn = $<HTMLButtonElement>('stop');
const statusEl = $('status');
const dot = $('dot');
const timerEl = $('timer');
const hint = $('hint');
const term = $('term');
const filesEl = $('files');
const applyAll = $<HTMLButtonElement>('applyAll');
const discardAll = $<HTMLButtonElement>('discardAll');
const autoApplyIn = $<HTMLInputElement>('autoApply');
const appliedBox = $('appliedBox');
const appliedList = $('appliedList');
let autoApply = true;
const wrapBtn = $<HTMLButtonElement>('wrap');
const endBtn = $<HTMLButtonElement>('end');
const usageBox = $('usage');
const usagePct = $('usagePct');
const usageLabel = $('usageLabel');
const usageBar = $('usageBar');
const usageLeft = $('usageLeft');
const usageDetail = $('usageDetail');
const modelSel = $<HTMLSelectElement>('model');
const usageTokens = $<HTMLDetailsElement>('usageTokens');

// Bottom-of-log "working" line and the "jump to latest" button.
const working = el('div', 'working');
working.hidden = true;
const workingText = el('span', '', 'Claude is working…');
working.append(el('span', 'pulse'), workingText);
logEl.append(working);
const jump = el('button', 'jump secondary', 'Jump to latest ↓');
jump.type = 'button';
jump.hidden = true;
logEl.parentElement!.insertBefore(jump, logEl.nextSibling);
// The chat and the terminal follow new output like a terminal, until the user scrolls up.
const logFollow = follow(logEl, { onMissed: () => (jump.hidden = false), onFollow: () => (jump.hidden = true) });
const termFollow = follow(term, { inner: '.cmd-out' });
jump.addEventListener('click', () => logFollow.pin());

let link: Link | null = null;
let invite: Invite;
let peerHello = false;
let helloSent = false;
let ready = false;
let ended = false;
let snapshotRequested = false;
let currentTurn: string | null = null;
let assistantBubble: HTMLElement | null = null;
const toolCards = new Map<string, { el: HTMLElement; name: string; summary: string }>();
const deltaWaiters = new Map<string, (d: { zip?: Uint8Array; deletes?: string[]; cancelled?: boolean; changed?: number }) => void>();
let expAt = 0;
let termEmpty = true;
let usage: Usage | null = null;
let ending = false;
let wrapPending = false;
let pendingFiles = 0;
let models: ModelChoice[] = [];
let turnStarted = 0;
let workTimer: ReturnType<typeof setInterval> | null = null;
/** false = chat only: no project files are shared. */
let sharing = true;
let initMsg: { invite: string; folders: string[]; p2p: boolean } | null = null;
type LevelInfo = { id: string; label: string; hint: string };
let levels: LevelInfo[] = [];
let selectedLevel = 'balanced';
/** Context from the recipient's own session, sent right after hello. */
let contextToSend: { title: string; level: string; text: string; tokens: number; masked: number } | null = null;
let contextSent = false;
let termCmds = 0;
/** Link state, for knowing whether a message can reach the sharer right now. */
let linkUp = false;
/** Messages held while the sharer is unreachable; sent in order once it's back. */
const outbox: { h: Header; body?: Uint8Array }[] = [];
/** The task a stop was asked for (kept until the sharer confirms it ended). */
let stopAsked: string | null = null;
let stopRetry: ReturnType<typeof setTimeout> | null = null;
/** Claude wrote a hand-over before the limit ran out. */
let handoverSeen = false;
let limitShown = false;
/** A prompt went out from the outbox: the next hello can't tell us about it yet. */
let skipResync = false;
let appliedCount = 0;
/** Folder groups the user opened or closed in Files changed (kept across updates). */
const groupOpen = new Map<string, boolean>();
/** Display names (both optional): yours, sent in hello; the sharer's, from the invite and their hello. */
let myName = '';
let sharerName = '';
const sharer = () => sharerName || 'the sharer';
const sharers = () => (sharerName ? `${sharerName}'s` : "the sharer's");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Put the sharer's name everywhere the UI talks about them. */
function applyNames(): void {
  $('joinTitle').textContent = sharerName ? `Join ${sharerName}'s Claude` : 'Join a shared Claude session';
  $('joinIntro').textContent = `You'll use ${sharers()} Claude Code. Choose whether Claude can see this project.`;
  $('shareWith').textContent = sharer();
  $('usageTitle').textContent = `${cap(sharers())} limit, shared with you`;
  $('termTitle').textContent = `Terminal on ${sharers()} machine`;
}

// ---------------- extension host messages ----------------

window.addEventListener('message', (e) => {
  const m = e.data as { type: string; [k: string]: any };
  switch (m.type) {
    case 'init':
      initMsg = { invite: m.invite, folders: m.folders ?? [], p2p: m.p2p !== false };
      levels = m.levels ?? [];
      selectedLevel = m.level ?? 'balanced';
      autoApply = m.autoApply !== false;
      autoApplyIn.checked = autoApply;
      testMode = !!m.test;
      $('pendingActions').hidden = autoApply;
      myName = cleanName(m.myName);
      sharerName = cleanName(m.sharerName);
      applyNames();
      $('inviteCard').hidden = true;
      $('joinCard').hidden = false;
      showJoin(initMsg.folders);
      break;
    case 'askInvite':
      // Step 1 of joining: the invite and the relay, before the session options.
      $('inviteCard').hidden = false;
      $('joinCard').hidden = true;
      setStatus('offline', 'Not connected yet');
      $('inviteRelay').textContent = m.relay || 'not set';
      if (m.invite) {
        inviteIn.value = m.invite;
        checkInvite();
      } else inviteIn.focus();
      break;
    case 'relay':
      $('inviteRelay').textContent = m.relay || 'not set';
      $('mismatch').hidden = true;
      $('inviteError').textContent = '';
      break;
    case 'inviteResult':
      continueBtn.disabled = false;
      continueBtn.textContent = 'Continue';
      ($('mmSwitch') as HTMLButtonElement).disabled = false;
      $('inviteError').textContent = m.message || '';
      $('mismatch').hidden = !m.mismatch;
      if (m.mismatch) {
        $('mmInvite').textContent = m.mismatch.invite;
        $('mmMine').textContent = m.mismatch.mine || 'not set';
      }
      break;
    case 'sessions':
      renderSessions(m.sessions ?? []);
      break;
    case 'ctxInfo':
      if (m.id === ctxSel.value) renderLevels(m.levels, m.exchanges);
      break;
    case 'joined':
      sharing = !!m.share;
      contextToSend = m.context ?? null;
      $('joinCard').hidden = true;
      $('layout').hidden = false;
      $('filesSection').hidden = !sharing;
      wrapBtn.hidden = false;
      endBtn.hidden = false;
      void begin(initMsg!.invite, initMsg!.p2p, m.folderName);
      break;
    case 'snapshot':
      void sendSnapshot(m.zip, m.files, m.skipped);
      break;
    case 'delta':
      deltaWaiters.get(m.reqId)?.({ zip: m.zip, deletes: m.deletes, cancelled: m.cancelled, changed: m.changed });
      deltaWaiters.delete(m.reqId);
      break;
    case 'pending':
      renderFiles(m.files, m.applied ?? []);
      break;
    case 'applied': {
      const list: string[] = m.paths ?? [];
      const names = list.length <= 3 ? `: ${list.join(', ')}` : '';
      note(m.auto ? `Applied to your project automatically${names}. You can undo any file under Files changed.` : `Applied ${m.count} change(s) to your project.`);
      break;
    }
    case 'undone':
      note(`Put back your version of ${m.count} file(s). Claude's copy gets it with your next message.`);
      break;
    case 'error': {
      const b = $('joinBtn') as HTMLButtonElement;
      if (b.classList.contains('spin')) {
        b.classList.remove('spin');
        b.textContent = 'Join session';
        b.disabled = false;
      }
      note(friendlyLocalError(m.message), 'error');
      break;
    }
    case '__test':
      // Only when the extension runs its automated test (QUOTAPOOL_TEST).
      if (testMode) runTestAction(m.action, m.text);
      break;
  }
});

let testMode = false;
let sandboxNoted = false;
function runTestAction(action: string, text?: string): void {
  if (action === 'join') $('joinBtn').click();
  else if (action === 'prompt') {
    input.value = text ?? '';
    void submit();
  } else if (action === 'end') {
    endBtn.click();
    endBtn.click();
  }
  vscode.postMessage({
    type: '__testState',
    state: {
      ready,
      ended,
      sharing,
      sharerName,
      usage: usage ? { tasks: usage.tasks, state: usage.state } : null,
      models: models.length,
      usageTitle: $('usageTitle').textContent,
      notes: [...document.querySelectorAll('.note')].map((n) => n.textContent),
      status: $('status').textContent,
    },
  });
}
vscode.postMessage({ type: 'ready' });

// ---------------- step 1: invite + relay
const inviteIn = $('inviteIn') as HTMLTextAreaElement;
const continueBtn = $('continueBtn') as HTMLButtonElement;
function checkInvite(): void {
  $('inviteError').textContent = '';
  $('mismatch').hidden = true;
  if (!inviteIn.value.trim()) {
    $('inviteError').textContent = 'Paste the invite first.';
    inviteIn.focus();
    return;
  }
  continueBtn.disabled = true;
  continueBtn.textContent = 'Checking…';
  vscode.postMessage({ type: 'checkInvite', text: inviteIn.value });
}
continueBtn.addEventListener('click', checkInvite);
inviteIn.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    checkInvite();
  }
});
inviteIn.addEventListener('input', () => ($('inviteError').textContent = ''));
$('mmSwitch').addEventListener('click', () => {
  ($('mmSwitch') as HTMLButtonElement).disabled = true;
  vscode.postMessage({ type: 'switchRelay', text: inviteIn.value });
});
$('copyInviteRelay').addEventListener('click', () => {
  vscode.postMessage({ type: 'copyText', text: $('inviteRelay').textContent });
  $('copyInviteRelay').textContent = 'Copied';
  setTimeout(() => ($('copyInviteRelay').textContent = 'Copy'), 1500);
});
$('changeInviteRelay').addEventListener('click', () => vscode.postMessage({ type: 'changeRelay' }));

// "Buy me a chai" links: the extension opens the page.
document.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest?.('[data-support]')) vscode.postMessage({ type: 'support' });
});


async function begin(inviteText: string, p2p: boolean, folderName: string): Promise<void> {
  try {
    invite = decodeInvite(inviteText);
  } catch (e) {
    setStatus('offline', (e as Error).message);
    return;
  }
  expAt = invite.exp;
  tickTimer();
  setInterval(tickTimer, 15_000);
  note(
    sharing
      ? autoApply
        ? `Sharing “${folderName}”. Claude's changes are applied to your files as they arrive; you can undo any of them.`
        : `Sharing “${folderName}”. Your files stay unchanged until you apply Claude's changes.`
      : 'Chat only: no files from your computer are shared. Ask anything; code comes back in Claude\'s replies.',
  );
  const rtc = p2p && typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null;
  link = new Link({
    relay: invite.relay,
    sid: invite.sid,
    token: invite.token,
    key: invite.key,
    role: 'recipient',
    rtc,
    onMessage,
    onState,
    onClosedByRelay: (code, reason) => (code === 4009 ? inUse() : finish(`Session closed: ${reason}`)),
    log: (...a) => console.log('[link]', ...a),
    cid,
  });
  await link.start();
}

function onState(s: LinkState, peerOnline: boolean): void {
  if (ended) return;
  if (!peerOnline) {
    helloSent = false;
    peerHello = false;
  }
  const wasUp = linkUp;
  linkUp = peerOnline && (s === 'relay' || s === 'p2p');
  if (!linkUp && wasUp && currentTurn) note(`Connection lost. Claude keeps working on ${sharers()} machine; this panel catches up when it reconnects.`, 'meta');
  if (peerOnline && !helloSent && (s === 'relay' || s === 'p2p')) {
    helloSent = true;
    void send({ t: 'hello', role: 'recipient', v: PROTOCOL_VERSION, share: sharing, name: myName || undefined, cid });
    // Anything held while offline (a prompt, a stop), in order.
    if (outbox.some((m) => m.h.t === 'prompt')) skipResync = true;
    for (const m of outbox.splice(0)) void send(m.h, m.body);
    if (contextToSend && !contextSent) {
      contextSent = true;
      const c = contextToSend;
      void send({ t: 'context', title: c.title, level: c.level, text: c.text, tokens: c.tokens });
    }
  }
  const label =
    s === 'p2p'
      ? 'Direct connection (peer to peer)'
      : s === 'relay'
        ? peerOnline
          ? 'Connected through the relay'
          : `Waiting for ${sharer()} to come online…`
        : s === 'offline'
          ? 'Reconnecting…'
          : s === 'closed'
            ? 'Disconnected'
            : 'Connecting…';
  setStatus(s === 'p2p' ? 'p2p' : s === 'relay' && peerOnline ? 'relay' : 'offline', label);
}

function onMessage(m: Message): void {
  const h = m.h;
  switch (h.t) {
    case 'hello':
      peerHello = true;
      if (cleanName(h.name) && cleanName(h.name) !== sharerName) {
        sharerName = cleanName(h.name);
        applyNames();
      }
      if (h.exp) expAt = h.exp;
      tickTimer();
      // Reconnected: a task we still show as running may have ended while we were away.
      if (skipResync) skipResync = false;
      else if (currentTurn && h.busy !== undefined && h.busy !== currentTurn) {
        const queued = h.busy === null ? '' : ' Claude is busy with another task.';
        endTurn();
        note(`The task ended while you were disconnected, so some of Claude's replies may be missing here. Its file changes still arrive.${queued} Ask “summarize what you just did” to catch up.`, 'meta');
      } else if (currentTurn && stopAsked === currentTurn) void send({ t: 'cancel', id: currentTurn });
      if (h.models?.length) setModels(h.models);
      if (h.usage) renderUsage(h.usage);
      if (h.sandbox === false && !sandboxNoted) {
        sandboxNoted = true;
        note(`${cap(sharer())}'s computer has no command sandbox, so QuotaPool's command guard keeps Claude inside your project's folder there.`, 'meta');
      }
      if (sharing && !h.hasWorkspace && !snapshotRequested) {
        snapshotRequested = true;
        hint.textContent = 'Packing your project…';
        vscode.postMessage({ type: 'needSnapshot' });
      }
      break;
    case 'ready':
      if (!ready)
        note(
          sharing
            ? `Your project is ready on ${sharers()} machine (${h.files} files). Ask Claude anything.`
            : `Connected to ${sharers()} Claude. Ask anything.`,
        );
      if (!ready && contextToSend) showContinueChip(contextToSend);
      ready = true;
      snapshotRequested = false;
      updateComposer();
      break;
    case 'ev':
      renderEvent(h.ev);
      break;
    case 'patch':
      vscode.postMessage({ type: 'patch', id: h.id, files: h.files, zip: m.body });
      if (h.final) note(`Claude's latest changes (${h.files.length} file(s)) were sent before the session closed. Review them under Files changed.`);
      if (h.skipped?.length) note(`${h.skipped.length} large file(s) were changed but not sent: ${h.skipped.join(', ')}`);
      break;
    case 'turn_done':
      if (h.id === currentTurn) {
        endTurn();
        const meta = [
          modelFamily(h.model),
          h.ms ? `${(h.ms / 1000).toFixed(1)}s` : '',
          // New tokens only: cache re-reads (Claude Code's setup and the conversation so far,
          // re-sent every step) are cheap and listed under Token details.
          h.tokens ? `${fmtTokens(h.tokens.input + h.tokens.cacheWrite + h.tokens.output)} new tokens` : '',
          taskShare(h.costUsd, h.points),
        ]
          .filter(Boolean)
          .join(' · ');
        if (!h.ok) note(friendlyError(h.error, 'Claude could not finish this request. Send it again to retry.'), 'error');
        else if (meta) note(`Done · ${meta}`, 'meta');
        updateComposer();
        if (!ended && !ending) input.focus();
        if (wrapPending && !ending) {
          wrapPending = false;
          void submit({ conclude: true });
        }
      }
      break;
    case 'usage':
      renderUsage(h.usage);
      break;
    case 'auto':
      // The sharer's side starts the hand-over itself when the limit is nearly used up.
      handoverSeen = true;
      currentTurn = h.id;
      assistantBubble = null;
      note(h.text, 'meta');
      bubble('user', 'Hand-over: what is done, what changed, and what is left to do.');
      startWorking();
      updateComposer();
      break;
    case 'notice':
      if (h.kind === 'limit') showLimit();
      else {
        limitShown = false;
        $('limitBox').hidden = true;
        note(h.text.replace('The sharer', cap(sharer())), 'info');
      }
      updateComposer();
      break;
    case 'error':
      note(friendlyError(h.message), 'error');
      break;
    case 'in_use':
      inUse();
      break;
    case 'end':
      finish(`Session ended: ${h.reason}.`);
      break;
  }
}

function send(h: Header, body?: Uint8Array): Promise<void> {
  if (!link) return Promise.resolve();
  // The relay drops messages for a peer that isn't connected: hold them until it's back.
  if (!linkUp && h.t !== 'hello') {
    outbox.push({ h, body });
    return Promise.resolve();
  }
  return link.send(h, body).catch((e) => note(`Could not send: ${friendlyError((e as Error).message, 'the connection is not ready. Try again in a moment.')}`, 'error'));
}

/** The current task is over (finished, stopped, or ended while offline). */
function endTurn(): void {
  currentTurn = null;
  assistantBubble = null;
  stopAsked = null;
  if (stopRetry) clearTimeout(stopRetry);
  stopRetry = null;
  stopBtn.disabled = false;
  stopBtn.textContent = 'Stop';
  stopWorking();
}

/**
 * Stop the current task. Works offline too: the stop waits in the outbox and goes out
 * as soon as the connection is back, and it's sent again if the sharer doesn't answer.
 */
function requestStop(): void {
  if (!currentTurn || ending) return;
  const id = currentTurn;
  stopAsked = id;
  stopBtn.disabled = true;
  stopBtn.textContent = 'Stopping…';
  note(linkUp ? 'Stopping…' : `You're offline. Claude will be stopped as soon as the connection is back.`, 'meta');
  void send({ t: 'cancel', id });
  const retry = () => {
    if (currentTurn !== id || ended) return;
    if (linkUp && !outbox.some((m) => m.h.t === 'cancel')) void send({ t: 'cancel', id });
    stopRetry = setTimeout(retry, 15_000);
  };
  if (stopRetry) clearTimeout(stopRetry);
  stopRetry = setTimeout(retry, 15_000);
}

/** The allocation is used up. The session stays open so the sharer can extend it. */
function showLimit(): void {
  if (limitShown) return;
  limitShown = true;
  const changed = appliedCount + pendingFiles;
  const files = sharing ? (changed ? ` ${changed} changed file${changed === 1 ? ' is' : 's are'} on your side under Files changed.` : ' No files were changed.') : '';
  const next = handoverSeen
    ? 'Claude wrote a hand-over above with what is left to do.'
    : 'Claude was stopped before it could write a hand-over. After an extension, ask “what is left from the last task?”.';
  $('limitText').textContent = `Ask ${sharer()} to extend it (they click Extend limit), or end the session.${files}`;
  $('limitBox').hidden = false;
  note(`The limit ${sharer()} shared is used up.${files} ${next} The session stays open in case ${sharer()} extends it.`, 'ended');
}

async function sendSnapshot(zip: Uint8Array, files: number, skipped: number): Promise<void> {
  const mb = (zip.length / 1e6).toFixed(1);
  // Give the direct connection a moment to open so the upload skips the relay.
  hint.textContent = 'Opening a direct connection…';
  for (let i = 0; i < 40 && link && !link.isP2P && typeof RTCPeerConnection !== 'undefined'; i++) await sleep(100);
  hint.textContent = `Uploading project (${mb} MB, ${link?.isP2P ? 'direct' : 'via relay'})…`;
  const t0 = performance.now();
  await send({ t: 'snapshot', files }, zip);
  hint.textContent = `Uploaded in ${((performance.now() - t0) / 1000).toFixed(1)}s. Unpacking…`;
  if (skipped) note(`${skipped} file(s) larger than the size limit were not sent.`);
}

// ---------------- composer ----------------

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  void submit();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submit();
  }
});
input.addEventListener('input', autoGrow);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentTurn && !ending && stopAsked !== currentTurn) {
    e.preventDefault();
    requestStop();
  }
});
modelSel.addEventListener('change', () => usage && renderUsage(usage));
stopBtn.addEventListener('click', requestStop);
confirmClick(endBtn, 'Click again to end', () => {
  if (ended || ending) return;
  ending = true;
  wrapPending = false;
  updateComposer();
  note('Ending the session. Claude is stopped and its latest changes are being sent to you…');
  void send({ t: 'end', reason: 'recipient ended the session' });
  // The sharer answers with the final changes and then "end". Do not wait forever.
  setTimeout(() => finish(`Session ended (${sharer()} did not answer in time).`), 25_000);
});
wrapBtn.addEventListener('click', () => {
  if (ended || ending || !ready) return;
  if (currentTurn) {
    // Stop the current task first, then wrap up as soon as it reports back.
    wrapPending = true;
    requestStop();
    note('Stopping the current task, then Claude will wrap up.', 'meta');
    updateComposer();
    return;
  }
  void submit({ conclude: true });
});
applyAll.addEventListener('click', () => vscode.postMessage({ type: 'apply' }));
autoApplyIn.addEventListener('change', () => {
  autoApply = autoApplyIn.checked;
  vscode.postMessage({ type: 'setAutoApply', on: autoApply });
});
$('undoAll').addEventListener('click', () => vscode.postMessage({ type: 'undo' }));
discardAll.addEventListener('click', () => vscode.postMessage({ type: 'discard' }));

async function submit(opts: { conclude?: boolean } = {}): Promise<void> {
  const conclude = !!opts.conclude;
  const text = conclude ? 'Wrap up the session' : input.value.trim();
  if (!text || !ready || currentTurn || ended || ending) return;
  const id = Math.random().toString(36).slice(2, 10);
  currentTurn = id;
  updateComposer();
  hint.textContent = 'Syncing your latest edits…';
  const reqId = id;
  const delta = await new Promise<{ zip?: Uint8Array; deletes?: string[]; cancelled?: boolean; changed?: number }>((r) => {
    deltaWaiters.set(reqId, r);
    vscode.postMessage({ type: 'prepareDelta', reqId });
  });
  if (delta.cancelled) {
    stopWorking();
    currentTurn = null;
    updateComposer();
    return;
  }
  if (!conclude) {
    input.value = '';
    autoGrow();
  }
  const model = modelSel.value || undefined;
  logFollow.pin();
  bubble('user', conclude ? 'Wrap up: finish safely, summarize what changed, and end the session.' : text);
  assistantBubble = null;
  if (conclude) ending = true;
  startWorking();
  const hide = !($('showPrompts') as HTMLInputElement).checked;
  await send({ t: 'prompt', id, text, deletes: delta.deletes ?? [], conclude, model, ...(hide ? { private: true } : {}) }, delta.zip);
  updateComposer();
}

function updateComposer(): void {
  const can = ready && !currentTurn && !ended && !ending && usage?.state !== 'exhausted';
  input.disabled = !ready || ended || ending;
  wrapBtn.disabled = !ready || ended || ending || wrapPending;
  endBtn.disabled = ended || ending;
  modelSel.disabled = !ready || ended || ending || models.length === 0;
  sendBtn.disabled = !can;
  stopBtn.hidden = !currentTurn || currentTurn.startsWith('auto-');
  input.placeholder = ended
    ? 'Session ended'
    : ready
      ? sharing
        ? 'Ask Claude anything: a question, or a change to your project'
        : 'Ask Claude anything'
      : `Waiting for ${sharers()} machine…`;
  hint.textContent =
    ending && !ended
      ? 'Wrapping up…'
      : usage?.state === 'exhausted'
          ? `The limit is used up: waiting for ${sharer()} to extend it.`
          : !linkUp && ready
            ? 'Offline: messages are sent when the connection is back.'
            : '';
}

// ---------------- rendering ----------------

function renderEvent(ev: AgentEvent): void {
  switch (ev.k) {
    case 'text': {
      if (!assistantBubble) assistantBubble = bubble('assistant', '');
      const raw = (assistantBubble.dataset.raw ?? '') + ev.text;
      assistantBubble.dataset.raw = raw;
      assistantBubble.innerHTML = markdown(raw);
      scrollToEnd();
      break;
    }
    case 'tool': {
      assistantBubble = null;
      const card = el('div', 'tool running');
      const head = el('div', 'tool-head');
      head.append(el('span', 'tool-name', ev.name), el('span', 'tool-sum', ev.summary), el('span', 'tool-state', 'Running…'));
      card.append(head);
      if (ev.detail) {
        const d = el('details');
        d.append(el('summary', '', ev.name === 'Edit' || ev.name === 'MultiEdit' ? 'Show edit' : 'Show details'));
        d.append(ev.name === 'Edit' || ev.name === 'MultiEdit' ? diffBlock(ev.detail) : el('pre', '', ev.detail));
        card.append(d);
      }
      append(card);
      toolCards.set(ev.tid, { el: card, name: ev.name, summary: ev.summary });
      if (ev.name === 'Bash') termStart(ev.tid, ev.summary);
      break;
    }
    case 'tool_result': {
      const c = toolCards.get(ev.tid);
      if (!c) break;
      c.el.classList.remove('running');
      c.el.classList.toggle('failed', ev.isError);
      c.el.querySelector('.tool-state')!.textContent = ev.isError ? 'Failed' : 'Done';
      if (c.name === 'Bash') termEnd(ev.tid, ev.output, ev.isError);
      if (ev.output && (c.name === 'Bash' || ev.isError)) {
        const d = el('details');
        if (ev.isError) d.open = true;
        d.append(el('summary', '', 'Output'), el('pre', '', ev.output));
        c.el.append(d);
      }
      scrollToEnd();
      break;
    }
    case 'status':
      note(ev.text, 'meta');
      break;
  }
}

function renderFiles(files: { path: string; op: string; size: number }[], applied: { path: string; op: string; created: boolean }[]): void {
  pendingFiles = files.length;
  appliedCount = applied.length;
  const total = files.length + applied.length;
  $('filesCount').textContent = total ? `· ${total}` : '';
  // Applied files, grouped by folder (a skill or a generated folder can be dozens of files).
  appliedBox.hidden = applied.length === 0;
  appliedList.replaceChildren(
    ...groupByFolder(applied, (a) => {
      const li = el('li', 'file');
      li.append(fileName(a.path, a.op === 'delete' ? `${a.path} (deleted)` : `Open ${a.path}`, a.op === 'delete' ? null : () => vscode.postMessage({ type: 'openFile', path: a.path })));
      const tag = el('span', `tag ${a.op}`, a.op === 'delete' ? 'deleted' : a.created ? 'new' : 'changed');
      const undo = el('button', 'small secondary', 'Undo');
      undo.title = a.created ? 'Remove this new file from your project' : 'Put back your version from before Claude changed it';
      undo.addEventListener('click', () => vscode.postMessage({ type: 'undo', paths: [a.path] }));
      li.append(tag, undo);
      return li;
    }, (paths) => {
      const undo = el('button', 'small secondary', 'Undo folder');
      undo.title = 'Undo every change in this folder';
      undo.addEventListener('click', (e) => {
        e.preventDefault();
        vscode.postMessage({ type: 'undo', paths });
      });
      return undo;
    }),
  );
  filesEl.replaceChildren();
  applyAll.disabled = discardAll.disabled = files.length === 0;
  $('pendingActions').hidden = files.length === 0 && (autoApply || applied.length > 0);
  if (!files.length) {
    if (!applied.length) filesEl.append(el('li', 'muted', autoApply ? 'No changes yet. They are applied as soon as they arrive.' : 'No changes waiting.'));
    return;
  }
  filesEl.append(
    ...groupByFolder(files, (f) => {
      const li = el('li', 'file');
      li.append(fileName(f.path, `${f.path}: click to compare with your version`, () => vscode.postMessage({ type: 'viewDiff', path: f.path })));
      const tag = el('span', `tag ${f.op}`, f.op === 'delete' ? 'deleted' : 'changed');
      const ok = el('button', 'small', 'Apply');
      ok.title = 'Write this change to your project';
      ok.addEventListener('click', () => vscode.postMessage({ type: 'apply', paths: [f.path] }));
      const no = el('button', 'small secondary', 'Discard');
      no.title = 'Drop this change; your file stays as it is';
      no.addEventListener('click', () => vscode.postMessage({ type: 'discard', paths: [f.path] }));
      li.append(tag, ok, no);
      return li;
    }),
  );
}

/** A file name that shows the file, with its folder in the tooltip (long paths don't wrap). */
function fileName(path: string, title: string, onClick: (() => void) | null): HTMLElement {
  const i = path.lastIndexOf('/');
  const b = el('button', 'link file-name');
  b.append(el('span', 'fn', path.slice(i + 1)));
  b.title = title;
  if (onClick) b.addEventListener('click', onClick);
  else b.disabled = true;
  return b;
}

/**
 * Files grouped by folder. Small lists stay flat; folders with several files fold into a
 * collapsible row ("web/video/skills/ · 24 files"), closed by default once the list is long.
 */
function groupByFolder<T extends { path: string }>(
  items: T[],
  row: (item: T) => HTMLElement,
  groupAction?: (paths: string[]) => HTMLElement,
): HTMLElement[] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const i = it.path.lastIndexOf('/');
    const dir = i < 0 ? '' : it.path.slice(0, i + 1);
    (groups.get(dir) ?? groups.set(dir, []).get(dir)!).push(it);
  }
  const long = items.length > 8;
  const out: HTMLElement[] = [];
  for (const [dir, list] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const ul = el('ul', 'files');
    ul.append(...list.map(row));
    if (!dir || (list.length === 1 && !long)) {
      // Root files (or a lone file in a short list): show the folder in front of the name.
      if (dir) ul.querySelectorAll('.fn').forEach((n) => n.prepend(el('span', 'dir', dir)));
      out.push(ul);
      continue;
    }
    const d = el('details', 'file-group');
    d.open = groupOpen.get(dir) ?? !long;
    d.addEventListener('toggle', () => groupOpen.set(dir, d.open));
    const s = el('summary');
    s.title = dir;
    s.append(el('span', 'dir-name', dir), el('span', 'muted count', `${list.length} file${list.length === 1 ? '' : 's'}`));
    if (groupAction) s.append(groupAction(list.map((x) => x.path)));
    d.append(s, ul);
    out.push(d);
  }
  return out;
}

function bubble(who: 'user' | 'assistant', text: string): HTMLElement {
  const b = el('div', `msg ${who}`);
  if (who === 'user') b.textContent = text;
  else b.innerHTML = markdown(text);
  append(b);
  return b;
}

function note(text: string, kind: 'info' | 'error' | 'meta' | 'ended' = 'info'): void {
  append(el('div', `note ${kind}`, text));
}

function append(node: HTMLElement): void {
  logEl.insertBefore(node, working);
  scrollToEnd();
}

/** Scrolling now follows content by itself (follow.ts); `force` jumps back to the end. */
function scrollToEnd(force = false): void {
  if (force) logFollow.pin();
}

function startWorking(): void {
  turnStarted = Date.now();
  working.hidden = false;
  workingText.textContent = 'Claude is working…';
  if (workTimer) clearInterval(workTimer);
  workTimer = setInterval(() => {
    const s = Math.round((Date.now() - turnStarted) / 1000);
    workingText.textContent = `Claude is working… ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}`;
  }, 1000);
  scrollToEnd();
}

function stopWorking(): void {
  working.hidden = true;
  if (workTimer) clearInterval(workTimer);
  workTimer = null;
}

function autoGrow(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, 240)}px`;
}

function setModels(list: ModelChoice[]): void {
  const keep = modelSel.value;
  models = list;
  modelSel.replaceChildren();
  // Like Claude Code's /model: the latest of each family first, then specific older versions.
  const older = el('optgroup') as HTMLOptGroupElement;
  older.label = 'Older versions';
  for (const m of list) {
    const text = m.id && m.group !== 'older' ? `${m.label} · ${m.hint.charAt(0).toLowerCase()}${m.hint.slice(1)}` : m.label;
    const o = el('option', '', text);
    o.value = m.id;
    o.title = m.hint;
    (m.group === 'older' ? older : modelSel).append(o);
  }
  if (older.children.length) modelSel.append(older);
  if (list.some((m) => m.id === keep)) modelSel.value = keep;
  updateComposer();
}

// ---------------- terminal panel ----------------

const termEntries = new Map<string, HTMLElement>();


/** A new command: its own prompt line, like a real terminal. */
function termStart(tid: string, cmd: string): void {
  if (termEmpty) {
    term.replaceChildren();
    termEmpty = false;
  }
  const entry = el('div', 'cmd running');
  const line = el('div', 'cmd-line');
  line.append(el('span', 'cmd-prompt', `${promptLabel()} ❯`), el('span', 'cmd-text', cmd), el('span', 'cmd-status', '●'));
  entry.append(line);
  term.append(entry);
  // A new command brings the terminal back to the end, unless they're reading it right now.
  termFollow.pinIfIdle(8000);
  termEntries.set(tid, entry);
  termCmds++;
  $('termCount').textContent = `· ${termCmds} command${termCmds === 1 ? '' : 's'}`;
  // Keep the panel light: only the last 80 commands.
  while (term.children.length > 80) term.firstElementChild?.remove();
}

function termEnd(tid: string, output: string, isError: boolean): void {
  const entry = termEntries.get(tid);
  if (!entry) return;
  entry.classList.remove('running');
  entry.classList.add(isError ? 'failed' : 'ok');
  entry.querySelector('.cmd-status')!.textContent = isError ? '✗' : '✓';
  const text = output.replace(/\s+$/, '');
  if (text) entry.append(el('pre', 'cmd-out', text));
}

function promptLabel(): string {
  const f = initMsg?.folders?.[Number(folderPick.value || 0)];
  return sharing && f ? f : 'sharer';
}

function diffBlock(text: string): HTMLElement {
  const pre = el('pre', 'diff');
  for (const line of text.split('\n')) {
    pre.append(el('span', line.startsWith('+ ') ? 'add' : line.startsWith('- ') ? 'del' : '', line + '\n'));
  }
  return pre;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// ---------------- Markdown (rendered like Claude's replies) ----------------

const md = new Marked({ gfm: true, breaks: false });
md.use({
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = (lang || '').trim().split(/\s+/)[0];
      const body = language && hljs.getLanguage(language) ? hljs.highlight(text, { language }).value : esc(text);
      return (
        `<div class="codeblock"><div class="code-head"><span>${esc(language || 'code')}</span>` +
        `<button type="button" class="copy">Copy</button></div><pre><code class="hljs">${body}</code></pre></div>`
      );
    },
  },
});

function markdown(src: string): string {
  const html = DOMPurify.sanitize(md.parse(src, { async: false }) as string);
  // Wide tables scroll sideways instead of squashing the reply.
  return html.replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}

// Copy buttons on code blocks (the host writes to the clipboard).
logEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('.copy') as HTMLButtonElement | null;
  if (!btn) return;
  const code = btn.closest('.codeblock')?.querySelector('code')?.textContent ?? '';
  vscode.postMessage({ type: 'copyText', text: code });
  btn.textContent = 'Copied';
  setTimeout(() => (btn.textContent = 'Copy'), 1500);
});

// ---------------- join screen ----------------

const ctxSel = $<HTMLSelectElement>('ctxSession');
const ctxLevels = $('ctxLevels');
const ctxMeta = $('ctxMeta');
const ctxNote = $('ctxNote');

function renderSessions(list: { id: string; title: string; ago: string; prompts: number }[]): void {
  $('ctxLoading').hidden = true;
  const keep = ctxSel.value;
  ctxSel.replaceChildren(Object.assign(el('option', '', 'Start fresh (no earlier context)'), { value: '' }));
  for (const s of list) {
    const o = el('option', '', `${s.title} · ${s.ago} · ${s.prompts} message${s.prompts === 1 ? '' : 's'}`);
    o.value = s.id;
    ctxSel.append(o);
  }
  ctxSel.disabled = list.length === 0;
  if (list.length === 0) ctxSel.firstElementChild!.textContent = 'No Claude Code sessions found for this folder';
  if (list.some((s) => s.id === keep)) ctxSel.value = keep;
  onCtxChange();
}

function onCtxChange(): void {
  const id = ctxSel.value;
  ctxLevels.hidden = !id;
  ctxMeta.hidden = !id;
  if (!id) return;
  ctxLevels.replaceChildren(el('div', 'muted spin', 'Reading the session… (long sessions take a few seconds)'));
  vscode.postMessage({ type: 'pickSession', id, folder: Number(folderPick.value || 0), share: shareBox.checked && !shareBox.disabled });
}

function renderLevels(info: { level: string; tokens: number; masked: number }[], exchanges: number): void {
  ctxLevels.replaceChildren();
  for (const l of levels) {
    const i = info.find((x) => x.level === l.id);
    const card = el('label', `level${l.id === selectedLevel ? ' selected' : ''}`);
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'ctxLevel';
    radio.value = l.id;
    radio.checked = l.id === selectedLevel;
    radio.addEventListener('change', () => {
      selectedLevel = l.id;
      ctxLevels.querySelectorAll('.level').forEach((c) => c.classList.toggle('selected', c === card));
      updateCtxNote(info);
    });
    const head = el('span', 'level-head');
    head.append(el('strong', '', l.label), el('span', `level-tokens${l.id === 'deep' ? ' high' : ''}`, i ? `≈ ${fmtTokens(i.tokens)} tokens` : ''));
    card.append(radio, head, el('span', 'level-hint muted', l.hint));
    ctxLevels.append(card);
  }
  ctxNote.dataset.exchanges = String(exchanges);
  updateCtxNote(info);
}

function updateCtxNote(info: { level: string; tokens: number; masked: number }[]): void {
  const i = info.find((x) => x.level === selectedLevel);
  const n = ctxNote.dataset.exchanges;
  ctxNote.textContent = [n ? `${n} exchanges in this session` : '', i?.masked ? `${i.masked} secret${i.masked === 1 ? '' : 's'} masked` : '']
    .filter(Boolean)
    .join(' · ');
}

ctxSel.addEventListener('change', onCtxChange);
$('ctxPreview').addEventListener('click', () =>
  vscode.postMessage({
    type: 'previewContext',
    id: ctxSel.value,
    level: selectedLevel,
    folder: Number(folderPick.value || 0),
    share: shareBox.checked && !shareBox.disabled,
  }),
);

/** After joining with context: one click to pick up where the user's own session stopped. */
function showContinueChip(c: { title: string; level: string; tokens: number }): void {
  const box = el('div', 'continue');
  box.append(el('span', '', `Claude has the context from “${c.title}” (${c.level}, ≈ ${fmtTokens(c.tokens)} tokens).`));
  const btn = el('button', 'secondary', 'Continue where I left off');
  btn.type = 'button';
  btn.addEventListener('click', () => {
    box.remove();
    input.value =
      'Continue where we left off. First tell me in two or three sentences what you understand the current state and the next step to be, then carry on.';
    void submit();
  });
  box.append(btn);
  append(box);
}

const shareBox = $<HTMLInputElement>('shareFolder');
const folderPick = $<HTMLSelectElement>('folderPick');
const shareHelp = $('shareHelp');

function showJoin(folders: string[]): void {
  setStatus('offline', 'Not connected yet');
  if (folders.length === 0) {
    shareBox.checked = false;
    shareBox.disabled = true;
    $('folderName').textContent = 'a folder';
  } else {
    $('folderName').textContent = folders.length === 1 ? `“${folders[0]}”` : 'this folder';
    if (folders.length > 1) {
      folderPick.hidden = false;
      folderPick.replaceChildren(...folders.map((f, i) => Object.assign(el('option', '', f), { value: String(i) })));
    }
  }
  updateShareHelp(folders.length === 0);
}

function updateShareHelp(noFolder = false): void {
  folderPick.disabled = !shareBox.checked;
  shareHelp.textContent = noFolder
    ? 'No folder is open, so you\'ll chat without sharing files. Open a folder first if you want Claude to work on a project.'
    : shareBox.checked
      ? `Claude gets a temporary copy on ${sharers()} computer and can read and edit it.` + ' .env files, keys, .git, node_modules and anything in .gitignore are never sent. You can undo any change Claude makes.'
      : 'Chat only: ask questions and get code in Claude\'s replies. No files leave your computer.';
}

shareBox.addEventListener('change', () => updateShareHelp());
folderPick.addEventListener('change', () => {
  $('ctxLoading').hidden = false;
  ctxSel.disabled = true;
  vscode.postMessage({ type: 'listSessions', folder: Number(folderPick.value || 0) });
});
$('joinBtn').addEventListener('click', () => {
  const b = $('joinBtn') as HTMLButtonElement;
  b.disabled = true;
  b.classList.add('spin');
  b.textContent = ctxSel.value ? 'Preparing your earlier session…' : 'Joining…';
  vscode.postMessage({
    type: 'join',
    share: shareBox.checked && !shareBox.disabled,
    folder: Number(folderPick.value || 0),
    ctxId: ctxSel.value || undefined,
    ctxLevel: selectedLevel,
  });
});

function setStatus(kind: 'p2p' | 'relay' | 'offline', text: string): void {
  dot.className = `dot ${kind === 'p2p' ? 'ok' : kind === 'relay' ? 'warn' : 'off'}`;
  statusEl.textContent = text;
}

function tickTimer(): void {
  if (!expAt) return;
  const left = Math.max(0, expAt - Date.now());
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  timerEl.textContent = left ? `${h ? `${h}h ` : ''}${m}m left` : 'Expired';
}

/** This invite is being used in another window or on another computer: this one steps aside. */
function inUse(): void {
  if (ended) return;
  ended = true;
  ready = false;
  currentTurn = null;
  stopWorking();
  // Leave quietly: the session itself goes on in the other window.
  link?.close(false);
  note(
    `This invite is already in use in another window or on another computer, so this one can't join. Ask ${sharer()} to start a new session for you (they can run several at once), or keep using the window that's already connected.`,
    'error',
  );
  setStatus('offline', 'Invite already in use');
  usageLeft.textContent = 'Not connected: the invite is in use elsewhere.';
  updateComposer();
}

function finish(text: string): void {
  if (ended) return;
  ended = true;
  ready = false;
  currentTurn = null;
  wrapPending = false;
  stopWorking();
  link?.close();
  const used = usage ? ` ${usageSummary(usage)}` : '';
  const files = pendingFiles
    ? ` ${pendingFiles} change(s) are waiting under Files changed: review and apply them before you close this panel.`
    : '';
  note(`${text}${used}${files} Your project's copy has been deleted from ${sharers()} machine.`, 'ended');
  const chai = el('div', 'chai');
  const btn = el('button', 'chai-btn', '☕ Buy me a chai');
  btn.type = 'button';
  btn.dataset.support = '';
  chai.append(el('span', '', 'Did QuotaPool save your flow?'), btn);
  append(chai);
  setStatus('offline', 'Session ended');
  usageLeft.textContent = 'Session ended.';
  updateComposer();
  vscode.postMessage({ type: 'ended' });
}

// ---------------- usage ----------------

const pct = (r: number) => Math.min(100, Math.max(0, Math.round(r * 100)));

/** Plan points as people read them: "3%", "0.5%", "under 0.1%". */
const pts = (n: number) => (n <= 0 ? '0%' : n < 0.1 ? 'under 0.1%' : `${n < 10 && n % 1 ? n.toFixed(1) : Math.round(n)}%`);
const usd = (n: number) => `$${n.toFixed(2)}`;

/** What one task used, in the same units as the allocation (never a % of a %). */
function taskShare(costUsd?: number, points?: number): string {
  if (!usage) return '';
  if (usage.plan) return points === undefined ? '' : `used ${pts(points)} of ${sharers()} limit`;
  if (!costUsd) return '';
  return usage.budgetUsd > 0 ? `used about ${usd(costUsd)} of the ${usd(usage.budgetUsd)}` : `about ${usd(costUsd)}`;
}

/** One sentence for the end of the session. */
function usageSummary(u: Usage): string {
  const tasks = `${u.tasks} task${u.tasks === 1 ? '' : 's'}`;
  if (u.plan) return `You used ${pts(u.plan.used)} of ${sharers()} 5-hour limit (out of the ${u.plan.share}% shared) over ${tasks}.`;
  if (u.budgetUsd > 0) return `You used about ${usd(u.usedUsd)} of the ${usd(u.budgetUsd)} shared over ${tasks}.`;
  return `You used about ${usd(u.usedUsd)} over ${tasks}.`;
}

function renderUsage(u: Usage): void {
  usage = u;
  renderTokenDetails(usageTokens, u.tokens, u.lastTaskTokens);
  if (u.state !== 'exhausted' && limitShown) {
    limitShown = false;
    $('limitBox').hidden = true;
  }
  usageBox.classList.toggle('warn', u.state === 'warn');
  usageBox.classList.toggle('exhausted', u.state === 'exhausted');
  const live = u.live ? ' · live' : '';
  const tasks = `${u.tasks} task${u.tasks === 1 ? '' : 's'} done`;
  const setBar = (ratio: number) => {
    const p = pct(ratio);
    usageBar.style.width = `${p}%`;
    usageBar.parentElement!.setAttribute('aria-valuenow', String(p));
  };
  /** " · about 3 more tasks like the last one", scaled to the model picked now. */
  const more = (remaining: number, last: number) => {
    if (!(u.tasks && last > 0)) return '';
    const picked = modelSel.value;
    const ratio = picked && u.lastModel ? modelWeight(picked) / modelWeight(u.lastModel) : 1;
    const n = Math.floor(remaining / (last * ratio));
    const name = picked && modelFamily(picked) !== modelFamily(u.lastModel) ? ` on ${modelFamily(picked)}` : '';
    return n >= 1 ? ` · about ${n} more task${n === 1 ? '' : 's'} like the last one${name}` : ` · probably not enough for another task like the last one${name}`;
  };
  if (u.plan) {
    // Everything in points of the sharer's 5-hour limit: "3% of 20% used", "17% left".
    const remaining = Math.max(0, u.plan.share - u.plan.used);
    usagePct.textContent = pts(u.plan.used);
    usageLabel.textContent = `of ${u.plan.share}% used`;
    setBar(allocationRatio(u) ?? 0);
    usageLeft.textContent = u.state === 'exhausted' ? 'All used up.' : `${pts(remaining)} left${more(remaining, u.plan.lastTask)}`;
    usageDetail.textContent = `${tasks}${live}`;
    usageDetail.title = `${cap(sharer())} shared ${u.plan.share}% of their 5-hour Claude limit. All numbers here are % of that limit.`;
  } else if (u.budgetUsd > 0) {
    const remaining = Math.max(0, u.budgetUsd - u.usedUsd);
    usagePct.textContent = usd(u.usedUsd);
    usageLabel.textContent = `of ${usd(u.budgetUsd)} used`;
    setBar(u.usedUsd / u.budgetUsd);
    usageLeft.textContent = u.state === 'exhausted' ? 'All used up.' : `${usd(remaining)} left${more(remaining, u.lastTaskUsd)}`;
    usageDetail.textContent = `${tasks}${live}`;
    usageDetail.title = `${cap(sharer())} shared ${usd(u.budgetUsd)} of Claude usage (Claude Code's cost estimate).`;
  } else {
    usagePct.textContent = usd(u.usedUsd);
    usageLabel.textContent = 'used · no limit';
    setBar(0);
    usageLeft.textContent = `${cap(sharer())} did not set a limit for this session.`;
    usageDetail.textContent = `Claude Code's cost estimate · ${tasks}${live}`;
  }
  updateComposer();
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

void peerHello;
