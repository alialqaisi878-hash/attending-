// مساحة شركة وحدة: قاعدة بياناتها الخاصة وكل واجهات الموظف والمدير
// كل شركة إلها ملف SQLite منفصل، فبيانات الشركات ما تختلط أبد.
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const webpush = require('web-push');
const { hashPassword, checkPassword, loginLimiter, assertPublicUrl } = require('./util');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DEFAULT_TZ = 'Asia/Baghdad';

/**
 * @param {object} o
 * @param {string} o.slug       رمز الشركة في الرابط
 * @param {string} o.dbPath     ملف قاعدة بيانات الشركة
 * @param {() => object} o.company  يرجع سجل الشركة من القاعدة الرئيسية (الاسم، الحد الأقصى للموظفين، الاشتراك)
 * @param {string} [o.vapidPublic]
 */
function createTenant({ slug, dbPath, company = () => ({}), vapidPublic = '' }) {
const DB_PATH = dbPath;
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
    overtime_after TEXT NOT NULL DEFAULT '16:00', -- الساعة التي يبدأ عندها العمل الإضافي
    overtime_rate REAL NOT NULL DEFAULT 1.5,       -- مضاعف أجر ساعة العمل الإضافي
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
    in_offline INTEGER NOT NULL DEFAULT 0, in_synced_at TEXT,   -- تسجيل دون اتصال: وقت وصوله إلى الخادم
    out_offline INTEGER NOT NULL DEFAULT 0, out_synced_at TEXT,
    UNIQUE(employee_id, work_date)
  );
  CREATE TABLE IF NOT EXISTS leaves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    leave_date TEXT NOT NULL,
    note TEXT DEFAULT '',
    paid INTEGER NOT NULL DEFAULT 1,   -- 1 مدفوعة، 0 بخصم من الراتب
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
    overtime_after TEXT NOT NULL   -- يبدأ العمل الإضافي من هذه الساعة
  );
  CREATE TABLE IF NOT EXISTS adjustments (   -- السلف والمكافآت لكل موظف بكل شهر
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    month TEXT NOT NULL,
    advance REAL NOT NULL DEFAULT 0,
    bonus REAL NOT NULL DEFAULT 0,
    note TEXT DEFAULT '',
    PRIMARY KEY (employee_id, month)
  );
  CREATE TABLE IF NOT EXISTS sites (          -- مواقع العمل (للفنيين المتنقلين)
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    lat REAL NOT NULL, lng REAL NOT NULL,
    radius REAL NOT NULL DEFAULT 150,
    note TEXT DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS employee_sites (
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    site_id INTEGER NOT NULL REFERENCES sites(id),
    PRIMARY KEY (employee_id, site_id)
  );
  CREATE TABLE IF NOT EXISTS visits (         -- دخول الفني وخروجه من كل موقع مع التقرير
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    site_id INTEGER NOT NULL REFERENCES sites(id),
    work_date TEXT NOT NULL,
    arrived_at TEXT NOT NULL, arr_lat REAL, arr_lng REAL, arr_distance REAL, arr_offline INTEGER NOT NULL DEFAULT 0,
    left_at TEXT, left_date TEXT, left_lat REAL, left_lng REAL, left_distance REAL, left_offline INTEGER NOT NULL DEFAULT 0,
    report TEXT DEFAULT '',
    client_id TEXT UNIQUE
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
  for (const [c, def] of [['in_offline', 'INTEGER NOT NULL DEFAULT 0'], ['in_synced_at', 'TEXT'], ['out_offline', 'INTEGER NOT NULL DEFAULT 0'], ['out_synced_at', 'TEXT']]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE attendance ADD COLUMN ${c} ${def}`);
  }
  const ecols = db.prepare('PRAGMA table_info(employees)').all().map((c) => c.name);
  if (!ecols.includes('shift_id')) db.exec('ALTER TABLE employees ADD COLUMN shift_id INTEGER REFERENCES shifts(id)');
  if (!ecols.includes('device_id')) db.exec('ALTER TABLE employees ADD COLUMN device_id TEXT'); // الجهاز المربوط بالحساب
  if (!ecols.includes('device_at')) db.exec('ALTER TABLE employees ADD COLUMN device_at TEXT');
  if (!ecols.includes('leave_opening')) db.exec('ALTER TABLE employees ADD COLUMN leave_opening REAL NOT NULL DEFAULT 0'); // رصيد إجازات افتتاحي
  const lcols = db.prepare('PRAGMA table_info(leaves)').all().map((c) => c.name);
  // counts = 1 تنخصم من رصيد الموظف، 0 عطلة رسمية لكل الموظفين ما تنخصم
  if (!lcols.includes('counts')) db.exec('ALTER TABLE leaves ADD COLUMN counts INTEGER NOT NULL DEFAULT 1');
}
db.exec(`
  CREATE TABLE IF NOT EXISTS requests (       -- طلبات الموظف: إجازة أو سلفة، والمدير يوافق أو يرفض
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    kind TEXT NOT NULL,                       -- leave | advance
    from_date TEXT, to_date TEXT, amount REAL,
    note TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected | cancelled
    reply TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT
  );
  CREATE TABLE IF NOT EXISTS punch_photos (   -- صورة ذاتية مع كل تسجيل (تُحذف بعد 60 يومًا)
    employee_id INTEGER NOT NULL, work_date TEXT NOT NULL, action TEXT NOT NULL,
    photo TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (employee_id, work_date, action)
  );
  CREATE TABLE IF NOT EXISTS announcements (  -- تعاميم المدير للموظفين
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL, body TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
if (!db.prepare('SELECT COUNT(*) AS c FROM shifts').get().c) {
  db.prepare("INSERT INTO shifts(name, start, end, overtime_after) VALUES ('الدوام الصباحي 8:00 - 4:00', '08:00', '16:00', '16:00')").run();
}
const OFFLINE_MAX_DAYS = 7; // أقدم تسجيل دون اتصال مقبولة
const DEFAULT_SETTINGS = {
  company_name: 'اسم الشركة',
  currency: 'د.ع',          // العملة اللي تنكتب جنب المبالغ
  timezone: DEFAULT_TZ,     // المنطقة الزمنية للشركة
  brand_color: '#1f6feb',   // لون البرنامج
  admin_hash: '',           // باسورد مدير الشركة
  support_note: '',         // ملاحظة تطلع للموظف تحت تسجيل الدخول (مثلاً رقم الموارد البشرية)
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
  webhook_url: '',          // رابط Webhook: كل بصمة تنرسل له (n8n أو Zapier أو أي نظام)
  leave_monthly: '1',       // أيام الإجازة المدفوعة اللي تنضاف لرصيد كل موظف كل شهر
  leave_start_month: new Date().toLocaleDateString('en-CA', { timeZone: DEFAULT_TZ }).slice(0, 7), // من هالشهر يبدي احتساب الرصيد
  month_days: '26',         // اليومية = الراتب الشهري / هذا الرقم
  remind_before: '10',      // تنبيه قبل بداية الدوام بكم دقيقة
  remind_late: '15',        // تنبيه ثاني إذا ما بصم بعد بداية الدوام بكم دقيقة
  remind_out_after: '10',   // تنبيه الانصراف بعد نهاية الدوام بكم دقيقة
  require_selfie: '0',      // صورة سيلفي ويا كل بصمة
  summary_time: '',         // وقت ملخص اليوم للمدير (مثلاً 10:00)، فارغ = متوقف
  summary_phone: '',        // رقم واتساب المدير للملخص
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)').run(k, v);
}

// ---------- أدوات ----------
const tz = () => (db.prepare("SELECT value FROM settings WHERE key = 'timezone'").get() || {}).value || DEFAULT_TZ;
function nowParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz(), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` };
}
function getSettings() {
  return Object.fromEntries(db.prepare("SELECT key, value FROM settings WHERE key != 'logo'").all().map((r) => [r.key, r.value]));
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

// ---------- مواقع العمل ----------
const empSites = (empId) => db.prepare('SELECT s.* FROM sites s JOIN employee_sites es ON es.site_id = s.id WHERE es.employee_id = ? AND s.active = 1 ORDER BY s.name').all(empId);
const siteIds = (empId) => db.prepare('SELECT site_id FROM employee_sites WHERE employee_id = ?').all(empId).map((r) => r.site_id);
// أقرب موقع من مواقع الموظف لهذي النقطة
function nearestSite(sites, la, ln) {
  let best = null;
  for (const st of sites) { const d = distanceM(la, ln, st.lat, st.lng); if (!best || d < best.dist) best = { site: st, dist: d }; }
  return best;
}
const fmtDist = (m) => (m >= 1000 ? (m / 1000).toFixed(1) + ' كم' : Math.round(m) + ' متر');
function setEmpSites(empId, ids) {
  const valid = new Set(db.prepare('SELECT id FROM sites').all().map((r) => r.id));
  db.prepare('DELETE FROM employee_sites WHERE employee_id = ?').run(empId);
  const ins = db.prepare('INSERT OR IGNORE INTO employee_sites(employee_id, site_id) VALUES (?, ?)');
  for (const id of [].concat(ids || []).map(Number)) if (valid.has(id)) ins.run(empId, id);
}
function visitRow(v) {
  const mins = v.left_at ? Math.max(0, Math.round((new Date(`${v.left_date}T${v.left_at}Z`) - new Date(`${v.work_date}T${v.arrived_at}Z`)) / 60000)) : null;
  return { ...v, minutes: mins };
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
function dayInfo(emp, date, rec, leave, s, today) {
  emp = withShift(emp);
  const weekend = s.weekend_days.split(',').filter(Boolean).map(Number);
  const isWeekend = weekend.includes(new Date(date + 'T00:00:00Z').getUTCDay());
  const r = {
    work_date: date, check_in: rec?.check_in || null, check_out: rec?.check_out || null,
    in_lat: rec?.in_lat ?? null, in_lng: rec?.in_lng ?? null, out_lat: rec?.out_lat ?? null, out_lng: rec?.out_lng ?? null,
    worked_minutes: null, late_minutes: 0, overtime_minutes: 0, status: '', leave_note: leave?.note || '',
    in_offline: !!rec?.in_offline, in_synced_at: rec?.in_synced_at || null,
    out_offline: !!rec?.out_offline, out_synced_at: rec?.out_synced_at || null,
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
  return datesBetween(from, to).map((d) => dayInfo(emp, d, recs.get(d), leaves.get(d), s, today));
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
  const adj = db.prepare('SELECT * FROM adjustments WHERE employee_id = ? AND month = ?').get(emp.id, month) || { advance: 0, bonus: 0, note: '' };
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
  const gross = attendancePay - lateDeduction + overtimePay + Number(adj.bonus || 0);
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
  site_ids: siteIds(e.id),
}; };

// ---------- قفل الجهاز ----------
// يرجع رسالة خطأ إذا الجهاز مو مسموح لهذا الموظف، أو يربط الجهاز إذا الحساب بعده مو مربوط
function checkDevice(emp, deviceId) {
  if (getSettings().device_lock !== '1') return null;
  const dev = String(deviceId || '').trim();
  if (!/^[A-Za-z0-9-]{16,64}$/.test(dev)) return 'حدّث الصفحة وحاول مرة أخرى.';
  if (emp.device_id && emp.device_id !== dev) return 'هذا الحساب مرتبط بجهاز آخر. يجب أن يتم التسجيل من هاتفك الشخصي. إذا غيّرت هاتفك فراجع المدير.';
  const other = db.prepare('SELECT name FROM employees WHERE device_id = ? AND id != ? AND active = 1').get(dev, emp.id);
  if (other) return 'هذا الجهاز مسجّل لموظف آخر. يسجّل كل موظف من هاتفه فقط.';
  if (!emp.device_id) {
    db.prepare("UPDATE employees SET device_id = ?, device_at = datetime('now') WHERE id = ?").run(dev, emp.id);
    emp.device_id = dev;
  }
  return null;
}

// ---------- الجلسات ----------
function newSession(kind, employeeId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions(token, kind, employee_id, expires) VALUES (?, ?, ?, ?)')
    .run(token, kind, employeeId ?? null, Date.now() + 30 * 24 * 3600 * 1000);
  return token;
}
function auth(kind) {
  return (req, res, next) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
    if (!s || ![].concat(kind).includes(s.kind) || s.expires < Date.now()) return res.status(401).json({ error: 'سجّل دخول' });
    req.role = s.kind;
    if (kind === 'employee') {
      const emp = db.prepare('SELECT * FROM employees WHERE id = ? AND active = 1').get(s.employee_id);
      if (!emp) return res.status(401).json({ error: 'الحساب موقوف' });
      req.emp = emp;
    }
    req.token = token;
    next();
  };
}

// ---------- التطبيق ----------
const app = express.Router();
app.post('/api/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run((req.headers.authorization || '').replace('Bearer ', ''));
  res.json({ ok: true });
});

// ----- الموظف -----
app.post('/api/login', (req, res) => {
  const key = `${slug}:${req.ip}`;
  if (loginLimiter.blocked(key)) return res.status(429).json({ error: 'محاولات كثيرة. انتظر ربع ساعة ثم حاول مرة أخرى.' });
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
    location_required: !!(s.location_lat && s.location_lng), company_name: s.company_name, weekend_days: s.weekend_days,
    workplace: s.location_lat && s.location_lng ? { lat: Number(s.location_lat), lng: Number(s.location_lng), radius: Number(s.location_radius) } : null,
    sites: empSites(req.emp.id).map((x) => ({ id: x.id, name: x.name, lat: x.lat, lng: x.lng, radius: x.radius })),
    open_visit: (() => { const v = db.prepare('SELECT v.*, s.name AS site_name FROM visits v JOIN sites s ON s.id = v.site_id WHERE v.employee_id = ? AND v.left_at IS NULL ORDER BY v.id DESC').get(req.emp.id); return v ? visitRow(v) : null; })(),
    today_visits: db.prepare('SELECT v.*, s.name AS site_name FROM visits v JOIN sites s ON s.id = v.site_id WHERE v.employee_id = ? AND v.work_date = ? ORDER BY v.id').all(req.emp.id, date).map(visitRow),
    require_selfie: s.require_selfie === '1',
    announcements: recentAnnouncements(),
    requests_open: db.prepare("SELECT COUNT(*) n FROM requests WHERE employee_id = ? AND status = 'pending'").get(req.emp.id).n,
  });
});

app.get('/api/me/payslip', auth('employee'), (req, res) => {
  const month = MONTH_RE.test(req.query.month || '') ? req.query.month : nowParts().date.slice(0, 7);
  res.json({ employee: publicEmp(req.emp), company_name: getSettings().company_name, ...payroll(req.emp, month) });
});

app.post('/api/me/password', auth('employee'), (req, res) => {
  const { old_password, new_password } = req.body;
  if (!checkPassword(old_password || '', req.emp.password_hash)) return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' });
  if (String(new_password || '').length < 4) return res.status(400).json({ error: 'يجب ألا تقل كلمة المرور عن 4 أحرف' });
  db.prepare('UPDATE employees SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), req.emp.id);
  res.json({ ok: true });
});

// نرسل البصمة للرابط الخارجي (Webhook). ما ننتظره، وإذا فشل البصمة تبقى مسجّلة عادي
async function sendWebhook(payload, url = getSettings().webhook_url) {
  if (!url) return { skipped: true };
  try {
    await assertPublicUrl(url); // ما نسمح لشركة توصل لخدمات داخلية بالسيرفر
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    console.error('webhook failed:', e.message);
    return { ok: false, error: e.message };
  }
}
function punchPayload(emp, action, date, time, offline, syncedAt, dist) {
  const e = withShift(emp);
  const late = action === 'in' ? Math.max(0, toMin(time.slice(0, 5)) - toMin(e.shift_start)) : 0;
  const text = `${emp.name} سجّل ${action === 'in' ? 'حضوره' : 'انصرافه'} الساعة ${time.slice(0, 5)} بتاريخ ${date}`
    + (late ? ` (متأخر ${late} دقيقة)` : '') + (offline ? ' - تسجيل دون اتصال' : '');
  return {
    event: 'punch', employee_name: emp.name, username: emp.username, department: emp.department || '',
    action, action_ar: action === 'in' ? 'حضور' : 'انصراف', date, time: time.slice(0, 5),
    shift: `${e.shift_start} - ${e.shift_end}`, late_minutes: late, offline, synced_at: offline ? syncedAt : null,
    distance_m: dist == null ? null : Math.round(dist), text,
  };
}
// صورة السيلفي: JPEG صغيرة من الكاميرا (data URL). undefined = لا توجد صورة، false = صورة مو صالحة
function validPhoto(p) {
  if (p === undefined || p === null || p === '') return undefined;
  const v = String(p);
  if (!/^data:image\/(jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v) || v.length > 300 * 1024) return false;
  return v;
}
function savePhoto(employeeId, date, action, photo) {
  db.prepare('INSERT OR REPLACE INTO punch_photos(employee_id, work_date, action, photo) VALUES (?, ?, ?, ?)').run(employeeId, date, action, photo);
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
    if (isNaN(t)) return res.status(400).json({ error: 'وقت التسجيل غير صحيح' });
    if (t.getTime() > Date.now() + 2 * 60 * 1000) return res.status(400).json({ error: 'وقت التسجيل في المستقبل، تحقّق من ساعة الهاتف' });
    if (Date.now() - t.getTime() > OFFLINE_MAX_DAYS * 24 * 3600 * 1000) return res.status(400).json({ error: `التسجيل أقدم من ${OFFLINE_MAX_DAYS} أيام ولا يمكن قبوله` });
    if (queued || Date.now() - t.getTime() > 60 * 1000) { offline = true; when = t; }
  }
  const synced = nowParts();
  const syncedAt = `${synced.date} ${synced.time}`;
  const s = getSettings();
  const la = typeof lat === 'number' ? lat : null;
  const ln = typeof lng === 'number' ? lng : null;

  // التحقق من الموقع
  // المكان الرئيسي للشركة، وأي موقع عمل مربوط بالموظف (للفنيين)
  let dist = null;
  const spots = [];
  if (s.location_lat && s.location_lng) spots.push({ name: 'مكان العمل', lat: Number(s.location_lat), lng: Number(s.location_lng), radius: Number(s.location_radius) });
  for (const st of empSites(emp.id)) spots.push(st);
  if (spots.length && s.skip_location !== '1') {
    if (la == null || ln == null) return res.status(400).json({ error: 'يجب السماح بالوصول إلى الموقع الجغرافي لتتمكن من التسجيل' });
    const near = nearestSite(spots, la, ln);
    dist = near.dist;
    if (!spots.some((st) => distanceM(la, ln, st.lat, st.lng) <= st.radius)) {
      return res.status(403).json({ error: spots.length > 1
        ? `أنت بعيد عن كل مواقع العمل. أقرب موقع "${near.site.name}" على بعد ${fmtDist(dist)}.`
        : `أنت بعيد عن مكان العمل (${Math.round(dist)} متر). التسجيل مسموح داخل مكان العمل فقط.` });
    }
  }

  // سيلفي ويا البصمة (إذا المدير مفعّلها)
  const photo = validPhoto(req.body.photo);
  if (photo === false) return res.status(400).json({ error: 'الصورة غير صالحة أو كبيرة الحجم' });
  if (s.require_selfie === '1' && !photo && !queued) return res.status(400).json({ error: 'يجب التقاط صورة ذاتية مع التسجيل', selfie: true });
  const { date, time } = nowParts(when);
  const rec = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?').get(emp.id, date);
  const tag = offline ? ' (تسجيل دون اتصال)' : '';
  if (action === 'in') {
    if (rec && rec.check_in && queued) return res.json({ ok: true, duplicate: true, message: 'التسجيل موجود مسبقًا' });
    if (rec && rec.check_in) return res.status(400).json({ error: `سُجّل حضورك اليوم منذ الساعة ${rec.check_in.slice(0, 5)}` });
    if (rec) {
      db.prepare('UPDATE attendance SET check_in = ?, in_lat = ?, in_lng = ?, in_distance = ?, in_offline = ?, in_synced_at = ? WHERE id = ?')
        .run(time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null, rec.id);
    } else {
      db.prepare('INSERT INTO attendance(employee_id, work_date, check_in, in_lat, in_lng, in_distance, in_offline, in_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(emp.id, date, time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null);
    }
    if (photo) savePhoto(emp.id, date, 'in', photo);
    sendWebhook(punchPayload(emp, 'in', date, time, offline, syncedAt, dist));
    return res.json({ ok: true, message: `أهلاً ${emp.name}، تم تسجيل حضورك الساعة ${time.slice(0, 5)}${tag}` });
  }
  if (action === 'out') {
    if (!rec || !rec.check_in) return res.status(400).json({ error: 'يجب تسجيل الحضور أولًا' });
    if (rec.check_out && queued) return res.json({ ok: true, duplicate: true, message: 'التسجيل موجود مسبقًا' });
    if (rec.check_out) return res.status(400).json({ error: `سُجّل انصرافك اليوم الساعة ${rec.check_out.slice(0, 5)}` });
    if (time < rec.check_in) return res.status(400).json({ error: 'وقت الانصراف قبل وقت الحضور' });
    db.prepare('UPDATE attendance SET check_out = ?, out_lat = ?, out_lng = ?, out_distance = ?, out_offline = ?, out_synced_at = ? WHERE id = ?')
      .run(time, la, ln, dist, offline ? 1 : 0, offline ? syncedAt : null, rec.id);
    if (photo) savePhoto(emp.id, date, 'out', photo);
    sendWebhook(punchPayload(emp, 'out', date, time, offline, syncedAt, dist));
    return res.json({ ok: true, message: `مع السلامة ${emp.name}، تم تسجيل انصرافك الساعة ${time.slice(0, 5)}${tag}` });
  }
  res.status(400).json({ error: 'عملية غير معروفة' });
});

// ----- زيارات المواقع: وصلت / طلعت مع تقرير -----
app.post('/api/visit', auth('employee'), (req, res) => {
  const { action, lat, lng, offline_at, queued, report, client_id } = req.body;
  const emp = req.emp;
  const devErr = checkDevice(emp, req.headers['x-device-id']);
  if (devErr) return res.status(403).json({ error: devErr, device: true });
  const cid = client_id ? String(client_id).slice(0, 80) : null;
  if (cid && db.prepare('SELECT 1 FROM visits WHERE client_id = ?').get(cid)) return res.json({ ok: true, duplicate: true, message: 'مسجّلة مسبقاً' });
  let offline = false, when = new Date();
  if (offline_at !== undefined && offline_at !== null) {
    const t = new Date(Number(offline_at));
    if (isNaN(t)) return res.status(400).json({ error: 'الوقت غير صحيح' });
    if (t.getTime() > Date.now() + 2 * 60 * 1000) return res.status(400).json({ error: 'الوقت في المستقبل، تحقّق من ساعة الهاتف' });
    if (Date.now() - t.getTime() > OFFLINE_MAX_DAYS * 24 * 3600 * 1000) return res.status(400).json({ error: `أقدم من ${OFFLINE_MAX_DAYS} أيام ولا يمكن قبوله` });
    if (queued || Date.now() - t.getTime() > 60 * 1000) { offline = true; when = t; }
  }
  const la = typeof lat === 'number' ? lat : null, ln = typeof lng === 'number' ? lng : null;
  const demoLoc = getSettings().skip_location === '1'; // الشركة التجريبية: يشتغل من أي مكان
  if ((la == null || ln == null) && !demoLoc) return res.status(400).json({ error: 'يجب السماح بالوصول إلى الموقع الجغرافي' });
  const sites = empSites(emp.id);
  if (!sites.length) return res.status(400).json({ error: 'لا توجد مواقع عمل مخصصة لك. راجع المدير.' });
  const { date, time } = nowParts(when);
  const open = db.prepare('SELECT v.*, s.name AS site_name FROM visits v JOIN sites s ON s.id = v.site_id WHERE v.employee_id = ? AND v.left_at IS NULL ORDER BY v.id DESC').get(emp.id);
  const tag = offline ? ' (دون اتصال)' : '';
  if (action === 'arrive') {
    if (open) return res.status(400).json({ error: `يجب تسجيل خروجك من "${open.site_name}" أول` });
    const near = la == null ? { site: sites[0], dist: 0 } : nearestSite(sites, la, ln);
    if (demoLoc && near.dist > near.site.radius) { near.site = sites.find((x) => x.id === Number(req.body.site_id)) || near.site; }
    else if (near.dist > near.site.radius) return res.status(403).json({ error: `أنت لست داخل أي موقع. أقرب موقع "${near.site.name}" على بعد ${fmtDist(near.dist)}.` });
    db.prepare('INSERT INTO visits(employee_id, site_id, work_date, arrived_at, arr_lat, arr_lng, arr_distance, arr_offline, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(emp.id, near.site.id, date, time, la, ln, near.dist, offline ? 1 : 0, cid);
    sendWebhook({ event: 'site_arrive', employee_name: emp.name, username: emp.username, site: near.site.name, date, time: time.slice(0, 5), offline,
      text: `${emp.name} وصل إلى موقع "${near.site.name}" الساعة ${time.slice(0, 5)}` });
    return res.json({ ok: true, message: `وصلت إلى موقع "${near.site.name}" الساعة ${time.slice(0, 5)}${tag}` });
  }
  if (action === 'leave') {
    if (!open) return res.status(400).json({ error: 'لم تسجّل دخولك إلى أي موقع' });
    const rep = String(report || '').trim();
    if (rep.length < 3) return res.status(400).json({ error: 'اكتب تقريرًا موجزًا عن العمل الذي أنجزته' });
    if (rep.length > 3000) return res.status(400).json({ error: 'التقرير طويل جدًا' });
    if (`${date} ${time}` < `${open.work_date} ${open.arrived_at}`) return res.status(400).json({ error: 'وقت الخروج قبل وقت الوصول' });
    const st = sites.find((x) => x.id === open.site_id) || db.prepare('SELECT * FROM sites WHERE id = ?').get(open.site_id);
    const d = la == null ? null : distanceM(la, ln, st.lat, st.lng);
    db.prepare('UPDATE visits SET left_at = ?, left_date = ?, left_lat = ?, left_lng = ?, left_distance = ?, left_offline = ?, report = ? WHERE id = ?')
      .run(time, date, la, ln, d, offline ? 1 : 0, rep, open.id);
    const v = visitRow(db.prepare('SELECT * FROM visits WHERE id = ?').get(open.id));
    sendWebhook({ event: 'site_leave', employee_name: emp.name, username: emp.username, site: open.site_name, date, time: time.slice(0, 5), minutes: v.minutes, report: rep, offline,
      text: `${emp.name} غادر موقع "${open.site_name}" الساعة ${time.slice(0, 5)} بعد ${v.minutes} دقيقة. التقرير: ${rep}` });
    return res.json({ ok: true, message: `غادرت "${open.site_name}" الساعة ${time.slice(0, 5)}، بقيت ${v.minutes} دقيقة${tag}` });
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
  if (String(b.confirm || '').trim() !== 'تصفير') return res.status(400).json({ error: 'اكتب كلمة «تصفير» للتأكيد' });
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
    db.exec('DELETE FROM attendance; DELETE FROM leaves; DELETE FROM adjustments; DELETE FROM changes; DELETE FROM notif_log; DELETE FROM visits; DELETE FROM requests; DELETE FROM punch_photos; DELETE FROM announcements;');
    db.prepare("UPDATE settings SET value = ? WHERE key = 'leave_start_month'").run(nowParts().date.slice(0, 7)); // الرصيد يبدي من هالشهر
    if (b.unbind_devices) {
      db.exec("UPDATE employees SET device_id = NULL, device_at = NULL; DELETE FROM sessions WHERE kind = 'employee';");
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  logChange('admin', null, 'تصفير بيانات التجربة', null,
    `تسجيلات الحضور ${counts.attendance}، إجازات ${counts.leaves}، سلف/مكافآت ${counts.adjustments}${b.unbind_devices ? '، وفك ربط كل الأجهزة' : ''}`);
  res.json({ ok: true, ...counts, backup: backup ? path.basename(backup) : null });
});
app.post('/api/admin/webhook-test', admin, async (req, res) => {
  const url = String(req.body.url || getSettings().webhook_url || '').trim();
  if (!url) return res.status(400).json({ error: 'اكتب الرابط أولًا' });
  const { date, time } = nowParts();
  const payload = { event: 'test', employee_name: 'تجربة', username: 'test', action: 'in', action_ar: 'حضور', date, time: time.slice(0, 5),
    late_minutes: 0, offline: false, text: `رسالة تجريبية من نظام الحضور الساعة ${time.slice(0, 5)}` };
  const r = await sendWebhook(payload, url);
  if (r.ok) return res.json({ ok: true, status: r.status });
  res.status(400).json({ error: r.status ? `أعاد الرابط خطأ ${r.status}. تأكد أن الرابط صحيح ومفعّل.` : `تعذّر الوصول إلى الرابط: ${r.error}` });
});
app.get('/api/admin/changes', admin, (req, res) => {
  res.json(db.prepare('SELECT * FROM changes ORDER BY id DESC LIMIT 200').all());
}); // المدير أو المحاسب (قراءة الرواتب والتقارير والطباعة)
app.post('/api/admin/login', (req, res) => {
  const key = `${slug}:${req.ip}`;
  if (loginLimiter.blocked(key)) return res.status(429).json({ error: 'محاولات كثيرة. انتظر ربع ساعة ثم حاول مرة أخرى.' });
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
  if (!s.admin_hash || !checkPassword(pw, s.admin_hash)) { loginLimiter.fail(key); return res.status(401).json({ error: 'كلمة المرور غير صحيحة' }); }
  res.json({ token: newSession('admin'), role: 'admin' });
});
app.get('/api/admin/whoami', staff, (req, res) => {
  const c = company();
  const { date } = nowParts();
  const daysLeft = c.expires_at ? Math.round((new Date(c.expires_at + 'T00:00:00Z') - new Date(date + 'T00:00:00Z')) / 864e5) : null;
  res.json({ role: req.role, can_adjust: req.role === 'admin' || getSettings().accountant_adjust === '1',
    subscription: { expires_at: c.expires_at || null, days_left: daysLeft, max_employees: c.max_employees || 0,
      trial: !!c.trial, plan_name: c.plan_name || '', support_phone: c.support_phone || '',
      employees: db.prepare('SELECT COUNT(*) n FROM employees WHERE active = 1').get().n } });
});
// المدير يغيّر باسورده
app.post('/api/admin/password', admin, (req, res) => {
  const { old_password, new_password } = req.body || {};
  const s = getSettings();
  if (!checkPassword(old_password || '', s.admin_hash)) return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' });
  if (String(new_password || '').length < 8) return res.status(400).json({ error: 'يجب ألا تقل كلمة المرور الجديدة عن 8 أحرف' });
  setAdminPassword(new_password, req.token);
  res.json({ ok: true });
});

function validateEmployee(body, isNew) {
  const { username, name, password, salary, shift_start, shift_end, overtime_after, shift_id } = body;
  if (shift_id && !shiftById(Number(shift_id))) return 'الدوام غير موجود';
  if (isNew && (!username || !name || !password)) return 'اسم المستخدم والاسم وكلمة المرور مطلوبة';
  if (username !== undefined && !/^[A-Za-z0-9_.-]{2,30}$/.test(String(username))) return 'يجب أن يتكون اسم المستخدم من أحرف إنجليزية أو أرقام دون مسافات';
  if (password && String(password).length < 4) return 'يجب ألا تقل كلمة المرور عن 4 أحرف';
  for (const t of [shift_start, shift_end, overtime_after]) if (t !== undefined && !TIME_RE.test(t)) return 'صيغة الوقت غير صحيحة';
  if (salary !== undefined && !(Number(salary) >= 0)) return 'الراتب غير صحيح';
  if (body.leave_opening !== undefined && body.leave_opening !== '' && !Number.isFinite(Number(body.leave_opening))) return 'رصيد الإجازات غير صحيح';
  const ss = shift_start, se = shift_end;
  if (ss && se && toMin(se) <= toMin(ss)) return 'يجب أن تكون نهاية الدوام بعد بدايته';
  return null;
}

app.get('/api/admin/employees', staff, (req, res) => {
  res.json(db.prepare('SELECT * FROM employees ORDER BY active DESC, name').all().map(publicEmp));
});
function overLimit() {
  const max = Number(company().max_employees || 0);
  return max > 0 && db.prepare('SELECT COUNT(*) n FROM employees WHERE active = 1').get().n >= max
    ? `وصلت إلى الحد الأقصى ${company().trial ? 'في التجربة المجانية' : 'في باقتك'} (${max} موظف). ${company().trial ? 'فعّل باقة لإضافة مزيد من الموظفين' : 'أوقف موظفًا قديمًا أو قم بترقية الباقة'}${company().support_phone ? ': ' + company().support_phone : ''}.` : null;
}
app.post('/api/admin/employees', staff, (req, res) => {
  const b = req.body;
  const err = validateEmployee(b, true) || overLimit();
  if (err) return res.status(400).json({ error: err });
  try {
    db.prepare(`INSERT INTO employees(username, name, department, job_title, password_hash, salary, shift_start, shift_end, overtime_after, shift_id, leave_opening)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(b.username).trim(), b.name.trim(), (b.department || '').trim(), (b.job_title || '').trim(), hashPassword(b.password),
      Number(b.salary || 0), b.shift_start || '08:00', b.shift_end || '16:00', b.overtime_after || '16:00',
      b.shift_id ? Number(b.shift_id) : null, Number(b.leave_opening || 0));
    const created = db.prepare('SELECT * FROM employees WHERE username = ?').get(String(b.username).trim());
    if (Array.isArray(b.site_ids)) setEmpSites(created.id, b.site_ids);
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
  const err = validateEmployee({ ...b, shift_start: merged.shift_start, shift_end: merged.shift_end }, false)
    || (!emp.active && (b.active === 1 || b.active === true) ? overLimit() : null);
  if (err) return res.status(400).json({ error: err });
  db.prepare(`UPDATE employees SET name = ?, department = ?, job_title = ?, salary = ?, shift_start = ?, shift_end = ?,
    overtime_after = ?, shift_id = ?, leave_opening = ?, active = ?, password_hash = ? WHERE id = ?`).run(
    merged.name, merged.department ?? '', merged.job_title ?? '', Number(merged.salary), merged.shift_start, merged.shift_end,
    merged.overtime_after, merged.shift_id ?? null, Number(merged.leave_opening || 0), b.active === undefined ? emp.active : (b.active ? 1 : 0),
    b.password ? hashPassword(b.password) : emp.password_hash, emp.id);
  if (b.reset_device && req.role !== 'admin') return res.status(403).json({ error: 'فك ربط الجهاز للمدير فقط' });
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
    if (b.password) logChange(req.role, emp, 'كلمة المرور', null, 'تغيّر');
    if (b.reset_device) logChange(req.role, emp, 'فك ربط الجهاز', null, null);
  }
  if (Array.isArray(b.site_ids)) {
    const old = siteIds(emp.id).sort().join(',');
    setEmpSites(emp.id, b.site_ids);
    const now = siteIds(emp.id).sort().join(',');
    if (old !== now) logChange(req.role, emp, 'مواقع العمل', old || '—', now || '—');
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
  const photos = new Set(db.prepare('SELECT employee_id, work_date, action FROM punch_photos WHERE work_date BETWEEN ? AND ?').all(from, to)
    .map((p) => `${p.employee_id}|${p.work_date}|${p.action}`));
  for (const date of datesBetween(from, to)) {
    for (const [e, days] of byEmp) {
      const d = days.find((x) => x.work_date === date);
      rows.push({ ...d, employee_id: e.id, username: e.username, name: e.name, department: e.department,
        photo_in: photos.has(`${e.id}|${date}|in`), photo_out: photos.has(`${e.id}|${date}|out`) });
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
  const head = ['التاريخ', 'المستخدم', 'الاسم', 'القسم', 'الحضور', 'الانصراف', 'الحالة', 'دقائق التأخير', 'ساعات العمل', 'ساعات العمل الإضافي', 'تسجيل دون اتصال'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const h = (m) => (m == null ? '' : (m / 60).toFixed(2));
  const lines = rows.map((r) => [r.work_date, r.username, r.name, r.department, r.check_in || '', r.check_out || '', r.status,
    r.late_minutes, h(r.worked_minutes), h(r.overtime_minutes),
    [r.in_offline ? `حضور (وصلت ${r.in_synced_at})` : '', r.out_offline ? `انصراف (وصلت ${r.out_synced_at})` : ''].filter(Boolean).join(' / ')].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="attendance_${from}_${to}.csv"`);
  res.send('﻿' + [head.map(esc).join(','), ...lines].join('\n'));
});

// ----- مواقع العمل وزياراتها -----
function validSite(b) {
  if (!String(b.name || '').trim()) return 'اكتب اسم الموقع';
  const la = Number(b.lat), ln = Number(b.lng), r = Number(b.radius || 150);
  if (!isFinite(la) || !isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (la === 0 && ln === 0)) return 'حدد إحداثيات الموقع';
  if (!(r >= 20 && r <= 5000)) return 'يجب أن يكون نصف القطر بين 20 و5000 متر';
  return null;
}
app.get('/api/admin/sites', staff, (req, res) => {
  res.json(db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM employee_sites es JOIN employees e ON e.id = es.employee_id AND e.active = 1 WHERE es.site_id = s.id) AS employees
    FROM sites s ORDER BY s.active DESC, s.name`).all());
});
app.post('/api/admin/sites', admin, (req, res) => {
  const b = req.body, err = validSite(b);
  if (err) return res.status(400).json({ error: err });
  const r = db.prepare('INSERT INTO sites(name, lat, lng, radius, note) VALUES (?, ?, ?, ?, ?)').run(String(b.name).trim().slice(0, 120), Number(b.lat), Number(b.lng), Number(b.radius || 150), String(b.note || '').slice(0, 300));
  const id = Number(r.lastInsertRowid);
  if (Array.isArray(b.employee_ids)) for (const e of b.employee_ids.map(Number)) db.prepare('INSERT OR IGNORE INTO employee_sites(employee_id, site_id) SELECT id, ? FROM employees WHERE id = ?').run(id, e);
  res.json({ ok: true, id });
});
app.put('/api/admin/sites/:id', admin, (req, res) => {
  const st = db.prepare('SELECT * FROM sites WHERE id = ?').get(Number(req.params.id));
  if (!st) return res.status(404).json({ error: 'الموقع غير موجود' });
  const b = { ...st, ...req.body }, err = validSite(b);
  if (err) return res.status(400).json({ error: err });
  db.prepare('UPDATE sites SET name = ?, lat = ?, lng = ?, radius = ?, note = ?, active = ? WHERE id = ?')
    .run(String(b.name).trim().slice(0, 120), Number(b.lat), Number(b.lng), Number(b.radius), String(b.note || '').slice(0, 300), b.active ? 1 : 0, st.id);
  if (Array.isArray(req.body.employee_ids)) {
    db.prepare('DELETE FROM employee_sites WHERE site_id = ?').run(st.id);
    for (const e of req.body.employee_ids.map(Number)) db.prepare('INSERT OR IGNORE INTO employee_sites(employee_id, site_id) SELECT id, ? FROM employees WHERE id = ?').run(st.id, e);
  }
  res.json({ ok: true });
});
app.get('/api/admin/sites/:id/employees', staff, (req, res) => {
  res.json(db.prepare('SELECT employee_id FROM employee_sites WHERE site_id = ?').all(Number(req.params.id)).map((r) => r.employee_id));
});
function visitsReport(q) {
  const where = ['v.work_date BETWEEN ? AND ?'], args = [q.from, q.to];
  if (q.employee_id) { where.push('v.employee_id = ?'); args.push(Number(q.employee_id)); }
  if (q.site_id) { where.push('v.site_id = ?'); args.push(Number(q.site_id)); }
  return db.prepare(`SELECT v.*, s.name AS site_name, e.name AS employee_name, e.username, e.department FROM visits v
    JOIN sites s ON s.id = v.site_id JOIN employees e ON e.id = v.employee_id WHERE ${where.join(' AND ')} ORDER BY v.work_date DESC, v.arrived_at DESC`).all(...args).map(visitRow);
}
app.get('/api/admin/visits', staff, (req, res) => {
  const { from, to } = req.query;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) return res.status(400).json({ error: 'حدد فترة صحيحة' });
  const rows = visitsReport(req.query);
  const now = db.prepare(`SELECT v.*, s.name AS site_name, e.name AS employee_name FROM visits v JOIN sites s ON s.id = v.site_id JOIN employees e ON e.id = v.employee_id
    WHERE v.left_at IS NULL AND e.active = 1 ORDER BY v.arrived_at`).all();
  res.json({ rows, now, total_minutes: rows.reduce((a, r) => a + (r.minutes || 0), 0) });
});
app.get('/api/admin/visits.csv', staff, (req, res) => {
  const { from, to } = req.query;
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) return res.status(400).send('bad range');
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['التاريخ', 'الموظف', 'القسم', 'الموقع', 'وقت الوصول', 'وقت الخروج', 'المدة (دقيقة)', 'التقرير', 'دون اتصال', 'بُعد الخروج عن الموقع (متر)'];
  const lines = visitsReport(req.query).map((r) => [r.work_date, r.employee_name, r.department, r.site_name, r.arrived_at.slice(0, 5), r.left_at ? r.left_at.slice(0, 5) : 'لا يزال في الموقع',
    r.minutes ?? '', r.report, [r.arr_offline ? 'الوصول' : '', r.left_offline ? 'الخروج' : ''].filter(Boolean).join(' / '), r.left_distance == null ? '' : Math.round(r.left_distance)].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="visits_${from}_${to}.csv"`);
  res.send('\ufeff' + [head.map(esc).join(','), ...lines].join('\n'));
});

// الرواتب
function payrollList(month) {
  const rows = activeEmployees().map((e) => ({ employee: publicEmp(e), summary: payroll(e, month).summary }));
  const sum = (k) => rows.reduce((a, r) => a + (r.summary[k] || 0), 0);
  const totals = Object.fromEntries(['base_salary', 'attendance_pay', 'late_deduction', 'overtime_pay', 'bonus', 'gross_salary', 'advance', 'net_salary',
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
    'مجموع التأخير (دقيقة)', 'التأخير بعد السماحية (دقيقة)', 'الإضافي (دقيقة)', 'راتب أيام الحضور', 'خصم التأخير', 'مبلغ الإضافي', 'المكافآت',
    'إجمالي الراتب المستحق (قبل السلف)', 'السلف (تُستقطع)', 'صافي الراتب (المبلغ المدفوع)', 'ملاحظات'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = rows.map(({ employee: e, summary: s }) => [e.name, e.department, s.base_salary, e.shift_name, s.daily_rate, s.present_days, s.absent_days,
    s.paid_leave_days, s.unpaid_leave_days, s.late_minutes, s.late_after_allowance, s.overtime_minutes, s.attendance_pay, s.late_deduction,
    s.overtime_pay, s.bonus, s.gross_salary, s.advance, s.net_salary, s.adjustment_note].map(esc).join(','));
  lines.push(['المجموع', '', totals.base_salary, '', '', totals.present_days, totals.absent_days, totals.paid_leave_days, '', '', totals.late_after_allowance,
    totals.overtime_minutes, totals.attendance_pay, totals.late_deduction, totals.overtime_pay, totals.bonus, totals.gross_salary, totals.advance, totals.net_salary, '']
    .map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payroll_${month}.csv"`);
  res.send('\uFEFF' + [head.map(esc).join(','), ...lines].join('\n'));
});
// السلف والمكافآت
app.put('/api/admin/adjustments', staff, (req, res) => {
  if (req.role !== 'admin' && getSettings().accountant_adjust !== '1') return res.status(403).json({ error: 'المكافآت والسلف يدخلها المدير فقط' });
  const { employee_id, month, advance, bonus, note } = req.body;
  if (!MONTH_RE.test(month || '')) return res.status(400).json({ error: 'حدد الشهر' });
  if (!db.prepare('SELECT id FROM employees WHERE id = ?').get(Number(employee_id))) return res.status(400).json({ error: 'الموظف غير موجود' });
  if (!(Number(advance || 0) >= 0) || !(Number(bonus || 0) >= 0)) return res.status(400).json({ error: 'المبلغ غير صحيح' });
  {
    const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(employee_id));
    const old = db.prepare('SELECT * FROM adjustments WHERE employee_id = ? AND month = ?').get(emp.id, month) || { advance: 0, bonus: 0 };
    if (Number(old.bonus) !== Number(bonus || 0)) logChange(req.role, emp, `مكافأة ${month}`, old.bonus, Number(bonus || 0));
    if (Number(old.advance) !== Number(advance || 0)) logChange(req.role, emp, `سلفة ${month}`, old.advance, Number(advance || 0));
  }
  db.prepare(`INSERT INTO adjustments(employee_id, month, advance, bonus, note) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, month) DO UPDATE SET advance = excluded.advance, bonus = excluded.bonus, note = excluded.note`)
    .run(Number(employee_id), month, Number(advance || 0), Number(bonus || 0), String(note || '').trim());
  res.json({ ok: true });
});
// الدوامات
const validShift = (b) => {
  if (!String(b.name || '').trim()) return 'اكتب اسم الدوام';
  for (const t of [b.start, b.end, b.overtime_after]) if (!TIME_RE.test(t || '')) return 'صيغة الوقت غير صحيحة';
  if (toMin(b.end) <= toMin(b.start)) return 'يجب أن تكون نهاية الدوام بعد بدايته';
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
  if (used) return res.status(400).json({ error: `الدوام مستخدم لـ ${used} موظف، غيّر دوامهم أولًا` });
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
  if (employee_id !== 'all' && !db.prepare('SELECT id FROM employees WHERE id = ?').get(ids[0])) return res.status(400).json({ error: 'اختر الموظف' });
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

// ----- طلبات الموظفين: إجازة أو سلفة -----
const REQ_KIND = { leave: 'إجازة', advance: 'سلفة' };
const reqRow = (r) => ({ ...r, kind_ar: REQ_KIND[r.kind] || r.kind, days: r.kind === 'leave' && r.from_date ? datesBetween(r.from_date, r.to_date || r.from_date).length : null });
app.get('/api/me/requests', auth('employee'), (req, res) => {
  res.json(db.prepare('SELECT * FROM requests WHERE employee_id = ? ORDER BY id DESC LIMIT 30').all(req.emp.id).map(reqRow));
});
app.post('/api/me/requests', auth('employee'), (req, res) => {
  const b = req.body || {};
  const note = String(b.note || '').trim().slice(0, 300);
  if (db.prepare("SELECT COUNT(*) n FROM requests WHERE employee_id = ? AND status = 'pending'").get(req.emp.id).n >= 5) {
    return res.status(400).json({ error: 'لديك 5 طلبات بانتظار رد المدير. انتظر الرد أولًا.' });
  }
  const { date } = nowParts();
  if (b.kind === 'leave') {
    const from = b.from, to = b.to || b.from;
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to) || from > to) return res.status(400).json({ error: 'حدد تاريخ الإجازة' });
    if (datesBetween(from, to).length > 30) return res.status(400).json({ error: 'الإجازة أطول من 30 يومًا' });
    if (from < datesBetween('2000-01-01', date).slice(-31)[0]) return res.status(400).json({ error: 'التاريخ قديم' });
    const r = db.prepare("INSERT INTO requests(employee_id, kind, from_date, to_date, note) VALUES (?, 'leave', ?, ?, ?)").run(req.emp.id, from, to, note);
    return res.json({ ok: true, id: Number(r.lastInsertRowid) });
  }
  if (b.kind === 'advance') {
    const amount = Math.round(Number(b.amount));
    if (!(amount > 0 && amount < 1e9)) return res.status(400).json({ error: 'اكتب مبلغ السلفة' });
    const r = db.prepare("INSERT INTO requests(employee_id, kind, amount, note) VALUES (?, 'advance', ?, ?)").run(req.emp.id, amount, note);
    return res.json({ ok: true, id: Number(r.lastInsertRowid) });
  }
  res.status(400).json({ error: 'نوع الطلب غير معروف' });
});
app.delete('/api/me/requests/:id', auth('employee'), (req, res) => {
  const r = db.prepare("UPDATE requests SET status = 'cancelled', decided_at = datetime('now') WHERE id = ? AND employee_id = ? AND status = 'pending'").run(Number(req.params.id), req.emp.id);
  if (!r.changes) return res.status(400).json({ error: 'لا يمكن إلغاء الطلب' });
  res.json({ ok: true });
});
app.get('/api/admin/requests', admin, (req, res) => {
  const st = ['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : null;
  res.json(db.prepare(`SELECT r.*, e.name, e.department FROM requests r JOIN employees e ON e.id = r.employee_id
    ${st ? 'WHERE r.status = ?' : ''} ORDER BY r.status = 'pending' DESC, r.id DESC LIMIT 200`).all(...(st ? [st] : [])).map(reqRow));
});
app.post('/api/admin/requests/:id', admin, async (req, res) => {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'الطلب غير موجود' });
  if (r.status !== 'pending') return res.status(400).json({ error: 'تم الرد على هذا الطلب مسبقًا' });
  const approve = req.body.decision === 'approve';
  if (!approve && req.body.decision !== 'reject') return res.status(400).json({ error: 'اختر الموافقة أو الرفض' });
  const reply = String(req.body.reply || '').trim().slice(0, 300);
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(r.employee_id);
  if (approve && r.kind === 'leave') {
    const ins = db.prepare('INSERT OR IGNORE INTO leaves(employee_id, leave_date, note, paid, counts) VALUES (?, ?, ?, 1, 1)');
    for (const d of datesBetween(r.from_date, r.to_date || r.from_date)) ins.run(r.employee_id, d, r.note || 'طلب من التطبيق');
  }
  if (approve && r.kind === 'advance') {
    const month = nowParts().date.slice(0, 7);
    const old = db.prepare('SELECT * FROM adjustments WHERE employee_id = ? AND month = ?').get(r.employee_id, month) || { advance: 0 };
    db.prepare(`INSERT INTO adjustments(employee_id, month, advance, bonus, note) VALUES (?, ?, ?, 0, '')
      ON CONFLICT(employee_id, month) DO UPDATE SET advance = advance + excluded.advance`).run(r.employee_id, month, r.amount);
    logChange(req.role, emp, `سلفة ${month} (طلب من التطبيق)`, old.advance, Number(old.advance) + Number(r.amount));
  }
  db.prepare("UPDATE requests SET status = ?, reply = ?, decided_at = datetime('now') WHERE id = ?").run(approve ? 'approved' : 'rejected', reply, r.id);
  const what = r.kind === 'leave' ? `إجازتك (${r.from_date}${r.to_date && r.to_date !== r.from_date ? ' حتى ' + r.to_date : ''})` : `سلفتك (${Number(r.amount).toLocaleString('en')})`;
  sendPush(r.employee_id, approve ? `تمت الموافقة على ${what} ✅` : `لم تتم الموافقة على ${what}`, reply || (approve ? 'افتح التطبيق للتفاصيل.' : 'راجع المدير للتفاصيل.')).catch(() => {});
  res.json({ ok: true });
});
app.get('/api/admin/badges', staff, (req, res) => {
  res.json({ requests: req.role === 'admin' ? db.prepare("SELECT COUNT(*) n FROM requests WHERE status = 'pending'").get().n : 0 });
});

// ----- صورة السيلفي -----
app.get('/api/admin/photo', staff, (req, res) => {
  const p = db.prepare('SELECT photo FROM punch_photos WHERE employee_id = ? AND work_date = ? AND action = ?').get(Number(req.query.employee_id), String(req.query.date || ''), req.query.action === 'out' ? 'out' : 'in');
  const m = /^data:([^;]+);base64,(.*)$/.exec(p?.photo || '');
  if (!m) return res.status(404).json({ error: 'لا توجد صورة' });
  res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'private, max-age=3600');
  res.send(Buffer.from(m[2], 'base64'));
});

// ----- خريطة الموظفين: آخر مكان بصم أو سجّل زيارة منه اليوم -----
app.get('/api/admin/map', staff, (req, res) => {
  const { date } = nowParts();
  const s = getSettings();
  const out = [];
  for (const e of activeEmployees()) {
    const pts = [];
    const a = db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND work_date = ?').get(e.id, date);
    if (a?.check_in && a.in_lat != null) pts.push({ time: a.check_in, lat: a.in_lat, lng: a.in_lng, what: 'تسجيل حضور' });
    if (a?.check_out && a.out_lat != null) pts.push({ time: a.check_out, lat: a.out_lat, lng: a.out_lng, what: 'تسجيل انصراف' });
    for (const v of db.prepare('SELECT v.*, st.name AS site_name FROM visits v JOIN sites st ON st.id = v.site_id WHERE v.employee_id = ? AND v.work_date = ?').all(e.id, date)) {
      if (v.arr_lat != null) pts.push({ time: v.arrived_at, lat: v.arr_lat, lng: v.arr_lng, what: `وصل ${v.site_name}` });
      if (v.left_at && v.left_lat != null && v.left_date === date) pts.push({ time: v.left_at, lat: v.left_lat, lng: v.left_lng, what: `غادر ${v.site_name}` });
    }
    pts.sort((x, y) => (x.time < y.time ? -1 : 1));
    const last = pts[pts.length - 1];
    const state = !a?.check_in ? 'absent' : a.check_out ? 'out' : 'in';
    out.push({ id: e.id, name: e.name, department: e.department, state, last: last || null, trail: pts });
  }
  res.json({ date, employees: out,
    sites: db.prepare('SELECT id, name, lat, lng, radius FROM sites WHERE active = 1').all(),
    workplace: s.location_lat && s.location_lng ? { lat: Number(s.location_lat), lng: Number(s.location_lng), radius: Number(s.location_radius) } : null });
});

// ----- ملخص اليوم للمدير -----
function dailySummary(date = nowParts().date) {
  const rows = report(date, date);
  const s = getSettings();
  const present = rows.filter((r) => r.check_in);
  const late = present.filter((r) => r.late_minutes > 0);
  const leave = rows.filter((r) => !r.check_in && String(r.status).startsWith('إجازة'));
  const absent = rows.filter((r) => !r.check_in && (r.status === 'غائب' || r.status === 'لم يسجّل بعد'));
  const atSites = db.prepare(`SELECT e.name, st.name AS site FROM visits v JOIN employees e ON e.id = v.employee_id JOIN sites st ON st.id = v.site_id
    WHERE v.left_at IS NULL AND e.active = 1`).all();
  const pending = db.prepare("SELECT COUNT(*) n FROM requests WHERE status = 'pending'").get().n;
  const names = (a, f = (r) => r.name) => a.map(f).join('، ');
  const lines = [`📋 ملخص ${s.company_name} - ${date}`, '',
    `✅ حاضرين: ${present.length} من ${rows.length}`];
  if (late.length) lines.push(`⏰ متأخرين (${late.length}): ${names(late, (r) => `${r.name} ${r.late_minutes} د`)}`);
  if (absent.length) lines.push(`❌ لم يسجّلوا (${absent.length}): ${names(absent)}`);
  if (leave.length) lines.push(`🌴 إجازة (${leave.length}): ${names(leave)}`);
  if (atSites.length) lines.push(`📍 في المواقع الآن: ${names(atSites, (r) => `${r.name} (${r.site})`)}`);
  if (pending) lines.push(`📝 طلبات بانتظار ردك: ${pending}`);
  return { date, text: lines.join('\n'), present: present.length, total: rows.length, late: late.length, absent: absent.length, leave: leave.length, pending };
}
app.get('/api/admin/summary', staff, (req, res) => {
  const s = getSettings();
  res.json({ ...dailySummary(), phone: s.summary_phone, time: s.summary_time });
});

// ----- التعاميم -----
const recentAnnouncements = () => db.prepare("SELECT * FROM announcements WHERE created_at >= datetime('now', '-60 day') ORDER BY id DESC LIMIT 20").all();
app.get('/api/admin/announcements', staff, (req, res) => res.json(db.prepare('SELECT * FROM announcements ORDER BY id DESC LIMIT 100').all()));
app.post('/api/admin/announcements', admin, async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  const body = String(req.body.body || '').trim().slice(0, 2000);
  if (!title) return res.status(400).json({ error: 'اكتب عنوان التعميم' });
  const r = db.prepare('INSERT INTO announcements(title, body) VALUES (?, ?)').run(title, body);
  const subs = db.prepare('SELECT DISTINCT p.employee_id FROM push_subs p JOIN employees e ON e.id = p.employee_id AND e.active = 1').all();
  Promise.all(subs.map((x) => sendPush(x.employee_id, '📢 ' + title, body.slice(0, 140) || 'تعميم جديد من الإدارة'))).catch(() => {});
  res.json({ ok: true, id: Number(r.lastInsertRowid), notified: subs.length });
});
app.delete('/api/admin/announcements/:id', admin, (req, res) => {
  db.prepare('DELETE FROM announcements WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// الإعدادات
app.get('/api/admin/settings', staff, (req, res) => {
  const s = getSettings(); delete s.accountant_hash; delete s.admin_hash;
  s.has_logo = !!db.prepare("SELECT 1 FROM settings WHERE key = 'logo' AND value != ''").get();
  if (req.role !== 'admin') delete s.webhook_url;
  s.accountant_has_password = !!getSettings().accountant_hash;
  res.json(s);
});
app.put('/api/admin/settings', admin, (req, res) => {
  const b = req.body;
  const s = { ...getSettings() };
  if (b.company_name !== undefined) {
    const n = String(b.company_name).trim();
    if (!n || n.length > 80) return res.status(400).json({ error: 'اكتب اسم الشركة' });
    s.company_name = n;
  }
  if (b.currency !== undefined) {
    const c = String(b.currency).trim();
    if (!c || c.length > 10) return res.status(400).json({ error: 'العملة غير صحيحة' });
    s.currency = c;
  }
  if (b.timezone !== undefined) {
    try { new Intl.DateTimeFormat('en', { timeZone: String(b.timezone) }); } catch (e) { return res.status(400).json({ error: 'المنطقة الزمنية غير صحيحة' }); }
    s.timezone = String(b.timezone);
  }
  if (b.brand_color !== undefined) {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(b.brand_color))) return res.status(400).json({ error: 'اللون غير صحيح' });
    s.brand_color = String(b.brand_color);
  }
  if (b.support_note !== undefined) s.support_note = String(b.support_note).trim().slice(0, 200);
  if (b.logo !== undefined) {
    const l = String(b.logo || '');
    if (l && !/^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(l)) return res.status(400).json({ error: 'يجب أن يكون الشعار صورة PNG أو JPG أو SVG' });
    if (l.length > 400 * 1024) return res.status(400).json({ error: 'الشعار كبير، يجب أن يكون أقل من 300 كيلوبايت' });
    db.prepare("INSERT INTO settings(key, value) VALUES ('logo', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(l);
  }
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
  if (b.require_selfie !== undefined) s.require_selfie = b.require_selfie ? '1' : '0';
  if (b.summary_time !== undefined) {
    if (b.summary_time && !TIME_RE.test(b.summary_time)) return res.status(400).json({ error: 'وقت الملخص غير صحيح' });
    s.summary_time = b.summary_time || '';
  }
  if (b.summary_phone !== undefined) {
    const ph = String(b.summary_phone).replace(/[^0-9+]/g, '');
    if (ph && !/^\+?[0-9]{7,15}$/.test(ph)) return res.status(400).json({ error: 'رقم الواتساب غير صحيح' });
    s.summary_phone = ph;
  }
  if (b.webhook_url !== undefined) {
    const u = String(b.webhook_url).trim();
    if (u && !/^https?:\/\/[^\s]+$/.test(u)) return res.status(400).json({ error: 'يجب أن يبدأ الرابط بـ http:// أو https://' });
    s.webhook_url = u;
  }
  if (b.leave_monthly !== undefined) {
    if (!(Number(b.leave_monthly) >= 0 && Number(b.leave_monthly) <= 10)) return res.status(400).json({ error: 'أيام الإجازة في الشهر غير صحيحة' });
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
    if (u && (!/^[A-Za-z0-9_.-]{3,30}$/.test(u) || u === 'admin')) return res.status(400).json({ error: 'اسم مستخدم المحاسب: أحرف إنجليزية وأرقام، 3 أحرف أو أكثر' });
    if (u !== s.accountant_user) resetAccountant = true;
    s.accountant_user = u;
    if (!u) s.accountant_hash = '';
  }
  if (b.accountant_password) {
    if (String(b.accountant_password).length < 6) return res.status(400).json({ error: 'يجب ألا تقل كلمة مرور المحاسب عن 6 أحرف' });
    s.accountant_hash = hashPassword(String(b.accountant_password)); resetAccountant = true;
  }
  if (s.accountant_user && !s.accountant_hash) return res.status(400).json({ error: 'اكتب كلمة مرور للمحاسب' });
  if (b.location_radius !== undefined) {
    if (!(Number(b.location_radius) >= 10)) return res.status(400).json({ error: 'يجب ألا يقل نصف القطر عن 10 أمتار' });
    s.location_radius = String(Number(b.location_radius));
  }
  const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const k of Object.keys(DEFAULT_SETTINGS)) up.run(s[k], k);
  if (resetAccountant) db.prepare("DELETE FROM sessions WHERE kind = 'accountant'").run();
  res.json({ ok: true });
});

// ---------- معلومات عامة للشركة (بدون دخول): الاسم والشعار واللون ----------
function publicInfo() {
  const s = getSettings();
  return { slug, company_name: s.company_name, currency: s.currency, timezone: s.timezone, brand_color: s.brand_color,
    support_note: s.support_note, has_logo: !!db.prepare("SELECT 1 FROM settings WHERE key = 'logo' AND value != ''").get() };
}
app.get('/api/info', (req, res) => res.json(publicInfo()));
app.get('/logo', (req, res) => {
  const l = (db.prepare("SELECT value FROM settings WHERE key = 'logo'").get() || {}).value;
  const m = /^data:([^;]+);base64,(.*)$/.exec(l || '');
  if (!m) return res.redirect(302, 'icon.svg');
  res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"); // صورة بس، بدون سكربتات
  res.send(Buffer.from(m[2], 'base64'));
});
// QR كود الشركة: الموظف يصوّره من التطبيق حتى ينضم لشركته
app.get('/qr.svg', async (req, res) => {
  const host = `${req.protocol}://${req.get('host')}`;
  const svg = await require('qrcode').toString(`${host}/${slug}/`, { type: 'svg', margin: 1, width: 240 });
  res.setHeader('Content-Type', 'image/svg+xml'); res.send(svg);
});
// ملف التطبيق: كل شركة تنزل على التلفون باسمها وشعارها
app.get('/manifest.json', (req, res) => {
  const i = publicInfo();
  res.json({
    name: i.company_name, short_name: i.company_name.slice(0, 12), id: `/${slug}/`, start_url: `/${slug}/`, scope: `/${slug}/`,
    display: 'standalone', dir: 'rtl', lang: 'ar', background_color: '#f4f6f9', theme_color: i.brand_color,
    icons: i.has_logo ? [{ src: `/${slug}/logo`, sizes: 'any', purpose: 'any' }] : [{ src: `/${slug}/icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  });
});
// الصفحات ملفات ثابتة مشتركة بين كل الشركات
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

// ---------- الإشعارات ----------
app.get('/api/push/key', (req, res) => res.json({ key: vapidPublic }));
app.post('/api/me/push', auth('employee'), async (req, res) => {
  const sub = req.body.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return res.status(400).json({ error: 'اشتراك غير صالح' });
  db.prepare('INSERT OR REPLACE INTO push_subs(employee_id, endpoint, data) VALUES (?, ?, ?)')
    .run(req.emp.id, sub.endpoint, JSON.stringify(sub));
  await sendPush(req.emp.id, 'تم تفعيل التنبيهات ✅', 'سنذكّرك بالتسجيل قبل بداية الدوام وبعد نهايته.');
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
      await webpush.sendNotification(JSON.parse(s.data), JSON.stringify({ title, body, url: `/${slug}/` }), { TTL: 3600 });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id = ?').run(s.id);
    }
  }
  return sent;
}

// يفحص كل دقيقة منو يحتاج تذكير
async function reminderTick() {
  const s = getSettings();
  const { date, time } = nowParts();
  const now = toMin(time);
  const weekend = s.weekend_days.split(',').filter(Boolean).map(Number);
  if (weekend.includes(new Date(date + 'T00:00:00Z').getUTCDay())) return;
  const logged0 = db.prepare('INSERT OR IGNORE INTO notif_log(employee_id, work_date, kind) VALUES (0, ?, ?)');
  // صور السيلفي تنمسح بعد 60 يوم (مرة باليوم)
  if (logged0.run(date, 'photo_cleanup').changes) db.prepare("DELETE FROM punch_photos WHERE created_at < datetime('now', '-60 day')").run();
  // ملخص اليوم: ينرسل للـ Webhook (n8n أو واتساب) مرة باليوم بالوقت المحدد
  if (s.summary_time && TIME_RE.test(s.summary_time) && now >= toMin(s.summary_time) && logged0.run(date, 'summary').changes) {
    const sum = dailySummary(date);
    sendWebhook({ event: 'daily_summary', phone: s.summary_phone, ...sum });
  }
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
      jobs.push(['in_before', 'لا تنسَ تسجيل الحضور ⏰', `يبدأ دوامك الساعة ${e.shift_start}`]);
    }
    if (!rec?.check_in && now >= start + Number(s.remind_late) && now < end) {
      jobs.push(['in_late', 'لم يُسجَّل حضورك حتى الآن ⚠️', 'إذا كنت في العمل، افتح التطبيق وسجّل حضورك.']);
    }
    if (rec?.check_in && !rec.check_out && now >= end + Number(s.remind_out_after) && now < 24 * 60) {
      jobs.push(['out', 'لا تنسَ تسجيل الانصراف 👋', `انتهى دوامك الساعة ${e.shift_end}`]);
    }
    for (const [kind, title, body] of jobs) {
      if (logged.run(e.id, date, kind).changes) await sendPush(e.id, title, body);
    }
  }
}

// تعيين باسورد المدير (من لوحة صاحب البرنامج أو من المدير نفسه). يطلّع كل جلسات المدير القديمة.
function setAdminPassword(pw, keepToken) {
  db.prepare("UPDATE settings SET value = ? WHERE key = 'admin_hash'").run(hashPassword(String(pw)));
  db.prepare("DELETE FROM sessions WHERE kind = 'admin' AND token != ?").run(keepToken || '');
}
// إحصائيات للوحة صاحب البرنامج
function stats() {
  const one = (q) => db.prepare(q).get();
  return {
    company_name: getSettings().company_name,
    employees: one('SELECT COUNT(*) n FROM employees WHERE active = 1').n,
    last_punch: (one('SELECT MAX(work_date) d FROM attendance') || {}).d || null,
    punches_30d: one("SELECT COUNT(*) n FROM attendance WHERE work_date >= date('now', '-30 day')").n,
  };
}
// جلسة مدير من لوحة صاحب البرنامج (للدعم الفني)
const supportSession = () => newSession('admin');
const isAdminToken = (token) => { const x = db.prepare("SELECT * FROM sessions WHERE token = ? AND kind = 'admin'").get(String(token || '')); return !!x && x.expires >= Date.now(); };
const employeeSession = (username) => { const e = db.prepare('SELECT id FROM employees WHERE username = ? AND active = 1').get(username); return e ? newSession('employee', e.id) : null; };
function backup(file) { db.exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`); }
function close() { try { db.close(); } catch (e) {} }
return { router: app, db, reminderTick, isAdminToken, setAdminPassword, stats, supportSession, employeeSession, backup, close, nowParts, getSettings };
}

module.exports = { createTenant };
