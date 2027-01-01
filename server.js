// برنامج الحضور والانصراف - الخادم
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const webpush = require('web-push');

const PORT = process.env.PORT || 3000;
const TZ = process.env.APP_TZ || 'Asia/Baghdad';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'attendance.db');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    department TEXT DEFAULT '',
    job_title TEXT DEFAULT '',
    password_hash TEXT NOT NULL,
    salary REAL NOT NULL DEFAULT 0,          -- الراتب الشهري
    shift_start TEXT NOT NULL DEFAULT '08:00',
    shift_end TEXT NOT NULL DEFAULT '16:00',
    overtime_after TEXT NOT NULL DEFAULT '16:00', -- الساعة الي يبدي بيها الأوفر تايم
    overtime_rate REAL NOT NULL DEFAULT 1.5,       -- مضاعف أجر ساعة الأوفر تايم
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    work_date TEXT NOT NULL,
    check_in TEXT, check_out TEXT,
    in_lat REAL, in_lng REAL, in_distance REAL,
    out_lat REAL, out_lng REAL, out_distance REAL,
    in_offline INTEGER NOT NULL DEFAULT 0, in_synced_at TEXT,   -- بصمة بدون نت: وقت وصولها للسيرفر
    out_offline INTEGER NOT NULL DEFAULT 0, out_synced_at TEXT,
    UNIQUE(employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS leaves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    leave_date TEXT NOT NULL,
    note TEXT DEFAULT '',
    paid INTEGER NOT NULL DEFAULT 1,   -- 1 مدفوعة، 0 بقطع راتب
    UNIQUE(employee_id, leave_date)
  );
  CREATE TABLE IF NOT EXISTS push_subs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    endpoint TEXT UNIQUE NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notif_log (
    employee_id INTEGER NOT NULL, work_date TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY (employee_id, work_date, kind)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    kind TEXT NOT NULL,            -- admin | accountant | employee
    employee_id INTEGER,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    start TEXT NOT NULL,
    end TEXT NOT NULL,
    overtime_after TEXT NOT NULL   -- يبدي الإضافي من هالساعة
  );
  CREATE TABLE IF NOT EXISTS adjustments (   -- السلف والمكافآت لكل موظف بكل شهر
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    month TEXT NOT NULL,
    advance REAL NOT NULL DEFAULT 0,
    bonus REAL NOT NULL DEFAULT 0,
    note TEXT DEFAULT '',
    PRIMARY KEY (employee_id, month)
  );
  CREATE TABLE IF NOT EXISTS company_nets (  -- عناوين إنترنت الشركة (الوايفاي) اللي اعتمدها المدير
    net TEXT PRIMARY KEY,
    added_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS punch_nets (    -- منين جت البصمات الصحيحة داخل الموقع: نقترح منها عنوان الشركة
    net TEXT NOT NULL, employee_id INTEGER NOT NULL, work_date TEXT NOT NULL,
    PRIMARY KEY (net, employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS net_seen (      -- أول وآخر مرة موبايل الموظف اتصل من إنترنت الشركة بكل يوم
    employee_id INTEGER NOT NULL, work_date TEXT NOT NULL,
    first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, source TEXT,
    PRIMARY KEY (employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS deductions (    -- الخصومات: كل خصم سطر بروحه بمبلغه وسببه
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    month TEXT NOT NULL,
    amount REAL NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    role TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS changes (       -- سجل تغييرات الموظفين والرواتب
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    role TEXT NOT NULL,                      -- admin | accountant
    employee_id INTEGER,
    employee_name TEXT,
    what TEXT NOT NULL,
    old_value TEXT, new_value TEXT
  );
`);
// ترقية قاعدة بيانات قديمة
{
  const cols = db.prepare('PRAGMA table_info(attendance)').all().map((c) => c.name);
  for (const [c, def] of [['in_offline', 'INTEGER NOT NULL DEFAULT 0'], ['in_synced_at', 'TEXT'], ['out_offline', 'INTEGER NOT NULL DEFAULT 0'], ['out_synced_at', 'TEXT'], ['in_manual', 'INTEGER NOT NULL DEFAULT 0'], ['out_manual', 'INTEGER NOT NULL DEFAULT 0'], ['manual_note', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE attendance ADD COLUMN ${c} ${def}`);
  }
  const ecols = db.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  if (!ecols.includes('shift_id')) db.exec('ALTER TABLE employees ADD COLUMN shift_id INTEGER REFERENCES shifts(id)');
  if (!ecols.includes('device_id')) db.exec('ALTER TABLE employees ADD COLUMN device_id TEXT'); // الجهاز المربوط بالحساب
  if (!ecols.includes('device_at')) db.exec('ALTER TABLE employees ADD COLUMN device_at TEXT');
  if (!ecols.includes('leave_opening')) db.exec('ALTER TABLE employees ADD COLUMN leave_opening REAL NOT NULL DEFAULT 0'); // رصيد إجازات افتتاحي
  const lcols = db.prepare('PRAGMA table_info(leaves)').all().map((c) => c.name);
  // counts = 1 تنخصم من رصيد الموظف، 0 عطلة رسمية لكل الموظفين ما تنخصم
  const acols = db.prepare('PRAGMA table_info(adjustments)').all().map((c) => c.name);
  if (!acols.includes('deduction')) db.exec('ALTER TABLE adjustments ADD COLUMN deduction REAL NOT NULL DEFAULT 0'); // خصم (عقوبة) يكتبه المدير
  if (!acols.includes('deduction_note')) db.exec("ALTER TABLE adjustments ADD COLUMN deduction_note TEXT DEFAULT ''");
  // الخصم القديم (رقم واحد بالشهر) ينتقل لقائمة الخصومات
  for (const a of db.prepare('SELECT * FROM adjustments WHERE deduction > 0').all()) {
    db.prepare('INSERT INTO deductions(employee_id, month, amount, reason, role) VALUES (?, ?, ?, ?, ?)').run(a.employee_id, a.month, a.deduction, a.deduction_note || '', 'admin');
    db.prepare("UPDATE adjustments SET deduction = 0, deduction_note = '' WHERE employee_id = ? AND month = ?").run(a.employee_id, a.month);
  }
  if (!lcols.includes('counts')) db.exec('ALTER TABLE leaves ADD COLUMN counts INTEGER NOT NULL DEFAULT 1');
}
if (!db.prepare('SELECT COUNT(*) AS c FROM shifts').get().c) {
  db.prepare("INSERT INTO shifts(name, start, end, overtime_after) VALUES ('7:00 - 3:30', '07:00', '15:30', '16:00'), ('8:00 - 3:00', '08:00', '15:00', '16:00')").run();
}
const OFFLINE_MAX_DAYS = 7; // أقدم بصمة بدون نت مقبولة
const DEFAULT_SETTINGS = {
  company_name: 'اسم الشركة',
  grace_minutes: '0',       // (قديم) ما يُستعمل، السماحية صارت شهرية
  late_allowance: '120',    // سماحية التأخير الشهرية بالدقائق (توتل الشهر)
  late_hour_rate: '5000',   // سعر ساعة التأخير (دينار)
  overtime_hour_rate: '5000', // سعر ساعة الإضافي (دينار)
  weekend_days: '5',        // أيام العطلة الأسبوعية: 0=الأحد ... 5=الجمعة 6=السبت
  location_lat: '',
  location_lng: '',
  location_radius: '100',   // بالمتر
  device_lock: '1',         // كل حساب موظف ينربط بجهاز واحد، وكل جهاز لحساب واحد
  accountant_user: '',      // حساب المحاسب: يشوف الرواتب ويطبعها بس
  accountant_hash: '',
  accountant_adjust: '1',   // المحاسب يگدر يكتب المكافآت والسلف
  webhook_url: '',          // رابط n8n: كل بصمة تنرسل له (مثلاً لبوت شكيب)
  leave_monthly: '1',       // أيام الإجازة المدفوعة اللي تنضاف لرصيد كل موظف كل شهر
  leave_start_month: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Baghdad' }).slice(0, 7), // من هالشهر يبدي احتساب الرصيد
  month_days: '26',         // اليومية = الراتب الشهري / هذا الرقم
  remind_before: '10',      // تنبيه قبل بداية الدوام بكم دقيقة
  remind_late: '15',        // تنبيه ثاني إذا ما بصم بعد بداية الدوام بكم دقيقة
  remind_out_after: '10',   // تنبيه الانصراف بعد نهاية الدوام بكم دقيقة
  wifi_detect: '1',         // نسجّل إذا موبايل الموظف اتصل من إنترنت الشركة وهو ما باصم، حتى المدير يعتمده
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)').run(k, v);
}
// ترقية لمرة وحدة لطريقة حساب ملف الإكسل
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'model_excel_v1'").get()) {
  db.prepare("UPDATE settings SET value = '26' WHERE key = 'month_days' AND value = '30'").run();
  db.prepare("INSERT INTO settings(key, value) VALUES ('model_excel_v1', '1')").run();
}
// مفاتيح الإشعارات (تتولد مرة وحدة وتنحفظ)
if (!db.prepare("SELECT value FROM settings WHERE key = 'vapid_public'").get()) {
  const k = webpush.generateVAPIDKeys();
  db.prepare("INSERT INTO settings(key, value) VALUES ('vapid_public', ?), ('vapid_private', ?)").run(k.publicKey, k.privateKey);
}
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || db.prepare("SELECT value FROM settings WHERE key = 'vapid_public'").get().value;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || db.prepare("SELECT value FROM settings WHERE key = 'vapid_private'").get().value;
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', VAPID_PUBLIC, VAPID_PRIVATE);

// ---------- أدوات ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(pw), salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
function nowParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` };
}
function getSettings() {
  return Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
}
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const TIME_RE = /^\d{2}:\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

// المسافة بالمتر بين نقطتين
function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function datesBetween(from, to) {
  const out = [];
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const monthsBetween = (a, b) => { const [y1, m1] = a.split('-').map(Number); const [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1); };
// رصيد الإجازات المدفوعة لموظف لنهاية شهر معيّن: الافتتاحي + (يوم كل شهر) − الإجازات المأخوذة
function leaveBalance(emp, month, s = getSettings()) {
  const monthly = Number(s.leave_monthly || 0);
  const created = String(emp.created_at || '').slice(0, 7);
  let start = s.leave_start_month || month;
  if (/^\d{4}-\d{2}$/.test(created) && created > start) start = created;
  const months = month < start ? 0 : monthsBetween(start, month) + 1;
  const accrued = months * monthly;
  const { to } = monthRange(month);
  const used = db.prepare(`SELECT COUNT(*) n FROM leaves WHERE employee_id = ? AND paid = 1 AND counts = 1 AND leave_date >= ? AND leave_date <= ?`)
    .get(emp.id, start + '-01', to).n;
  const opening = Number(emp.leave_opening || 0);
  return { start, monthly, accrued, used, opening, balance: opening + accrued - used };
}
function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

// حساب يوم واحد لموظف
function dayInfo(emp, date, rec, leave, s, today, seen) {
  emp = withShift(emp);
  const weekend = s.weekend_days.split(',').filter(Boolean).map(Number);
  const isWeekend = weekend.includes(new Date(date + 'T00:00:00Z').getUTCDay());
  const r = {
    work_date: date, check_in: rec?.check_in || null, check_out: rec?.check_out || null,
    in_lat: rec?.in_lat ?? null, in_lng: rec?.in_lng ?? null, out_lat: rec?.out_lat ?? null, out_lng: rec?.out_lng ?? null,
    worked_minutes: null, late_minutes: 0, overtime_minutes: 0, status: '', leave_note: leave?.note || '',
    in_offline: !!rec?.in_offline, in_synced_at: rec?.in_synced_at || null,
    out_offline: !!rec?.out_offline, out_synced_at: rec?.out_synced_at || null,
    in_manual: !!rec?.in_manual, out_manual: !!rec?.out_manual, manual_note: rec?.manual_note || '',
    net_seen: seen?.first_seen || null, net_last_seen: seen?.last_seen || null, // كان على وايفاي الشركة
  };
  if (r.check_in && r.check_out) r.worked_minutes = Math.max(0, toMin(r.check_out) - toMin(r.check_in));
  if (r.check_in) {
    if (isWeekend) {
      r.status = 'دوام بالعطلة'; // يوم حضور مدفوع، بدون تأخير
    } else {
      r.late_minutes = Math.max(0, toMin(r.check_in) - toMin(emp.shift_start));
      r.status = r.late_minutes ? 'متأخر' : 'حاضر';
    }
    if (r.check_out) {
      const otStart = Math.max(toMin(emp.overtime_after), toMin(r.check_in));
      r.overtime_minutes = Math.max(0, toMin(r.check_out) - otStart);
    }
  } else if (leave) r.status = leave.paid ? 'إجازة مدفوعة' : 'إجازة بدون راتب';
  else if (isWeekend) r.status = 'عطلة';
  else if (date > today) r.status = 'لم يأتِ بعد';
  else if (date === today) r.status = 'لم يسجّل بعد';
  else r.status = 'غائب';
  return r;
}

function employeeDays(emp, from, to) {
  const s = getSettings();
  const { date: today } = nowParts();
  const recs = new Map(db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date BETWEEN ? AND ?')
    .all(emp.id, from, to).map((r) => [r.work_date, r]));
  const leaves = new Map(db.prepare('SELECT * FROM leaves WHERE employee_id = ? AND leave_date BETWEEN ? AND ?')
    .all(emp.id, from, to).map((r) => [r.leave_date, r]));
  const seen = new Map(db.prepare('SELECT * FROM net_seen WHERE employee_id = ? AND work_date BETWEEN ? AND ?')
    .all(emp.id, from, to).map((r) => [r.work_date, r]));
  return datesBetween(from, to).map((d) => dayInfo(emp, d, recs.get(d), leaves.get(d), s, today, seen.get(d)));
}

// كشف الراتب الشهري (نفس طريقة ملف الإكسل)
// اليومية = الراتب ÷ أيام القسمة
// راتب أيام الحضور = (أيام الحضور + الإجازة المدفوعة) × اليومية
// خصم التأخير = (مجموع التأخير − السماحية الشهرية) ÷ 60 × سعر ساعة التأخير
// مبلغ الإضافي = دقائق الإضافي ÷ 60 × سعر ساعة الإضافي
// الصافي = راتب الحضور − خصم التأخير + الإضافي + المكافآت − السلف
function payroll(emp, month) {
  const s = getSettings();
  const { from, to } = monthRange(month);
  const days = employeeDays(emp, from, to);
  const adj = db.prepare('SELECT * FROM adjustments WHERE employee_id = ? AND month = ?').get(emp.id, month) || { advance: 0, bonus: 0, deduction: 0, note: '' };
  const dailyRate = emp.salary / Number(s.month_days || 26);
  const count = (st) => days.filter((d) => d.status === st).length;
  const presentDays = count('حاضر') + count('متأخر') + count('دوام بالعطلة');
  const paidLeave = count('إجازة مدفوعة');
  const overtimeMin = days.reduce((a, d) => a + d.overtime_minutes, 0);
  const lateMin = days.reduce((a, d) => a + d.late_minutes, 0);
  const allowance = Number(s.late_allowance || 0);
  const lateAfter = Math.max(0, lateMin - allowance);
  const attendancePay = (presentDays + paidLeave) * dailyRate;
  const lateDeduction = (lateAfter / 60) * Number(s.late_hour_rate || 0);
  const overtimePay = (overtimeMin / 60) * Number(s.overtime_hour_rate || 0);
  const deductions = db.prepare("SELECT id, amount, reason, substr(created_at, 1, 10) AS date FROM deductions WHERE employee_id = ? AND month = ? ORDER BY id")
    .all(emp.id, month).map((d) => ({ ...d, amount: Math.round(d.amount) }));
  const deductionTotal = deductions.reduce((a, d) => a + d.amount, 0);
  const gross = attendancePay - lateDeduction + overtimePay + Number(adj.bonus || 0) - deductionTotal;
  const round = (n) => Math.round(n);
  return {
    month, from, to, days,
    summary: {
      present_days: presentDays, late_days: count('متأخر'), late_minutes: lateMin,
      late_allowance: allowance, late_after_allowance: lateAfter,
      absent_days: count('غائب'), paid_leave_days: paidLeave, unpaid_leave_days: count('إجازة بدون راتب'),
      overtime_minutes: overtimeMin,
      worked_minutes: days.reduce((a, d) => a + (d.worked_minutes || 0), 0),
      base_salary: round(emp.salary), daily_rate: round(dailyRate), month_days: Number(s.month_days || 26),
      late_hour_rate: Number(s.late_hour_rate || 0), overtime_hour_rate: Number(s.overtime_hour_rate || 0),
      attendance_pay: round(attendancePay), late_deduction: round(lateDeduction), overtime_pay: round(overtimePay),
      bonus: round(adj.bonus || 0), advance: round(adj.advance || 0), adjustment_note: adj.note || '',
      deduction: deductionTotal, deductions, deduction_note: deductions.map((d) => d.reason).filter(Boolean).join('، '),
      gross_salary: round(gross), net_salary: round(gross - Number(adj.advance || 0)),
      leave_balance: leaveBalance(emp, month, s).balance,
    },
  };
}

// الدوام: إذا للموظف دوام مختار نأخذ أوقاته منه
const shiftById = (id) => (id ? db.prepare('SELECT * FROM shifts WHERE id = ?').get(id) : null);
function withShift(e) {
  if (e._resolved) return e;
  const sh = shiftById(e.shift_id);
  return sh ? { ...e, shift_start: sh.start, shift_end: sh.end, overtime_after: sh.overtime_after, shift_name: sh.name, _resolved: true }
    : { ...e, shift_name: `${e.shift_start} - ${e.shift_end}`, _resolved: true };
}

const publicEmp = (e0) => { const e = withShift(e0); return {
  shift_id: e.shift_id || null, shift_name: e.shift_name,
  id: e.id, username: e.username, name: e.name, department: e.department, job_title: e.job_title,
  salary: e.salary, shift_start: e.shift_start, shift_end: e.shift_end,
  overtime_after: e.overtime_after, active: e.active, leave_opening: Number(e.leave_opening || 0),
  leave_balance: leaveBalance(e, nowParts().date.slice(0, 7)).balance, device_bound: !!e.device_id, device_at: e.device_at || null,
  push_count: db.prepare('SELECT COUNT(*) AS c FROM push_subs WHERE employee_id = ?').get(e.id).c,
}; };

// ---------- شبكة الشركة (الوايفاي) ----------
// المتصفح ما يگدر يعرف اسم الوايفاي، بس السيرفر يشوف عنوان الإنترنت اللي جا منه الطلب.
// إذا الموبايل على وايفاي الشركة، يطلع بعنوان إنترنت الشركة. IPv6 ناخذ أول 64 بت (الشبكة) لأن كل جهاز إله عنوان.
function netOf(ip) {
  ip = String(ip || '').trim().replace(/^::ffff:/i, '');
  if (!ip) return '';
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':') + '::/64';
}
const isCompanyNet = (net) => !!net && !!db.prepare('SELECT 1 FROM company_nets WHERE net = ?').get(net);
// نسجّل إن الموظف كان على شبكة الشركة هسه (أول وآخر وقت باليوم)
function noteSeen(emp, ip, source) {
  if (getSettings().wifi_detect !== '1' || !isCompanyNet(netOf(ip))) return false;
  const { date, time } = nowParts();
  db.prepare(`INSERT INTO net_seen(employee_id, work_date, first_seen, last_seen, source) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, work_date) DO UPDATE SET last_seen = excluded.last_seen`).run(emp.id, date, time, time, source);
  return true;
}

// ---------- قفل الجهاز ----------
// يرجع رسالة خطأ إذا الجهاز مو مسموح لهذا الموظف، أو يربط الجهاز إذا الحساب بعده مو مربوط
function checkDevice(emp, deviceId) {
  if (getSettings().device_lock !== '1') return null;
  const dev = String(deviceId || '').trim();
  if (!/^[A-Za-z0-9-]{16,64}$/.test(dev)) return 'حدّث الصفحة وحاول مرة ثانية.';
  if (emp.device_id && emp.device_id !== dev) return 'هذا الحساب مربوط بجهاز ثاني. البصمة لازم تكون من تلفونك انت. إذا غيّرت تلفونك راجع المدير.';
  const other = db.prepare('SELECT name FROM employees WHERE device_id = ? AND id != ? AND active = 1').get(dev, emp.id);
  if (other) return 'هذا الجهاز مسجّل لموظف ثاني. كل موظف يبصم من تلفونه بس.';
  if (!emp.device_id) {
    db.prepare("UPDATE employees SET device_id = ?, device_at = datetime('now') WHERE id = ?").run(dev, emp.id);
    emp.device_id = dev;
  }
  return null;
}

// ---------- حماية من تخمين كلمة المرور ----------
// 10 محاولات غلط خلال ربع ساعة من نفس العنوان توقف الدخول مؤقتاً
const loginLimiter = {
  max: 10, windowMs: 15 * 60 * 1000, hits: new Map(),
  blocked(key) {
    const h = this.hits.get(key);
    if (!h) return false;
    if (Date.now() - h.first > this.windowMs) { this.hits.delete(key); return false; }
    return h.n >= this.max;
  },
  fail(key) {
    const h = this.hits.get(key);
    if (!h || Date.now() - h.first > this.windowMs) this.hits.set(key, { n: 1, first: Date.now() });
    else h.n++;
    if (this.hits.size > 10000) this.hits.clear();
  },
  reset() { this.hits.clear(); },
};
const TOO_MANY = 'محاولات كثيرة. انتظر ربع ساعة وحاول مرة ثانية.';

// ---------- الجلسات ----------
// بالقاعدة نخزن بصمة (hash) الرمز مو الرمز نفسه: لو أحد حصل نسخة احتياطية ما يكدر يدخل بيها
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
// ترقية: الجلسات القديمة كانت مخزونة كرمز صريح (48 حرف)، نحولها لبصمة بدون ما نطلّع أحد
{
  const old = db.prepare('SELECT token FROM sessions WHERE length(token) <> 64').all();
  const up = db.prepare('UPDATE sessions SET token = ? WHERE token = ?');
  for (const r of old) up.run(tokenHash(r.token), r.token);
}
function newSession(kind, employeeId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions(token, kind, employee_id, expires) VALUES (?, ?, ?, ?)')
    .run(tokenHash(token), kind, employeeId ?? null, Date.now() + 30 * 24 * 3600 * 1000);
  return token;
}
function auth(kind) {
  return (req, res, next) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const s = token ? db.prepare('SELECT * FROM sessions WHERE token = ?').get(tokenHash(token)) : null;
    if (!s || ![].concat(kind).includes(s.kind) || s.expires < Date.now()) return res.status(401).json({ error: 'سجّل دخول' });
    req.role = s.kind;
    if (kind === 'employee') {
      const emp = db.prepare('SELECT * FROM employees WHERE id = ? AND active = 1').get(s.employee_id);
      if (!emp) return res.status(401).json({ error: 'الحساب موقوف' });
      req.emp = emp;
      req.onCompanyNet = noteSeen(emp, req.ip, 'app');
    }
    req.token = token;
    next();
  };
}

// ---------- التطبيق ----------
const app = express();
app.set('trust proxy', 1); // ورا Traefik: نعرف عنوان الزبون الحقيقي لحماية الدخول
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN'); // ما أحد يكدر يحط البرنامج داخل موقع ثاني ويخدع الموظف
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  // ما نحط Cross-Origin-Opener-Policy: يخلي تطبيق الآيفون من الشاشة الرئيسية يطلع شاشة سودة
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  // البرنامج كله من نفس الموقع: نمنع تحميل سكربتات أو إرسال بيانات لأي موقع ثاني
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    + "img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
  next();
});
// فحص سريع إن البرنامج وقاعدة البيانات شغّالين (للـ Docker وللمراقبة)
app.get('/api/health', (req, res) => {
  try { db.prepare('SELECT 1').get(); res.json({ ok: true }); } catch { res.status(500).json({ ok: false }); }
});
// ضغط ملفات الصفحات (gzip): صفحة المدير تنزل أسرع بكثير على نت الموبايل
const zlib = require('zlib');
const fs = require('fs');
const PUBLIC_DIR = path.join(__dirname, 'public');
const GZ_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
const gzCache = new Map();
app.use((req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const rel = req.path.endsWith('/') ? req.path + 'index.html' : req.path;
  const type = GZ_TYPES[path.extname(rel)];
  if (!type) return next();
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return next();
  let st;
  try { st = fs.statSync(file); } catch { return next(); }
  if (!st.isFile()) return next();
  let c = gzCache.get(file);
  if (!c || c.mtime !== st.mtimeMs) {
    c = { mtime: st.mtimeMs, gz: zlib.gzipSync(fs.readFileSync(file), { level: 9 }), etag: `W/"gz-${st.size}-${Math.round(st.mtimeMs)}"` };
    gzCache.set(file, c);
  }
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', c.etag);
  res.setHeader('Cache-Control', 'no-cache');
  if (req.headers['if-none-match'] === c.etag) return res.status(304).end();
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', c.gz.length);
  res.end(req.method === 'HEAD' ? undefined : c.gz);
});
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));
// ----- برنامج صقر أكد (ERPNext) يسحب الحضور: رابط قراءة بس، بمفتاح بالـ header -----
// المفتاح ينخزن بصمته (sha256) بس. مفتاح واحد فعّال. ما يفتح أي رابط ثاني لأن الجلسات بجدول ثاني.
const ERP_ORIGIN = 'https://erp.saqar-akd.com.iq';
const ERP_START_DATE = '2027-01-02'; // أي يوم قبله ما يرجع
const ERP_MAX_DAYS = 31;
// بس الموظفين اللي عندهم حساب ببرنامج صقر أكد (الجدول بملف erp-users.json)
const ERP_USERS = (() => { try { return new Set(Object.keys(require('./erp-users.json')).filter((k) => k !== '_')); } catch { return new Set(); } })();
db.exec('CREATE TABLE IF NOT EXISTS erp_key (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, created_at TEXT NOT NULL)');
const erpLimiter = {
  max: 60, windowMs: 60 * 1000, hits: new Map(),
  hit(key) {
    const now = Date.now(), h = this.hits.get(key);
    if (!h || now - h.first >= this.windowMs) { this.hits.set(key, { n: 1, first: now }); if (this.hits.size > 10000) this.hits.clear(); return true; }
    return ++h.n <= this.max;
  },
  reset() { this.hits.clear(); },
};
function erpKeyValid(given) {
  const row = db.prepare('SELECT hash FROM erp_key WHERE id = 1').get();
  if (!row || !given) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = Buffer.from(row.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function erpCors(req, res) {
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers.origin === ERP_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ERP_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
  }
}
const validDate = (d) => DATE_RE.test(d || '') && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
app.options('/api/erp/attendance', (req, res) => { erpCors(req, res); res.status(204).end(); });
app.get('/api/erp/attendance', (req, res) => {
  erpCors(req, res);
  if (!erpLimiter.hit(req.ip)) return res.status(429).json({ error: 'طلبات كثيرة، حاول بعد دقيقة' });
  const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
  if (!m || !erpKeyValid(m[1])) return res.status(401).json({ error: 'المفتاح غلط أو ماكو مفتاح' });
  let { from, to } = req.query;
  if (typeof from !== 'string' || typeof to !== 'string' || !validDate(from) || !validDate(to) || from > to) {
    return res.status(400).json({ error: 'حدد from و to بصيغة YYYY-MM-DD' });
  }
  if (datesBetween(from, to).length > ERP_MAX_DAYS) return res.status(400).json({ error: `أطول مدة ${ERP_MAX_DAYS} يوم` });
  const today = nowParts().date;
  if (from < ERP_START_DATE) from = ERP_START_DATE;
  if (to > today) to = today;
  const int = (v) => Math.round(Number(v) || 0);
  const rows = from > to ? [] : report(from, to).filter((r) => ERP_USERS.has(r.username)).map((r) => ({
    work_date: r.work_date, username: r.username, emp_name: r.name, status: r.status,
    check_in: r.check_in || null, check_out: r.check_out || null,
    late_minutes: int(r.late_minutes), overtime_minutes: int(r.overtime_minutes), worked_minutes: int(r.worked_minutes),
  }));
  res.json({ rows });
});
app.post('/api/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenHash((req.headers.authorization || '').replace('Bearer ', '')));
  res.json({ ok: true });
});

// ----- الموظف -----
app.post('/api/login', (req, res) => {
  const key = 'emp:' + req.ip;
  if (loginLimiter.blocked(key)) return res.status(429).json({ error: TOO_MANY });
  const emp = db.prepare('SELECT * FROM employees WHERE username = ? AND active = 1').get(String(req.body.username || '').trim());
  if (!emp || !checkPassword(req.body.password || '', emp.password_hash)) {
    loginLimiter.fail(key);
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }
  const devErr = checkDevice(emp, req.headers['x-device-id']);
  if (devErr) return res.status(403).json({ error: devErr });
  res.json({ token: newSession('employee', emp.id), name: emp.name });
});

app.get('/api/me', auth('employee'), (req, res) => {
  const { date } = nowParts();
  const month = date.slice(0, 7);
  const s = getSettings();
  const p = payroll(req.emp, month);
  res.json({
    employee: publicEmp(req.emp), today: p.days.find((d) => d.work_date === date), date,
    month, summary: p.summary, days: p.days.filter((d) => d.work_date <= date).reverse(),
    location_required: !!(s.location_lat && s.location_lng), company_name: s.company_name,
    on_company_net: !!req.onCompanyNet,
  });
});

app.get('/api/me/payslip', auth('employee'), (req, res) => {
  const month = MONTH_RE.test(req.query.month || '') ? req.query.month : nowParts().date.slice(0, 7);
  res.json({ employee: publicEmp(req.emp), company_name: getSettings().company_name, ...payroll(req.emp, month) });
});

app.post('/api/me/password', auth('employee'), (req, res) => {
  const { old_password, new_password } = req.body;
  const key = 'pw:' + req.emp.id;
  if (loginLimiter.blocked(key)) return res.status(429).json({ error: TOO_MANY });
  if (!checkPassword(old_password || '', req.emp.password_hash)) { loginLimiter.fail(key); return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' }); }
  if (String(new_password || '').length < 4) return res.status(400).json({ error: 'كلمة المرور لازم 4 أحرف على الأقل' });
  db.prepare('UPDATE employees SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), req.emp.id);
  res.json({ ok: true });
});

// نرسل البصمة لـ n8n (Webhook). ما ننتظره، وإذا فشل البصمة تبقى مسجّلة عادي
async function sendWebhook(payload, url = getSettings().webhook_url) {
  if (!url) return { skipped: true };
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    console.error('webhook failed:', e.message);
    return { ok: false, error: e.message };
  }
}
function punchPayload(emp, action, date, time, offline, syncedAt, dist) {
  const e = withShift(emp);
  const late = action === 'in' ? Math.max(0, toMin(time.slice(0, 5)) - toMin(e.shift_start)) : 0;
  const text = `${emp.name} بصم ${action === 'in' ? 'حضور' : 'انصراف'} الساعة ${time.slice(0, 5)} بتاريخ ${date}`
    + (late ? ` (متأخر ${late} دقيقة)` : '') + (offline ? ' - بصمة بدون نت' : '');
  return {
    event: 'punch', employee_name: emp.name, username: emp.username, department: emp.department || '',
    action, action_ar: action === 'in' ? 'حضور' : 'انصراف', date, time: time.slice(0, 5),
    shift: `${e.shift_start} - ${e.shift_end}`, late_minutes: late, offline, synced_at: offline ? syncedAt : null,
    distance_m: dist == null ? null : Math.round(dist), text,
  };
}
// إذا تأخير اليوم دخل بالخصم (بعد ما خلصت السماحية الشهرية)، الموظف يوصله إشعار بالمبلغ
async function notifyLateDeduction(emp, date) {
  const p = payroll(emp, date.slice(0, 7));
  const day = p.days.find((d) => d.work_date === date);
  if (!day || !day.late_minutes || !p.summary.late_after_allowance) return;
  const mins = Math.min(day.late_minutes, p.summary.late_after_allowance); // دقائق اليوم اللي طلعت برّا السماحية
  const amount = (mins / 60) * p.summary.late_hour_rate;
  if (amount < 1) return;
  await sendPush(emp.id, 'انخصم من راتبك بسبب التأخير ⏱️',
    `تأخرت اليوم ${day.late_minutes} دقيقة وخلصت سماحية التأخير مال هذا الشهر، فانخصم ${fmtMoney(amount)}. مجموع خصم التأخير هذا الشهر ${fmtMoney(p.summary.late_deduction)}.`);
}
// بصمة صحيحة من داخل الموقع (مو بدون نت): عنوانها مرشّح يكون إنترنت الشركة
function learnNet(req, emp, offline, dist, date) {
  const net = netOf(req.ip);
  if (offline || dist == null || !net) return;
  db.prepare('INSERT OR IGNORE INTO punch_nets(net, employee_id, work_date) VALUES (?, ?, ?)').run(net, emp.id, date);
}
app.post('/api/punch', auth('employee'), (req, res) => {
  const { action, lat, lng, offline_at, queued } = req.body;
  const emp = req.emp;
  const devErr = checkDevice(emp, req.headers['x-device-id']);
  if (devErr) return res.status(403).json({ error: devErr, device: true });
  // بصمة محفوظة بالموبايل وقت ما كان ماكو نت: نستعمل وقت الموبايل ونعلّمها للمراجعة
  let offline = false, when = new Date();
  if (offline_at !== undefined && offline_at !== null) {
    const t = new Date(Number(offline_at));
    if (isNaN(t)) return res.status(400).json({ error: 'وقت البصمة غير صحيح' });
    if (t.getTime() > Date.now() + 2 * 60 * 1000) return res.status(400).json({ error: 'وقت البصمة بالمستقبل، تأكد من ساعة الموبايل' });
    if (Date.now() - t.getTime() > OFFLINE_MAX_DAYS * 24 * 3600 * 1000) return res.status(400).json({ error: `البصمة أقدم من ${OFFLINE_MAX_DAYS} أيام وما تنقبل` });
    if (queued || Date.now() - t.getTime() > 60 * 1000) { offline = true; when = t; }
  }
  const synced = nowParts();
  const syncedAt = `${synced.date} ${synced.time}`;
  const s = getSettings();
  const la = typeof lat === 'number' ? lat : null;
  const ln = typeof lng === 'number' ? lng : null;

  // التحقق من الموقع
  let dist = null;
  if (s.location_lat && s.location_lng) {
    if (la == null || ln == null) return res.status(400).json({ error: 'لازم تسمح بالوصول للموقع حتى تكدر تبصم' });
    dist = distanceM(la, ln, Number(s.location_lat), Number(s.location_lng));
    if (dist > Number(s.location_radius)) {
      return res.status(403).json({ error: `أنت بعيد عن مكان العمل (${Math.round(dist)} متر). البصمة مسموحة بس داخل مكان العمل.` });
    }
  }

  const { date, time } = nowParts(when);
  const rec = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?').get(emp.id, date);
  const tag = offline ? ' (بصمة بدون نت)' : '';
  if (action === 'in') {
    if (rec && rec.check_in && queued) return res.json({ ok: true, duplicate: true, message: 'البصمة مسجّلة مسبقاً' });
    if (rec && rec.check_in) return res.status(400).json({ error: `مسجّل حضورك اليوم من الساعة ${rec.check_in.slice(0, 5)}` });
    if (rec) {
      db.prepare('UPDATE attendance SET check_in = ?, in_lat = ?, in_lng = ?, in_distance = ?, in_offline = ?, in_synced_at = ? WHERE id = ?')
        .run(time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null, rec.id);
    } else {
      db.prepare('INSERT INTO attendance(employee_id, work_date, check_in, in_lat, in_lng, in_distance, in_offline, in_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(emp.id, date, time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null);
    }
    learnNet(req, emp, offline, dist, date);
    sendWebhook(punchPayload(emp, 'in', date, time, offline, syncedAt, dist));
    notifyLateDeduction(emp, date).catch(() => {});
    return res.json({ ok: true, message: `أهلاً ${emp.name}، تم تسجيل حضورك الساعة ${time.slice(0, 5)}${tag}` });
  }
  if (action === 'out') {
    if (!rec || !rec.check_in) return res.status(400).json({ error: 'لازم تسجّل حضور أول' });
    if (rec.check_out && queued) return res.json({ ok: true, duplicate: true, message: 'البصمة مسجّلة مسبقاً' });
    if (rec.check_out) return res.status(400).json({ error: `مسجّل انصرافك اليوم الساعة ${rec.check_out.slice(0, 5)}` });
    if (time < rec.check_in) return res.status(400).json({ error: 'وقت الانصراف قبل وقت الحضور' });
    db.prepare('UPDATE attendance SET check_out = ?, out_lat = ?, out_lng = ?, out_distance = ?, out_offline = ?, out_synced_at = ? WHERE id = ?')
      .run(time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null, rec.id);
    learnNet(req, emp, offline, dist, date);
    sendWebhook(punchPayload(emp, 'out', date, time, offline, syncedAt, dist));
    return res.json({ ok: true, message: `مع السلامة ${emp.name}، تم تسجيل انصرافك الساعة ${time.slice(0, 5)}${tag}` });
  }
  res.status(400).json({ error: 'عملية غير معروفة' });
});

// ----- المدير -----
const admin = auth('admin');
const staff = auth(['admin', 'accountant']);
const logChange = (role, emp, what, oldV, newV) => db.prepare('INSERT INTO changes(role, employee_id, employee_name, what, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)')
  .run(role, emp ? emp.id : null, emp ? emp.name : null, what, oldV == null ? null : String(oldV), newV == null ? null : String(newV));
// تصفير بيانات التجربة: يمسح البصمات والإجازات والسلف والمكافآت ويخلي الموظفين والإعدادات. ياخذ نسخة احتياطية قبلها.
app.post('/api/admin/reset', admin, (req, res) => {
  const b = req.body || {};
  if (String(b.confirm || '').trim() !== 'تصفير') return res.status(400).json({ error: 'اكتب كلمة «تصفير» حتى نتأكد' });
  let backup = null;
  if (DB_PATH !== ':memory:') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    backup = path.join(path.dirname(DB_PATH), `backup-before-reset-${stamp}.db`);
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  }
  const counts = {
    attendance: db.prepare('SELECT COUNT(*) n FROM attendance').get().n,
    leaves: db.prepare('SELECT COUNT(*) n FROM leaves').get().n,
    adjustments: db.prepare('SELECT COUNT(*) n FROM adjustments').get().n,
  };
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM attendance; DELETE FROM leaves; DELETE FROM adjustments; DELETE FROM deductions; DELETE FROM changes; DELETE FROM notif_log;');
    db.prepare("UPDATE settings SET value = ? WHERE key = 'leave_start_month'").run(nowParts().date.slice(0, 7)); // الرصيد يبدي من هالشهر
    if (b.unbind_devices) {
      db.exec("UPDATE employees SET device_id = NULL, device_at = NULL; DELETE FROM sessions WHERE kind = 'employee';");
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  logChange('admin', null, 'تصفير بيانات التجربة', null,
    `بصمات ${counts.attendance}، إجازات ${counts.leaves}، سلف/مكافآت ${counts.adjustments}${b.unbind_devices ? '، وفك ربط كل الأجهزة' : ''}`);
  res.json({ ok: true, ...counts, backup: backup ? path.basename(backup) : null });
});
app.post('/api/admin/webhook-test', admin, async (req, res) => {
  const url = String(req.body.url || getSettings().webhook_url || '').trim();
  if (!url) return res.status(400).json({ error: 'اكتب رابط n8n أول' });
  const { date, time } = nowParts();
  const payload = { event: 'test', employee_name: 'تجربة', username: 'test', action: 'in', action_ar: 'حضور', date, time: time.slice(0, 5),
    late_minutes: 0, offline: false, text: `رسالة تجربة من برنامج الحضور الساعة ${time.slice(0, 5)}` };
  const r = await sendWebhook(payload, url);
  if (r.ok) return res.json({ ok: true, status: r.status });
  res.status(400).json({ error: r.status ? `n8n رد بخطأ ${r.status}. تأكد إن الـ workflow مفعّل والرابط Production.` : `ما وصل لـ n8n: ${r.error}` });
});
// مفتاح برنامج صقر أكد: المدير بس. المفتاح يطلع مرة وحدة وما ينحفظ إلا بصمته
app.get('/api/admin/erp-key', admin, (req, res) => {
  const row = db.prepare('SELECT created_at FROM erp_key WHERE id = 1').get();
  res.json({ active: !!row, created_at: row ? row.created_at : null });
});
app.post('/api/admin/erp-key', admin, (req, res) => {
  const key = 'sak_' + crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  db.prepare(`INSERT INTO erp_key(id, hash, created_at) VALUES (1, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at`).run(hash);
  logChange('admin', null, 'مفتاح برنامج صقر أكد', null, 'مفتاح جديد (القديم بطل)');
  res.json({ ok: true, key });
});
app.delete('/api/admin/erp-key', admin, (req, res) => {
  if (db.prepare('DELETE FROM erp_key').run().changes) logChange('admin', null, 'مفتاح برنامج صقر أكد', 'فعّال', 'ملغي');
  res.json({ ok: true });
});
// تعديل البصمة يدوياً (المدير بس): للموظف اللي نسى يبصم. الوقت المعدّل ينعلّم ويبين بالتقارير
app.put('/api/admin/attendance', admin, (req, res) => {
  const b = req.body || {};
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(b.employee_id));
  if (!emp) return res.status(404).json({ error: 'الموظف مو موجود' });
  const date = String(b.date || '');
  if (!DATE_RE.test(date)) return res.status(400).json({ error: 'التاريخ غير صحيح' });
  if (date > nowParts().date) return res.status(400).json({ error: 'ما تگدر تعدّل يوم بالمستقبل' });
  const norm = (v) => { v = String(v ?? '').trim().slice(0, 5); if (!v) return null; if (!TIME_RE.test(v) || Number(v.slice(0, 2)) > 23 || Number(v.slice(3)) > 59) throw new Error('bad'); return v + ':00'; };
  let cin, cout;
  try { cin = norm(b.check_in); cout = norm(b.check_out); } catch (e) { return res.status(400).json({ error: 'اكتب الوقت بشكل صحيح' }); }
  if (cout && !cin) return res.status(400).json({ error: 'لازم وقت حضور قبل الانصراف' });
  if (cin && cout && cout < cin) return res.status(400).json({ error: 'وقت الانصراف قبل وقت الحضور' });
  const note = String(b.note || '').trim().slice(0, 200);
  const rec = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?').get(emp.id, date);
  const t5 = (t) => (t ? t.slice(0, 5) : '—');
  const oldV = rec ? `حضور ${t5(rec.check_in)} / انصراف ${t5(rec.check_out)}` : 'ماكو بصمة';
  const newV = `حضور ${t5(cin)} / انصراف ${t5(cout)}` + (note ? ` (${note})` : '');
  if (!cin && !cout) {
    if (rec) db.prepare('DELETE FROM attendance WHERE id = ?').run(rec.id);
  } else if (rec) {
    const inChanged = (rec.check_in || null) !== cin, outChanged = (rec.check_out || null) !== cout;
    db.prepare(`UPDATE attendance SET check_in = ?, check_out = ?,
      in_manual = CASE WHEN ? THEN 1 ELSE in_manual END, out_manual = CASE WHEN ? THEN 1 ELSE out_manual END,
      in_offline = CASE WHEN ? THEN 0 ELSE in_offline END, out_offline = CASE WHEN ? THEN 0 ELSE out_offline END,
      manual_note = CASE WHEN ? THEN ? ELSE manual_note END WHERE id = ?`)
      .run(cin, cout, inChanged ? 1 : 0, outChanged ? 1 : 0, inChanged ? 1 : 0, outChanged ? 1 : 0, (inChanged || outChanged) ? 1 : 0, note, rec.id);
  } else {
    db.prepare('INSERT INTO attendance(employee_id, work_date, check_in, check_out, in_manual, out_manual, manual_note) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(emp.id, date, cin, cout, cout ? 1 : 0, note);
  }
  logChange('admin', emp, `تعديل بصمة يوم ${date}`, oldV, newV);
  res.json({ ok: true, day: employeeDays(emp, date, date)[0] });
});
// شبكة الشركة: العناوين المعتمدة + المقترحة من البصمات الصحيحة
app.get('/api/admin/nets', admin, (req, res) => {
  const saved = db.prepare('SELECT * FROM company_nets ORDER BY added_at').all();
  const since = nowParts(new Date(Date.now() - 30 * 864e5)).date;
  const candidates = db.prepare(`SELECT net, COUNT(DISTINCT employee_id) AS employees, COUNT(DISTINCT work_date) AS days, MAX(work_date) AS last_date
    FROM punch_nets WHERE work_date >= ? AND net NOT IN (SELECT net FROM company_nets) GROUP BY net ORDER BY employees DESC, days DESC LIMIT 10`).all(since);
  res.json({ current: netOf(req.ip), saved, candidates });
});
app.post('/api/admin/nets', admin, (req, res) => {
  const net = String(req.body.net || netOf(req.ip)).trim();
  if (!/^[0-9a-f.:/]{3,45}$/i.test(net)) return res.status(400).json({ error: 'العنوان غير صحيح' });
  db.prepare('INSERT OR IGNORE INTO company_nets(net) VALUES (?)').run(net);
  logChange('admin', null, 'إضافة عنوان إنترنت الشركة', null, net);
  res.json({ ok: true });
});
app.delete('/api/admin/nets', admin, (req, res) => {
  const net = String(req.body.net || '');
  if (db.prepare('DELETE FROM company_nets WHERE net = ?').run(net).changes) logChange('admin', null, 'حذف عنوان إنترنت الشركة', net, null);
  res.json({ ok: true });
});
// إشعار تجربة لموظف: حتى المدير يعرف إذا الإشعارات توصل لموبايله
app.post('/api/admin/push-test/:id', admin, async (req, res) => {
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(req.params.id));
  if (!emp) return res.status(404).json({ error: 'الموظف مو موجود' });
  const r = await sendPush(emp.id, 'إشعار تجربة 🔔', 'إذا وصلك هذا، التذكيرات شغّالة على موبايلك.');
  if (!r.total) return res.status(400).json({ error: `${emp.name} ما مفعّل الإشعارات. خلّيه يفتح البرنامج ويضغط «تفعيل التنبيهات».` });
  if (!r.sent) return res.status(400).json({ error: `ما وصل. اشتراك إشعارات ${emp.name} انتهى، خلّيه يفتح البرنامج ويفعّل التنبيهات من جديد.` });
  res.json({ ok: true, sent: r.sent });
});
app.get('/api/admin/changes', admin, (req, res) => {
  res.json(db.prepare('SELECT * FROM changes ORDER BY id DESC LIMIT 200').all());
}); // المدير أو المحاسب (قراءة الرواتب والتقارير والطباعة)
app.post('/api/admin/login', (req, res) => {
  const key = 'admin:' + req.ip;
  if (loginLimiter.blocked(key)) return res.status(429).json({ error: TOO_MANY });
  const user = String(req.body.username || '').trim();
  const pw = String(req.body.password || '');
  const s = getSettings();
  if (user && user !== 'admin') {
    if (s.accountant_user && s.accountant_hash && user === s.accountant_user && checkPassword(pw, s.accountant_hash)) {
      return res.json({ token: newSession('accountant'), role: 'accountant' });
    }
    loginLimiter.fail(key);
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }
  const a = Buffer.from(pw);
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { loginLimiter.fail(key); return res.status(401).json({ error: 'كلمة المرور غير صحيحة' }); }
  res.json({ token: newSession('admin'), role: 'admin' });
});
app.get('/api/admin/whoami', staff, (req, res) => {
  res.json({ role: req.role, can_adjust: req.role === 'admin' || getSettings().accountant_adjust === '1' });
});

function validateEmployee(body, isNew) {
  const { username, name, password, salary, shift_start, shift_end, overtime_after, shift_id } = body;
  if (shift_id && !shiftById(Number(shift_id))) return 'الدوام غير موجود';
  if (isNew && (!username || !name || !password)) return 'اسم المستخدم والاسم وكلمة المرور مطلوبة';
  if (username !== undefined && !/^[A-Za-z0-9_.-]{2,30}$/.test(String(username))) return 'اسم المستخدم لازم يكون بالإنكليزي أو أرقام بدون فراغات';
  if (password && String(password).length < 4) return 'كلمة المرور لازم 4 أحرف على الأقل';
  for (const t of [shift_start, shift_end, overtime_after]) if (t !== undefined && !TIME_RE.test(t)) return 'صيغة الوقت غير صحيحة';
  if (salary !== undefined && !(Number(salary) >= 0)) return 'الراتب غير صحيح';
  if (body.leave_opening !== undefined && body.leave_opening !== '' && !Number.isFinite(Number(body.leave_opening))) return 'رصيد الإجازات غير صحيح';
  const ss = shift_start, se = shift_end;
  if (ss && se && toMin(se) <= toMin(ss)) return 'نهاية الدوام لازم تكون بعد بدايته';
  return null;
}

app.get('/api/admin/employees', staff, (req, res) => {
  res.json(db.prepare('SELECT * FROM employees ORDER BY active DESC, name').all().map(publicEmp));
});
app.post('/api/admin/employees', staff, (req, res) => {
  const b = req.body;
  const err = validateEmployee(b, true);
  if (err) return res.status(400).json({ error: err });
  try {
    db.prepare(`INSERT INTO employees(username, name, department, job_title, password_hash, salary, shift_start, shift_end, overtime_after, shift_id, leave_opening)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(b.username).trim(), b.name.trim(), (b.department || '').trim(), (b.job_title || '').trim(), hashPassword(b.password),
      Number(b.salary || 0), b.shift_start || '08:00', b.shift_end || '16:00', b.overtime_after || '16:00',
      b.shift_id ? Number(b.shift_id) : null, Number(b.leave_opening || 0));
    const created = db.prepare('SELECT * FROM employees WHERE username = ?').get(String(b.username).trim());
    logChange(req.role, created, 'إضافة موظف', null, `الراتب ${Number(b.salary || 0)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: 'اسم المستخدم مستخدم مسبقاً' });
  }
});
app.put('/api/admin/employees/:id', staff, (req, res) => {
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(req.params.id));
  if (!emp) return res.status(404).json({ error: 'الموظف غير موجود' });
  const b = { ...req.body };
  delete b.username;
  const merged = { ...emp, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined && v !== '')) };
  if ('shift_id' in b) merged.shift_id = b.shift_id ? Number(b.shift_id) : null;
  const err = validateEmployee({ ...b, shift_start: merged.shift_start, shift_end: merged.shift_end }, false);
  if (err) return res.status(400).json({ error: err });
  if (b.reset_device && req.role !== 'admin') return res.status(403).json({ error: 'فك ربط الجهاز للمدير بس' });
  db.prepare(`UPDATE employees SET name = ?, department = ?, job_title = ?, salary = ?, shift_start = ?, shift_end = ?,
    overtime_after = ?, shift_id = ?, leave_opening = ?, active = ?, password_hash = ? WHERE id = ?`).run(
    merged.name, merged.department ?? '', merged.job_title ?? '', Number(merged.salary), merged.shift_start, merged.shift_end,
    merged.overtime_after, merged.shift_id ?? null, Number(merged.leave_opening || 0), b.active === undefined ? emp.active : (b.active ? 1 : 0),
    b.password ? hashPassword(b.password) : emp.password_hash, emp.id);
  {
    const after = { ...merged, active: b.active === undefined ? emp.active : (b.active ? 1 : 0) };
    const show = (k, v) => (k === 'active' ? (v ? 'فعّال' : 'موقوف') : k === 'shift_id' ? (v ? (db.prepare('SELECT name FROM shifts WHERE id = ?').get(v) || {}).name : 'وقت مخصص') : v);
    const labels = { name: 'الاسم', department: 'القسم', job_title: 'العنوان الوظيفي', salary: 'الراتب', shift_id: 'الدوام',
      shift_start: 'بداية الدوام', shift_end: 'نهاية الدوام', overtime_after: 'بداية الإضافي', active: 'الحالة', leave_opening: 'رصيد الإجازات الافتتاحي' };
    for (const [k, label] of Object.entries(labels)) {
      if (['shift_start', 'shift_end', 'overtime_after'].includes(k) && after.shift_id) continue; // الأوقات من الدوام المختار
      const o = emp[k] ?? null, n = after[k] ?? null;
      if (String(o ?? '') !== String(n ?? '') && !(['salary', 'leave_opening'].includes(k) && Number(o) === Number(n))) logChange(req.role, emp, label, show(k, o), show(k, n));
    }
    if (b.password) logChange(req.role, emp, 'الباسورد', null, 'تغيّر');
    if (b.reset_device) logChange(req.role, emp, 'فك ربط الجهاز', null, null);
  }
  if (b.reset_device) db.prepare('UPDATE employees SET device_id = NULL, device_at = NULL WHERE id = ?').run(emp.id);
  if (b.active === 0 || b.active === false || b.password || b.reset_device) {
    db.prepare("DELETE FROM sessions WHERE kind = 'employee' AND employee_id = ?").run(emp.id);
  }
  res.json({ ok: true });
});

function activeEmployees(employeeId) {
  return db.prepare('SELECT * FROM employees WHERE active = 1' + (employeeId ? ' AND id = ?' : '') + ' ORDER BY name')
    .all(...(employeeId ? [Number(employeeId)] : []));
}
function report(from, to, employeeId) {
  const rows = [];
  const emps = activeEmployees(employeeId);
  const byEmp = emps.map((e) => [e, employeeDays(e, from, to)]);
  for (const date of datesBetween(from, to)) {
    for (const [e, days] of byEmp) {
      const d = days.find((x) => x.work_date === date);
      rows.push({ ...d, employee_id: e.id, username: e.username, name: e.name, department: e.department });
    }
  }
  return rows;
}

app.get('/api/admin/today', staff, (req, res) => {
  const { date } = nowParts();
  res.json({ date, rows: report(date, date) });
});
app.get('/api/admin/report', staff, (req, res) => {
  const { from, to, employee_id } = req.query;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) return res.status(400).json({ error: 'حدد فترة صحيحة' });
  res.json(report(from, to, employee_id));
});
app.get('/api/admin/report.csv', staff, (req, res) => {
  const { from, to, employee_id } = req.query;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) return res.status(400).send('bad range');
  const rows = report(from, to, employee_id);
  const head = ['التاريخ', 'المستخدم', 'الاسم', 'القسم', 'الحضور', 'الانصراف', 'الحالة', 'دقائق التأخير', 'ساعات العمل', 'ساعات الأوفر تايم', 'بصمة بدون نت', 'تعديل المدير'];
  const esc = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; }; // نمنع معادلات الإكسل الخبيثة
  const h = (m) => (m == null ? '' : (m / 60).toFixed(2));
  const lines = rows.map((r) => [r.work_date, r.username, r.name, r.department, r.check_in || '', r.check_out || '', r.status,
    r.late_minutes, h(r.worked_minutes), h(r.overtime_minutes),
    [r.in_offline ? `حضور (وصلت ${r.in_synced_at})` : '', r.out_offline ? `انصراف (وصلت ${r.out_synced_at})` : ''].filter(Boolean).join(' / '), [r.in_manual ? 'الحضور' : '', r.out_manual ? 'الانصراف' : ''].filter(Boolean).join(' و ') + (r.in_manual || r.out_manual ? ` عدّله المدير${r.manual_note ? ': ' + r.manual_note : ''}` : '')].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="attendance_${from}_${to}.csv"`);
  res.send('﻿' + [head.map(esc).join(','), ...lines].join('\n'));
});

// الرواتب
function payrollList(month) {
  const rows = activeEmployees().map((e) => ({ employee: publicEmp(e), summary: payroll(e, month).summary }));
  const sum = (k) => rows.reduce((a, r) => a + (r.summary[k] || 0), 0);
  const totals = Object.fromEntries(['base_salary', 'attendance_pay', 'late_deduction', 'overtime_pay', 'bonus', 'deduction', 'gross_salary', 'advance', 'net_salary',
    'present_days', 'absent_days', 'paid_leave_days', 'late_after_allowance', 'overtime_minutes'].map((k) => [k, sum(k)]));
  return { rows, totals };
}
app.get('/api/admin/payroll', staff, (req, res) => {
  const month = req.query.month;
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  res.json(payrollList(month));
});
app.get('/api/admin/payroll.csv', staff, (req, res) => {
  const month = req.query.month;
  if (!MONTH_RE.test(month || '')) return res.status(400).send('bad month');
  const { rows, totals } = payrollList(month);
  const head = ['اسم الموظف', 'القسم', 'الراتب الشهري', 'الدوام', 'اليومية', 'أيام الحضور', 'أيام الغياب', 'أيام الإجازة المدفوعة', 'إجازة بدون راتب',
    'مجموع التأخير (دقيقة)', 'التأخير بعد السماحية (دقيقة)', 'الإضافي (دقيقة)', 'راتب أيام الحضور', 'خصم التأخير', 'مبلغ الإضافي', 'المكافآت', 'الخصومات', 'سبب الخصم',
    'إجمالي الراتب المستحق (قبل السلف)', 'السلف (تُستقطع)', 'صافي الراتب (المبلغ المدفوع)', 'ملاحظات'];
  const esc = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; }; // نمنع معادلات الإكسل الخبيثة
  const lines = rows.map(({ employee: e, summary: s }) => [e.name, e.department, s.base_salary, e.shift_name, s.daily_rate, s.present_days, s.absent_days,
    s.paid_leave_days, s.unpaid_leave_days, s.late_minutes, s.late_after_allowance, s.overtime_minutes, s.attendance_pay, s.late_deduction,
    s.overtime_pay, s.bonus, s.deduction, s.deduction_note, s.gross_salary, s.advance, s.net_salary, s.adjustment_note].map(esc).join(','));
  lines.push(['المجموع', '', totals.base_salary, '', '', totals.present_days, totals.absent_days, totals.paid_leave_days, '', '', totals.late_after_allowance,
    totals.overtime_minutes, totals.attendance_pay, totals.late_deduction, totals.overtime_pay, totals.bonus, totals.deduction, '', totals.gross_salary, totals.advance, totals.net_salary, '']
    .map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payroll_${month}.csv"`);
  res.send('\uFEFF' + [head.map(esc).join(','), ...lines].join('\n'));
});
// ----- الإحصائيات الشهرية -----
// نحسب الأيام من أول بصمة بالبرنامج (أو من يوم إضافة الموظف) حتى ما تنحسب الأيام القديمة غياب
function trackingStart() {
  return db.prepare('SELECT MIN(work_date) d FROM attendance').get().d || nowParts().date;
}
const addMonths = (month, n) => { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
function empMonthStats(emp, month, start) {
  const { from, to } = monthRange(month);
  const created = String(emp.created_at || '').slice(0, 10);
  let begin = from;
  if (start > begin) begin = start;
  if (DATE_RE.test(created) && created > begin) begin = created;
  const z = { on_time: 0, late_days: 0, late_minutes: 0, absent: 0, paid_leave: 0, weekend_work: 0, overtime_minutes: 0, worked_minutes: 0, tracked: begin <= to };
  if (!z.tracked) return z;
  for (const d of employeeDays(emp, begin, to)) {
    if (d.status === 'حاضر') z.on_time++;
    else if (d.status === 'متأخر') z.late_days++;
    else if (d.status === 'غائب') z.absent++;
    else if (d.status === 'إجازة مدفوعة') z.paid_leave++;
    else if (d.status === 'دوام بالعطلة') z.weekend_work++;
    z.late_minutes += d.late_minutes; z.overtime_minutes += d.overtime_minutes; z.worked_minutes += d.worked_minutes || 0;
  }
  return z;
}
function rates(z) {
  const workdays = z.on_time + z.late_days + z.absent; // أيام الدوام المطلوبة (بدون العطل والإجازات)
  return { ...z, workdays, attendance_rate: pct(z.on_time + z.late_days, workdays), commitment_rate: pct(z.on_time, workdays) };
}
function sumStats(list) {
  const t = { on_time: 0, late_days: 0, late_minutes: 0, absent: 0, paid_leave: 0, weekend_work: 0, overtime_minutes: 0, worked_minutes: 0 };
  for (const z of list) for (const k of Object.keys(t)) t[k] += z[k];
  return rates({ ...t, tracked: list.some((z) => z.tracked) });
}
function monthlyStats(month, span) {
  const start = trackingStart();
  const emps = activeEmployees();
  const rows = emps.map((e) => ({ id: e.id, name: e.name, department: e.department, ...rates(empMonthStats(e, month, start)) }))
    .filter((r) => r.tracked);
  const trend = [];
  for (let i = span - 1; i >= 0; i--) {
    const m = addMonths(month, -i);
    if (m === month) { trend.push({ month: m, ...sumStats(rows) }); continue; }
    trend.push({ month: m, ...sumStats(emps.map((e) => empMonthStats(e, m, start))) });
  }
  const prev = trend.length > 1 ? trend[trend.length - 2] : null;
  return { month, tracking_start: start, employees: rows, total: sumStats(rows), previous: prev && prev.tracked ? prev : null, trend };
}
app.get('/api/admin/stats', staff, (req, res) => {
  const month = req.query.month;
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  const span = Math.min(12, Math.max(2, Number(req.query.months) || 6));
  res.json(monthlyStats(month, span));
});

// السلف والمكافآت والخصومات
const fmtMoney = (n) => Math.round(n).toLocaleString('en-US') + ' دينار';
app.put('/api/admin/adjustments', staff, async (req, res) => {
  if (req.role !== 'admin' && getSettings().accountant_adjust !== '1') return res.status(403).json({ error: 'المكافآت والسلف يكتبها المدير بس' });
  const { employee_id, month } = req.body;
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(employee_id));
  if (!emp) return res.status(400).json({ error: 'الموظف غير موجود' });
  const old = db.prepare('SELECT * FROM adjustments WHERE employee_id = ? AND month = ?').get(emp.id, month) || { advance: 0, bonus: 0, note: '' };
  // الحقل اللي ما انبعث يبقى مثل ما هو
  const pick = (k) => (req.body[k] === undefined ? Number(old[k] || 0) : Number(req.body[k] || 0));
  const advance = pick('advance'), bonus = pick('bonus');
  if (![advance, bonus].every((v) => v >= 0 && Number.isFinite(v))) return res.status(400).json({ error: 'المبلغ غير صحيح' });
  const note = req.body.note === undefined ? (old.note || '') : String(req.body.note || '').trim().slice(0, 200);
  if (Number(old.bonus) !== bonus) logChange(req.role, emp, `مكافأة ${month}`, old.bonus, bonus);
  if (Number(old.advance) !== advance) logChange(req.role, emp, `سلفة ${month}`, old.advance, advance);
  db.prepare(`INSERT INTO adjustments(employee_id, month, advance, bonus, note) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, month) DO UPDATE SET advance = excluded.advance, bonus = excluded.bonus, note = excluded.note`)
    .run(emp.id, month, advance, bonus, note);
  res.json({ ok: true });
});
// الخصومات: كل خصم بروحه، والموظف يوصله إشعار بيه وبسببه
const canAdjust = (req) => req.role === 'admin' || getSettings().accountant_adjust === '1';
app.post('/api/admin/deductions', staff, async (req, res) => {
  if (!canAdjust(req)) return res.status(403).json({ error: 'الخصومات يكتبها المدير بس' });
  const { employee_id, month } = req.body || {};
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(employee_id));
  if (!emp) return res.status(400).json({ error: 'الموظف غير موجود' });
  const amount = Number(req.body.amount);
  if (!(amount > 0) || !Number.isFinite(amount)) return res.status(400).json({ error: 'اكتب مبلغ الخصم' });
  const reason = String(req.body.reason || '').trim().slice(0, 200);
  if (!reason) return res.status(400).json({ error: 'اكتب سبب الخصم' });
  db.prepare('INSERT INTO deductions(employee_id, month, amount, reason, role) VALUES (?, ?, ?, ?, ?)').run(emp.id, month, amount, reason, req.role);
  logChange(req.role, emp, `خصم ${month}`, null, `${amount} (${reason})`);
  const r = await sendPush(emp.id, 'انخصم من راتبك 🔻', `${fmtMoney(amount)} من راتب شهر ${month}. السبب: ${reason}`);
  res.json({ ok: true, notified: r.sent > 0 });
});
app.delete('/api/admin/deductions/:id', staff, (req, res) => {
  if (!canAdjust(req)) return res.status(403).json({ error: 'الخصومات يكتبها المدير بس' });
  const d = db.prepare('SELECT * FROM deductions WHERE id = ?').get(Number(req.params.id));
  if (!d) return res.status(404).json({ error: 'الخصم مو موجود' });
  db.prepare('DELETE FROM deductions WHERE id = ?').run(d.id);
  logChange(req.role, db.prepare('SELECT * FROM employees WHERE id = ?').get(d.employee_id), `إلغاء خصم ${d.month}`, `${d.amount} (${d.reason})`, null);
  res.json({ ok: true });
});
// الدوامات
const validShift = (b) => {
  if (!String(b.name || '').trim()) return 'اكتب اسم الدوام';
  for (const t of [b.start, b.end, b.overtime_after]) if (!TIME_RE.test(t || '')) return 'صيغة الوقت غير صحيحة';
  if (toMin(b.end) <= toMin(b.start)) return 'نهاية الدوام لازم تكون بعد بدايته';
  return null;
};
app.get('/api/admin/shifts', staff, (req, res) => {
  res.json(db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM employees e WHERE e.shift_id = s.id AND e.active = 1) AS employees FROM shifts s ORDER BY start`).all());
});
app.post('/api/admin/shifts', admin, (req, res) => {
  const err = validShift(req.body); if (err) return res.status(400).json({ error: err });
  const b = req.body;
  db.prepare('INSERT INTO shifts(name, start, end, overtime_after) VALUES (?, ?, ?, ?)').run(b.name.trim(), b.start, b.end, b.overtime_after);
  res.json({ ok: true });
});
app.put('/api/admin/shifts/:id', admin, (req, res) => {
  const err = validShift(req.body); if (err) return res.status(400).json({ error: err });
  const b = req.body;
  const r = db.prepare('UPDATE shifts SET name = ?, start = ?, end = ?, overtime_after = ? WHERE id = ?').run(b.name.trim(), b.start, b.end, b.overtime_after, Number(req.params.id));
  if (!r.changes) return res.status(404).json({ error: 'الدوام غير موجود' });
  res.json({ ok: true });
});
app.delete('/api/admin/shifts/:id', admin, (req, res) => {
  const used = db.prepare('SELECT COUNT(*) AS c FROM employees WHERE shift_id = ?').get(Number(req.params.id)).c;
  if (used) return res.status(400).json({ error: `الدوام مستعمل لـ ${used} موظف، غيّر دوامهم أول` });
  db.prepare('DELETE FROM shifts WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});
app.get('/api/admin/payslip', staff, (req, res) => {
  const { month, employee_id } = req.query;
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(employee_id));
  if (!emp) return res.status(404).json({ error: 'الموظف غير موجود' });
  res.json({ employee: publicEmp(emp), company_name: getSettings().company_name, ...payroll(emp, month) });
});

// الإجازات المدفوعة
app.get('/api/admin/leaves', admin, (req, res) => {
  const month = MONTH_RE.test(req.query.month || '') ? req.query.month : nowParts().date.slice(0, 7);
  const { from, to } = monthRange(month);
  res.json(db.prepare(`SELECT l.*, e.name FROM leaves l JOIN employees e ON e.id = l.employee_id
    WHERE leave_date BETWEEN ? AND ? ORDER BY leave_date, e.name`).all(from, to));
});
app.post('/api/admin/leaves', admin, (req, res) => {
  const { employee_id, from, to, note } = req.body;
  const paid = req.body.paid === false || req.body.paid === 0 || req.body.paid === '0' ? 0 : 1;
  const end = to || from;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(end) || from > end) return res.status(400).json({ error: 'حدد التاريخ' });
  const ids = employee_id === 'all' ? activeEmployees().map((e) => e.id) : [Number(employee_id)];
  if (employee_id !== 'all' && !db.prepare('SELECT id FROM employees WHERE id = ?').get(ids[0])) return res.status(400).json({ error: 'اختار الموظف' });
  const days = datesBetween(from, end);
  if (days.length > 60) return res.status(400).json({ error: 'الفترة طويلة جداً' });
  const counts = employee_id === 'all' ? 0 : 1; // عطلة لكل الموظفين ما تنخصم من الرصيد
  const ins = db.prepare('INSERT OR REPLACE INTO leaves(employee_id, leave_date, note, paid, counts) VALUES (?, ?, ?, ?, ?)');
  for (const id of ids) for (const d of days) ins.run(id, d, (note || '').trim() || (counts ? '' : 'عطلة رسمية'), paid, counts);
  const one = employee_id === 'all' ? null : db.prepare('SELECT * FROM employees WHERE id = ?').get(ids[0]);
  res.json({ ok: true, count: days.length, employees: ids.length, balance: one ? leaveBalance(one, nowParts().date.slice(0, 7)).balance : null });
});
app.delete('/api/admin/leaves/:id', admin, (req, res) => {
  db.prepare('DELETE FROM leaves WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// الإعدادات
app.get('/api/admin/settings', staff, (req, res) => {
  const s = getSettings(); delete s.vapid_private; delete s.accountant_hash;
  if (req.role !== 'admin') delete s.webhook_url;
  s.accountant_has_password = !!getSettings().accountant_hash;
  res.json(s);
});
app.put('/api/admin/settings', admin, (req, res) => {
  const b = req.body;
  const s = { ...getSettings() };
  if (b.company_name !== undefined) s.company_name = String(b.company_name).trim();
  for (const [k, label] of [['late_allowance', 'السماحية الشهرية'], ['late_hour_rate', 'سعر ساعة التأخير'], ['overtime_hour_rate', 'سعر ساعة الإضافي']]) {
    if (b[k] === undefined) continue;
    if (!(Number(b[k]) >= 0)) return res.status(400).json({ error: `${label} غير صحيح` });
    s[k] = String(Number(b[k]));
  }
  if (b.weekend_days !== undefined) {
    if (!/^([0-6](,[0-6])*)?$/.test(b.weekend_days)) return res.status(400).json({ error: 'أيام العطلة غير صحيحة' });
    s.weekend_days = b.weekend_days;
  }
  if (b.month_days !== undefined) {
    if (!(Number(b.month_days) >= 1 && Number(b.month_days) <= 31)) return res.status(400).json({ error: 'عدد أيام الشهر غير صحيح' });
    s.month_days = String(Number(b.month_days));
  }
  if (b.location_lat !== undefined || b.location_lng !== undefined) {
    const la = b.location_lat === '' ? '' : Number(b.location_lat);
    const ln = b.location_lng === '' ? '' : Number(b.location_lng);
    if (la !== '' && !(la >= -90 && la <= 90)) return res.status(400).json({ error: 'خط العرض غير صحيح' });
    if (ln !== '' && !(ln >= -180 && ln <= 180)) return res.status(400).json({ error: 'خط الطول غير صحيح' });
    s.location_lat = String(la); s.location_lng = String(ln);
  }
  for (const k of ['remind_before', 'remind_late', 'remind_out_after']) {
    if (b[k] === undefined) continue;
    if (!(Number(b[k]) >= 0 && Number(b[k]) <= 240)) return res.status(400).json({ error: 'وقت التنبيه غير صحيح' });
    s[k] = String(Number(b[k]));
  }
  if (b.device_lock !== undefined) s.device_lock = b.device_lock ? '1' : '0';
  if (b.wifi_detect !== undefined) s.wifi_detect = b.wifi_detect ? '1' : '0';
  if (b.webhook_url !== undefined) {
    const u = String(b.webhook_url).trim();
    if (u && !/^https?:\/\/[^\s]+$/.test(u)) return res.status(400).json({ error: 'رابط n8n لازم يبدي بـ http:// أو https://' });
    s.webhook_url = u;
  }
  if (b.leave_monthly !== undefined) {
    if (!(Number(b.leave_monthly) >= 0 && Number(b.leave_monthly) <= 10)) return res.status(400).json({ error: 'أيام الإجازة بالشهر غير صحيحة' });
    s.leave_monthly = String(Number(b.leave_monthly));
  }
  if (b.leave_start_month !== undefined) {
    if (!MONTH_RE.test(b.leave_start_month)) return res.status(400).json({ error: 'شهر بداية الرصيد غير صحيح' });
    s.leave_start_month = b.leave_start_month;
  }
  if (b.accountant_adjust !== undefined) s.accountant_adjust = b.accountant_adjust ? '1' : '0';
  let resetAccountant = false;
  if (b.accountant_user !== undefined) {
    const u = String(b.accountant_user).trim();
    if (u && (!/^[A-Za-z0-9_.-]{3,30}$/.test(u) || u === 'admin')) return res.status(400).json({ error: 'اسم مستخدم المحاسب: حروف إنگليزية وأرقام، 3 حروف أو أكثر' });
    if (u !== s.accountant_user) resetAccountant = true;
    s.accountant_user = u;
    if (!u) s.accountant_hash = '';
  }
  if (b.accountant_password) {
    if (String(b.accountant_password).length < 6) return res.status(400).json({ error: 'باسورد المحاسب لازم 6 حروف أو أكثر' });
    s.accountant_hash = hashPassword(String(b.accountant_password)); resetAccountant = true;
  }
  if (s.accountant_user && !s.accountant_hash) return res.status(400).json({ error: 'اكتب باسورد للمحاسب' });
  if (b.location_radius !== undefined) {
    if (!(Number(b.location_radius) >= 10)) return res.status(400).json({ error: 'نصف القطر لازم 10 متر أو أكثر' });
    s.location_radius = String(Number(b.location_radius));
  }
  const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const k of Object.keys(DEFAULT_SETTINGS)) up.run(s[k], k);
  if (resetAccountant) db.prepare("DELETE FROM sessions WHERE kind = 'accountant'").run();
  res.json({ ok: true });
});

// ---------- الإشعارات ----------
app.get('/api/push/key', (req, res) => res.json({ key: VAPID_PUBLIC }));
app.post('/api/me/push', auth('employee'), async (req, res) => {
  const sub = req.body.subscription;
  // خدمات الإشعارات (Apple/Google/Mozilla) كلها https؛ غيرها نرفضه حتى ما يخلّي السيرفر يدز طلبات لعناوين داخلية
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\/[^\s/]+\//.test(sub.endpoint) || sub.endpoint.length > 1000 || !sub.keys) {
    return res.status(400).json({ error: 'اشتراك غير صالح' });
  }
  db.prepare('INSERT OR REPLACE INTO push_subs(employee_id, endpoint, data) VALUES (?, ?, ?)')
    .run(req.emp.id, sub.endpoint, JSON.stringify(sub));
  if (req.body.silent) return res.json({ ok: true });
  await sendPush(req.emp.id, 'تم تفعيل التنبيهات ✅', 'راح نذكّرك بالبصمة قبل الدوام وبعد نهايته.');
  res.json({ ok: true });
});
// الموبايل يدز هذا لحاله لما يوصله إشعار (حتى لو البرنامج مسدود). نعرف الموظف من اشتراك الإشعارات،
// ونشوف إذا الموبايل هسه على إنترنت الشركة
app.post('/api/push/ping', (req, res) => {
  const endpoint = String((req.body || {}).endpoint || '');
  const sub = endpoint ? db.prepare('SELECT employee_id FROM push_subs WHERE endpoint = ?').get(endpoint) : null;
  const emp = sub ? db.prepare('SELECT * FROM employees WHERE id = ? AND active = 1').get(sub.employee_id) : null;
  if (emp) noteSeen(emp, req.ip, 'push');
  res.json({ ok: true });
});
app.get('/api/me/push', auth('employee'), (req, res) => {
  res.json({ count: db.prepare('SELECT COUNT(*) AS c FROM push_subs WHERE employee_id = ?').get(req.emp.id).c });
});

async function sendPush(employeeId, title, body) {
  const subs = db.prepare('SELECT * FROM push_subs WHERE employee_id = ?').all(employeeId);
  let sent = 0;
  for (const s of subs) {
    try {
      // urgency high: الأندرويد ما يأجّل الإشعار لما يكون الموبايل نايم (توفير البطارية)
      await webpush.sendNotification(JSON.parse(s.data), JSON.stringify({ title, body, url: '/', ping: true }), { TTL: 4 * 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id = ?').run(s.id);
      else console.error('push failed:', e.statusCode || e.message);
    }
  }
  return { sent, total: subs.length };
}

// يفحص كل دقيقة منو يحتاج تذكير
async function reminderTick() {
  const s = getSettings();
  const { date, time } = nowParts();
  const now = toMin(time);
  const weekend = s.weekend_days.split(',').filter(Boolean).map(Number);
  if (weekend.includes(new Date(date + 'T00:00:00Z').getUTCDay())) return;
  const emps = db.prepare(`SELECT e.* FROM employees e WHERE e.active = 1
    AND EXISTS (SELECT 1 FROM push_subs p WHERE p.employee_id = e.id)
    AND NOT EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = e.id AND l.leave_date = ?)`).all(date);
  const logged = db.prepare('INSERT OR IGNORE INTO notif_log(employee_id, work_date, kind) VALUES (?, ?, ?)');
  for (const e0 of emps) {
    const e = withShift(e0);
    const rec = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?').get(e.id, date);
    const start = toMin(e.shift_start), end = toMin(e.shift_end);
    const jobs = [];
    if (!rec?.check_in && now >= start - Number(s.remind_before) && now < start) {
      jobs.push(['in_before', 'لا تنسى تبصم حضور ⏰', `دوامك يبدي الساعة ${e.shift_start}`]);
    }
    if (!rec?.check_in && now >= start + Number(s.remind_late) && now < end) {
      jobs.push(['in_late', 'ما مسجّل حضورك لحد الآن ⚠️', 'إذا إنت بالدوام، افتح البرنامج وبصم حضور.']);
    }
    if (rec?.check_in && !rec.check_out && now >= end + Number(s.remind_out_after) && now < 24 * 60) {
      jobs.push(['out', 'لا تنسى تبصم انصراف 👋', `دوامك خلص الساعة ${e.shift_end}`]);
    }
    for (const [kind, title, body] of jobs) {
      if (logged.run(e.id, date, kind).changes) await sendPush(e.id, title, body);
    }
  }
  // موبايله اتصل من وايفاي الشركة بس ما بصم: نذكّره هو، ونبلّغ المدير (n8n) مرة وحدة باليوم
  if (s.wifi_detect !== '1') return;
  const seen = db.prepare(`SELECT e.*, n.first_seen FROM employees e JOIN net_seen n ON n.employee_id = e.id AND n.work_date = ?
    WHERE e.active = 1 AND NOT EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = e.id AND l.leave_date = ?)
    AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id = e.id AND a.work_date = ? AND a.check_in IS NOT NULL)`).all(date, date, date);
  for (const e0 of seen) {
    const e = withShift(e0);
    if (now < toMin(e.shift_start) + Number(s.remind_late) + 5 || now >= toMin(e.shift_end)) continue;
    if (!logged.run(e.id, date, 'net_seen').changes) continue;
    await sendPush(e.id, 'إنت بالشركة وما بصمت! 📶', 'موبايلك على وايفاي الشركة بس حضورك مو مسجّل. افتح البرنامج وبصم.');
    sendWebhook({ event: 'net_seen', employee_name: e.name, username: e.username, department: e.department || '', date, time: e.first_seen.slice(0, 5),
      text: `${e.name} ما بصم حضور، بس موبايله كان على وايفاي الشركة من الساعة ${e.first_seen.slice(0, 5)}. تگدر تعتمد حضوره من صفحة الإدارة.` });
  }
}

if (require.main === module) {
  if (ADMIN_PASSWORD === 'admin123') console.warn('⚠️ ADMIN_PASSWORD is the default (admin123). Set a strong one in .env');
  app.listen(PORT, () => console.log(`Attendance app running on http://localhost:${PORT}`));
  setInterval(() => reminderTick().catch((e) => console.error('reminder error', e)), 60 * 1000);
  // نمسح الجلسات المنتهية
  const purge = () => db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  purge(); setInterval(purge, 6 * 3600 * 1000);
}
module.exports = { app, db, distanceM, nowParts, reminderTick, netOf, loginLimiter, erpLimiter, report, payroll, activeEmployees, getSettings };
