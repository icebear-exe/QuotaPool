// Webview for the one-time relay setup: create one on Cloudflare, or enter a URL.

import { follow } from './follow';
import { keepButtonsVisible } from './theme';
keepButtonsVisible();
declare function acquireVsCodeApi(): { postMessage(m: unknown): void };
const vscode = acquireVsCodeApi();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const reasonEl = $('reason');
const currentEl = $('current');
const choices = $('choices');
const progress = $('progress');
const done = $('done');
const createBtn = $<HTMLButtonElement>('create');
const urlForm = $<HTMLFormElement>('urlForm');
const urlIn = $<HTMLInputElement>('url');
const urlError = $('urlError');
const useUrlBtn = $<HTMLButtonElement>('useUrl');
const createError = $('createError');
const actionBtn = $<HTMLButtonElement>('action');
const backBtn = $<HTMLButtonElement>('back');
const logEl = $('log');
follow(logEl);
const nameIn = $<HTMLInputElement>('name');
let savedName = '';
/** Saved as you type (after a short pause) and whenever you leave the field. */
let nameTimer: ReturnType<typeof setTimeout> | null = null;
function saveName(): void {
  if (nameTimer) clearTimeout(nameTimer);
  const v = nameIn.value.trim();
  if (v === savedName) return;
  savedName = v;
  vscode.postMessage({ type: 'setName', name: v });
}
nameIn.addEventListener('input', () => {
  if (nameTimer) clearTimeout(nameTimer);
  nameTimer = setTimeout(saveName, 600);
});
nameIn.addEventListener('change', saveName);
let action: { label: string; url?: string; retry?: boolean } | undefined;
let doneUrl = '';
let tokenPage = '';
let currentUrl = '';
let usingToken = false;

// Login code (Cloudflare's device login) and the API-token fallback.
const loginBox = $('loginBox');
const tokenForm = $<HTMLFormElement>('tokenForm');
const tokenIn = $<HTMLInputElement>('token');
const tokenError = $('tokenError');
const useTokenBtn = $<HTMLButtonElement>('useToken');
let login: { url: string; code: string; expiresAt: number } | null = null;
let loginTick: ReturnType<typeof setInterval> | null = null;
function showLogin(info: typeof login): void {
  login = info;
  loginBox.hidden = !info || !tokenForm.hidden;
  if (loginTick) clearInterval(loginTick);
  loginTick = null;
  if (!info) return;
  $('loginCode').textContent = info.code;
  $('codeLine').hidden = !info.code;
  const tick = () => {
    const s = Math.max(0, Math.round((info.expiresAt - Date.now()) / 1000));
    $('loginTimer').textContent = s ? `Waiting · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left` : 'Opening a fresh page…';
  };
  tick();
  loginTick = setInterval(tick, 1000);
}
function showTokenForm(on: boolean): void {
  tokenForm.hidden = !on;
  loginBox.hidden = on || !login;
  if (on) tokenIn.focus();
}
$('openLogin').addEventListener('click', () => login && vscode.postMessage({ type: 'openUrl', url: login.url }));
$('showToken').addEventListener('click', () => {
  $('tokenHint').hidden = true;
  showTokenForm(true);
});
$('openTokenPage').addEventListener('click', () => vscode.postMessage({ type: 'openUrl', url: tokenPage }));
$('hideToken').addEventListener('click', () => {
  showTokenForm(false);
  // Switching back after a token was used: start over with the browser login.
  if (usingToken) {
    resetSteps();
    vscode.postMessage({ type: 'useBrowser' });
  }
});
tokenIn.addEventListener('input', () => (tokenError.textContent = ''));
tokenForm.addEventListener('submit', (e) => {
  e.preventDefault();
  tokenError.textContent = '';
  useTokenBtn.disabled = true;
  vscode.postMessage({ type: 'useToken', token: tokenIn.value });
});

/** Pre-fill (and point at) the URL to connect to, e.g. the relay from an invite. */
function suggestUrl(url: string): void {
  show('choices');
  urlIn.value = url;
  urlForm.classList.add('suggested');
  urlIn.focus();
  urlIn.select();
}

function show(which: 'choices' | 'progress' | 'done'): void {
  choices.hidden = which !== 'choices';
  progress.hidden = which !== 'progress';
  done.hidden = which !== 'done';
}

function resetSteps(): void {
  for (const li of document.querySelectorAll<HTMLLIElement>('.steps li')) {
    li.className = '';
    li.querySelector('small')!.textContent = '';
  }
  createError.textContent = '';
  actionBtn.hidden = true;
  logEl.textContent = '';
  $('tokenHint').hidden = true;
  showLogin(null);
}

function startCreate(): void {
  resetSteps();
  show('progress');
  backBtn.textContent = 'Cancel';
  vscode.postMessage({ type: 'create' });
}

window.addEventListener('message', (e) => {
  const m = e.data as { type: string; [k: string]: any };
  switch (m.type) {
    case 'init':
      tokenPage = m.tokenPage || '';
      savedName = m.name || '';
      nameIn.value = savedName;
      if (m.reason) {
        reasonEl.textContent = m.reason;
        reasonEl.hidden = false;
      }
      if (m.current) {
        currentUrl = m.current;
        $('currentText').textContent = `Your relay: ${m.current}. Pick another one below to change it.`;
        currentEl.hidden = false;
        urlIn.value = m.current;
      }
      if (m.suggest) suggestUrl(m.suggest);
      break;
    case 'reason':
      reasonEl.textContent = m.text;
      reasonEl.hidden = false;
      if (m.suggest) suggestUrl(m.suggest);
      break;
    case 'urlResult':
      useUrlBtn.disabled = false;
      useUrlBtn.textContent = 'Connect';
      urlError.textContent = m.ok ? '' : m.message;
      break;
    case 'step': {
      const li = document.querySelector<HTMLLIElement>(`.steps li[data-step="${m.id}"]`);
      if (!li) break;
      li.className = m.state;
      if (m.text !== undefined) li.querySelector('small')!.textContent = m.text;
      else if (m.state === 'done') li.querySelector('small')!.textContent = '';
      break;
    }
    case 'createStarted':
      usingToken = !!m.token;
      $('tokenHint').hidden = true;
      createError.textContent = '';
      actionBtn.hidden = true;
      backBtn.textContent = 'Cancel';
      show('progress');
      break;
    case 'loginCode':
      showLogin(m.info);
      break;
    case 'tokenResult':
      useTokenBtn.disabled = false;
      if (m.ok) {
        tokenIn.value = '';
        tokenForm.hidden = true;
        resetSteps();
      } else tokenError.textContent = m.message;
      break;
    case 'log':
      logEl.textContent += `${m.text}\n`;
      if (logEl.textContent!.length > 40_000) logEl.textContent = logEl.textContent!.slice(-30_000);
      break;
    case 'createError': {
      const active = document.querySelector<HTMLLIElement>('.steps li.active');
      if (active) active.className = 'error';
      // The token is only a fallback for when the browser login doesn't work.
      $('tokenHint').hidden = active?.dataset.step !== 'login' || usingToken;
      createError.textContent = m.message;
      showLogin(null);
      action = m.action;
      actionBtn.hidden = !action;
      actionBtn.textContent = action?.label ?? '';
      backBtn.textContent = 'Back';
      break;
    }
    case 'sdk': {
      const el = $('sdkStatus');
      el.hidden = false;
      el.textContent = m.text;
      el.classList.toggle('error', m.state === 'error');
      break;
    }
    case 'done':
      doneUrl = m.url;
      $('doneUrl').textContent = m.url;
      $('doneTitle').textContent = m.created ? 'Your relay is ready' : 'Connected to the relay';
      $('close').textContent = m.next ? 'Done, continue' : 'Done';
      show('done');
      break;
  }
});
vscode.postMessage({ type: 'ready' });

// "Buy me a chai" links: the extension opens the page.
document.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest?.('[data-support]')) vscode.postMessage({ type: 'support' });
});


createBtn.addEventListener('click', () => {
  saveName();
  startCreate();
});
urlForm.addEventListener('submit', (e) => {
  e.preventDefault();
  saveName();
  urlError.textContent = '';
  useUrlBtn.disabled = true;
  useUrlBtn.textContent = 'Checking…';
  vscode.postMessage({ type: 'useUrl', url: urlIn.value });
});
urlIn.addEventListener('input', () => (urlError.textContent = ''));
actionBtn.addEventListener('click', () => {
  if (!action) return;
  if (action.url) {
    vscode.postMessage({ type: 'openUrl', url: action.url });
    // After installing or fixing it, the same button tries again.
    action = { label: 'Try again', retry: true };
    actionBtn.textContent = action.label;
    return;
  }
  startCreate();
});
backBtn.addEventListener('click', () => {
  vscode.postMessage({ type: 'cancel' });
  showLogin(null);
  showTokenForm(false);
  show('choices');
});
$('copyUrl').addEventListener('click', () => {
  vscode.postMessage({ type: 'copy', text: doneUrl });
  $('copyUrl').textContent = 'Copied';
  setTimeout(() => ($('copyUrl').textContent = 'Copy'), 1500);
});
$('close').addEventListener('click', () => vscode.postMessage({ type: 'close' }));
$('copyCurrent').addEventListener('click', () => {
  vscode.postMessage({ type: 'copy', text: currentUrl });
  $('copyCurrent').textContent = 'Copied';
  setTimeout(() => ($('copyCurrent').textContent = 'Copy'), 1500);
});
