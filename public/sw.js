// خدمة الإشعارات
const CACHE = 'attendance-v16';
const SHELL = ['/', '/index.html', '/style.css', '/common.js', '/icon.svg', '/manifest.json'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
// الصفحات: من النت أولاً، وإذا ماكو نت (أو النت ضعيف أكثر من 5 ثواني) من النسخة المحفوظة. الـ API دائماً من النت.
const OFFLINE_HTML = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>الحضور والانصراف</title></head>
<body style="margin:0;font-family:-apple-system,Tahoma,sans-serif;background:#f4f6f9;color:#1d2433;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px;box-sizing:border-box">
<div><div style="font-size:48px">📶</div><h2>ماكو نت</h2><p>شغّل النت وافتح البرنامج مرة وحدة حتى ينحفظ على موبايلك، وبعدها تگدر تبصم حتى بدون نت.</p>
<button onclick="location.reload()" style="font-size:18px;padding:12px 24px;border:0;border-radius:8px;background:#1f6feb;color:#fff">حاول مرة ثانية</button></div></body></html>`;
const fromCache = (req) => caches.match(req, { ignoreSearch: true }).then((r) => r || (req.mode === 'navigate' ? caches.match('/index.html') : null))
  .then((r) => r || (req.mode === 'navigate' ? new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) : Response.error()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(new Promise((resolve) => {
    let done = false;
    const fallback = () => { if (!done) { done = true; resolve(fromCache(e.request)); } };
    const timer = setTimeout(fallback, 5000);
    fetch(e.request).then((r) => {
      // الآيفون ما يقبل صفحة جاية من تحويل (redirect)، فنسوي منها نسخة نظيفة
      if (r.ok && !r.redirected) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      if (done) return;
      done = true; clearTimeout(timer);
      resolve(r.redirected ? r.blob().then((b) => new Response(b, { status: r.status, headers: r.headers })) : r);
    }).catch(() => { clearTimeout(timer); fallback(); });
  }));
});
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch (x) { d = { title: 'الحضور والانصراف', body: e.data ? e.data.text() : '' }; }
  const show = self.registration.showNotification(d.title || 'الحضور والانصراف', {
    body: d.body || '', icon: '/icon.svg', badge: '/icon.svg', dir: 'rtl', lang: 'ar', data: { url: d.url || '/' },
    tag: 'attendance', renotify: true,
  });
  // نخبر السيرفر إن الموبايل صاحي هسه: إذا كان على وايفاي الشركة ينحسب «موجود على الشبكة» حتى لو ما فتح البرنامج
  const ping = !d.ping ? Promise.resolve() : self.registration.pushManager.getSubscription().then((sub) => sub && fetch('/api/push/ping', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }),
  })).catch(() => {});
  e.waitUntil(Promise.all([show, ping]));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow(e.notification.data.url || '/');
  }));
});
