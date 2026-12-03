// Minimal timestamped logger; start.ps1 redirects stdout/stderr to server.log / server.err.log.
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmt(args) {
  return args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
}

let quiet = false;
export function setQuiet(v) {
  quiet = v;
}

export const log = {
  info: (...a) => !quiet && console.log(`[${stamp()}] INFO  ${fmt(a)}`),
  warn: (...a) => !quiet && console.warn(`[${stamp()}] WARN  ${fmt(a)}`),
  error: (...a) => console.error(`[${stamp()}] ERROR ${fmt(a)}`),
};
