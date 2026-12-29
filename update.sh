#!/usr/bin/env bash
#
# Bezpieczna aktualizacja ProductionMonitor na serwerze produkcyjnym.
#
#   ./update.sh            aktualizuje do najnowszej wersji z gałęzi master
#   ./update.sh sprawdz    sprawdza, czy działająca wersja jest sprawna
#   ./update.sh cofnij     wraca do wersji i bazy sprzed ostatniej aktualizacji
#
# Nowa wersja powstaje obok działającej, więc błąd pobierania lub budowania
# niczego nie zatrzymuje. Dopiero potem skrypt zatrzymuje aplikację, kopiuje
# bazę i uruchamia nową wersję. Gdy coś się nie uda, przywraca poprzedni kod,
# .env, obrazy i bazę.
#
# Pierwsze użycie na serwerze, na którym tego pliku jeszcze nie ma: README.md.

set -uo pipefail
# Kod i obrazy muszą być czytelne dla użytkowników w kontenerach.
umask 022

BAZA=dashboard-db            # usługa bazy w docker-compose.yml
INIT=dashboard-db-init       # usługa, która dostosowuje schemat i kończy pracę
K_BAZA=pm-dashboard-db
K_INIT=pm-dashboard-db-init
K_DASHBOARD=pm-dashboard-app
K_GATEWAY=pm-gateway-backend
K_PANEL=pm-gateway-frontend
K_APLIKACJE=("$K_GATEWAY" "$K_PANEL" "$K_DASHBOARD")

USTAWIENIA=gateway/backend/config/settings.json
NGINX_CONF=deploy/reverse-proxy/dashboard.conf
PROJ_NOWY=pm-nowa            # nazwa projektu tylko na czas budowania
ILE_KOPII=3
MIEJSCE_NA_OBRAZY_MB=6000
CZAS_NA_START=240            # sekundy
CZAS_NA_LINIE=120
ODSTEP_POMIARU=25            # gateway zapisuje lastSeenAt co 10 s

LOG=/dev/null
KOPIA=
PRZERWANE=0

# --- Komunikaty ---------------------------------------------------------------

# Terminal może zniknąć w trakcie (zerwane SSH), a praca ma trwać dalej.
pisz()  { printf '%s\n' "$*" >>"$LOG"; { printf '%s\n' "$*"; } 2>/dev/null || true; }
krok()  { pisz ""; pisz "== $* =="; }
ok()    { pisz "  [OK] $*"; }
uwaga() { pisz "  [UWAGA] $*"; }
blad()  { pisz "  [BŁĄD] $*"; }

# Kończy pracę, zanim cokolwiek zostało zmienione.
stop() {
  blad "$*"
  pisz ""
  pisz "Aktualizacja przerwana. Działająca aplikacja nie została ruszona."
  [ "$LOG" = /dev/null ] || pisz "Szczegóły: $LOG"
  exit 1
}

# pytaj "treść" domyślna(t/n). Brak odpowiedzi (np. zerwane SSH) znaczy "n",
# chyba że trzeci argument mówi inaczej.
pytaj() {
  local odp podpowiedz="[t/N]"
  [ "$2" = t ] && podpowiedz="[T/n]"
  while true; do
    { printf '%s %s ' "$1" "$podpowiedz"; } 2>/dev/null || true
    if ! read -r odp; then odp=${3:-n}; fi
    printf '%s -> %s\n' "$1" "$odp" >>"$LOG"
    case "${odp:-$2}" in
      t|T|tak|TAK|Tak) return 0 ;;
      n|N|nie|NIE|Nie) return 1 ;;
      *) pisz "Wpisz t albo n." ;;
    esac
  done
}

# --- Narzędzia ----------------------------------------------------------------

# Z sudo git działa jako właściciel katalogu: ma jego dostęp do GitHuba
# i nie zostawia plików, których właściciel nie zmieni.
jako_wlasciciel() {
  if [ "$(id -u)" = 0 ] && [ "$WLASCICIEL" != root ]; then
    sudo -H -u "$WLASCICIEL" "$@"
  else
    "$@"
  fi
}
g()   { jako_wlasciciel git -C "$REPO" -c core.quotepath=off "$@"; }
dc()  { (cd "$REPO" && docker compose -p "$PROJ" "$@"); }
# Bez -i, bo inaczej psql zjadłby odpowiedzi wpisywane przez użytkownika.
sql() { docker exec "$K_BAZA" psql -U user -d line_gantt -XAtq -v ON_ERROR_STOP=1 "$@"; }

losowy() { od -An -v -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }

env_czytaj() { # nazwa plik
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" "$2" | tail -n 1 |
    sed -e 's/\r$//' -e "s/^'\([^']*\)'.*/\1/;t" -e 's/^"\([^"]*\)".*/\1/;t' \
        -e 's/[[:space:]]\{1,\}#.*$//' -e 's/[[:space:]]*$//'
}
env_ustaw() { # nazwa wartość plik; apostrofy wyłączają podstawianie $ przez compose
  sed -i -e "/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=/d" -e '$a\' "$3" &&
    printf "%s='%s'\n" "$1" "$2" >>"$3"
}

poll_rate() { sed -n 's/.*"poll_rate"[[:space:]]*:[[:space:]]*\([0-9.]\{1,\}\).*/\1/p' | head -n 1; }

czekaj_na_baze() {
  local koniec=$((SECONDS + 120))
  until sql -c 'SELECT 1' >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$koniec" ] && [ "$PRZERWANE" = 0 ] || return 1
    sleep 2
  done
}

policz_dane()    { sql -F ' ' -c 'SELECT (SELECT count(*) FROM halls), (SELECT count(*) FROM lines), (SELECT count(*) FROM production_plans)'; }
# lastSeenAt: gateway obsługuje linię (także bez połączenia ze sterownikiem).
# isOnline: sterownik odpowiada. Liczy się zmiana lastSeenAt od pomiaru w pliku,
# a nie godzina, bo starsze wersje zapisywały ją w innej strefie.
sygnaly_linii()  { sql -c "SELECT \"plcId\", \"lastSeenAt\" FROM lines WHERE \"lastSeenAt\" IS NOT NULL ${1:-}" | LC_ALL=C sort; }
nowe_sygnaly()   { sygnaly_linii "${2:-}" | LC_ALL=C comm -13 "$1" - | cut -d'|' -f1; }
aktywne_linie()  { nowe_sygnaly "$1" 'AND "isOnline"'; }
ile_wierszy()    { grep -c . || true; }

# --- Sprawdzanie działającej aplikacji ------------------------------------------

strona_ok() { # ścieżka
  docker exec "$K_DASHBOARD" node -e '
    fetch("http://127.0.0.1:3000" + process.argv[1], { redirect: "manual", signal: AbortSignal.timeout(20000) })
      .then(r => { console.log(process.argv[1], r.status); process.exit(r.status === 200 ? 0 : 1) })
      .catch(e => { console.log(process.argv[1], String(e)); process.exit(1) })' "$1" >>"$LOG" 2>&1
}

# Ustawia PROBLEM na pierwszą rzecz, która nie działa.
aplikacja_odpowiada() {
  local k s
  for k in "$K_BAZA" "${K_APLIKACJE[@]}"; do
    PROBLEM="kontener $k nie działa"
    [ "$(docker inspect -f '{{.State.Running}} {{.State.Restarting}}' "$k" 2>/dev/null)" = "true false" ] || return 1
  done
  PROBLEM="baza danych nie odpowiada"
  policz_dane >>"$LOG" 2>&1 || return 1
  for s in / /overview /reporting /planning/login; do
    PROBLEM="strona $s dashboardu nie otwiera się"
    strona_ok "$s" || return 1
  done
  PROBLEM="panel gatewaya nie odpowiada"
  docker exec "$K_PANEL" wget -q -T 10 -O /dev/null http://127.0.0.1/ >>"$LOG" 2>&1 || return 1
  PROBLEM="gateway nie odpowiada"
  docker exec "$K_PANEL" wget -q -T 10 -O /dev/null http://127.0.0.1/api/openapi.json >>"$LOG" 2>&1 || return 1
  PROBLEM="gateway nie może powiadamiać dashboardu o zmianach (NOTIFY_TOKEN)"
  docker exec "$K_GATEWAY" python -c '
import os, requests
r = requests.post("http://dashboard-app:3000/api/notify", json={"type": "REVALIDATE"},
                  headers={"X-Notify-Token": os.getenv("NOTIFY_TOKEN", "")}, timeout=10)
raise SystemExit(0 if r.ok else f"notify HTTP {r.status_code}")' >>"$LOG" 2>&1 || return 1
  PROBLEM=
}

restarty() { docker inspect -f '{{.Name}} {{.RestartCount}}' "$K_BAZA" "${K_APLIKACJE[@]}" 2>/dev/null; }

# Czeka, aż wszystko wstanie, i sprawdza, czy działa dalej po chwili.
czekaj_na_aplikacje() {
  local koniec=$((SECONDS + CZAS_NA_START)) przed
  until aplikacja_odpowiada; do
    [ "$PRZERWANE" = 0 ] || { blad "Przerwano."; return 1; }
    ! restarty | grep -E ' ([5-9]|[0-9]{2,})$' >/dev/null || { blad "Kontener uruchamia się w kółko: $PROBLEM."; return 1; }
    [ "$SECONDS" -lt "$koniec" ] || { blad "Po $CZAS_NA_START s nadal: $PROBLEM."; return 1; }
    sleep 4
  done
  ok "Baza, dashboard, gateway i panel odpowiadają."
  przed=$(restarty)
  # Dłużej, niż trwa podnoszenie się kontenera po awarii.
  sleep 20
  aplikacja_odpowiada || { blad "Po chwili pracy: $PROBLEM."; return 1; }
  [ "$przed" = "$(restarty)" ] || { blad "Kontener uruchamia się w kółko."; return 1; }
  ok "Aplikacja działa stabilnie."
}

# Czy sterowniki, które nadawały przed aktualizacją, nadają nadal.
sprawdz_linie() {
  local przed ile koniec=$((SECONDS + CZAS_NA_LINIE)) brakuje
  until [ -n "$(nowe_sygnaly "$KOPIA/sygnaly-start")" ]; do
    [ "$(sql -c 'SELECT count(*) FROM lines')" != 0 ] || break
    [ "$SECONDS" -lt "$koniec" ] && [ "$PRZERWANE" = 0 ] || { blad "Gateway nie zapisuje stanu linii do bazy."; return 1; }
    sleep 3
  done
  przed=$(ile_wierszy <"$KOPIA/linie-aktywne")
  if [ "$przed" = 0 ]; then
    uwaga "Przed aktualizacją żaden sterownik nie nadawał, więc nie ma z czym porównać odczytu."
    return 0
  fi
  while true; do
    [ "$PRZERWANE" = 0 ] || { blad "Przerwano."; return 1; }
    aktywne_linie "$KOPIA/sygnaly-start" >"$KOPIA/linie-teraz"
    brakuje=$(LC_ALL=C comm -23 "$KOPIA/linie-aktywne" "$KOPIA/linie-teraz")
    [ -n "$brakuje" ] && [ "$SECONDS" -lt "$koniec" ] || break
    sleep 5
  done
  if [ -z "$brakuje" ]; then
    ok "Dane przychodzą ze wszystkich linii, które nadawały przed aktualizacją ($przed)."
    return 0
  fi
  ile=$(ile_wierszy <"$KOPIA/linie-teraz")
  if [ "$ile" = 0 ]; then
    blad "Żaden sterownik nie przysyła danych, a przed aktualizacją nadawało: $przed."
    return 1
  fi
  uwaga "Nadaje $ile linii. Przed aktualizacją nadawały też: $(tr '\n' ' ' <<<"$brakuje")"
  uwaga "Sprawdź, czy te maszyny nie zostały w międzyczasie wyłączone."
}

pokaz_logi_kontenerow() {
  local k
  for k in "$K_INIT" "$K_BAZA" "${K_APLIKACJE[@]}"; do
    { echo "--- docker logs $k"; docker logs --tail 80 "$k"; } >>"$LOG" 2>&1
  done
}

# --- Kopia i powrót -------------------------------------------------------------

# Kopia plików zatrzymanej bazy: dokładna, razem z hasłem i ustawieniami Timescale.
kopiuj_baze() { # plik
  # shellcheck disable=SC2016
  docker run --rm --network none -u 0 --entrypoint sh -v "$WOLUMEN:/dane:ro" "$BAZA_OBRAZ" \
    -c 'set -o pipefail; tar -C /dane -cf - . | gzip -1' >"$1.czesc" 2>>"$LOG" || return 1
  tar -tzf "$1.czesc" >"$KOPIA/lista-plikow" 2>>"$LOG" || return 1
  grep -qx './PG_VERSION' "$KOPIA/lista-plikow" && grep -qx './global/pg_control' "$KOPIA/lista-plikow" || return 1
  rm -f "$KOPIA/lista-plikow"
  mv "$1.czesc" "$1" && sync
}

przywroc_baze() {
  docker run --rm -i --network none -u 0 --entrypoint sh -v "$WOLUMEN:/dane" "$BAZA_OBRAZ" \
    -c 'find /dane -mindepth 1 -delete && tar -C /dane -xpzf - && sync' <"$KOPIA/baza.tar.gz" >>"$LOG" 2>&1
}

przywroc_kod() {
  if [ -n "$STARA_GALAZ" ]; then
    g checkout -q -f -B "$STARA_GALAZ" "$STARY_SHA" >>"$LOG" 2>&1 || return 1
  else
    g checkout -q -f --detach "$STARY_SHA" >>"$LOG" 2>&1 || return 1
  fi
  if [ -s "$KOPIA/zmiany-lokalne.patch" ]; then
    g apply --binary --whitespace=nowarn - <"$KOPIA/zmiany-lokalne.patch" >>"$LOG" 2>&1 || return 1
  fi
  if [ -f "$KOPIA/nadpisane.tar" ]; then
    jako_wlasciciel tar -C "$REPO" -xf - <"$KOPIA/nadpisane.tar" >>"$LOG" 2>&1 || return 1
  fi
  cat "$KOPIA/env.stary" >"$REPO/.env"
}

przywroc_obrazy() {
  local usluga obraz
  docker tag "$BAZA_OBRAZ" "$BAZA_OBRAZ_NAZWA" >>"$LOG" 2>&1 || return 1
  while read -r usluga obraz; do
    docker tag "$obraz" "$PROJ-$usluga" >>"$LOG" 2>&1 || return 1
  done <"$KOPIA/obrazy"
  # Gdy starego obrazu nie było, nie może zostać pod tą nazwą nowy.
  grep -q "^$INIT " "$KOPIA/obrazy" || docker rmi "$PROJ-$INIT" >>"$LOG" 2>&1 || true
}

wykonaj_powrot() {
  local uslugi
  przywroc_kod    || { blad "Nie udało się przywrócić kodu."; return 1; }
  przywroc_obrazy || { blad "Nie udało się przywrócić obrazów."; return 1; }
  ok "Poprzedni kod, .env i obrazy są na miejscu."

  if [ ! -f "$KOPIA/nowa-uruchomiona" ]; then
    # Stare kontenery i baza są nietknięte, wystarczy je włączyć.
    docker start "$K_BAZA" >>"$LOG" 2>&1 && czekaj_na_baze &&
      docker start "${K_APLIKACJE[@]}" >>"$LOG" 2>&1 || { blad "Stare kontenery nie wstają."; return 1; }
  else
    docker rm -f "${K_APLIKACJE[@]}" "$K_INIT" >>"$LOG" 2>&1
    docker stop -t 60 "$K_BAZA" >>"$LOG" 2>&1
    docker rm -f "$K_BAZA" >>"$LOG" 2>&1
    przywroc_baze || { blad "Nie udało się przywrócić bazy z kopii."; return 1; }
    ok "Baza ma stan sprzed aktualizacji."
    # Bez usługi init: baza jest już w stanie, którego oczekuje stara wersja.
    mapfile -t uslugi < <(cut -d' ' -f1 "$KOPIA/obrazy" | grep -vx "$INIT")
    dc up -d --no-build --no-deps "$BAZA" >>"$LOG" 2>&1 && czekaj_na_baze &&
      dc up -d --no-build --no-deps "${uslugi[@]}" >>"$LOG" 2>&1 || { blad "Poprzednia wersja nie wstaje."; return 1; }
  fi
  sygnaly_linii >"$KOPIA/sygnaly-start" 2>>"$LOG"
  czekaj_na_aplikacje || return 1
  sprawdz_linie || uwaga "Poprzednia wersja działa, ale sprawdź połączenie ze sterownikami."
}

powrot() {
  # Powrotu nie wolno przerwać w połowie. Ponowne Ctrl+C jest ignorowane.
  trap '' INT TERM
  PRZERWANE=0
  krok "Powrót do poprzedniej wersji"
  if wykonaj_powrot; then
    rm -f "$W_TOKU"
    touch "$KOPIA/cofnieta"
    return 0
  fi
  pokaz_logi_kontenerow
  pisz ""
  pisz "POWRÓT SIĘ NIE UDAŁ. Kopia jest bezpieczna w: $KOPIA"
  pisz "Uruchom skrypt jeszcze raz, a zaproponuje dokończenie powrotu."
  pisz "Jeśli to nie pomoże, prześlij plik: $LOG"
  return 1
}

wczytaj_kopie() { # katalog
  KOPIA=$1
  LOG=$KOPIA/aktualizacja.log
  # shellcheck source=/dev/null
  . "$KOPIA/stan" || return 1
}

usun_obrazy_kopii() { # katalog kopii
  docker images --format '{{.Repository}}:{{.Tag}}' | grep "^pm-kopia/.*:$(basename "$1")\$" |
    xargs -r docker rmi >>"$LOG" 2>&1
}

usun_stare_kopie() {
  local kat n=0
  while read -r kat; do
    if [ -f "$kat/baza-ok" ]; then
      n=$((n + 1))
      [ "$n" -gt "$ILE_KOPII" ] || continue
    fi
    usun_obrazy_kopii "$kat"
    rm -rf "$kat"
  done < <(find "$KOPIE" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort -r)
}

sprzataj() {
  if [ -n "$KOPIA" ] && [ -d "$KOPIA/nowa" ]; then
    # Robocza kopia kodu i robocze nazwy obrazów. Obrazy w użyciu zostają.
    g worktree remove --force "$KOPIA/nowa" >>"$LOG" 2>&1 || rm -rf "$KOPIA/nowa"
    g worktree prune >>"$LOG" 2>&1
    docker images --format '{{.Repository}}' | grep "^$PROJ_NOWY-" | sort -u | xargs -r docker rmi >>"$LOG" 2>&1
  fi
  if [ -n "$KOPIA" ] && [ ! -f "$KOPIA/baza-ok" ] && [ ! -f "$W_TOKU" ]; then
    # Nic nie zostało podmienione, więc przyda się najwyżej log.
    usun_obrazy_kopii "$KOPIA"
    find "$KOPIA" -mindepth 1 ! -name aktualizacja.log -delete
  fi
  [ -z "${PM_SKRYPT:-}" ] || rm -f "$PM_SKRYPT"
}

# --- Polecenia ------------------------------------------------------------------

rozpoznaj_instalacje() {
  local kat
  command -v docker >/dev/null || stop "Nie ma programu docker."
  docker info >/dev/null 2>&1 || stop "Brak dostępu do Dockera. Uruchom ponownie z sudo na początku polecenia."
  docker compose version >/dev/null 2>&1 || stop "Nie ma polecenia 'docker compose' (wtyczka Compose v2)."
  [ -f "$REPO/.env" ] || stop "Nie ma pliku $REPO/.env."

  docker inspect "$K_BAZA" >/dev/null 2>&1 || stop "Nie ma kontenera $K_BAZA. Skrypt aktualizuje istniejącą instalację, a pierwszą uruchamia: docker compose up -d --build"
  PROJ=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$K_BAZA")
  kat=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$K_BAZA")
  [ -n "$PROJ" ] || stop "Kontenera $K_BAZA nie uruchomił docker compose."
  [ "$kat" -ef "$REPO" ] || stop "Aplikacja działa z katalogu $kat, a nie z $REPO. Uruchom skrypt tam."
  WOLUMEN=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$K_BAZA")
  [ -n "$WOLUMEN" ] || stop "Nie widzę wolumenu z danymi bazy."
  BAZA_OBRAZ=$(docker inspect -f '{{.Image}}' "$K_BAZA")
  BAZA_OBRAZ_NAZWA=$(docker inspect -f '{{.Config.Image}}' "$K_BAZA")
}

sprawdz_miejsce() {
  local baza_mb wolne
  baza_mb=$(docker exec "$K_BAZA" du -sm /var/lib/postgresql/data 2>/dev/null | cut -f1)
  wolne=$(df -Pm "$(docker info -f '{{.DockerRootDir}}')" 2>/dev/null | awk 'NR==2 {print $4}')
  [ -n "$wolne" ] || wolne=$(df -Pm / | awk 'NR==2 {print $4}')
  [ "$wolne" -ge "$((MIEJSCE_NA_OBRAZY_MB + ${baza_mb:-1000}))" ] ||
    stop "Za mało miejsca na dysku: wolne $wolne MB, potrzeba $((MIEJSCE_NA_OBRAZY_MB + ${baza_mb:-1000})) MB. Pamięć podręczną budowania usuniesz przez: docker builder prune"
  wolne=$(df -Pm "$REPO" | awk 'NR==2 {print $4}')
  [ "$wolne" -ge "$((500 + ${baza_mb:-1000}))" ] || stop "Za mało miejsca na kopię bazy w $REPO."
  ok "Miejsca na dysku wystarczy (baza zajmuje ${baza_mb:-?} MB)."
}

przygotuj_env() {
  local nowy=$KOPIA/env.nowy v nazwa opis h1 h2
  cp "$KOPIA/env.stary" "$nowy" && chmod 600 "$nowy" || stop "Nie mogę zapisać kopii .env."

  v=$(env_czytaj DB_PASSWORD "$nowy")
  if [[ ! "$v" =~ ^[A-Za-z0-9_-]{8,}$ ]]; then
    env_ustaw DB_PASSWORD "$(losowy 24)" "$nowy"
    ok "Utworzono nowe hasło bazy (DB_PASSWORD)."
  fi
  v=$(env_czytaj NOTIFY_TOKEN "$nowy")
  if [ -z "$v" ] || [ "$v" = change-me-in-production ]; then
    env_ustaw NOTIFY_TOKEN "$(losowy 32)" "$nowy"
    ok "Utworzono nowy NOTIFY_TOKEN."
  fi
  for nazwa in GATEWAY_SECRET_KEY PLANNING_SESSION_SECRET; do
    v=$(env_czytaj "$nazwa" "$nowy")
    if [ "${#v}" -lt 32 ] || [ "$v" = wygeneruj_przez_openssl_rand_hex_32 ]; then
      env_ustaw "$nazwa" "$(losowy 32)" "$nowy"
      ok "Utworzono nowy klucz $nazwa. Trzeba będzie zalogować się ponownie."
    fi
  done
  for nazwa in GATEWAY_ADMIN_PASSWORD PLANNING_PASSWORD; do
    v=$(env_czytaj "$nazwa" "$nowy")
    [ -z "$v" ] || [ "$v" = zmienhaslo ] || continue
    opis="panelu gatewaya (port 3000, użytkownik admin)"
    [ "$nazwa" = PLANNING_PASSWORD ] && opis="planowania produkcji (/planning)"
    pisz ""
    pisz "Ustaw nowe hasło do $opis. Co najmniej 8 znaków, bez apostrofu i ukośnika \\."
    while true; do
      { printf 'Hasło: '; } 2>/dev/null || true
      IFS= read -rs h1 || stop "Nie podano hasła."
      { printf '\nPowtórz hasło: '; } 2>/dev/null || true
      IFS= read -rs h2 || stop "Nie podano hasła."
      pisz ""
      if [ "$h1" != "$h2" ]; then pisz "Hasła się różnią. Spróbuj jeszcze raz."
      elif [ "${#h1}" -lt 8 ]; then pisz "Hasło jest za krótkie."
      elif [[ "$h1" == *[\'\\]* ]]; then pisz "Hasło zawiera apostrof lub ukośnik."
      else break; fi
    done
    env_ustaw "$nazwa" "$h1" "$nowy"
    ok "Zapisano nowe hasło ($nazwa)."
  done
}

zbuduj_nowa() {
  local nowa=$KOPIA/nowa usluga uslugi obraz n=0 start
  g worktree add -q --detach "$nowa" "$NOWY_SHA" >>"$LOG" 2>&1 || stop "Nie mogę przygotować kopii nowego kodu."
  cp "$KOPIA/env.nowy" "$nowa/.env" || stop "Nie mogę zapisać .env nowej wersji."
  for obraz in docker-compose.override.yml docker-compose.override.yaml compose.override.yml; do
    [ -f "$REPO/$obraz" ] && [ ! -f "$nowa/$obraz" ] && cp "$REPO/$obraz" "$nowa/"
  done
  (cd "$nowa" && docker compose -p "$PROJ_NOWY" config -q) >>"$LOG" 2>&1 || {
    pisz "$(tail -n 2 "$LOG")"
    stop "Nowa wersja potrzebuje ustawień, których nie ma w .env. Porównaj .env z .env.example."
  }
  mapfile -t uslugi < <(cd "$nowa" && docker compose -p "$PROJ_NOWY" config --services 2>>"$LOG" | grep -vx "$BAZA" | sort)
  # Po jednym, żeby budowanie nie zabrało pamięci działającej aplikacji.
  for usluga in "${uslugi[@]}"; do
    n=$((n + 1))
    pisz "  ($n/${#uslugi[@]}) $usluga..."
    start=$SECONDS
    (cd "$nowa" && docker compose -p "$PROJ_NOWY" build "$usluga") >>"$LOG" 2>&1 || {
      pisz "$(tail -n 15 "$LOG")"
      stop "Nie udało się zbudować: $usluga."
    }
    printf 'czas budowy %s: %s s\n' "$usluga" "$((SECONDS - start))" >>"$LOG"
    docker image inspect "$PROJ_NOWY-$usluga" >/dev/null 2>&1 && printf '%s\n' "$usluga" >>"$KOPIA/uslugi-nowe"
  done
  while read -r obraz; do
    case "$obraz" in "$PROJ_NOWY"-*) continue ;; esac
    docker image inspect "$obraz" >/dev/null 2>&1 || docker pull -q "$obraz" >>"$LOG" 2>&1 || stop "Nie mogę pobrać obrazu $obraz."
  done < <(cd "$nowa" && docker compose -p "$PROJ_NOWY" config --images 2>>"$LOG")
  [ -s "$KOPIA/uslugi-nowe" ] || stop "Budowanie nie dało żadnego obrazu."
  ok "Nowa wersja jest zbudowana."
}

# Zachowuje pod własną nazwą obraz, z którego działa kontener. Po ponownym
# budowaniu lub pobraniu Docker mógł go już usunąć, wtedy odtwarzamy go z kontenera.
zachowaj_obraz() { # kontener nazwa
  docker tag "$(docker inspect -f '{{.Image}}' "$1" 2>>"$LOG")" "$2" >>"$LOG" 2>&1 ||
    docker commit "$1" "$2" >>"$LOG" 2>&1
}

zapisz_obecny_stan() {
  local usluga kontener
  BAZA_OBRAZ=pm-kopia/$BAZA:$ID
  zachowaj_obraz "$K_BAZA" "$BAZA_OBRAZ" || stop "Nie mogę zachować obrazu bazy."
  : >"$KOPIA/obrazy"
  for kontener in "${K_APLIKACJE[@]}" "$K_INIT"; do
    usluga=${kontener#pm-}
    if ! zachowaj_obraz "$kontener" "pm-kopia/$usluga:$ID"; then
      # Obraz init nie jest potrzebny do powrotu, bo wraca cała baza.
      [ "$kontener" = "$K_INIT" ] && continue
      stop "Nie mogę zachować obrazu kontenera $kontener."
    fi
    printf '%s %s\n' "$usluga" "pm-kopia/$usluga:$ID" >>"$KOPIA/obrazy"
  done
  printf '%s=%q\n' PROJ "$PROJ" WOLUMEN "$WOLUMEN" BAZA_OBRAZ "$BAZA_OBRAZ" BAZA_OBRAZ_NAZWA "$BAZA_OBRAZ_NAZWA" \
    STARY_SHA "$STARY_SHA" STARA_GALAZ "$STARA_GALAZ" NOWY_SHA "$NOWY_SHA" >"$KOPIA/stan"
}

wgraj_nowy_kod() {
  local stary_rate nowy_rate
  [ -s "$KOPIA/nadpisane.lista" ] && { tar -C "$REPO" -cf "$KOPIA/nadpisane.tar" -T "$KOPIA/nadpisane.lista" >>"$LOG" 2>&1 || return 1; }
  stary_rate=$(poll_rate <"$REPO/$USTAWIENIA" 2>/dev/null)
  if g merge-base --is-ancestor master "$NOWY_SHA" >/dev/null 2>&1; then
    g checkout -q -f -B master "$NOWY_SHA" >>"$LOG" 2>&1 || return 1
  else
    g checkout -q -f --detach "$NOWY_SHA" >>"$LOG" 2>&1 || return 1
  fi
  # Częstotliwość odczytu ustawiona na serwerze zostaje.
  nowy_rate=$(poll_rate <"$REPO/$USTAWIENIA" 2>/dev/null)
  if grep -qx "$USTAWIENIA" "$KOPIA/zmienione-pliki" && [ -n "$stary_rate" ] && [ "$stary_rate" != "$nowy_rate" ]; then
    sed -i "s/\(\"poll_rate\"[[:space:]]*:[[:space:]]*\)[0-9.]\{1,\}/\1$stary_rate/" "$REPO/$USTAWIENIA" || return 1
  fi
  cat "$KOPIA/env.nowy" >"$REPO/.env"
}

podmien_wersje() {
  local usluga uslugi kod
  krok "Zatrzymanie aplikacji i kopia bazy"
  docker stop -t 30 "${K_APLIKACJE[@]}" >>"$LOG" 2>&1 || { blad "Nie udało się zatrzymać aplikacji."; return 1; }
  policz_dane >"$KOPIA/liczby" 2>>"$LOG" || { blad "Nie mogę odczytać bazy."; return 1; }
  docker stop -t 90 "$K_BAZA" >>"$LOG" 2>&1 || { blad "Nie udało się zatrzymać bazy."; return 1; }
  kopiuj_baze "$KOPIA/baza.tar.gz" || { blad "Kopia bazy się nie udała."; return 1; }
  touch "$KOPIA/baza-ok"
  ok "Kopia bazy jest gotowa i sprawdzona ($(du -m "$KOPIA/baza.tar.gz" | cut -f1) MB)."

  krok "Uruchomienie nowej wersji"
  [ "$PRZERWANE" = 0 ] || return 1
  wgraj_nowy_kod || { blad "Nie udało się podmienić kodu."; return 1; }
  while read -r usluga; do
    docker tag "$PROJ_NOWY-$usluga" "$PROJ-$usluga" >>"$LOG" 2>&1 || { blad "Nie udało się podmienić obrazów."; return 1; }
  done <"$KOPIA/uslugi-nowe"
  # Baza ma ruszyć z tego samego obrazu co dotąd, nawet gdy ktoś pobrał nowszy.
  docker tag "$BAZA_OBRAZ" "$BAZA_OBRAZ_NAZWA" >>"$LOG" 2>&1 || { blad "Nie udało się przygotować obrazu bazy."; return 1; }
  touch "$KOPIA/nowa-uruchomiona" && sync

  dc up -d --no-build "$BAZA" >>"$LOG" 2>&1 && czekaj_na_baze || { blad "Baza nie wstaje."; return 1; }
  [ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$K_BAZA")" = "$WOLUMEN" ] ||
    { blad "Nowa wersja podłączyła inny wolumen bazy."; return 1; }
  printf "ALTER USER \"user\" PASSWORD '%s';\n" "$(env_czytaj DB_PASSWORD "$REPO/.env")" |
    docker exec -i "$K_BAZA" psql -U user -d line_gantt -Xq -v ON_ERROR_STOP=1 >>"$LOG" 2>&1 ||
    { blad "Nie udało się ustawić hasła bazy."; return 1; }
  ok "Baza działa."

  dc up -d --no-build "$INIT" >>"$LOG" 2>&1 || { blad "Nie udało się uruchomić aktualizacji bazy."; return 1; }
  kod=$(docker wait "$K_INIT" 2>>"$LOG")
  [ "$kod" = 0 ] || { blad "Baza nie dała się dostosować do nowej wersji."; return 1; }
  if [ "$(policz_dane 2>>"$LOG")" != "$(cat "$KOPIA/liczby")" ]; then
    blad "Po aktualizacji bazy nie zgadza się liczba hal, linii lub planów."
    return 1
  fi
  ok "Baza jest dostosowana, a liczba hal, linii i planów się zgadza ($(cat "$KOPIA/liczby"))."
  sygnaly_linii >"$KOPIA/sygnaly-start" 2>>"$LOG" || { blad "Nie mogę odczytać linii."; return 1; }

  mapfile -t uslugi < <(grep -vx "$INIT" "$KOPIA/uslugi-nowe")
  dc up -d --no-build --no-deps "${uslugi[@]}" >>"$LOG" 2>&1 || { blad "Nowa wersja nie wstaje."; return 1; }

  krok "Sprawdzanie nowej wersji (do kilku minut)"
  czekaj_na_aplikacje && sprawdz_linie && [ "$PRZERWANE" = 0 ]
}

aktualizuj() {
  local proba="$KOPIE/.proba" ip
  krok "Sprawdzanie obecnej wersji"
  rozpoznaj_instalacje
  NOWY_SHA=$(g rev-parse --verify -q "$CEL^{commit}") || stop "Nie ma wersji $CEL."
  STARY_SHA=$(g rev-parse HEAD) || stop "Nie mogę odczytać obecnej wersji."
  STARA_GALAZ=$(g symbolic-ref -q --short HEAD || true)

  ID=$(date +%Y-%m-%d_%H-%M-%S)
  mkdir -p "$KOPIE/$ID" && chmod 700 "$KOPIE" "$KOPIE/$ID" && touch "$proba" && rm "$proba" || stop "Nie mogę zapisywać w $KOPIE."
  [ "$(id -u)" != 0 ] || chown "$WLASCICIEL" "$KOPIE" "$KOPIE/$ID"
  KOPIA=$KOPIE/$ID
  LOG=$KOPIA/aktualizacja.log
  printf 'Aktualizacja %s: %s -> %s\n' "$ID" "$STARY_SHA" "$NOWY_SHA" >"$LOG"

  pisz "  Obecna wersja: $(g log -1 --format='%h z %cd' --date=format:%d.%m.%Y "$STARY_SHA")"
  pisz "  Nowa wersja:   $(g log -1 --format='%h z %cd' --date=format:%d.%m.%Y "$NOWY_SHA")"
  if [ "$STARY_SHA" = "$NOWY_SHA" ]; then
    pisz "Kod w tym katalogu jest już najnowszy."
    pytaj "Zbudować go i uruchomić ponownie mimo to?" n || { pisz "Nic nie zmieniono."; exit 0; }
  elif ! g merge-base --is-ancestor "$STARY_SHA" "$NOWY_SHA"; then
    uwaga "Na serwerze są zmiany, których nie ma w nowej wersji:"
    pisz "$(g log --format='    %h %s' -n 10 "$NOWY_SHA..$STARY_SHA")"
    pytaj "Kontynuować bez nich? (zostaną w historii gita)" n || stop "Najpierw dołącz te zmiany do repozytorium."
  fi

  aplikacja_odpowiada || stop "Obecna wersja nie działa poprawnie: $PROBLEM. Najpierw ją napraw, bo skrypt musi mieć do czego wrócić."
  dc config -q >>"$LOG" 2>&1 || stop "Kod w tym katalogu jest nowszy niż działająca aplikacja i nie pasuje do .env. Wróć do działającej wersji (git checkout) i spróbuj ponownie."
  ok "Obecna wersja działa."
  sprawdz_miejsce
  [ -z "$(cd "$REPO" && jako_wlasciciel find . \( -name node_modules -o -name .next -o -name __pycache__ -o -name .git -o -path ./kopie \) -prune -o -type d ! -writable -print -quit)" ] ||
    stop "Użytkownik $WLASCICIEL nie może zapisywać we wszystkich katalogach $REPO. Napraw: sudo chown -R $WLASCICIEL $REPO"

  # Bez plików, w których zmieniły się same uprawnienia.
  g diff --numstat --no-renames HEAD | awk -F'\t' '$1 != "0" || $2 != "0" { print $3 }' >"$KOPIA/zmienione-pliki"
  g diff --binary --no-renames HEAD >"$KOPIA/zmiany-lokalne.patch"
  if grep -vqx "$USTAWIENIA" "$KOPIA/zmienione-pliki"; then
    uwaga "Te pliki zmieniono ręcznie na serwerze i nowa wersja nie będzie miała tych zmian:"
    pisz "$(grep -vx "$USTAWIENIA" "$KOPIA/zmienione-pliki" | sed 's/^/    /')"
    pytaj "Kontynuować? (kopia zmian zostanie w $KOPIA)" n || stop "Zdecyduj najpierw, co zrobić z tymi zmianami."
  fi
  LC_ALL=C comm -12 <(g ls-files --others | LC_ALL=C sort) <(g ls-tree -r --name-only "$NOWY_SHA" | LC_ALL=C sort) >"$KOPIA/nadpisane.lista"

  pisz "  Sprawdzam, które linie nadają ($ODSTEP_POMIARU s)..."
  sygnaly_linii >"$KOPIA/sygnaly-start" && sleep "$ODSTEP_POMIARU" &&
    aktywne_linie "$KOPIA/sygnaly-start" >"$KOPIA/linie-aktywne" || stop "Nie mogę odczytać linii z bazy."
  ok "Linie, które teraz nadają: $(ile_wierszy <"$KOPIA/linie-aktywne") z $(sql -c 'SELECT count(*) FROM lines')."

  zapisz_obecny_stan

  krok "Ustawienia nowej wersji"
  (umask 077 && cat "$REPO/.env" >"$KOPIA/env.stary") || stop "Nie mogę skopiować .env."
  przygotuj_env
  ok "Ustawienia są gotowe."

  krok "Budowanie nowej wersji (na Raspberry Pi może potrwać kilkadziesiąt minut)"
  pisz "  Aplikacja przez cały ten czas działa normalnie."
  zbuduj_nowa

  krok "Gotowe do podmiany"
  pisz "Teraz ekrany hali i planowanie przestaną działać na kilka minut."
  pisz "Jeśli coś się nie uda, skrypt sam wróci do obecnej wersji."
  pytaj "Podmienić wersję teraz?" n || { pisz "Nic nie zmieniono. Możesz uruchomić skrypt ponownie o lepszej porze."; exit 0; }

  trap 'PRZERWANE=1' INT TERM
  printf '%s\n' "$KOPIA" >"$W_TOKU" && sync
  if ! podmien_wersje; then
    pokaz_logi_kontenerow
    powrot || exit 2
    pisz ""
    pisz "Aktualizacja się nie udała. Działa znowu poprzednia wersja z bazą sprzed aktualizacji."
    pisz "Przyczyna jest w pliku: $LOG"
    exit 1
  fi
  rm -f "$W_TOKU"
  trap - INT TERM

  krok "Ostatnie sprawdzenie należy do Ciebie"
  ip=$(hostname -I 2>/dev/null | cut -d' ' -f1)
  pisz "Otwórz w przeglądarce i zobacz, czy wszystko wygląda dobrze:"
  pisz "  http://${ip:-adres-serwera}:3001           ekran hali"
  pisz "  http://${ip:-adres-serwera}:3001/planning  planowanie"
  pisz "  http://${ip:-adres-serwera}:3000           panel gatewaya"
  pisz "Odpowiedź 'n' przywróci poprzednią wersję i bazę. Plany dodane po podmianie wtedy znikną."
  if ! pytaj "Zostawić nową wersję?" t t; then
    printf '%s\n' "$KOPIA" >"$W_TOKU"
    powrot || exit 2
    pisz ""
    pisz "Działa znowu poprzednia wersja."
    exit 1
  fi
  touch "$KOPIA/udana"
  usun_stare_kopie

  krok "Aktualizacja zakończona"
  pisz "Kopia poprzedniej wersji: $KOPIA"
  pisz "Gdyby problem wyszedł później: ./update.sh cofnij"
  if ! g diff --quiet "$STARY_SHA" "$NOWY_SHA" -- "$NGINX_CONF"; then
    pisz ""
    uwaga "Zmieniła się też konfiguracja nginx. Skrypt jej nie wgrywa, bo nginx jest na innym komputerze."
    pisz "  Skopiuj tam $NGINX_CONF i przeładuj nginx (instrukcja jest na początku tego pliku)."
  fi
}

cofnij() {
  local kat znaleziona=
  rozpoznaj_instalacje
  while read -r kat; do
    if [ -f "$kat/udana" ] && [ ! -f "$kat/cofnieta" ]; then znaleziona=$kat; break; fi
  done < <(find "$KOPIE" -mindepth 1 -maxdepth 1 -type d -name '20*' 2>/dev/null | sort -r)
  [ -n "$znaleziona" ] || stop "Nie ma kopii, do której można wrócić."
  wczytaj_kopie "$znaleziona" || stop "Kopia $znaleziona jest uszkodzona."
  [ -f "$KOPIA/baza-ok" ] || stop "W kopii $KOPIA nie ma bazy."
  krok "Powrót do wersji sprzed aktualizacji $(basename "$KOPIA")"
  pisz "Wróci wersja $(g log -1 --format='%h z %cd' --date=format:%d.%m.%Y "$STARY_SHA") i baza z tamtej chwili."
  pisz "Plany i historia dodane od tamtej aktualizacji znikną z aplikacji."
  pisz "Obecna baza zostanie najpierw zapisana w pliku w $KOPIA."
  pytaj "Wrócić?" n || { pisz "Nic nie zmieniono."; exit 0; }
  trap '' INT TERM
  printf '%s\n' "$KOPIA" >"$W_TOKU"
  docker stop -t 30 "${K_APLIKACJE[@]}" >>"$LOG" 2>&1
  docker stop -t 90 "$K_BAZA" >>"$LOG" 2>&1
  if ! kopiuj_baze "$KOPIA/baza-przed-cofnieciem.tar.gz"; then
    docker start "$K_BAZA" "${K_APLIKACJE[@]}" >>"$LOG" 2>&1
    rm -f "$W_TOKU"
    stop "Nie udało się zapisać obecnej bazy, więc powrót się nie zaczął."
  fi
  powrot || exit 2
  pisz ""
  pisz "Działa znowu poprzednia wersja."
}

dokoncz_przerwana() {
  local kat
  kat=$(cat "$W_TOKU")
  wczytaj_kopie "$kat" || stop "Poprzednia aktualizacja została przerwana, a jej kopia $kat jest uszkodzona."
  krok "Poprzednia aktualizacja została przerwana w połowie"
  pisz "Zanim zacznie się nowa, trzeba wrócić do wersji sprzed niej."
  [ -f "$KOPIA/nowa-uruchomiona" ] && pisz "Baza wróci do stanu z chwili tamtej aktualizacji."
  pytaj "Przywrócić poprzednią wersję teraz?" t || { pisz "Nic nie zmieniono."; exit 1; }
  if [ -f "$KOPIA/nowa-uruchomiona" ] && [ ! -f "$KOPIA/baza-przed-powrotem.tar.gz" ]; then
    # Przerwany powrót mógł już wyczyścić bazę, więc nieudana kopia nie blokuje.
    docker stop -t 30 "${K_APLIKACJE[@]}" >>"$LOG" 2>&1
    docker stop -t 90 "$K_BAZA" >>"$LOG" 2>&1
    kopiuj_baze "$KOPIA/baza-przed-powrotem.tar.gz" || rm -f "$KOPIA/baza-przed-powrotem.tar.gz.czesc"
  fi
  powrot || exit 2
  pisz ""
  pisz "Działa znowu poprzednia wersja. Aktualizację możesz uruchomić ponownie tak samo jak za pierwszym razem."
}

sprawdz() {
  rozpoznaj_instalacje
  krok "Sprawdzanie aplikacji"
  if ! aplikacja_odpowiada; then blad "$PROBLEM"; exit 1; fi
  ok "Baza, dashboard, gateway i panel odpowiadają."
  local pomiar aktywne
  pomiar=$(mktemp)
  pisz "  Sprawdzam, które linie nadają ($ODSTEP_POMIARU s)..."
  sygnaly_linii >"$pomiar"; sleep "$ODSTEP_POMIARU"
  aktywne=$(aktywne_linie "$pomiar" | ile_wierszy)
  rm -f "$pomiar"
  ok "Linie, które teraz nadają: $aktywne z $(sql -c 'SELECT count(*) FROM lines')."
}

main() {
  local polecenie=${1:-aktualizuj} tmp
  case "$polecenie" in
    aktualizuj|sprawdz|cofnij) ;;
    *) printf 'Użycie: ./update.sh [sprawdz|cofnij]\n'; exit 1 ;;
  esac

  # Zerwane SSH nie może przerwać podmiany.
  trap '' HUP PIPE

  REPO=${PM_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
  [ -f "$REPO/docker-compose.yml" ] || REPO=$PWD
  [ -f "$REPO/docker-compose.yml" ] && [ -e "$REPO/.git" ] || stop "Uruchom skrypt w katalogu ProductionMonitor."
  WLASCICIEL=$(stat -c %U "$REPO")
  KOPIE=$REPO/kopie
  W_TOKU=$KOPIE/w-toku
  CEL=${PM_CEL:-origin/master}

  # Działamy z kopii poza repozytorium, bo aktualizacja podmienia ten plik.
  # Przy aktualizacji bierzemy od razu skrypt z nowej wersji.
  if [ -z "${PM_SKRYPT:-}" ]; then
    tmp=$(mktemp) || stop "Nie mogę utworzyć pliku tymczasowego."
    cat "${BASH_SOURCE[0]}" >"$tmp"
    if [ "$polecenie" = aktualizuj ] && [ ! -f "$W_TOKU" ]; then
      pisz "Pobieram najnowszą wersję z GitHuba..."
      g fetch -q origin master || { rm -f "$tmp"; stop "Nie mogę pobrać kodu z GitHuba. Sprawdź internet i dostęp do repozytorium."; }
      if g cat-file -e "$CEL:update.sh" 2>/dev/null; then g show "$CEL:update.sh" >"$tmp"; fi
    fi
    PM_SKRYPT=$tmp PM_REPO=$REPO exec bash "$tmp" "$@"
  fi
  trap sprzataj EXIT

  mkdir -p "$KOPIE" 2>/dev/null || stop "Nie mogę utworzyć katalogu $KOPIE."
  exec 9<"$KOPIE"
  flock -n 9 || stop "Aktualizacja już trwa w innym oknie."

  if [ "$polecenie" != sprawdz ] && [ -f "$W_TOKU" ]; then
    dokoncz_przerwana
  else
    "$polecenie"
  fi
}

main "$@"
exit
