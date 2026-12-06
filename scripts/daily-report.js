// تقرير الحضور اليومي كصفحة HTML جاهزة للطباعة (تتحول PDF على حاسبة المدير)
// الاستعمال: node scripts/daily-report.js [YYYY-MM-DD] > report.html
const { report, payroll, activeEmployees, getSettings, nowParts } = require('../server');

const date = /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2] || '') ? process.argv[2] : nowParts().date;
const month = date.slice(0, 7);
const s = getSettings();
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const t5 = (t) => (t ? t.slice(0, 5) : '—');
const hrs = (m) => (m == null ? '—' : `${Math.floor(m / 60)}س ${m % 60}د`);
const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

const rows = report(date, date);
const count = (...st) => rows.filter((r) => st.includes(r.status)).length;
const flags = (r, side) => (r[side + '_manual'] ? ' ✎' : '') + (r[side + '_offline'] ? ' *' : '');
const statusClass = { 'حاضر': 'ok', 'دوام بالعطلة': 'ok', 'متأخر': 'late', 'غائب': 'abs', 'لم يسجّل بعد': 'abs' };

// ملخص الشهر لحد هذا اليوم
const mtd = activeEmployees().map((e) => {
  const days = payroll(e, month).days.filter((d) => d.work_date <= date);
  const c = (st) => days.filter((d) => d.status === st).length;
  return { name: e.name, present: c('حاضر') + c('متأخر') + c('دوام بالعطلة'), late: c('متأخر'),
    lateMin: days.reduce((a, d) => a + d.late_minutes, 0), absent: c('غائب'), leave: c('إجازة مدفوعة'),
    ot: days.reduce((a, d) => a + d.overtime_minutes, 0) };
});

const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تقرير الحضور ${date}</title>
<style>
@page { size: A4; margin: 14mm 12mm; }
body { font-family: "Segoe UI", Tahoma, "Noto Kufi Arabic", sans-serif; color: #1d2433; font-size: 12px; margin: 0; }
h1 { font-size: 20px; margin: 0; } h2 { font-size: 14px; margin: 18px 0 6px; }
.head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #1f6feb; padding-bottom: 8px; }
.muted { color: #6b7385; }
.tiles { display: flex; gap: 8px; margin-top: 12px; }
.tile { flex: 1; border: 1px solid #e3e7ee; border-radius: 8px; padding: 8px 10px; }
.tile b { display: block; font-size: 20px; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: right; padding: 5px 6px; border-bottom: 1px solid #e3e7ee; }
th { background: #f4f6f9; color: #6b7385; font-weight: 600; }
tr { page-break-inside: avoid; }
.ok { color: #1a9e5c; font-weight: 600; } .late { color: #c98a00; font-weight: 600; } .abs { color: #d64545; font-weight: 600; }
.foot { margin-top: 14px; font-size: 10px; color: #6b7385; }
</style></head><body>
<div class="head"><div><h1>تقرير الحضور اليومي</h1><div class="muted">${esc(s.company_name)}</div></div>
<div style="text-align:left"><b style="font-size:15px">${DAYS[new Date(date + 'T00:00:00Z').getUTCDay()]} ${date}</b><div class="muted">طُبع ${nowParts().date} ${nowParts().time.slice(0, 5)}</div></div></div>
<div class="tiles">
<div class="tile"><span class="muted">الموظفين</span><b>${rows.length}</b></div>
<div class="tile"><span class="muted">حاضر</span><b class="ok">${count('حاضر', 'دوام بالعطلة', 'متأخر')}</b></div>
<div class="tile"><span class="muted">متأخر</span><b class="late">${count('متأخر')}</b></div>
<div class="tile"><span class="muted">غائب</span><b class="abs">${count('غائب', 'لم يسجّل بعد')}</b></div>
<div class="tile"><span class="muted">إجازة</span><b>${count('إجازة مدفوعة', 'إجازة بدون راتب')}</b></div>
</div>
<h2>حضور اليوم</h2>
<table><tr><th>#</th><th>الاسم</th><th>القسم</th><th>الحضور</th><th>الانصراف</th><th>الحالة</th><th>التأخير</th><th>ساعات العمل</th><th>الإضافي</th></tr>
${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.name)}</td><td>${esc(r.department)}</td><td>${t5(r.check_in)}${flags(r, 'in')}</td><td>${t5(r.check_out)}${flags(r, 'out')}</td>
<td class="${statusClass[r.status] || ''}">${esc(r.status)}</td><td>${r.late_minutes ? r.late_minutes + ' د' : '—'}</td><td>${hrs(r.worked_minutes)}</td><td>${r.overtime_minutes ? hrs(r.overtime_minutes) : '—'}</td></tr>`).join('')}
</table>
<h2>ملخص الشهر لحد هذا اليوم</h2>
<table><tr><th>الاسم</th><th>أيام الحضور</th><th>أيام التأخير</th><th>مجموع التأخير</th><th>غياب</th><th>إجازة مدفوعة</th><th>الإضافي</th></tr>
${mtd.map((m) => `<tr><td>${esc(m.name)}</td><td>${m.present}</td><td>${m.late}</td><td>${m.lateMin ? hrs(m.lateMin) : '—'}</td><td class="${m.absent ? 'abs' : ''}">${m.absent || '—'}</td><td>${m.leave || '—'}</td><td>${m.ot ? hrs(m.ot) : '—'}</td></tr>`).join('')}
</table>
<div class="foot">✎ وقت عدّله المدير · * بصمة سُجّلت بدون نت وارتفعت لاحقاً</div>
</body></html>`;
process.stdout.write(html);
