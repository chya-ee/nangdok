// 오프라인용 서비스 워커: 앱 파일과 CDN 라이브러리를 보관
const VERSION = '0.5.0';
const SHELL = 'nangdok-shell-' + VERSION;
const LIB = 'nangdok-lib-v1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'parsers.js', 'textproc.js', 'engine.js', 'store.js',
  'tts-worker.js', 'mp3.js', 'changelog.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)));
});
// 앱에서 "업데이트"를 누르면 새 버전으로 바꾼다
self.addEventListener('message', e => { if (e.data === 'skip') self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('nangdok-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // 음성 모델 조각은 워커가 따로 보관하므로 여기서는 건드리지 않음
  if (url.hostname === 'cdn.jsdelivr.net' && !url.pathname.includes('/@3sln/')) {
    e.respondWith(caches.open(LIB).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin === location.origin) {
    // 앱 파일: 네트워크 먼저(업데이트 반영), 실패하면 보관본
    e.respondWith(fetch(e.request).then(res => {
      if (res.ok) caches.open(SHELL).then(c => c.put(e.request, res.clone()));
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
  }
});
