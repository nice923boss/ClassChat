// "開啟資料夾" for a windowless server: Explorer must be pushed to the foreground explicitly,
// otherwise it opens behind the browser. The Win32 work is done by scripts/reveal.ps1.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log } from './log.js';

export function revealFolder(config, dir) {
  if (process.platform !== 'win32') return;
  const script = path.join(config.root, 'scripts', 'reveal.ps1');
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', dir],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  ps.stdout.on('data', (d) => (out += d));
  ps.stderr.on('data', (d) => (out += d));
  ps.on('error', (err) => log.error('reveal: 無法啟動 PowerShell', err.message));
  ps.on('close', (code) => {
    const text = out.trim();
    if (code !== 0 || !text.startsWith('OK')) log.warn(`reveal (${code}) ${dir}: ${text}`);
    else log.info(`reveal ${dir}: ${text}`);
  });
}
