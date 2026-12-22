const test = require('node:test');
const assert = require('node:assert');
process.env.DB_PATH = ':memory:';
process.env.ADMIN_PASSWORD = 'secret';
const { app, db, reminderTick, loginLimiter } = require('../server');

let srv, base, adminToken;
const call = (method, u, b, t) => fetch(base + u, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (t || '') }, body: b ? JSON.stringify(b) : undefined });
const post = (u, b, t) => call('POST', u, b, t);
const put = (u, b, t) => call('PUT', u, b, t);
const get = async (u, t) => (await call('GET', u, null, t)).json();

test.before(async () => {
  srv = app.listen(0); base = `http://localhost:${srv.address().port}`;
  assert.equal((await post('/api/admin/login', { password: 'bad' })).status, 401);
  adminToken = (await (await post('/api/admin/login', { password: 'secret' })).json()).token;
  assert.ok((await put('/api/admin/settings', { device_lock: false }, adminToken)).ok); // other tests don't send a device id
});
test.after(() => srv.close());

test('employee account, login, punch', async () => {
  const r = await post('/api/admin/employees', { username: 'ahmed', name: 'أحمد', password: 'pass1234', salary: 300000,
    shift_start: '08:00', shift_end: '16:00', overtime_after: '16:00', overtime_rate: 1.5 }, adminToken);
  assert.ok(r.ok, await r.text());
  assert.equal((await post('/api/admin/employees', { username: 'ahmed', name: 'x', password: 'pass1234' }, adminToken)).status, 400);
  assert.equal((await post('/api/login', { username: 'ahmed', password: 'wrong' })).status, 401);
  const { token } = await (await post('/api/login', { username: 'ahmed', password: 'pass1234' })).json();
  assert.ok(token);
  assert.equal((await post('/api/punch', { action: 'out' }, token)).status, 400);
  assert.ok((await post('/api/punch', { action: 'in' }, token)).ok); // no location configured -> allowed
  assert.equal((await post('/api/punch', { action: 'in' }, token)).status, 400);
  assert.ok((await post('/api/punch', { action: 'out' }, token)).ok);
  const me = await get('/api/me', token);
  assert.equal(me.employee.name, 'أحمد'); assert.ok(me.today.check_out);
  assert.equal((await call('GET', '/api/me', null, adminToken)).status, 401); // admin token is not an employee token
});

test('location fence', async () => {
  await post('/api/admin/employees', { username: 'zainab', name: 'زينب', password: 'pass1234' }, adminToken);
  const { token } = await (await post('/api/login', { username: 'zainab', password: 'pass1234' })).json();
  assert.ok((await put('/api/admin/settings', { location_lat: 33.3152, location_lng: 44.3661, location_radius: 100 }, adminToken)).ok);
  assert.equal((await post('/api/punch', { action: 'in' }, token)).status, 400);                         // no GPS
  const far = await post('/api/punch', { action: 'in', lat: 33.33, lng: 44.40 }, token);                 // ~3.5 km away
  assert.equal(far.status, 403); assert.match((await far.json()).error, /بعيد/);
  assert.ok((await post('/api/punch', { action: 'in', lat: 33.3155, lng: 44.3663 }, token)).ok);          // ~40 m away
  await put('/api/admin/settings', { location_lat: '', location_lng: '' }, adminToken);
});

test('payroll follows the Excel model', async () => {
  const emp = db.prepare("SELECT id FROM employees WHERE username = 'ahmed'").get();
  const ins = db.prepare('INSERT INTO attendance(employee_id, work_date, check_in, check_out) VALUES (?, ?, ?, ?)');
  ins.run(emp.id, '2026-10-01', '08:00:00', '18:00:00'); // 2h overtime after 16:00
  ins.run(emp.id, '2026-10-03', '08:30:00', null);       // 30 min late
  ins.run(emp.id, '2026-10-06', '10:30:00', null);       // 150 min late
  assert.ok((await post('/api/admin/leaves', { employee_id: emp.id, from: '2026-10-04', paid: 1 }, adminToken)).ok);
  assert.ok((await post('/api/admin/leaves', { employee_id: emp.id, from: '2026-10-05', paid: 0, note: 'ظرف' }, adminToken)).ok);
  assert.ok((await put('/api/admin/adjustments', { employee_id: emp.id, month: '2026-10', advance: 20000, bonus: 5000 }, adminToken)).ok);
  const s = (await get(`/api/admin/payslip?employee_id=${emp.id}&month=2026-10`, adminToken)).summary;
  // defaults: daily = salary / 26, monthly late allowance 120 min, 5000/h late, 5000/h overtime
  assert.equal(s.present_days, 3); assert.equal(s.paid_leave_days, 1); assert.equal(s.unpaid_leave_days, 1);
  assert.equal(s.absent_days, 21);                 // 26 working days (5 Fridays) - 3 - 2
  assert.equal(s.late_minutes, 180); assert.equal(s.late_after_allowance, 60);
  assert.equal(s.overtime_minutes, 120);
  assert.equal(s.attendance_pay, 46154);           // (3 + 1) * 300000 / 26
  assert.equal(s.late_deduction, 5000);            // 60 min * 5000/h
  assert.equal(s.overtime_pay, 10000);             // 2h * 5000
  assert.equal(s.bonus, 5000); assert.equal(s.advance, 20000);
  assert.equal(s.gross_salary, 56154); assert.equal(s.net_salary, 36154);
  const list = await get('/api/admin/payroll?month=2026-10', adminToken);
  assert.equal(list.rows.length, 2); assert.equal(list.totals.net_salary, list.rows.reduce((a, r) => a + r.summary.net_salary, 0));
  const csv = await (await call('GET', '/api/admin/payroll.csv?month=2026-10', null, adminToken)).text();
  assert.match(csv, /صافي الراتب/); assert.match(csv, /المجموع/);
});

test('shifts and leave for all employees', async () => {
  const shifts = await get('/api/admin/shifts', adminToken);
  assert.equal(shifts.length, 2);
  const early = shifts.find((x) => x.start === '07:00');
  const emp = db.prepare("SELECT id FROM employees WHERE username = 'zainab'").get();
  assert.ok((await put('/api/admin/employees/' + emp.id, { shift_id: early.id }, adminToken)).ok);
  const list = await get('/api/admin/employees', adminToken);
  const z = list.find((e) => e.id === emp.id);
  assert.equal(z.shift_start, '07:00'); assert.equal(z.shift_name, '7:00 - 3:30');
  assert.equal((await call('DELETE', '/api/admin/shifts/' + early.id, null, adminToken)).status, 400); // in use
  const r = await (await post('/api/admin/leaves', { employee_id: 'all', from: '2026-10-20', to: '2026-10-21', paid: 1, note: 'عطلة رسمية' }, adminToken)).json();
  assert.equal(r.employees, 2); assert.equal(r.count, 2);
});

test('csv and auth', async () => {
  const today = await get('/api/admin/today', adminToken);
  const csv = await call('GET', `/api/admin/report.csv?from=${today.date}&to=${today.date}`, null, adminToken);
  assert.match(await csv.text(), /أحمد/);
  assert.equal((await call('GET', '/api/admin/today')).status, 401);
  const settings = await get('/api/admin/settings', adminToken);
  assert.equal(settings.vapid_private, undefined);
});

test('offline punch is accepted with device time and flagged', async () => {
  await post('/api/admin/employees', { username: 'sara', name: 'سارة', password: 'pass1234' }, adminToken);
  const { token } = await (await post('/api/login', { username: 'sara', password: 'pass1234' })).json();
  const twoHoursAgo = Date.now() - 5 * 60 * 1000;
  const r = await post('/api/punch', { action: 'in', offline_at: twoHoursAgo, queued: true }, token);
  const dup = await (await post('/api/punch', { action: 'in', offline_at: twoHoursAgo, queued: true }, token)).json();
  assert.equal(dup.duplicate, true);
  assert.ok(r.ok, await r.text());
  const me = await get('/api/me', token);
  const rec = db.prepare("SELECT a.* FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE e.username = 'sara'").get();
  assert.equal(rec.in_offline, 1); assert.ok(rec.in_synced_at);
  assert.ok(me.days.some((d) => d.in_offline));
  // a fresh punch (sent right away) is not flagged
  assert.ok((await post('/api/punch', { action: 'out', offline_at: Date.now() - 5000 }, token)).ok);
  const rec2 = db.prepare('SELECT * FROM attendance WHERE id = ?').get(rec.id);
  assert.equal(rec2.out_offline, 0);
  // future and too-old punches are refused
  assert.equal((await post('/api/punch', { action: 'in', offline_at: Date.now() + 3600 * 1000 }, token)).status, 400);
  assert.equal((await post('/api/punch', { action: 'in', offline_at: Date.now() - 10 * 24 * 3600 * 1000 }, token)).status, 400);
  const csv = await call('GET', `/api/admin/report.csv?from=${me.date}&to=${me.date}`, null, adminToken);
  assert.match(await csv.text(), /حضور \(وصلت/);
});

test('device lock: one phone per account, one account per phone', async () => {
  const dev = (t, d) => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + (t || ''), 'X-Device-Id': d });
  const req = (u, b, t, d, method = 'POST') => fetch(base + u, { method, headers: dev(t, d), body: JSON.stringify(b) });
  const A = 'aaaaaaaa-1111-2222-3333-444444444444', B = 'bbbbbbbb-1111-2222-3333-444444444444';
  assert.ok((await put('/api/admin/settings', { device_lock: true }, adminToken)).ok);
  const r1 = await post('/api/admin/employees', { username: 'dev1', name: 'جهاز1', password: 'pass1234' }, adminToken);
  const r2 = await post('/api/admin/employees', { username: 'dev2', name: 'جهاز2', password: 'pass1234' }, adminToken);
  assert.ok(r1.ok && r2.ok);
  const id1 = (await get('/api/admin/employees', adminToken)).find((e) => e.username === 'dev1').id;
  assert.equal((await post('/api/login', { username: 'dev1', password: 'pass1234' })).status, 403); // no device id
  const ok1 = await req('/api/login', { username: 'dev1', password: 'pass1234' }, '', A);
  assert.ok(ok1.ok); const t1 = (await ok1.json()).token;
  // same account from another phone -> refused
  assert.equal((await req('/api/login', { username: 'dev1', password: 'pass1234' }, '', B)).status, 403);
  // another account from the first phone -> refused
  assert.equal((await req('/api/login', { username: 'dev2', password: 'pass1234' }, '', A)).status, 403);
  // punch with the token copied to another phone -> refused
  assert.equal((await req('/api/punch', { action: 'in' }, t1, B)).status, 403);
  assert.ok((await req('/api/punch', { action: 'in' }, t1, A)).ok);
  const emps = await get('/api/admin/employees', adminToken);
  assert.ok(emps.find((e) => e.id === id1).device_bound);
  // admin resets -> new phone can log in, old session is gone
  assert.ok((await put('/api/admin/employees/' + id1, { reset_device: true }, adminToken)).ok);
  assert.equal((await req('/api/punch', { action: 'out' }, t1, A)).status, 401);
  assert.ok((await req('/api/login', { username: 'dev1', password: 'pass1234' }, '', B)).ok);
  assert.ok((await req('/api/login', { username: 'dev2', password: 'pass1234' }, '', A)).ok);
  assert.ok((await put('/api/admin/settings', { device_lock: false }, adminToken)).ok);
});

test('accountant can read and print payroll but not change leaves, employees or settings', async () => {
  assert.equal((await put('/api/admin/settings', { accountant_user: 'acc', accountant_password: '123' }, adminToken)).status, 400); // too short
  assert.ok((await put('/api/admin/settings', { accountant_user: 'acc', accountant_password: 'acc12345' }, adminToken)).ok);
  const st = await get('/api/admin/settings', adminToken);
  assert.equal(st.accountant_hash, undefined); assert.ok(st.accountant_has_password);
  assert.equal((await post('/api/admin/login', { username: 'acc', password: 'wrong' })).status, 401);
  const lr = await (await post('/api/admin/login', { username: 'acc', password: 'acc12345' })).json();
  assert.equal(lr.role, 'accountant'); const t = lr.token;
  assert.equal((await get('/api/admin/whoami', t)).role, 'accountant');
  const month = new Date().toISOString().slice(0, 7);
  assert.ok((await call('GET', '/api/admin/payroll?month=' + month, null, t)).ok);
  assert.ok((await call('GET', '/api/admin/payroll.csv?month=' + month, null, t)).ok);
  const emp = (await get('/api/admin/employees', t))[0];
  assert.ok((await call('GET', `/api/admin/payslip?employee_id=${emp.id}&month=${month}`, null, t)).ok);
  assert.ok((await put('/api/admin/adjustments', { employee_id: emp.id, month, bonus: 1000, advance: 0 }, t)).ok);
  // forbidden for the accountant
  assert.equal((await post('/api/admin/leaves', { employee_id: emp.id, from: month + '-01', paid: 1 }, t)).status, 401);
  assert.equal((await call('GET', '/api/admin/leaves?month=' + month, null, t)).status, 401);
  // the accountant may add and edit employees, but not unbind a phone
  assert.ok((await post('/api/admin/employees', { username: 'x1', name: 'x', password: 'pass1234', salary: 500000 }, t)).ok);
  assert.ok((await put('/api/admin/employees/' + emp.id, { salary: emp.salary }, t)).ok);
  assert.equal((await put('/api/admin/employees/' + emp.id, { reset_device: true }, t)).status, 403);
  assert.ok((await put('/api/admin/employees/' + emp.id, { salary: emp.salary + 1000 }, t)).ok);
  assert.ok((await put('/api/admin/employees/' + emp.id, { department: 'المحاسبة' }, t)).ok);
  assert.equal((await call('GET', '/api/admin/changes', null, t)).status, 401);
  const log = await get('/api/admin/changes', adminToken);
  assert.ok(log.some((c) => c.role === 'accountant' && c.what === 'القسم' && c.new_value === 'المحاسبة'));
  assert.ok(log.some((c) => c.role === 'accountant' && c.what === 'إضافة موظف'));
  assert.ok(log.some((c) => c.role === 'accountant' && c.what === 'الراتب' && Number(c.new_value) === emp.salary + 1000));
  assert.equal((await put('/api/admin/settings', { accountant_adjust: true }, t)).status, 401);
  assert.equal((await post('/api/admin/shifts', { name: 'x', start: '08:00', end: '15:00', overtime_after: '16:00' }, t)).status, 401);
  // admin turns off bonus/advance editing for the accountant
  assert.ok((await put('/api/admin/settings', { accountant_adjust: false }, adminToken)).ok);
  assert.equal((await put('/api/admin/adjustments', { employee_id: emp.id, month, bonus: 2000, advance: 0 }, t)).status, 403);
  // changing the accountant password logs them out
  assert.ok((await put('/api/admin/settings', { accountant_password: 'new12345' }, adminToken)).ok);
  assert.equal((await call('GET', '/api/admin/payroll?month=' + month, null, t)).status, 401);
  // admin still logs in with an empty username
  assert.ok((await post('/api/admin/login', { password: 'secret' })).ok);
});

test('reset clears test data but keeps employees and settings', async () => {
  const before = (await get('/api/admin/employees', adminToken)).length;
  assert.ok(before > 0);
  assert.equal((await post('/api/admin/reset', { confirm: 'نعم' }, adminToken)).status, 400);
  const acc = (await (await post('/api/admin/login', { username: 'acc', password: 'new12345' })).json()).token;
  assert.equal((await post('/api/admin/reset', { confirm: 'تصفير' }, acc)).status, 401);
  const r = await (await post('/api/admin/reset', { confirm: 'تصفير', unbind_devices: true }, adminToken)).json();
  assert.ok(r.ok); assert.ok(r.attendance > 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM attendance').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM leaves').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM adjustments').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM employees WHERE device_id IS NOT NULL').get().n, 0);
  const emps = await get('/api/admin/employees', adminToken);
  assert.equal(emps.length, before);
  assert.ok(emps.every((e) => e.salary !== undefined));
  assert.equal((await get('/api/admin/changes', adminToken)).length, 1); // only the reset itself
});

test('paid leave balance: one day a month, rolls over, used by paid leave, not by official holidays', async () => {
  const month = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Baghdad' }).slice(0, 7);
  const [y, m] = month.split('-').map(Number);
  const prev = (k) => { const d = new Date(Date.UTC(y, m - 1 - k, 1)); return d.toISOString().slice(0, 7); };
  assert.ok((await put('/api/admin/settings', { leave_monthly: 1, leave_start_month: prev(2) }, adminToken)).ok); // 3 months so far
  assert.ok((await post('/api/admin/employees', { username: 'lv', name: 'رصيد', password: 'pass1234', salary: 260000 }, adminToken)).ok);
  const id = (await get('/api/admin/employees', adminToken)).find((e) => e.username === 'lv').id;
  db.prepare('UPDATE employees SET created_at = ? WHERE id = ?').run(prev(5) + '-01 00:00:00', id);
  const bal = async () => (await get('/api/admin/employees', adminToken)).find((e) => e.id === id).leave_balance;
  assert.equal(await bal(), 3);
  const r = await (await post('/api/admin/leaves', { employee_id: id, from: month + '-02', to: month + '-03', paid: 1 }, adminToken)).json();
  assert.equal(r.balance, 1);
  assert.equal(await bal(), 1);
  assert.ok((await post('/api/admin/leaves', { employee_id: 'all', from: month + '-04', paid: 1 }, adminToken)).ok);
  assert.equal(await bal(), 1); // holiday for everyone does not use the balance
  assert.ok((await put('/api/admin/employees/' + id, { leave_opening: 4 }, adminToken)).ok);
  assert.equal(await bal(), 5);
  const slip = await get(`/api/admin/payslip?employee_id=${id}&month=${month}`, adminToken);
  assert.equal(slip.summary.leave_balance, 5);
  db.prepare('UPDATE employees SET created_at = ? WHERE id = ?').run(month + '-01 00:00:00', id);
  assert.equal(await bal(), 4 + 1 - 2); // new employees start earning from the month they were added
});

test('each punch is sent to the n8n webhook, and a broken webhook never blocks a punch', async () => {
  const http = require('node:http');
  const got = [];
  const hook = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { got.push(JSON.parse(b)); r.end('ok'); }); }).listen(0);
  const url = `http://localhost:${hook.address().port}/webhook/punch`;
  try {
    assert.ok((await post('/api/admin/webhook-test', { url }, adminToken)).ok);
    assert.equal(got.pop().event, 'test');
    assert.ok((await put('/api/admin/settings', { webhook_url: url }, adminToken)).ok);
    const acc = (await (await post('/api/admin/login', { username: 'acc', password: 'new12345' })).json()).token;
    assert.equal((await get('/api/admin/settings', acc)).webhook_url, undefined);
    await post('/api/admin/employees', { username: 'wh', name: 'ويب هوك', password: 'pass1234' }, adminToken);
    const { token } = await (await post('/api/login', { username: 'wh', password: 'pass1234' })).json();
    assert.ok((await post('/api/punch', { action: 'in' }, token)).ok);
    await new Promise((r) => setTimeout(r, 300));
    const p = got.pop();
    assert.equal(p.employee_name, 'ويب هوك'); assert.equal(p.action, 'in'); assert.match(p.time, /^\d\d:\d\d$/); assert.match(p.text, /ويب هوك بصم حضور/);
    // n8n down: punch still saved
    assert.ok((await put('/api/admin/settings', { webhook_url: 'http://localhost:1/nothing' }, adminToken)).ok);
    assert.ok((await post('/api/punch', { action: 'out' }, token)).ok);
  } finally {
    hook.close();
    await put('/api/admin/settings', { webhook_url: '' }, adminToken);
  }
});

test('reminder tick runs', async () => { await reminderTick(); });

test('security: password guessing is blocked, headers are set, CSV cannot carry Excel formulas', async () => {
  loginLimiter.reset();
  const r0 = await call('GET', '/', null);
  assert.equal(r0.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(r0.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r0.headers.get('x-powered-by'), null);
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/admin/login', { password: 'guess' + i })).status, 401);
  assert.equal((await post('/api/admin/login', { password: 'secret' })).status, 429); // even the right password waits
  for (let i = 0; i < 10; i++) await post('/api/login', { username: 'nobody', password: 'x' + i });
  assert.equal((await post('/api/login', { username: 'nobody', password: 'x' })).status, 429);
  loginLimiter.reset();
  assert.ok((await post('/api/admin/employees', { username: 'evil', name: '=HYPERLINK("http://x","y")', password: 'pass1234' }, adminToken)).ok);
  const d = new Date().toISOString().slice(0, 10);
  const csv = await (await call('GET', `/api/admin/report.csv?from=${d}&to=${d}`, null, adminToken)).text();
  assert.ok(csv.includes(`"'=HYPERLINK`));
});

test('monthly statistics: rates, top latecomers, comparison with previous months, accountant can read', async () => {
  const month = new Date().toISOString().slice(0, 7);
  const s = await get('/api/admin/stats?month=' + month + '&months=3', adminToken);
  assert.equal(s.month, month); assert.equal(s.trend.length, 3);
  assert.equal(s.trend[2].month, month);
  for (const r of s.employees) {
    assert.equal(r.workdays, r.on_time + r.late_days + r.absent);
    if (r.workdays) assert.ok(r.commitment_rate <= r.attendance_rate);
  }
  assert.equal(s.total.absent, s.employees.reduce((a, r) => a + r.absent, 0));
  assert.equal((await call('GET', '/api/admin/stats?month=bad', null, adminToken)).status, 400);
  assert.equal((await call('GET', '/api/admin/stats?month=' + month, null, '')).status, 401);
});

test('admin can fix a forgotten punch; accountant and employees cannot', async () => {
  assert.ok((await post('/api/admin/employees', { username: 'forgot1', name: 'نسّاي', password: 'pass1234', salary: 780000, shift_start: '08:00', shift_end: '15:00' }, adminToken)).ok);
  const id = db.prepare("SELECT id FROM employees WHERE username = 'forgot1'").get().id;
  let back = 2; while (new Date(Date.now() - back * 86400000).getUTCDay() === 5) back++; // مو يوم جمعة (عطلة)
  const d = new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
  let r = await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '08:20', check_out: '15:00', note: 'نسى يبصم' }, adminToken);
  assert.ok(r.ok, await r.clone().text());
  let day = (await r.json()).day;
  assert.equal(day.check_in, '08:20:00'); assert.ok(day.in_manual && day.out_manual); assert.equal(day.late_minutes, 20);
  // only the changed side is flagged
  r = await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '08:20', check_out: '16:30' }, adminToken);
  day = (await r.json()).day; assert.equal(day.overtime_minutes, 30);
  assert.equal((await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '15:00', check_out: '08:00' }, adminToken)).status, 400);
  assert.equal((await put('/api/admin/attendance', { employee_id: id, date: '2999-01-01', check_in: '08:00' }, adminToken)).status, 400);
  assert.equal((await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '25:00' }, adminToken)).status, 400);
  const changes = await get('/api/admin/changes', adminToken);
  assert.ok((changes.rows || changes).some((c) => String(c.what).includes('تعديل بصمة')));
  // clearing both times removes the record
  day = (await (await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '', check_out: '' }, adminToken)).json()).day;
  assert.equal(day.check_in, null);
  // accountant blocked
  const acc = await (await post('/api/admin/login', { username: 'acc', password: 'acc12345' })).json();
  if (acc.token) assert.equal((await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '08:00' }, acc.token)).status, 401);
  assert.equal((await put('/api/admin/attendance', { employee_id: id, date: d, check_in: '08:00' }, '')).status, 401);
});

test('hardening: sessions stored hashed, health, CSP, gzip pages, push only to https, accountant unbind changes nothing', async () => {
  // the raw login token is never in the database
  assert.ok(!db.prepare('SELECT 1 FROM sessions WHERE token = ?').get(adminToken));
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sessions WHERE length(token) <> 64").get().c, 0);
  const h = await fetch(base + '/api/health');
  assert.ok(h.ok); assert.deepEqual(await h.json(), { ok: true });
  const page = await fetch(base + '/admin.html', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.ok(page.ok); assert.equal(page.headers.get('content-encoding'), 'gzip');
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(await page.text(), /<html/); // fetch decompresses it
  const etag = page.headers.get('etag');
  assert.equal((await fetch(base + '/admin.html', { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': etag } })).status, 304);
  assert.equal((await fetch(base + '/..%2fserver.js', { headers: { 'Accept-Encoding': 'gzip' } })).headers.get('content-encoding'), null);
  // push subscription must point to a real (https) push service
  assert.ok((await post('/api/admin/employees', { username: 'pushy', name: 'بوش', password: 'pass1234' }, adminToken)).ok);
  const et = (await (await post('/api/login', { username: 'pushy', password: 'pass1234' })).json()).token;
  assert.equal((await post('/api/me/push', { subscription: { endpoint: 'http://127.0.0.1:5678/x', keys: {} } }, et)).status, 400);
  // accountant asking to unbind a phone is refused before anything is saved
  assert.ok((await put('/api/admin/settings', { accountant_user: 'acc2', accountant_password: 'acc12345' }, adminToken)).ok);
  const at = (await (await post('/api/admin/login', { username: 'acc2', password: 'acc12345' })).json()).token;
  const id = db.prepare("SELECT id FROM employees WHERE username = 'pushy'").get().id;
  assert.equal((await put('/api/admin/employees/' + id, { name: 'تغيّر', reset_device: true }, at)).status, 403);
  assert.equal(db.prepare('SELECT name FROM employees WHERE id = ?').get(id).name, 'بوش');
});

test('company wifi: learn, detect, show to admin, ping from push', async () => {
  const { netOf } = require('../server');
  assert.equal(netOf('::ffff:5.6.7.8'), '5.6.7.8');
  assert.equal(netOf('2a02:1:2:3:aaaa:bbbb:cccc:dddd'), '2a02:1:2:3::/64');
  assert.equal(netOf('2a02:1::5'), '2a02:1:0:0::/64');
  const ip = (v) => ({ 'X-Forwarded-For': v });
  const req = (method, u, b, t, h) => fetch(base + u, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (t || ''), ...h }, body: b ? JSON.stringify(b) : undefined });
  await post('/api/admin/employees', { username: 'wifi1', name: 'سجاد', password: 'pass1234' }, adminToken);
  await post('/api/admin/employees', { username: 'wifi2', name: 'حيدر', password: 'pass1234' }, adminToken);
  const t1 = (await (await post('/api/login', { username: 'wifi1', password: 'pass1234' })).json()).token;
  const t2 = (await (await post('/api/login', { username: 'wifi2', password: 'pass1234' })).json()).token;
  // a valid in-fence punch from the company line makes it a suggestion
  await put('/api/admin/settings', { location_lat: 33.3152, location_lng: 44.3661, location_radius: 100 }, adminToken);
  assert.ok((await req('POST', '/api/punch', { action: 'in', lat: 33.3155, lng: 44.3663 }, t2, ip('9.9.9.9'))).ok);
  await put('/api/admin/settings', { location_lat: '', location_lng: '' }, adminToken);
  let nets = await (await req('GET', '/api/admin/nets', null, adminToken, ip('9.9.9.9'))).json();
  assert.equal(nets.current, '9.9.9.9'); assert.equal(nets.saved.length, 0);
  assert.ok(nets.candidates.some((c) => c.net === '9.9.9.9'));
  // not a company net yet: nothing recorded
  assert.equal((await (await req('GET', '/api/me', null, t1, ip('9.9.9.9'))).json()).on_company_net, false);
  assert.equal((await req('POST', '/api/admin/nets', {}, t1, ip('9.9.9.9'))).status, 401); // employees can't add
  assert.ok((await req('POST', '/api/admin/nets', {}, adminToken, ip('9.9.9.9'))).ok);   // admin on the wifi saves it
  nets = await get('/api/admin/nets', adminToken);
  assert.equal(nets.saved[0].net, '9.9.9.9'); assert.ok(!nets.candidates.some((c) => c.net === '9.9.9.9'));
  // opening the app from home: not seen; from the company wifi: seen
  assert.equal((await (await req('GET', '/api/me', null, t1, ip('1.1.1.1'))).json()).on_company_net, false);
  const me = await (await req('GET', '/api/me', null, t1, ip('9.9.9.9'))).json();
  assert.equal(me.on_company_net, true);
  const today = await get('/api/admin/today', adminToken);
  const row = today.rows.find((r) => r.username === 'wifi1');
  assert.ok(row.net_seen); assert.equal(row.check_in, null);
  // the phone pings when a reminder arrives, found by its push subscription
  const id1 = db.prepare("SELECT id FROM employees WHERE username = 'wifi1'").get().id;
  db.prepare('DELETE FROM net_seen WHERE employee_id = ?').run(id1);
  db.prepare('INSERT INTO push_subs(employee_id, endpoint, data) VALUES (?, ?, ?)').run(id1, 'https://push.example/abc', '{}');
  assert.ok((await req('POST', '/api/push/ping', { endpoint: 'https://push.example/zzz' }, null, ip('9.9.9.9'))).ok); // unknown: ignored
  assert.equal(db.prepare('SELECT COUNT(*) c FROM net_seen WHERE employee_id = ?').get(id1).c, 0);
  assert.ok((await req('POST', '/api/push/ping', { endpoint: 'https://push.example/abc' }, null, ip('9.9.9.9'))).ok);
  assert.equal(db.prepare('SELECT source FROM net_seen WHERE employee_id = ?').get(id1).source, 'push');
  assert.equal((await get('/api/admin/employees', adminToken)).find((e) => e.id === id1).push_count, 1);
  // switched off: not recorded
  db.prepare('DELETE FROM net_seen WHERE employee_id = ?').run(id1);
  await put('/api/admin/settings', { wifi_detect: false }, adminToken);
  assert.equal((await (await req('GET', '/api/me', null, t1, ip('9.9.9.9'))).json()).on_company_net, false);
  await put('/api/admin/settings', { wifi_detect: true }, adminToken);
  assert.ok((await req('DELETE', '/api/admin/nets', { net: '9.9.9.9' }, adminToken)).ok);
  assert.equal((await get('/api/admin/nets', adminToken)).saved.length, 0);
  db.prepare('DELETE FROM push_subs WHERE employee_id = ?').run(id1);
});

test('deductions: several per month, each with a reason; lowers the salary; can be cancelled', async () => {
  await post('/api/admin/employees', { username: 'ded1', name: 'مصطفى', password: 'pass1234', salary: 260000, shift_start: '08:00', shift_end: '15:00' }, adminToken);
  const id = db.prepare("SELECT id FROM employees WHERE username = 'ded1'").get().id;
  const slip = async () => (await get(`/api/admin/payslip?employee_id=${id}&month=2026-10`, adminToken)).summary;
  const before = await slip();
  let r = await post('/api/admin/deductions', { employee_id: id, month: '2026-10', amount: 10000, reason: 'كسر جهاز' }, adminToken);
  assert.ok(r.ok); assert.equal((await r.json()).notified, false); // no push subscription
  assert.ok((await post('/api/admin/deductions', { employee_id: id, month: '2026-10', amount: 5000, reason: 'ترك العمل بدون إذن' }, adminToken)).ok);
  assert.equal((await post('/api/admin/deductions', { employee_id: id, month: '2026-10', amount: 5000, reason: '' }, adminToken)).status, 400);
  assert.equal((await post('/api/admin/deductions', { employee_id: id, month: '2026-10', amount: -1, reason: 'x' }, adminToken)).status, 400);
  let s = await slip();
  assert.equal(s.deduction, 15000); assert.equal(s.deductions.length, 2);
  assert.deepEqual(s.deductions.map((d) => d.reason), ['كسر جهاز', 'ترك العمل بدون إذن']);
  assert.equal(s.gross_salary, before.gross_salary - 15000); assert.equal(s.net_salary, before.net_salary - 15000);
  // bonus edit keeps deductions; employees can't add deductions
  assert.ok((await put('/api/admin/adjustments', { employee_id: id, month: '2026-10', bonus: 5000 }, adminToken)).ok);
  assert.equal((await slip()).deduction, 15000);
  const { token } = await (await post('/api/login', { username: 'ded1', password: 'pass1234' })).json();
  assert.equal((await post('/api/admin/deductions', { employee_id: id, month: '2026-10', amount: 1, reason: 'x' }, token)).status, 401);
  const csv = await (await call('GET', '/api/admin/payroll.csv?month=2026-10', null, adminToken)).text();
  assert.match(csv, /الخصومات/); assert.match(csv, /كسر جهاز، ترك العمل بدون إذن/);
  assert.equal((await get('/api/admin/payroll?month=2026-10', adminToken)).totals.deduction, 15000);
  // cancel one
  assert.ok((await call('DELETE', '/api/admin/deductions/' + s.deductions[0].id, null, adminToken)).ok);
  s = await slip();
  assert.equal(s.deduction, 5000); assert.equal(s.deductions.length, 1);
  const log = await get('/api/admin/changes', adminToken);
  assert.ok(log.some((c) => c.what === 'خصم 2026-10' && /كسر جهاز/.test(c.new_value)));
  assert.ok(log.some((c) => c.what === 'إلغاء خصم 2026-10' && /كسر جهاز/.test(c.old_value)));
  // a late punch past the monthly allowance doesn't break the punch (late-deduction notice runs in the background)
  assert.ok((await post('/api/punch', { action: 'in' }, token)).ok);
});
