#!/usr/bin/env bash
# تقوية السيرفر ضد الاختراق (يتشغل مرة وحدة، وإعادة تشغيله ما تضر)
# الاستعمال:  bash harden-server.sh
# ما يلمس n8n ولا أي برنامج ثاني بالسيرفر.
set -uo pipefail
ok() { echo "  ✅ $*"; }
warn() { echo "  ⚠️  $*"; }
command -v apt-get >/dev/null || { echo "هذا السكربت لسيرفر Ubuntu/Debian بس"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "1) تنزيل أدوات الحماية..."
apt-get update -qq >/dev/null 2>&1
apt-get install -y -qq ufw fail2ban unattended-upgrades >/dev/null 2>&1 && ok "ufw + fail2ban + unattended-upgrades" || warn "فشل التنزيل، شيّك النت بالسيرفر"

echo "2) الدخول للسيرفر بالمفتاح بس (بدون باسورد)..."
SSH_PORT=$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}'); SSH_PORT=${SSH_PORT:-22}
if [ -s /root/.ssh/authorized_keys ] && grep -qE '^(ssh-|ecdsa-|sk-)' /root/.ssh/authorized_keys; then
  cat > /etc/ssh/sshd_config.d/00-hardening.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PermitEmptyPasswords no
MaxAuthTries 4
LoginGraceTime 30
X11Forwarding no
CONF
  if sshd -t 2>/dev/null; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    ok "الباسورد انقفل، الدخول بس بمفتاح جهازك"
  else
    rm -f /etc/ssh/sshd_config.d/00-hardening.conf; warn "إعداد SSH ما نجح فرجعته مثل ما كان"
  fi
else
  warn "ما لكيت مفتاح SSH بالسيرفر، فخليت الدخول بالباسورد شغال حتى ما تنقفل برّه"
fi

echo "3) الجدار الناري (يفتح بس: SSH $SSH_PORT والمواقع 80 و 443)..."
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow "$SSH_PORT"/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null && ok "الجدار الناري شغال" || warn "الجدار الناري ما اشتغل"

echo "4) حظر اللي يحاول يخمن الباسورد (fail2ban)..."
cat > /etc/fail2ban/jail.d/hardening.local <<CONF
[sshd]
enabled = true
port = $SSH_PORT
maxretry = 5
findtime = 10m
bantime = 1h
bantime.increment = true
CONF
systemctl enable --now fail2ban >/dev/null 2>&1; systemctl restart fail2ban >/dev/null 2>&1 && ok "أي عنوان يغلط 5 مرات ينحظر ساعة (وتزيد إذا رجع)" || warn "fail2ban ما اشتغل"

echo "5) تحديثات الأمان التلقائية..."
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
systemctl enable --now unattended-upgrades >/dev/null 2>&1 && ok "السيرفر ينزّل ترقيعات الأمان وحده كل يوم" || warn "التحديث التلقائي ما اشتغل"

echo "6) صلاحيات ملفات البرامج (بس root يقراها)..."
for d in /root/attendance-app /root/hudoor-saas /root/hudoor; do
  [ -d "$d" ] || continue
  chmod 700 "$d"; [ -f "$d/.env" ] && chmod 600 "$d/.env"; [ -d "$d/data" ] && chmod 700 "$d/data"
  ok "$d"
done
chmod 700 /root 2>/dev/null; [ -d /root/.ssh ] && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys 2>/dev/null

echo "7) نسخة احتياطية يومية لبرنامج حضور الشركة (تنحفظ آخر 30 يوم)..."
mkdir -p /root/backups/attendance && chmod 700 /root/backups
cat > /usr/local/bin/backup-attendance.sh <<'SH'
#!/bin/sh
D=$(date +%F)
docker exec attendance-app node -e "new (require('node:sqlite').DatabaseSync)('/data/attendance.db').exec(\"VACUUM INTO '/data/backup-$D.db'\")" \
  && mv /root/attendance-app/data/backup-$D.db /root/backups/attendance/attendance-$D.db \
  && gzip -f /root/backups/attendance/attendance-$D.db
find /root/backups/attendance -name 'attendance-*.db.gz' -mtime +30 -delete
SH
chmod 700 /usr/local/bin/backup-attendance.sh
echo '30 2 * * * root /usr/local/bin/backup-attendance.sh >/dev/null 2>&1' > /etc/cron.d/backup-attendance
/usr/local/bin/backup-attendance.sh && ok "أول نسخة انحفظت: $(ls -1 /root/backups/attendance | tail -1)" || warn "النسخة الاحتياطية ما نجحت (يمكن البرنامج مو شغال)"

echo
echo "=============================================="
echo " خلصت تقوية السيرفر."
echo " حالة الجدار الناري:"; ufw status | sed 's/^/   /'
echo " المحظورين حاليًا من fail2ban:"; fail2ban-client status sshd 2>/dev/null | grep -E 'Currently banned|Total banned' | sed 's/^/   /'
echo "=============================================="
