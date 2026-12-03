// HTTP client. Students carry a per-course Bearer token; the teacher (admin listener) needs none.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let token = null;
let onUnauthorized = null;
export const setToken = (t) => {
  token = t;
};
export const getToken = () => token;
export const setUnauthorizedHandler = (fn) => {
  onUnauthorized = fn;
};

export async function api(method, url, body, { raw, signal, quiet401 } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
    headers['content-type'] = 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, signal, cache: 'no-store' });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError(0, '網路連線中斷，請確認網路後再試');
  }
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => ({})) : {};
  if (!res.ok) {
    if (res.status === 401 && !quiet401) onUnauthorized?.();
    throw new ApiError(res.status, data.error || `發生錯誤（${res.status}）`);
  }
  return data;
}

export const get = (url, opts) => api('GET', url, undefined, opts);
export const post = (url, body = {}, opts) => api('POST', url, body, opts);
export const patch = (url, body, opts) => api('PATCH', url, body, opts);
export const put = (url, body, opts) => api('PUT', url, body, opts);
export const del = (url, opts) => api('DELETE', url, undefined, opts);

// ---------- per-course token storage ----------
// "Public computer" mode keeps the token in sessionStorage only, so closing the browser signs out.
const key = (code) => `cc.token.${String(code).toUpperCase()}`;
export function loadToken(code) {
  return sessionStorage.getItem(key(code)) || localStorage.getItem(key(code));
}
export function saveToken(code, t, publicPc) {
  forgetToken(code);
  (publicPc ? sessionStorage : localStorage).setItem(key(code), t);
}
export function forgetToken(code) {
  sessionStorage.removeItem(key(code));
  localStorage.removeItem(key(code));
}
