#!/usr/bin/env bash
# Uruchamia dashboard z osobną, jednorazową bazą i danymi testowymi.
# Baza działa tylko na 127.0.0.1:55432, więc skrypt nie dotyka produkcji.
#
#   start-dashboard.sh          start (albo restart) na http://localhost:3100
#   start-dashboard.sh stop     zatrzymuje aplikację i usuwa bazę
#
# Wymaga Node i lokalnego PostgreSQL (pg_ctl, initdb).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
RUN=/tmp/pm-verify
PG_PORT=55432
APP_PORT=3100
PG_BIN="$(dirname "$(command -v pg_ctl || ls /usr/lib/postgresql/*/bin/pg_ctl | sort -V | tail -1)")"

# initdb i pg_ctl nie działają jako root
as_pg() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }

stop() {
  if [ -f "$RUN/app.pid" ]; then
    kill -- "-$(cat "$RUN/app.pid")" 2>/dev/null || true
  fi
  if [ -d "$RUN/pg/data" ]; then
    as_pg "$PG_BIN/pg_ctl" -D "$RUN/pg/data" -m immediate stop >/dev/null 2>&1 || true
  fi
  rm -rf "$RUN"
}

stop
[ "${1:-start}" = stop ] && { echo "Zatrzymano."; exit 0; }

if curl -s -o /dev/null "http://localhost:$APP_PORT/"; then
  echo "Port $APP_PORT jest już zajęty przez inny program." >&2
  exit 1
fi

mkdir -p "$RUN/pg"
[ "$(id -u)" = 0 ] && chown postgres "$RUN/pg"
as_pg "$PG_BIN/initdb" -D "$RUN/pg/data" -U user -A trust >/dev/null
as_pg "$PG_BIN/pg_ctl" -D "$RUN/pg/data" -l "$RUN/pg/log" -w \
  -o "-p $PG_PORT -k $RUN/pg -c listen_addresses=127.0.0.1" start >/dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U user line_gantt

export DATABASE_URL="postgresql://user@127.0.0.1:$PG_PORT/line_gantt"
export PLANNING_PASSWORD=test
export PLANNING_SESSION_SECRET=tylko-do-testow-tylko-do-testow-123
export PLANNING_COOKIE_INSECURE=true
export NOTIFY_TOKEN=test
export TZ=Europe/Warsaw

cd "$ROOT/dashboard"
[ -d node_modules ] || npm ci --no-audit --no-fund
# Bez init_timescale.sql: zwykły Postgres wystarcza do sprawdzania widoków.
npx prisma db push --skip-generate >"$RUN/setup.log" 2>&1
npx prisma db seed >>"$RUN/setup.log" 2>&1
npx tsx prisma/simulate_data.ts >>"$RUN/setup.log" 2>&1
# Bez działającego gatewaya linie byłyby offline, więc udajemy odczyt z PLC.
# HALA 1 pokazuje wszystkie stany kafelka: LP405 i LP702 pracują według planu,
# LP802 stoi mimo planu, LP902 jest offline, LP202 nie ma planu.
"$PG_BIN/psql" -q -v ON_ERROR_STOP=1 "$DATABASE_URL" <<'SQL'
UPDATE lines SET "isOnline" = true, "lastSeenAt" = now() AT TIME ZONE 'UTC' + interval '1 day';
UPDATE lines SET "isOnline" = false, "lastSeenAt" = now() AT TIME ZONE 'UTC' - interval '1 hour' WHERE "plcId" = 'LP902';
INSERT INTO machine_status_history (id, "lineId", time, status, speed)
  SELECT 'verify-' || "plcId", id, now(), "plcId" <> 'LP802', CASE WHEN "plcId" = 'LP802' THEN 0 ELSE 90 END
  FROM lines WHERE "plcId" IN ('LP202', 'LP405', 'LP702', 'LP802');
INSERT INTO production_plans (id, "lineId", "productIndex", "startTime", "endTime", "plannedSpeed", "updatedAt")
  SELECT 'verify-' || "plcId", id, 'TEST-' || "plcId",
         now() AT TIME ZONE 'UTC' - interval '4 hours', now() AT TIME ZONE 'UTC' + interval '4 hours', 90, now() AT TIME ZONE 'UTC'
  FROM lines WHERE "plcId" IN ('LP405', 'LP702', 'LP802', 'LP902');
SQL

setsid npx next dev -p "$APP_PORT" >"$RUN/app.log" 2>&1 &
echo $! >"$RUN/app.pid"
for _ in $(seq 60); do
  if curl -sf -o /dev/null "http://localhost:$APP_PORT/"; then
    echo "Dashboard: http://localhost:$APP_PORT (hasło do /planning i /config: test)"
    echo "Baza: $DATABASE_URL"
    echo "Log: $RUN/app.log"
    exit 0
  fi
  sleep 1
done
echo "Aplikacja nie wstała w 60 s. Koniec logu:" >&2
tail -30 "$RUN/app.log" >&2
exit 1
