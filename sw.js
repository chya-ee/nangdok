// 오프라인용 서비스 워커: 앱 파일과 CDN 라이브러리를 보관
const VERSION = '0.10.0';
const SHELL = 'nangdok-shell-' + VERSION;
const LIB = 'nangdok-lib-v1';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'parsers.js', 'textproc.js', 'engine.js', 'store.js',
  'tts-worker.js', 'mp3.js', 'changelog.js', 'summarize.js', 'backup.js', 'mathskip.js', 'english.js', 'eng2ko.js', 'names.js', 'pulip-worker.js', 'pulip-g2p.js', 'data/eng-ko.txt', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)));
});
// 앱에서 "업데이트"를 누르면 새 버전으로 바꾼다
self.addEventListener('message', e => { if (e.data === 'skip') self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('nangdok-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// 여러 CPU 코어로 음성을 만들려면 페이지가 '교차 출처 격리' 상태여야 한다.
// GitHub Pages는 헤더를 직접 정할 수 없으므로 서비스 워커가 응답에 헤더를 붙인다.
function isolate(res, corp) {
  if (!res || res.status === 0) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Resource-Policy', corp);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.hostname === 'cdn.jsdelivr.net' && !url.pathname.includes('/@3sln/')) {
    e.respondWith(caches.open(LIB).then(async c => {
      const hit = await c.match(url.href);
      if (hit) return isolate(hit, 'cross-origin');
      const res = await fetch(url.href, { mode: 'cors', credentials: 'omit' });
      if (res.ok) c.put(url.href, res.clone());
      return isolate(res, 'cross-origin');
    }));
    return;
  }
  if (url.origin === location.origin && url.pathname.includes('/models/')) return;   // 모델은 워커가 따로 보관한다
  if (url.origin === location.origin) {
    // 앱 파일: 네트워크 먼저(업데이트 반영), 실패하면 보관본
    e.respondWith(fetch(e.request).then(res => {
      if (res.ok) caches.open(SHELL).then(c => c.put(e.request, res.clone()));
      return isolate(res, 'same-origin');
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => isolate(r || null, 'same-origin')).then(r => r || caches.match('index.html').then(x => isolate(x, 'same-origin')))));
  }
});
