// Teacher-only dialogs: create / edit a course group, invite (QR + code), LLM settings, course summary.
import { get, post, patch, put } from './api.js';
import { h, clear, btn, toast, toastError, dialog, confirmDialog, copyText, fmtDate, openView } from './ui.js';

const field = (label, input, hint) => h('label.field', h('span', label), input, hint ? h('div.hint', hint) : null);

/** Disables the button while fn runs, so a double click does not submit twice. */
async function busy(button, fn) {
  button.disabled = true;
  try {
    return await fn();
  } finally {
    button.disabled = false;
  }
}

/** Resolves the created group, or null when cancelled. */
export function createGroupDialog() {
  return new Promise((resolve) => {
    let created = null;
    const d = dialog({ title: '建立課程群組', onClose: () => resolve(created) });
    const name = h('input', { maxLength: 60, placeholder: '例如：AI 工具實戰班 第 3 梯', attrs: { autocomplete: 'off' } });
    const description = h('textarea', { maxLength: 500, placeholder: '課程日期、地點、注意事項（選填）' });
    const password = h('input', { maxLength: 100, attrs: { autocomplete: 'off' } });
    const err = h('div.err');
    d.body.append(
      field('課程名稱', name),
      field('課程說明', description),
      field('加入密碼（選填）', password, '留空表示知道網址就能加入。學員加入時只需要填名字和這組密碼。'),
      err,
    );
    const ok = btn('建立', () => busy(ok, async () => {
      err.textContent = '';
      try {
        ({ group: created } = await post('/api/admin/groups', {
          name: name.value.trim(),
          description: description.value.trim(),
          password: password.value.trim(),
        }));
        d.close();
      } catch (e) {
        err.textContent = e.message;
      }
    }), 'primary');
    d.foot.append(btn('取消', () => d.close()), ok);
    name.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && ok.click());
    setTimeout(() => name.focus(), 0);
  });
}

/** QR code, short code and the course URL. qrSvg is server-generated, parsed instead of innerHTML. */
export async function inviteDialog(gid) {
  let inv;
  try {
    inv = await get(`/api/admin/groups/${gid}/invite`);
  } catch (e) {
    toastError(e);
    return;
  }
  const d = dialog({ title: '邀請學員加入', wide: true });
  const qr = h('div.qr');
  const svg = new DOMParser().parseFromString(inv.qrSvg, 'image/svg+xml').documentElement;
  if (svg?.nodeName === 'svg') qr.append(document.importNode(svg, true));
  clear(d.body,
    inv.tunnelConfigured ? null : h('div.note.warn', '還沒設定 Cloudflare Tunnel，下面是本機網址，只有同一台電腦打得開。請先執行 tunnel-setup.bat。'),
    h('div.invite',
      qr,
      h('div',
        h('div.muted.small', '課程代碼'),
        h('div.big-code', inv.code),
        h('div.muted.small', { style: 'margin-top:10px' }, '課程網址'),
        h('div.url', inv.url),
        h('div.row', { style: 'margin-top:12px' },
          btn('複製網址', () => copyText(inv.url).catch(toastError), 'primary', 'copy'),
          btn('複製代碼', () => copyText(inv.code).catch(toastError), '', 'copy'),
        ),
      ),
    ),
    h('p.muted.small', { style: 'margin:14px 0 0' }, `學員也可以打開 ${inv.base}，再輸入課程代碼 ${inv.code}。`),
    h('p.muted.small', { style: 'margin:6px 0 0' }, '網址後面的 ?openExternalBrowser=1 是給 LINE 用的：在 LINE 裡點開或用 LINE 掃描時，會改用手機的瀏覽器打開，才能安裝成 App。'),
  );
  d.foot.append(btn('完成', () => d.close(), 'primary'));
}

/** Resolves the updated group, or null when cancelled. */
export function editGroupDialog(group) {
  return new Promise((resolve) => {
    let updated = null;
    const d = dialog({ title: '編輯群組資訊', onClose: () => resolve(updated) });
    const name = h('input', { maxLength: 60, value: group.name, attrs: { autocomplete: 'off' } });
    const description = h('textarea', { maxLength: 500, value: group.description || '' });
    const password = h('input', {
      maxLength: 100,
      placeholder: group.hasPassword ? '（不變更）' : '（目前沒有密碼）',
      attrs: { autocomplete: 'off' },
    });
    const remove = h('input', { type: 'checkbox' });
    remove.addEventListener('change', () => {
      password.disabled = remove.checked;
    });
    const err = h('div.err');
    clear(d.body,
      field('課程名稱', name),
      field('課程說明', description),
      field('加入密碼', password, '填入新密碼會取代舊密碼；已加入的學員不受影響。'),
      group.hasPassword ? h('label.check', remove, h('span', '移除密碼（知道網址就能加入）')) : null,
      err,
    );
    const ok = btn('儲存', () => busy(ok, async () => {
      err.textContent = '';
      const body = { name: name.value.trim(), description: description.value.trim() };
      if (remove.checked) body.password = '';
      else if (password.value.trim()) body.password = password.value.trim();
      try {
        ({ group: updated } = await patch(`/api/admin/groups/${group.id}`, body));
        toast('已儲存');
        d.close();
      } catch (e) {
        err.textContent = e.message;
      }
    }), 'primary');
    d.foot.append(btn('取消', () => d.close()), ok);
  });
}

/** Teacher display name and the OpenAI-compatible endpoint used by 課程整理. */
export async function settingsDialog() {
  let settings;
  try {
    ({ settings } = await get('/api/admin/settings'));
  } catch (e) {
    toastError(e);
    return;
  }
  const d = dialog({ title: '設定', wide: true });
  const teacherName = h('input', { maxLength: 30, value: settings.teacherName, attrs: { autocomplete: 'off' } });
  const baseUrl = h('input', { value: settings.llmBaseUrl, placeholder: 'http://主機:埠/v1', attrs: { autocomplete: 'off' } });
  const apiKey = h('input', { type: 'password', value: settings.llmApiKey, attrs: { autocomplete: 'off' } });
  const model = h('input', { value: settings.llmModel, attrs: { autocomplete: 'off' } });
  const show = h('input', { type: 'checkbox' });
  show.addEventListener('change', () => {
    apiKey.type = show.checked ? 'text' : 'password';
  });
  const result = h('div');
  const err = h('div.err');
  const values = () => ({
    teacherName: teacherName.value.trim(),
    llmBaseUrl: baseUrl.value.trim(),
    llmApiKey: apiKey.value.trim(),
    llmModel: model.value.trim(),
  });
  d.body.append(
    field('講師名稱', teacherName, '顯示在聊天室的講師名字。'),
    h('div.section-title', { style: 'padding:4px 0 8px' }, 'AI 整理用的模型（OpenAI 相容 API）'),
    field('Base URL', baseUrl),
    field('API Key', apiKey, '只存在這台電腦，學員看不到。'),
    h('label.check', show, h('span', '顯示 API Key')),
    field('模型名稱', model),
    result,
    err,
  );
  const test = btn('測試連線', () => busy(test, async () => {
    err.textContent = '';
    const { llmBaseUrl, llmApiKey, llmModel } = values();
    result.replaceChildren(h('div.row.small', h('div.spinner'), '正在連線…'));
    try {
      const r = await post('/api/admin/llm/test', { llmBaseUrl, llmApiKey, llmModel });
      result.replaceChildren(r.ok
        ? h('div.note', `連線成功（${r.model}，${(r.ms / 1000).toFixed(1)} 秒）：${r.reply}`)
        : h('div.note.warn', `連線失敗：${r.error}`));
    } catch (e) {
      result.replaceChildren(h('div.note.warn', `連線失敗：${e.message}`));
    }
  }), '', 'link');
  const save = btn('儲存', () => busy(save, async () => {
    err.textContent = '';
    try {
      await put('/api/admin/settings', values());
      toast('設定已儲存');
      d.close();
    } catch (e) {
      err.textContent = e.message;
    }
  }), 'primary');
  d.foot.append(test, h('div.grow'), btn('取消', () => d.close()), save);
}

const POLL_MS = 1500;

/**
 * Runs 課程整理 and shows progress. ctx: { getGroup(), switchTab(name), onClosed(group) }.
 * Opens on the last result when there is one, so re-opening the dialog does not redo the work.
 */
export async function summaryDialog(gid, ctx) {
  let job;
  try {
    ({ job } = await get(`/api/admin/groups/${gid}/summary`));
  } catch (e) {
    toastError(e);
    return;
  }
  let timer = null;
  let alive = true;
  const d = dialog({
    title: '課程整理',
    wide: true,
    onClose: () => {
      alive = false;
      clearTimeout(timer);
    },
  });

  const call = (fn) => fn().catch(toastError);

  function startView() {
    const useLlm = h('input', { type: 'checkbox', checked: true });
    d.body.replaceChildren(
      h('p', { style: 'margin-top:0' }, '把這堂課的聊天內容依固定框架分類，輸出成一份 HTML 網頁，圖片與檔案一起複製到輸出資料夾。'),
      h('ul.steps',
        ['本堂重點、主題整理、問答集、精選分享、後續待辦（AI 整理）', '提示詞原文、作品牆、連結、完整對話紀錄（直接整理，不經 AI）']
          .map((t) => h('li', '・', t))),
      h('label.check', useLlm, h('span', '使用 AI 整理（取消勾選時只輸出不需 AI 的段落）')),
      h('div.note', '整理期間學員仍可繼續發言；之後的訊息要再整理一次才會納入。'),
    );
    const go = btn('開始整理', () => busy(go, async () => {
      try {
        ({ job } = await post(`/api/admin/groups/${gid}/summary`, { useLlm: useLlm.checked }));
        render();
      } catch (e) {
        toastError(e);
      }
    }), 'primary', 'sparkle');
    d.foot.replaceChildren(btn('取消', () => d.close()), go);
  }

  function runningView() {
    clear(d.body,
      h('div.row', h('div.spinner'), h('b', job.step || '整理中')),
      job.chars ? h('p.muted.small', `模型已輸出 ${job.chars.toLocaleString()} 字`) : null,
      h('p.muted.small', '視對話長度約需 1 到 5 分鐘，可以先關閉視窗，整理會在背景繼續。'),
    );
    d.foot.replaceChildren(btn('在背景繼續', () => d.close()));
    timer = setTimeout(poll, POLL_MS);
  }

  async function poll() {
    try {
      ({ job } = await get(`/api/admin/groups/${gid}/summary`));
    } catch (e) {
      if (!alive) return;
      d.body.append(h('div.note.warn', `無法取得進度：${e.message}`));
      timer = setTimeout(poll, POLL_MS * 2);
      return;
    }
    if (alive) render();
  }

  function doneView() {
    const group = ctx.getGroup();
    const aiLine = job.aiUsed === undefined ? '（先前的整理）' : job.aiUsed ? `已使用（${job.model}）` : '未使用';
    d.body.replaceChildren(
      h('div.summary-result',
        h('b', '整理完成'),
        h('dl.kv', { style: 'margin:8px 0 0' },
          h('dt', '完成時間'), h('dd', job.finishedAt ? fmtDate(job.finishedAt) : ''),
          h('dt', 'AI 整理'), h('dd', aiLine),
          job.assets != null ? [h('dt', '附件'), h('dd', `${job.assets} 個檔案`)] : null,
          h('dt', '輸出位置'), h('dd', job.file || job.dir),
        ),
        job.warnings?.length ? h('ul', job.warnings.map((w) => h('li', w))) : null,
      ),
      h('div.summary-preview',
        btn('預覽學員看到的網頁', () => call(async () => openView(await post(`/api/admin/groups/${gid}/summary/preview`))), '', 'open'),
        h('span.muted.small', 'AI 可能寫錯或漏掉，分享前先看過一次。'),
      ),
      h('p.muted.small', '放到群組資料夾或傳到聊天室後，學員點開就能直接看網頁。也可以開啟輸出資料夾，把整個資料夾上傳到雲端硬碟。'),
    );
    const share = (target) => call(async () => {
      await post(`/api/admin/groups/${gid}/summary/share`, { target });
      if (target === 'drive') {
        toast('已放到「課程整理」資料夾');
        d.close();
        ctx.switchTab('drive');
      } else {
        toast('已傳到聊天室');
        d.close();
        ctx.switchTab('chat');
      }
    });
    const close = async () => {
      const ok = await confirmDialog({
        title: '結束課程',
        message: `結束「${group.name}」後，學員只能瀏覽與下載，不能再發言或上傳。之後可以重新開放。`,
        ok: '結束課程',
        danger: true,
      });
      if (!ok) return;
      call(async () => {
        const r = await post(`/api/admin/groups/${gid}/close`);
        ctx.onClosed?.(r.group);
        toast('課程已結束');
        d.close();
      });
    };
    clear(d.foot,
      btn('重新整理', startView, '', 'sparkle'),
      h('div.grow'),
      btn('開啟輸出資料夾', () => call(() => post(`/api/admin/groups/${gid}/reveal`)), '', 'folder'),
      btn('傳到聊天室', () => share('chat'), '', 'chat'),
      btn('放到群組資料夾', () => share('drive'), 'primary', 'folder'),
      group.status === 'open' ? btn('結束課程', close, 'danger') : null,
    );
  }

  function errorView() {
    d.body.replaceChildren(h('div.note.warn', `整理失敗：${job.error || '未知錯誤'}`),
      h('p.muted.small', '常見原因：模型主機沒開、API Key 錯誤、網路中斷。可以到「設定」按「測試連線」檢查，或取消勾選 AI 改用基本整理。'));
    d.foot.replaceChildren(btn('關閉', () => d.close()), btn('重新整理', startView, 'primary', 'sparkle'));
  }

  function render() {
    clearTimeout(timer);
    if (!job) startView();
    else if (job.state === 'running') runningView();
    else if (job.state === 'done') doneView();
    else errorView();
  }
  render();
}
