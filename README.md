# ProductionMonitor

Monitoring linii produkcyjnych: `gateway/` czyta sterowniki Siemens S7, a `dashboard/` pokazuje stan linii i plan produkcji. Szczegóły są w [gateway/README.md](gateway/README.md) i [dashboard/README.md](dashboard/README.md).

## Aktualizacja na serwerze

W katalogu aplikacji:

```bash
./update.sh            # aktualizacja do najnowszej wersji
./update.sh sprawdz    # samo sprawdzenie, czy wszystko działa
./update.sh cofnij     # powrót do wersji i bazy sprzed ostatniej aktualizacji
```

Jeśli skrypt zgłosi brak dostępu do Dockera, dopisz na początku `sudo`.

**Pierwszy raz**, gdy na serwerze nie ma jeszcze pliku `update.sh`:

```bash
git fetch origin master
git show origin/master:update.sh > /tmp/update.sh
bash /tmp/update.sh
```

Nie rób wcześniej `git pull`: skrypt sam pobiera kod, a stara wersja musi zostać na miejscu, żeby było do czego wrócić.

### Co robi skrypt

1. Sprawdza działającą wersję, miejsce na dysku i to, które linie nadają.
2. Uzupełnia brakujące wartości w `.env`. Klucze tworzy sam, o hasła pyta.
3. Buduje nową wersję obok działającej. Aplikacja w tym czasie działa.
4. Po Twojej zgodzie zatrzymuje aplikację, kopiuje bazę i uruchamia nową wersję.
5. Sprawdza bazę, strony, gateway i to, czy te same linie nadal nadają.

Błąd w krokach 1–3 niczego nie zmienia. Po błędzie w krokach 4–5 skrypt sam przywraca poprzedni kod, `.env`, obrazy i bazę. Gdy zabraknie prądu w trakcie podmiany, uruchom skrypt ponownie, a dokończy powrót.

Kopie trzech ostatnich aktualizacji i ich logi są w katalogu `kopie/`. Zawierają bazę i hasła, więc ich nie udostępniaj.

Skrypt nie wgrywa konfiguracji nginx, bo nginx działa na innym komputerze. Przypomni o niej, gdy się zmieni.
