// Full-screen viewer for images, videos and audio, like LINE's photo viewer.
import { h, iconBtn } from './ui.js';

export function canPreview(file) {
  const mime = file?.mime || '';
  return /^(image|video|audio)\//.test(mime) && mime !== 'image/svg+xml';
}

/** onDownload(file) downloads through the swarm. Esc or the close button closes. */
export function openViewer(file, { onDownload } = {}) {
  const mime = file.mime || '';
  let media;
  if (mime.startsWith('video/')) {
    media = h('video', { src: file.url, controls: true, autoplay: true, playsInline: true, preload: 'metadata' });
  } else if (mime.startsWith('audio/')) {
    media = h('audio', { src: file.url, controls: true, autoplay: true });
  } else {
    media = h('img', { src: file.url, alt: file.name });
  }
  const stage = h('div.stage', media);
  const close = () => {
    media.pause?.();
    media.removeAttribute('src');
    root.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const root = h('div.viewer', { attrs: { role: 'dialog', 'aria-label': file.name } },
    h('div.vh',
      h('div.grow.ellipsis', file.name),
      onDownload ? iconBtn('download', '下載', () => onDownload(file)) : null,
      iconBtn('close', '關閉', close),
    ),
    stage,
  );
  function onKey(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  }
  stage.addEventListener('click', (e) => e.target === stage && close());
  document.addEventListener('keydown', onKey, true);
  document.body.append(root);
  return { close };
}
