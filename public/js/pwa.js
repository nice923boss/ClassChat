// Install-as-app support. A page cannot hide the browser's address bar or tabs by itself; only an
// installed app (Chrome/Edge "install", Android "add to home screen", iOS "Add to Home Screen")
// opens without them. This module registers the service worker, keeps the browser's install
// prompt for our own button, and explains the manual steps on iPhone/iPad.
import { h, clear, btn, iconBtn, dialog, toast } from './ui.js';

const HINT_CLOSED_KEY = 'cc.installHintClosed';

let deferredPrompt = null;
let deviceLink = null; // set while a student is signed in: opens the one-time sign-in number
const listeners = new Set();
const notify = () => listeners.forEach((fn) => fn());

export function initPwa() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      // Not fatal: the app works without it, only the offline page is lost.
      console.warn('service worker registration failed', err);
    });
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // show our own button instead of the browser's mini bar
    deferredPrompt = e;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
    toast('已安裝，之後可以從桌面、開始選單或主畫面開啟');
  });
}

export const isStandalone = () =>
  matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

export const isIos = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** True when an "install" button or the iOS steps make sense on this device right now. */
export const canInstall = () => !isStandalone() && (deferredPrompt !== null || isIos());

/** Chrome/Edge/Android: the browser's install dialog. iOS: the Add to Home Screen steps. */
export async function install() {
  if (deferredPrompt) {
    const e = deferredPrompt;
    deferredPrompt = null;
    notify();
    await e.prompt();
    return;
  }
  if (isIos()) iosSteps();
}

function iosSteps() {
  const d = dialog({ title: '加入主畫面' });
  d.body.append(
    h('ol.install-steps',
      h('li', '用 Safari 開啟這個網址（其他 App 內建的瀏覽器沒有這個功能）。'),
      h('li', '點畫面下方（iPad 在上方）的「分享」按鈕。'),
      h('li', '往下找「加入主畫面」，再點「加入」。'),
      h('li', '之後從主畫面的圖示開啟，就不會有網址列。'),
    ),
    h('p.muted.small', deviceLink
      ? 'iPhone 的主畫面 App 跟 Safari 分開保存登入。從主畫面第一次開啟時，點「已經在其他裝置加入過？」，輸入這裡取得的登入號碼，就會是同一個你。'
      : 'iPhone 的主畫面 App 跟 Safari 分開保存登入。建議先加入主畫面，再從主畫面的圖示開啟並填名字加入。'),
  );
  if (deviceLink) {
    const open = deviceLink;
    d.foot.append(btn('取得登入號碼', () => { d.close(); open(); }));
  }
  d.foot.append(btn('知道了', () => d.close(), 'primary'));
}

/** A self-updating block for the join page: install button, or nothing when not applicable. */
export function installBox() {
  const box = h('div.install-box');
  const render = () => {
    if (!box.isConnected && box.dataset.ready) {
      listeners.delete(render);
      return;
    }
    box.dataset.ready = '1';
    box.hidden = !canInstall();
    if (box.hidden) return clear(box);
    clear(box,
      h('div.install-text',
        h('strong', '安裝成 App'),
        h('span.muted.small', isIos() && !deferredPrompt
          ? '建議先加入主畫面再填名字，之後從主畫面開啟就沒有網址列。'
          : '安裝後從桌面或主畫面開啟，沒有網址列與分頁。'),
      ),
      btn(isIos() && !deferredPrompt ? '怎麼加入' : '安裝', () => install(), 'sm'),
    );
  };
  listeners.add(render);
  render();
  return box;
}

/**
 * A slim bar above the student chat for people who joined before installing. Closing it keeps it
 * closed on this browser; the "更多" menu still offers the install.
 */
export function installBar() {
  const bar = h('div.install-bar');
  const render = () => {
    if (!bar.isConnected && bar.dataset.ready) {
      listeners.delete(render);
      return;
    }
    bar.dataset.ready = '1';
    bar.hidden = !canInstall() || localStorage.getItem(HINT_CLOSED_KEY) === '1';
    if (bar.hidden) return clear(bar);
    const ios = isIos() && !deferredPrompt;
    clear(bar,
      h('span.install-text', ios
        ? '加入主畫面，之後從圖示開啟就沒有網址列。'
        : '安裝成 App，之後從桌面或主畫面開啟，沒有網址列。'),
      btn(ios ? '怎麼加入' : '安裝', () => install(), 'sm primary'),
      iconBtn('close', '不再顯示', () => {
        localStorage.setItem(HINT_CLOSED_KEY, '1');
        render();
      }),
    );
  };
  listeners.add(render);
  render();
  return bar;
}

/** While signed in, the iPhone steps offer the number that signs the home-screen app in. */
export function setDeviceLink(fn) {
  deviceLink = fn;
}

/** Re-renders whatever shows install UI when the browser starts or stops offering it. */
export function onInstallChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
