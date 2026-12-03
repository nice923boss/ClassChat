// Web app manifests. Browsers drop the address bar and tabs only once a page is installed as an
// app, and they install from the manifest a page links to. Each course gets its own manifest
// (id/start_url "/CODE"), so a student's installed app opens straight into that course.
const THEME = '#2E9A4A';

const ICONS = [
  { src: '/img/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: '/img/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/img/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
];

const BASE = {
  lang: 'zh-Hant',
  dir: 'ltr',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: THEME,
  // A second click on the app icon brings the open window forward instead of opening another.
  launch_handler: { client_mode: ['focus-existing', 'auto'] },
  categories: ['education'],
  icons: ICONS,
};

export const MANIFEST_TYPE = 'application/manifest+json; charset=utf-8';
export const ADMIN_MANIFEST_PATH = '/manifest.webmanifest';
export const groupManifestPath = (code) => `/manifest/${code}.webmanifest`;

export function adminManifest() {
  return {
    ...BASE,
    id: '/',
    name: 'ClassChat 講師端',
    short_name: 'ClassChat 講師',
    description: '在這台電腦管理 ClassChat 課程群組',
    start_url: '/',
    scope: '/',
  };
}

export function groupManifest(group) {
  const home = `/${group.code}`;
  return {
    ...BASE,
    id: home,
    name: `${group.name}｜ClassChat`,
    short_name: group.name,
    description: group.description || 'ClassChat 課堂群組',
    start_url: home,
    scope: home,
  };
}

/** Adds the manifest link to the SPA shell (index.html stays a plain file on disk). */
export function withManifest(html, href) {
  return href ? html.replace('</head>', `  <link rel="manifest" href="${href}">\n</head>`) : html;
}
