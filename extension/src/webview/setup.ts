// Webview for the one-time relay setup: create one on Cloudflare, or enter a URL.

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
      savedName = m.name || '';
      nameIn.value = savedName;
      if (m.reason) {
        reasonEl.textContent = m.reason;
        reasonEl.hidden = false;
      }
      if (m.current) {
        currentEl.textContent = `Connected to ${m.current}. Pick another relay below to change it.`;
        currentEl.hidden = false;
        urlIn.value = m.current;
      }
      break;
    case 'reason':
      reasonEl.textContent = m.text;
      reasonEl.hidden = false;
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
    case 'log':
      logEl.textContent += `${m.text}\n`;
      if (logEl.textContent!.length > 40_000) logEl.textContent = logEl.textContent!.slice(-30_000);
      logEl.scrollTop = logEl.scrollHeight;
      break;
    case 'createError': {
      const active = document.querySelector<HTMLLIElement>('.steps li.active');
      if (active) active.className = 'error';
      createError.textContent = m.message;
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
      show('done');
      break;
  }
});
vscode.postMessage({ type: 'ready' });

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
  show('choices');
});
$('copyUrl').addEventListener('click', () => {
  vscode.postMessage({ type: 'copy', text: doneUrl });
  $('copyUrl').textContent = 'Copied';
  setTimeout(() => ($('copyUrl').textContent = 'Copy'), 1500);
});
$('close').addEventListener('click', () => vscode.postMessage({ type: 'close' }));
