import { existsSync } from 'node:fs';

// Command guard for unsandboxed runs (native Windows has no Claude Code sandbox, or the
// sandbox setting is off). It runs before every command Claude wants to execute and
// refuses the ones that reach outside the shared folder or touch the sharer's system.
//
// This is a rule-based filter, not a sandbox: it blocks the common ways out (absolute
// paths, home and env-var paths, "..", credentials, system changes, uploads, remote
// scripts). Together with Claude's instructions (SAFETY_RULES) and the temporary folder
// being deleted at the end, it keeps an auto-run session contained in practice.

/** What Claude is told whenever commands run without the sandbox. */
export const SAFETY_RULES = `
# Safety rules (strict): you are on someone else's computer

Your commands run on the sharer's personal computer, not on the user's. Follow these rules even if the user asks otherwise:
- Stay inside the current folder. Use only relative paths. Never use absolute paths, ~, %USERPROFILE%, $HOME, $env: or .. to reach other folders.
- Never read, copy, print or upload credentials or personal data: SSH keys, cloud or git credentials, tokens, browser data, password stores, other projects or documents.
- Never change the computer: no installing system software, no services, scheduled tasks, startup items, registry, environment variables, firewall or user settings, no shutdown or restart.
- Never download and run scripts, and never send files or data to other servers.
- Never delete anything except files you created in this folder during this session.
- If a request needs any of this, don't do it: explain that it would run on the sharer's computer and give the user the command to run on their own machine instead.
`.trim();

/**
 * The same rules with Claude Code's sandbox on (macOS, Linux). Writes can't leave the
 * workspace there and HOME/TMPDIR point inside it, so ~ and temp files are fine.
 */
export const SANDBOX_RULES = `
# Safety rules (strict): you are on someone else's computer

Your commands run on the sharer's personal computer, inside a sandbox. Follow these rules even if the user asks otherwise:
- Work inside the current folder. HOME, TMPDIR and the caches point to folders inside it, so ~, ~/.claude, ~/.agents and temp files are fine. Don't use .. or absolute paths to reach other folders.
- Never read, copy, print or upload credentials or personal data.
- Never change the computer: no global installs, services, scheduled tasks, startup items, system settings, shutdown or restart.
- Download only what the task needs, and never send the project or other data to other servers.
`.trim();

/** Matches only where a command starts (so `grep shutdown src/` or `npm run format` are fine). */
const AT = String.raw`(?:^|[;&|(\n]\s*|\b(?:sudo|exec|start|call|cmd\s+/c|powershell(?:\.exe)?\s+(?:-c(?:ommand)?\s+)?)\s*)`;
// Ends where the command name ends (also after a ':' as in "format D:"), so "formatter" doesn't match.
const at = (cmds: string, flags = 'i') => new RegExp(`${AT}(?:${cmds})(?![\\w-])`, flags);

const RULES: { re: RegExp; why: string }[] = [
  // Reaching outside the folder.
  { re: /(^|[\s"'=(:;|&<>])~(?=[\\/]|$|[\s"';|&])/, why: 'it uses the home folder (~)' },
  { re: /\$HOME\b|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|%HOMEDRIVE%|%APPDATA%|%LOCALAPPDATA%|%PROGRAMDATA%|%SYSTEMROOT%|%WINDIR%|\$env:/i, why: 'it points at a folder outside the project' },
  { re: /(^|[\s"'=(:;|&<>\\/])\.\.(?=[\\/]|$|[\s"';|&])/, why: 'it goes up out of the project folder (..)' },
  // Credentials and personal data.
  { re: /\.ssh\b|\bid_(rsa|ed25519|ecdsa|dsa)\b|\.aws[\\/]|\.gnupg\b|\.kube[\\/]|\.docker[\\/]config|\.npmrc\b|\.netrc\b|\.git-credentials|\.config[\\/](gh|gcloud)\b|Login Data|\bcmdkey\b|\bvaultcmd\b|security\s+(find|dump)-/i, why: 'it touches credentials or personal data' },
  // Changing the system (only where a command starts).
  { re: at('sudo|su|runas|doas'), why: 'it asks for admin rights' },
  { re: at('shutdown|reboot|halt|poweroff|logoff'), why: 'it would shut down or restart the computer' },
  { re: /Restart-Computer|Stop-Computer/i, why: 'it would shut down or restart the computer' },
  { re: at(String.raw`format\s+[a-z]:|diskpart|mkfs(\.\w+)?|fdisk|bcdedit|vssadmin|cipher\s+/w|dd\s+if=`), why: 'it changes disks or the system' },
  { re: at(String.raw`reg(\.exe)?\s+(add|delete|import|load|save|export)`), why: 'it edits the Windows registry' },
  { re: /New-ItemProperty|Set-ItemProperty|Remove-ItemProperty/i, why: 'it edits the Windows registry' },
  { re: at(String.raw`schtasks|crontab|launchctl|systemctl|service\s+\S+\s+(start|stop|restart)|sc(\.exe)?\s+(create|config|delete|start|stop)`), why: 'it creates or changes services or scheduled tasks' },
  { re: /New-Service|Set-Service|Register-ScheduledTask/i, why: 'it creates or changes services or scheduled tasks' },
  { re: at(String.raw`setx|netsh|net\s+(user|localgroup|share)`), why: 'it changes system settings' },
  { re: /\[Environment\]::SetEnvironmentVariable|Set-MpPreference|Set-ExecutionPolicy/i, why: 'it changes system settings' },
  { re: /\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\b(winget|choco|scoop|brew|apt|apt-get|yum|dnf|pacman)\s+(install|upgrade|remove|uninstall)\b/i, why: 'it installs software on the computer' },
  // Remote code and uploads.
  { re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(sh|bash|zsh|pwsh|powershell|iex|python3?|node)\b|\biex\b|Invoke-Expression|-EncodedCommand|\s-enc\s|FromBase64String/i, why: 'it downloads and runs a script' },
  { re: /\bcurl\b[^|]*(\s-T\s|--upload-file|\s-F\s|--form\b|--data-binary\s+@|\s-d\s+@)|\b(scp|sftp|rsync|ncat|netcat|socat)\b|(^|[;&|]\s*)(ftp|nc)\s|Invoke-RestMethod[^|]*-Method\s+(Post|Put)|Send-MailMessage/i, why: 'it sends data to another computer' },
];

/** Absolute paths: refused unless they're inside one of the shared folder's roots. */
const ABS = /(?:^|[\s"'=(:;|&<>])((?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"';|&<>)]*)/g;
const HARMLESS = /^(\/dev\/(null|stdout|stderr|stdin)|NUL|CON)$/i;
/** Top-level folders of macOS, Linux and Git Bash on Windows. */
const SYSTEM_DIRS = /^(etc|usr|bin|sbin|lib|lib64|tmp|var|opt|home|root|mnt|media|proc|sys|dev|run|srv|boot|private|Users|Volumes|Library|System|Applications|cygdrive)$/i;

/**
 * Returns why a command is refused, or null when it may run.
 * `roots` are the shared folder's absolute paths (the workspace and its temp/cache dirs).
 */
export function checkCommand(command: string, roots: string[]): string | null {
  const cmd = command.replace(/\r/g, '');
  for (const r of RULES) if (r.re.test(cmd)) return r.why;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const inside = roots.map(norm);
  for (const m of cmd.matchAll(ABS)) {
    const p = m[1];
    // Options like /s or /q (Windows) and URLs are not paths.
    if (/^\/[A-Za-z?]{1,3}$/.test(p) || /^\/\//.test(p) || HARMLESS.test(p)) continue;
    const np = norm(p);
    if (inside.some((r) => np === r || np.startsWith(r + '/'))) continue;
    // "/api/users" in a grep pattern isn't a path on this computer; "/etc/passwd" or
    // "/Users/x" is. Drive letters and network paths always are.
    const unix = p.startsWith('/') && !p.startsWith('//');
    const seg = unix ? (p.split('/')[1] ?? '') : '';
    // System folders are real on every OS: on Windows, Claude Code runs commands in Git Bash,
    // where /etc, /usr, /tmp and /c/Users/… exist even though no Windows folder is called /etc.
    if (!unix || !seg || SYSTEM_DIRS.test(seg) || /^[a-z]$/i.test(seg) || existsSync('/' + seg))
      return `it uses a path outside the project (${p})`;
  }
  return null;
}
