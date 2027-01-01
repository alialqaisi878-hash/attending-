// رابط القراءة لبرنامج صقر أكد: GET /api/erp/attendance
const test = require('node:test');
const assert = require('node:assert');
process.env.DB_PATH = ':memory:';
process.env.ADMIN_PASSWORD = 'secret';
// "اليوم" = السبت 2027-01-09 الساعة 1 الظهر ببغداد
test.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-09T10:00:00Z') });
const { app, db, erpLimiter } = require('../server');

const ERP = 'https://erp.saqar-akd.com.iq';
let srv, base, adminToken, key;
const call = (method, u, headers = {}, body) => fetch(base + u, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
const adm = (method, u, body) => call(method, u, { Authorization: 'Bearer ' + adminToken }, body);
const pull = (q, k = key, extra = {}) => call('GET', '/api/erp/attendance?' + q, { Authorization: 'Bearer ' + k, ...extra });

test.before(async () => {
  srv = app.listen(0); base = `http://localhost:${srv.address().port}`;
  adminToken = (await (await call('POST', '/api/admin/login', {}, { password: 'secret' })).json()).token;
  const sh = db.prepare('SELECT id FROM shifts ORDER BY start LIMIT 1').get(); // 7:00 - 3:30، الإضافي من 4
  for (const [u, n] of [['alaa', 'علاء'], ['noor', 'نور'], ['ibrahimahmed', 'ابراهيم']]) {
    assert.ok((await adm('POST', '/api/admin/employees', { username: u, name: n, password: 'pass1234', salary: 900000, shift_id: sh.id })).ok);
  }
  const id = (u) => db.prepare('SELECT id FROM employees WHERE username = ?').get(u).id;
  const ins = db.prepare('INSERT INTO attendance(employee_id, work_date, check_in, check_out, in_lat, in_lng) VALUES (?, ?, ?, ?, 33.3, 44.4)');
  ins.run(id('alaa'), '2027-01-01', '07:00:00', '15:30:00');   // قبل البداية: ما يرجع
  ins.run(id('alaa'), '2027-01-02', '06:51:33', '16:31:36');   // حاضر + 31 دقيقة إضافي
  ins.run(id('noor'), '2027-01-02', '07:20:10', null);         // متأخر ونسى يبصم خروج
  ins.run(id('alaa'), '2027-01-03', '07:05:00', '15:30:00');
  assert.ok((await adm('POST', '/api/admin/leaves', { employee_id: id('noor'), from: '2027-01-03' })).ok); // إجازة مدفوعة
  assert.ok((await adm('PUT', '/api/admin/adjustments', { employee_id: id('alaa'), month: '2027-01', bonus: 5000, advance: 1000 })).ok);
});
test.after(() => { srv.close(); test.mock.timers.reset(); });
test.beforeEach(() => erpLimiter.reset());

test('no key exists yet: everything 401', async () => {
  const r = await pull('from=2027-01-02&to=2027-01-02', 'anything');
  assert.equal(r.status, 401); assert.ok((await r.json()).error);
});

test('admin creates key, shown once, only hash stored', async () => {
  assert.equal((await call('POST', '/api/admin/erp-key')).status, 401);        // not logged in
  const r = await adm('POST', '/api/admin/erp-key');
  key = (await r.json()).key;
  assert.ok(key.length >= 43, key);
  const row = db.prepare('SELECT * FROM erp_key').get();
  assert.notEqual(row.hash, key); assert.ok(!JSON.stringify(row).includes(key));
  const st = await (await adm('GET', '/api/admin/erp-key')).json();
  assert.equal(st.active, true); assert.ok(!JSON.stringify(st).includes(key));
  assert.ok(!JSON.stringify(await (await adm('GET', '/api/admin/settings')).json()).includes(row.hash));
});

test('valid key returns the report values exactly', async () => {
  const r = await pull('from=2027-01-02&to=2027-01-03');
  assert.equal(r.status, 200);
  const { rows } = await r.json();
  const rep = await (await adm('GET', '/api/admin/report?from=2027-01-02&to=2027-01-03')).json();
  assert.equal(rep.length, 6); assert.equal(rows.length, 4); // بس اللي عندهم حساب بصقر أكد: موظفين × يومين
  assert.ok(!rows.some((x) => x.username === 'ibrahimahmed'));
  for (const x of rows) {
    const y = rep.find((q) => q.work_date === x.work_date && q.username === x.username);
    assert.deepEqual(x, { work_date: y.work_date, username: y.username, emp_name: y.name, status: y.status, check_in: y.check_in, check_out: y.check_out,
      late_minutes: y.late_minutes, overtime_minutes: y.overtime_minutes, worked_minutes: y.worked_minutes ?? 0 });
    assert.deepEqual(Object.keys(x), ['work_date', 'username', 'emp_name', 'status', 'check_in', 'check_out', 'late_minutes', 'overtime_minutes', 'worked_minutes']);
    for (const k of ['late_minutes', 'overtime_minutes', 'worked_minutes']) assert.ok(Number.isInteger(x[k]));
  }
  const a = rows.find((x) => x.username === 'alaa' && x.work_date === '2027-01-02');
  assert.deepEqual(a, { work_date: '2027-01-02', username: 'alaa', emp_name: 'علاء', status: 'حاضر', check_in: '06:51:33', check_out: '16:31:36', late_minutes: 0, overtime_minutes: 31, worked_minutes: 580 });
  // نسى يبصم خروج: الخروج null وما نخمن
  const n = rows.find((x) => x.username === 'noor' && x.work_date === '2027-01-02');
  assert.equal(n.check_out, null); assert.equal(n.status, 'متأخر'); assert.equal(n.late_minutes, 20); assert.equal(n.worked_minutes, 0);
  assert.equal(rows.find((x) => x.username === 'noor' && x.work_date === '2027-01-03').status, 'إجازة مدفوعة');
  // ماكو رواتب ولا مواقع
  const text = JSON.stringify(rows);
  for (const bad of ['salary', 'in_lat', 'lng', 'device', 'bonus', '900000', '33.3', 'offline']) assert.ok(!text.includes(bad), bad);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('friday, absence, before start date, future days', async () => {
  const fri = (await (await pull('from=2027-01-08&to=2027-01-08')).json()).rows;
  assert.equal(fri.length, 2); assert.ok(fri.every((x) => x.status === 'عطلة' && x.check_in === null));
  const thu = (await (await pull('from=2027-01-07&to=2027-01-07')).json()).rows;
  assert.ok(thu.every((x) => x.status === 'غائب'));
  assert.deepEqual((await (await pull('from=2027-01-01&to=2027-01-01')).json()).rows, []);        // قبل 2027-01-02
  const wide = (await (await pull('from=2026-12-20&to=2027-01-02')).json()).rows;
  assert.ok(wide.length === 2 && wide.every((x) => x.work_date === '2027-01-02'));
  const fut = (await (await pull('from=2027-01-09&to=2027-01-20')).json()).rows;
  assert.ok(fut.every((x) => x.work_date === '2027-01-09'));                                       // ما يرجع بعد اليوم
});

test('bad dates and ranges: 400', async () => {
  for (const q of ['', 'from=2027-01-02', 'from=2027-1-2&to=2027-01-03', 'from=2027-02-30&to=2027-03-01', 'from=2027-01-05&to=2027-01-02',
    'from=2027-01-01&to=2027-02-01', 'from[]=2027-01-02&to=2027-01-03']) {
    const r = await pull(q);
    assert.equal(r.status, 400, q); assert.ok((await r.json()).error);
  }
  assert.equal((await pull('from=2027-01-01&to=2027-01-31')).status, 200); // 31 يوم بالضبط مسموح
});

test('wrong key, no key, key in query: 401', async () => {
  assert.equal((await pull('from=2027-01-02&to=2027-01-02', key + 'x')).status, 401);
  assert.equal((await call('GET', '/api/erp/attendance?from=2027-01-02&to=2027-01-02')).status, 401);
  assert.equal((await call('GET', `/api/erp/attendance?from=2027-01-02&to=2027-01-02&key=${key}&token=${key}`)).status, 401);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02', key, { Authorization: key })).status, 401); // بدون Bearer
});

test('the key opens nothing else', async () => {
  for (const u of ['/api/admin/report?from=2027-01-02&to=2027-01-02', '/api/admin/employees', '/api/admin/payroll?month=2027-01', '/api/me', '/api/admin/erp-key']) {
    assert.equal((await call('GET', u, { Authorization: 'Bearer ' + key })).status, 401, u);
  }
  assert.equal((await call('PUT', '/api/admin/attendance', { Authorization: 'Bearer ' + key }, { employee_id: 1, date: '2027-01-02' })).status, 401);
  assert.equal((await call('POST', '/api/erp/attendance', { Authorization: 'Bearer ' + key })).status, 404);
  assert.equal((await call('DELETE', '/api/erp/attendance', { Authorization: 'Bearer ' + key })).status, 404);
});

test('CORS only for the ERP origin and only on this route', async () => {
  const pre = await call('OPTIONS', '/api/erp/attendance', { Origin: ERP, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ERP);
  assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
  assert.equal(pre.headers.get('access-control-allow-headers'), 'Authorization');
  assert.match(pre.headers.get('vary'), /Origin/);
  const evil = await call('OPTIONS', '/api/erp/attendance', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' });
  assert.equal(evil.status, 204); assert.equal(evil.headers.get('access-control-allow-origin'), null);
  const g = await pull('from=2027-01-02&to=2027-01-02', key, { Origin: ERP });
  assert.equal(g.headers.get('access-control-allow-origin'), ERP);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02', key, { Origin: 'https://evil.example' })).headers.get('access-control-allow-origin'), null);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02', 'bad', { Origin: ERP })).headers.get('access-control-allow-origin'), ERP); // الخطأ يوصل للمتصفح
  const other = await call('GET', '/api/admin/report?from=2027-01-02&to=2027-01-02', { Origin: ERP, Authorization: 'Bearer ' + adminToken });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const otherPre = await call('OPTIONS', '/api/admin/report', { Origin: ERP, 'Access-Control-Request-Method': 'GET' });
  assert.equal(otherPre.headers.get('access-control-allow-origin'), null);
});

test('60 requests a minute', async () => {
  for (let i = 0; i < 60; i++) assert.equal((await pull('from=2027-01-02&to=2027-01-02')).status, 200);
  const r = await pull('from=2027-01-02&to=2027-01-02');
  assert.equal(r.status, 429); assert.ok((await r.json()).error);
  test.mock.timers.tick(61 * 1000);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02')).status, 200);
});

test('new key kills the old one; revoke kills it', async () => {
  const old = key;
  key = (await (await adm('POST', '/api/admin/erp-key')).json()).key;
  assert.notEqual(key, old);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02', old)).status, 401);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02')).status, 200);
  assert.ok((await adm('DELETE', '/api/admin/erp-key')).ok);
  assert.equal((await pull('from=2027-01-02&to=2027-01-02')).status, 401);
  assert.equal((await (await adm('GET', '/api/admin/erp-key')).json()).active, false);
});

test('accountant cannot manage the key', async () => {
  assert.ok((await adm('PUT', '/api/admin/settings', { accountant_user: 'acc', accountant_password: 'acc12345' })).ok);
  const t = (await (await call('POST', '/api/admin/login', {}, { username: 'acc', password: 'acc12345' })).json()).token;
  for (const m of ['GET', 'POST', 'DELETE']) assert.equal((await call(m, '/api/admin/erp-key', { Authorization: 'Bearer ' + t })).status, 401, m);
});
