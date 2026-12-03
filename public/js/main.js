// Entry point. The admin listener (this PC) gets the teacher console; the public listener
// (Cloudflare Tunnel) gets the student flow: /CODE → join page → chat.
import { get, post, setToken, setUnauthorizedHandler, loadToken, forgetToken, ApiError } from './api.js';
import { renderCodeEntry, renderJoin, renderLost, linkCodeDialog } from './join.js';
import { openChat } from './chat.js';
import { renderAdmin } from './admin.js';
import { h, clear, iconBtn, showMenu, confirmDialog, toastError, credit } from './ui.js';
import { initPwa, canInstall, install, installBar, setDeviceLink } from './pwa.js';

const app = document.getElementById('app');
const CODE_PATH = /^\/([2-9A-Za-z]{4})\/?$/;

/**
 * iOS Safari lays the keyboard over the page instead of shrinking it, so the composer would end up
 * under the keyboard. Size the app to the visible area (Android already resizes via the viewport meta).
 */
function fitVisualViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => {
    if (vv.scale > 1.01) return; // the user pinch-zoomed: leave the layout alone
    document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    if (vv.offsetTop || window.scrollY) window.scrollTo(0, 0); // undo iOS panning the page up
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}
fitVisualViewport();

async function boot() {
  let mode;
  try {
    ({ mode } = await get('/api/mode'));
    document.body.dataset.mode = mode;
  } catch (err) {
    renderLost(app, { title: '無法連線到伺服器', message: err.message, retry: () => location.reload() });
    return;
  }
  if (mode === 'admin') {
    renderAdmin(app);
    return;
  }
  const m = CODE_PATH.exec(location.pathname);
  if (!m) {
    // Full page load, so the course page comes with its own install-as-app manifest.
    renderCodeEntry(app, (code) => location.assign(`/${code}`));
    return;
  }
  student(m[1].toUpperCase());
}

/** Student: reuse the saved token for this course when it is still valid, else show the join page. */
async function student(code) {
  // Canonical address without the invite link's ?openExternalBrowser=1, so a copied or shared link stays clean.
  if (location.pathname !== `/${code}` || location.search) history.replaceState(null, '', `/${code}`);
  const token = loadToken(code);
  if (token) {
    setToken(token);
    try {
      const me = await get('/api/me', { quiet401: true });
      if (me.group?.code === code) return enter(code, me.group);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) {
        renderLost(app, { title: '無法連線到伺服器', message: err.message, retry: () => student(code) });
        return;
      }
    }
    forgetToken(code);
    setToken(null);
  }
  renderJoin(app, code, (group) => enter(code, group));
}

let chat = null;

function enter(code, group) {
  chat?.destroy();
  document.title = `${group.name}｜ClassChat`;
  const main = h('div.main');
  clear(app, h('div.shell.single', installBar(), main, credit()));

  setDeviceLink(linkCodeDialog);
  const signedOut = (title, message) => {
    chat?.destroy();
    chat = null;
    setDeviceLink(null);
    forgetToken(code);
    setToken(null);
    renderLost(app, { title, message, action: { label: '重新加入', onClick: () => student(code) } });
  };
  setUnauthorizedHandler(() => signedOut('已登出', '這台裝置的登入已失效，請重新加入群組。'));

  const logout = async () => {
    const ok = await confirmDialog({
      title: '登出這台裝置',
      message: '登出後，這台裝置就不能再用你的名字發言，其他已登入的裝置不受影響。之後想在這台裝置回來，用其他裝置的「在其他裝置登入」號碼即可；重新填名字加入會變成另一位成員。',
      ok: '登出',
      danger: true,
    });
    if (!ok) return;
    try {
      await post('/api/logout');
    } catch (err) {
      toastError(err);
    }
    signedOut('已登出', '你已登出這台裝置。');
  };

  chat = openChat(main, {
    gid: group.id,
    isAdmin: false,
    headerActions: () => [
      iconBtn('more', '更多', (e) =>
        showMenu(e.currentTarget, [
          canInstall() ? { label: '安裝成 App（沒有網址列）', icon: 'download', onClick: () => install() } : null,
          { label: '在其他裝置登入', icon: 'link', onClick: linkCodeDialog },
          { label: '登出這台裝置', icon: 'logout', danger: true, onClick: logout },
        ]),
      ),
    ],
    onFatal: (code4xxx) => {
      if (code4xxx === 4004) {
        chat?.destroy();
        chat = null;
        setDeviceLink(null);
        forgetToken(code);
        renderLost(app, { title: '群組已刪除', message: '講師已經刪除這個課程群組。' });
      } else {
        signedOut('你已離開群組', '你可能已被講師移出群組，或已在這個瀏覽器的其他分頁登出。如需重新加入，請聯絡講師。');
      }
    },
  });
}

window.addEventListener('popstate', () => {
  if (document.body.dataset.mode !== 'admin') location.reload();
});

initPwa();
boot();
