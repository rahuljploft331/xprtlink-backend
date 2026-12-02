#!/bin/bash
# Keeps the single PM2 server from running out of disk.
#   scripts/server-cleanup.sh install   one-time (idempotent): logrotate + journald cap + daily cron
#   scripts/server-cleanup.sh           the daily job (cron runs this)
# DB dumps are already pruned (7 days) by scripts/backup.sh.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ME="$(id -un)"

if [ "${1:-}" = install ]; then
  # PM2 never rotates its own logs, so logrotate does (copytruncate: PM2 keeps its file handle).
  sudo tee /etc/logrotate.d/xprtlink >/dev/null <<EOF
$ROOT/logs/*.log $ROOT/backups/cron.log {
  su $ME $ME
  daily
  rotate 7
  maxsize 100M
  compress
  delaycompress
  copytruncate
  missingok
  notifempty
}
EOF
  sudo mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=300M\nMaxRetentionSec=14day\n' | sudo tee /etc/systemd/journald.conf.d/xprtlink.conf >/dev/null
  sudo systemctl restart systemd-journald
  (crontab -l 2>/dev/null | grep -v server-cleanup.sh; echo "30 3 * * * bash $ROOT/scripts/server-cleanup.sh >> $ROOT/logs/cleanup.log 2>&1") | crontab -
  echo "installed"
  exit 0
fi

used() { df / | awk 'NR==2{gsub("%","",$5);print $5}'; }
echo "== $(date -Is) / is $(used)% full"

# npm/pnpm caches only re-download on the next deploy.
find "$HOME/.npm/_cacache" "$HOME/.cache/pnpm" -type f -mtime +14 -delete 2>/dev/null
sudo -n apt-get clean -qq
sudo -n journalctl --vacuum-time=14d --vacuum-size=300M -q

# Panic mode: still tight after the routine pass, so drop the caches entirely.
if [ "$(used)" -ge 80 ]; then
  echo "WARNING: / still $(used)% full after cleanup"
  find "$HOME/.npm/_cacache" "$HOME/.cache/pnpm" -type f -delete 2>/dev/null
  sudo -n journalctl --vacuum-size=100M -q
fi
echo "== done, / is $(used)% full"
