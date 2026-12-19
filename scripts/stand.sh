#!/usr/bin/env bash
# Тестовый стенд проекта одной командой (трекер #1234) — эта копия лежит в каждом проекте как scripts/stand.sh.
# Всё общее — tracker/scripts/stand.sh (свежий origin/main трекера). Что запускать — SHIP_STAND* / SHIP_SEED в scripts/ship.conf.
#   scripts/stand.sh up | down | list | url | logs | passed <карточка> '<что проверено>' [--no-diff '<почему>']
for T in "${SHIP_TRACKER:-}" "$HOME/projects/tracker" /Users/vasily/projects/tracker; do
  [ -n "$T" ] && [ -e "$T/.git" ] || continue
  git -C "$T" fetch -q origin main 2>/dev/null || true
  SHIP_TRACKER="$T" exec bash -c "$(git -C "$T" show origin/main:scripts/stand.sh)" stand.sh "$@"
done
echo "✗ нет клона трекера (~/projects/tracker)"; exit 1
