#!/bin/bash
# Ночная копия базы Lovetta на tracker-box (#1511), 14 копий: backups/lovetta/lovetta-<дата>.sql.gz
# Установка: scp scripts/backup.sh tracker-box:/opt/selectic-heroku-exit/backups/lovetta-backup.sh  (+ crontab appadmin):
#   30 4 * * * /opt/selectic-heroku-exit/backups/lovetta-backup.sh >> /opt/selectic-heroku-exit/backups/lovetta/backup.log 2>&1
# Итог уходит в «Регулярное» (сторож lovetta:backup); молчит — владельцу сигнал.
set -uo pipefail
DIR=/opt/selectic-heroku-exit/backups/lovetta
mkdir -p "$DIR"; chmod 700 "$DIR"
ping() { docker exec selectic-heroku-exit-assistant-1 node scripts/routine-ping.js lovetta:backup "$1" "$2" "Lovetta: ночная копия базы" "daily 21:30" >/dev/null 2>&1 || true; }
F="$DIR/lovetta-$(date -u +%Y%m%d).sql.gz"
if docker exec selectic-heroku-exit-postgres-1 pg_dump -U postgres --no-owner lovetta | gzip -9 > "$F.tmp" \
  && [ "$(gzip -dc "$F.tmp" | head -c 100000 | grep -c 'PostgreSQL database dump')" -ge 1 ]; then
  mv "$F.tmp" "$F"; chmod 600 "$F"
  ls -1t "$DIR"/lovetta-[0-9]*.sql.gz | tail -n +15 | xargs -r rm -f
  echo "$(date -u) ok $(du -h "$F" | cut -f1)"; ping ok "копия $(du -h "$F" | cut -f1)"
else
  rm -f "$F.tmp"; echo "$(date -u) FAILED"; ping fail "копия не сделана"; exit 1
fi
