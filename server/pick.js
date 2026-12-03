// "從電腦加入" for the teacher: the server runs on the teacher's PC, so it can show a native
// picker and get real paths (a browser upload would only give bytes, i.e. a copy).
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HttpError } from './auth.js';
import { log } from './log.js';

const TITLES = {
  files: '選擇要放進課程資料夾的檔案（只建立連結，不會複製）',
  folder: '選擇要連結的資料夾（只建立連結，不會複製）',
};

let open = false;

/** Resolves to absolute paths ([] when the teacher cancels). */
export function pickPaths(config, mode) {
  if (process.platform !== 'win32') return Promise.reject(new HttpError(501, '只支援 Windows'));
  if (open) return Promise.reject(new HttpError(409, '選擇視窗已經開著，請先完成或取消'));
  open = true;
  const script = path.join(config.root, 'scripts', 'pick.ps1');
  return new Promise((resolve, reject) => {
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Mode', mode, '-Title', TITLES[mode]],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.stderr.on('data', (d) => (err += d));
    ps.on('error', (e) => {
      open = false;
      log.error('pick: 無法啟動 PowerShell', e.message);
      reject(new HttpError(500, '無法開啟選擇視窗'));
    });
    ps.on('close', (code) => {
      open = false;
      const line = out.trim().split(/\r?\n/).pop() ?? '';
      try {
        const paths = JSON.parse(line);
        if (code !== 0 || !Array.isArray(paths)) throw new Error(`exit ${code}`);
        resolve(paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)));
      } catch (e) {
        log.warn(`pick (${code}): ${e.message} ${out.trim()} ${err.trim()}`);
        reject(new HttpError(500, '選擇視窗發生錯誤，請改用「貼上路徑」'));
      }
    });
  });
}
