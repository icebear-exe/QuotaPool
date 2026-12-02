// While a share session is live, keep the sharer's computer from going to sleep on its
// own (Claude runs there; asleep, nothing happens). The screen may still turn off and
// lock. Released when the session ends, and tied to this process so it can't outlive it.
//
//   macOS    caffeinate -i -s -w <pid>   (idle sleep; system sleep on power)
//   Windows  SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) in a hidden PowerShell
//   Linux    systemd-inhibit --what=idle:sleep, when available
//
// On power, caffeinate -s also keeps a Mac working with the lid closed (checked by hand).

import { ChildProcess, spawn } from 'node:child_process';

export interface KeepAwake {
  stop(): void;
  /** What's keeping the computer awake ('' when nothing could be started). */
  readonly how: string;
}

export function keepAwake(log: (m: string) => void = () => {}): KeepAwake {
  const pid = String(process.pid);
  let child: ChildProcess | null = null;
  let how = '';
  try {
    if (process.platform === 'darwin') {
      child = spawn('caffeinate', ['-i', '-s', '-w', pid], { stdio: 'ignore' });
      how = 'caffeinate';
    } else if (process.platform === 'win32') {
      const script = [
        `$s = '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'`,
        `$k = Add-Type -MemberDefinition $s -Name Power -Namespace QuotaPool -PassThru`,
        // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, renewed while the owning process lives.
        `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { [void]$k::SetThreadExecutionState(0x80000001); Start-Sleep -Seconds 30 }`,
      ].join('; ');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
        stdio: 'ignore',
        windowsHide: true,
      });
      how = 'Windows power request';
    } else {
      child = spawn(
        'systemd-inhibit',
        ['--what=idle:sleep', '--who=QuotaPool', '--why=Sharing Claude', '--mode=block', 'sh', '-c', `while kill -0 ${pid} 2>/dev/null; do sleep 30; done`],
        { stdio: 'ignore' },
      );
      how = 'systemd-inhibit';
    }
    child.on('error', (e) => {
      log(`Could not keep the computer awake (${how}): ${e.message}`);
      how = '';
      child = null;
    });
  } catch (e) {
    log(`Could not keep the computer awake: ${(e as Error).message}`);
    how = '';
    child = null;
  }
  return {
    get how() {
      return how;
    },
    stop() {
      try {
        child?.kill();
      } catch {}
      child = null;
    },
  };
}
