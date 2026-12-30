#!/usr/bin/env bash
#
# Próba update.sh na prawdziwych kontenerach. Zaczyna od wersji, która działała
# na Raspberry Pi 2026-10-28, i sprawdza kolejno: nieudaną aktualizację
# z powrotem, udaną aktualizację oraz ręczny powrót.
#
# Tworzy kontenery pm-*, więc NIGDY nie uruchamiaj go na serwerze produkcyjnym.
#
#   scripts/test-update.sh
#
# TEST_OVERRIDE: opcjonalny docker-compose.override.yml, np. z ustawieniami proxy.

set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
STARA=${TEST_STARA:-pi-production-2026-10-28}
T=$(mktemp -d /tmp/pm-test-update.XXXXXX)
PI=$T/pi
UDANY=

if [ -n "$(docker ps -aq --filter name=^pm-)" ]; then
  echo "Na tym komputerze są już kontenery pm-*. Test ich nie ruszy, więc nie wystartuje." >&2
  exit 1
fi

sprzataj() {
  docker rm -f pm-test-plc >/dev/null 2>&1 || true
  [ ! -d "$PI" ] || (cd "$PI" && docker compose -p pmtest down -v --remove-orphans >/dev/null 2>&1) || true
  docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(pm-kopia/|pmtest-)' | xargs -r docker rmi >/dev/null 2>&1 || true
  # Po nieudanym teście katalog z logami zostaje.
  [ -z "$UDANY" ] || rm -rf "$T"
}
trap sprzataj EXIT

etap()  { printf '\n######## %s\n' "$*"; }
zle()   { printf 'TEST NIEUDANY: %s\n' "$*" >&2; tail -n 60 "$PI"/kopie/*/aktualizacja.log >&2 || true; exit 1; }
sql()   { docker exec -i pm-dashboard-db psql -U user -d line_gantt -XAtq -v ON_ERROR_STOP=1 "$@"; }

# Wszystko, co powrót musi odtworzyć co do bajtu.
stan() {
  git -C "$PI" rev-parse HEAD
  git -C "$PI" diff | sha256sum
  sha256sum <"$PI/.env"
  sql -c 'SELECT * FROM production_plans ORDER BY id' | sha256sum
  sql -c 'SELECT id, name, ip, tags FROM lines ORDER BY id' | sha256sum
  sql -c "SELECT count(*) FROM machine_status_history WHERE id LIKE 'test-%'"
  sql -c "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2" | sha256sum
  docker inspect -f '{{.Name}} {{.Image}}' pm-dashboard-app pm-gateway-backend pm-gateway-frontend pm-dashboard-db
  sql -c 'SHOW shared_buffers' -c 'SHOW work_mem'
}

aktualizuj() { # cel odpowiedzi...
  local cel=$1; shift
  (cd "$PI" && git show "$cel:update.sh" >"$T/update.sh" && printf '%s\n' "$@" | PM_CEL=$cel bash "$T/update.sh")
}

etap "Przygotowanie starej wersji ($STARA)"
git clone -q --bare "$REPO" "$T/origin.git"
git -C "$T/origin.git" branch -f master "$(git -C "$REPO" rev-parse HEAD)"
git clone -q "$T/origin.git" "$PI"
cd "$PI"
git config user.name test && git config user.email test@example.invalid
# Wersja, w której gateway nie wstaje dopiero po zmianie bazy.
git checkout -q -b zepsuta origin/master
sed -i '1i raise SystemExit("celowa awaria")' gateway/backend/app/main.py
git commit -qam "celowa awaria"
git checkout -q --detach "$STARA"
[ -z "${TEST_OVERRIDE:-}" ] || cp "$TEST_OVERRIDE" docker-compose.override.yml
cat >.env <<'ENV'
COMPOSE_PROJECT_NAME=pmtest
NOTIFY_TOKEN=change-me-in-production
PLANNING_PASSWORD=zmienhaslo
PLANNING_SESSION_SECRET=wygeneruj_przez_openssl_rand_hex_32
PLANNING_COOKIE_INSECURE=true
ENV
sed -i 's/"poll_rate": 1.0/"poll_rate": 0.5/' gateway/backend/config/settings.json
docker compose build -q
docker compose up -d --no-build

etap "Sterownik i dane testowe"
cat >"$T/plc.py" <<'PY'
import ctypes, struct, time
import snap7
from snap7.types import srvAreaDB
server = snap7.server.Server()
server.register_area(srvAreaDB, 1, (ctypes.c_uint8 * 4)(*struct.pack(">f", 42.0)))
server.start(102)
while True:
    time.sleep(60)
PY
chmod -R a+rX "$T"
IP=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
docker run -d --name pm-test-plc --network host -u 0 -v "$T/plc.py:/plc.py:ro" pmtest-gateway-backend python /plc.py >/dev/null
sql <<SQL
UPDATE lines SET ip = '$IP', tags = '[{"name":"speed","db":1,"offset":0,"bit":0,"type":"REAL"}]'
  WHERE "plcId" IN ('LP202', 'LP405', 'LP702');
INSERT INTO production_plans
  SELECT 'test-' || g, (SELECT id FROM lines WHERE "plcId" = 'LP202'), 'XJ-' || g,
         now() + g * interval '1 hour', now() + (g + 1) * interval '1 hour', 40, now(), now()
  FROM generate_series(1, 40) g;
INSERT INTO machine_status_history (id, time, "lineId", status, speed)
  SELECT 'test-' || g, now() - g * interval '10 seconds', (SELECT id FROM lines WHERE "plcId" = 'LP202'), g % 2 = 0, 40
  FROM generate_series(1, 50000) g;
SQL
docker restart pm-gateway-backend >/dev/null
for _ in $(seq 30); do
  [ "$(sql -c 'SELECT count(*) FROM lines WHERE "isOnline"')" = 3 ] && break
  sleep 2
done
[ "$(sql -c 'SELECT count(*) FROM lines WHERE "isOnline"')" = 3 ] || zle "stara wersja nie czyta symulatora"
PRZED=$(stan)

etap "Nieudana aktualizacja musi wrócić do starej wersji"
HASLA=('admin$Haslo1' 'admin$Haslo1' 'plan haslo 1' 'plan haslo 1')
if aktualizuj zepsuta "${HASLA[@]}" t; then zle "zepsuta wersja przeszła jako udana"; fi
[ ! -e kopie/w-toku ] || zle "powrót się nie dokończył"
[ "$(stan)" = "$PRZED" ] || { diff <(echo "$PRZED") <(stan) || true; zle "po powrocie stan różni się od wyjściowego"; }

etap "Udana aktualizacja"
aktualizuj origin/master "${HASLA[@]}" t t || zle "aktualizacja się nie udała"
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)" ] || zle "kod nie jest nowy"
[ "$(sql -c 'SELECT count(*) FROM production_plans')" = 40 ] || zle "zginęły plany"
[ "$(sql -c 'SHOW shared_buffers')" = 256MB ] || zle "baza nie ma limitu pamięci"
for k in db app; do
  [ "$(docker inspect -f '{{index .HostConfig.LogConfig.Config "max-size"}}' "pm-dashboard-$k")" = 10m ] || zle "logi pm-dashboard-$k nie mają limitu"
done
grep -q '"poll_rate": 0.5' gateway/backend/config/settings.json || zle "zginęło ustawienie poll_rate"
# Hasło ze znakiem $ musi dojść do gatewaya bez zmian.
docker exec pm-gateway-backend python -c '
import requests
r = requests.post("http://127.0.0.1:8000/login", json={"username": "admin", "password": "admin$Haslo1"})
raise SystemExit(0 if r.ok else r.text)' || zle "nowe hasło panelu nie działa"
./update.sh sprawdz || zle "sprawdzenie nowej wersji zgłasza błąd"

etap "Ręczny powrót"
printf 't\n' | ./update.sh cofnij || zle "ręczny powrót się nie udał"
[ "$(stan)" = "$PRZED" ] || { diff <(echo "$PRZED") <(stan) || true; zle "po ręcznym powrocie stan różni się od wyjściowego"; }

etap "Wszystkie próby się udały"
UDANY=1
